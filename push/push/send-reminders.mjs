// Schickt fällige Erinnerungen als Push-Nachricht.
// Läuft über GitHub Actions: angestoßen alle 5 Minuten von außen (cron-job.org → workflow_dispatch),
// zusätzlich über den eigenen GitHub-Zeitplan als Reserve (reminders-reserve.yml, der kommt oft Stunden zu spät).
// Pünktlichkeit: Jeder Lauf schaut 6 Minuten voraus. Wird in dieser Zeit etwas fällig, wartet er bis zur genauen Uhrzeit
// und sendet dann (19:30:00 statt erst beim nächsten Lauf). Fällt ein Lauf aus, holt der nächste es bis 30 Minuten danach nach.
// Braucht das Repository-Secret FIREBASE_SERVICE_ACCOUNT (Inhalt der Dienstkonto-JSON-Datei aus Firebase).
// Hier stehen keine Schlüssel – nur der Verweis auf das Secret.
import admin from "firebase-admin";
import { localNow, planReminders, upcoming, maybeDue, packPayload, errorKind } from "./plan.mjs";

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
if (!sa.project_id) { console.error("Secret FIREBASE_SERVICE_ACCOUNT fehlt oder ist ungültig."); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const messaging = admin.messaging();

const LOOKAHEAD = 6 * 60;          // so viele Sekunden schaut ein Lauf voraus (etwas mehr als der 5-Minuten-Takt)
const TEST_MAX_AGE = 6 * 3600e3;   // Test-Anfragen, die älter sind, verfallen
const TTL_SUMMARY = 4 * 3600, TTL_SINGLE = 2 * 3600;   // so lange (Sek.) hält Firebase die Nachricht bereit, falls das Handy gerade kein Netz hat
const RETRY_WAIT = [2000, 6000];
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));

async function sendOne(token, payload, ttl) {
  for (let i = 0; ; i++) {
    try { await messaging.send({ token, data: { payload }, webpush: { headers: { Urgency: "high", TTL: String(ttl) } } }); return null; }
    catch (e) {
      const kind = errorKind(e); console.log("Senden fehlgeschlagen:", e.code || e.message, "→", kind);
      if (kind !== "retry" || i >= RETRY_WAIT.length) return { kind, code: e.code || e.message };
      await sleep(RETRY_WAIT[i]);
    }
  }
}
async function sendAll(ref, tokens, payload, ttl) {
  const res = await Promise.all(tokens.map(t => sendOne(t, payload, ttl)));
  const gone = tokens.filter((t, i) => res[i]?.kind === "gone"), errors = [...new Set(res.filter(Boolean).map(r => r.code))].slice(0, 3);
  // Nur Geräte austragen, die es wirklich nicht mehr gibt. push.gone sagt der App, dass sie sich ein neues Token holen muss.
  if (gone.length) await ref.update({ "push.tokens": admin.firestore.FieldValue.arrayRemove(...gone), "push.gone": gone.slice(-5) }).catch(e => console.log("Austragen:", e.message));
  const ok = res.filter(r => !r).length;
  return { ok, fail: tokens.length - ok, errors, removed: gone.length, retry: !ok && res.some(r => r?.kind === "retry") };
}
// Protokoll der letzten Nachrichten (nur Zeit, Anzahl, Ergebnis) – die App zeigt es unter „Erinnerungen“
async function addLog(ref, entry) {
  await db.runTransaction(async tx => {
    const log = (await tx.get(ref)).data()?.push?.log;
    tx.update(ref, { "push.log": [...(Array.isArray(log) ? log : []), entry].slice(-8) });
  }).catch(e => console.log("Protokoll:", e.message));
}
const hhmm = (ms, tz, sec) => { const o = { hour: "2-digit", minute: "2-digit", ...(sec ? { second: "2-digit" } : {}) }; try { return new Date(ms).toLocaleTimeString("de-DE", { ...o, timeZone: tz || "Europe/Berlin" }); } catch { return new Date(ms).toLocaleTimeString("de-DE", { ...o, timeZone: "Europe/Berlin" }); } };

// Test-Knopf in der App: schreibt push.test.at (und bei einem geplanten Test push.test.due), wir schicken eine Test-Nachricht und melden das Ergebnis zurück
async function handleTest(userDoc) {
  const u = userDoc.data(), test = u.push?.test, tokens = u.push?.tokens || [], tz = u.push?.cfg?.tz;
  if (!test?.at || test.doneAt) return;
  const ref = userDoc.ref;
  if (Date.now() - (test.due || test.at) > TEST_MAX_AGE) { await ref.update({ "push.test.doneAt": Date.now(), "push.test.result": "abgelaufen" }); return; }
  // erst als erledigt markieren (Transaktion), damit zwei gleichzeitige Läufe nicht doppelt schicken
  const mine = await db.runTransaction(async tx => {
    const fresh = (await tx.get(ref)).data()?.push?.test;
    if (!fresh?.at || fresh.doneAt || fresh.at !== test.at) return false;
    tx.update(ref, { "push.test.doneAt": Date.now(), "push.test.result": "läuft" });
    return true;
  });
  if (!mine) return;
  if (!tokens.length) { await ref.update({ "push.test.result": "keine-geraete" }); return; }
  const s = Date.now(), body = test.due ? `Geplant für ${hhmm(test.due, tz)} Uhr, geschickt um ${hhmm(s, tz, true)} Uhr.` : `Geschickt um ${hhmm(s, tz, true)} Uhr. Push kommt auf diesem Gerät an.`;
  const r = await sendAll(ref, tokens, JSON.stringify({ msg: { title: test.due ? "Geplanter Test angekommen" : "Test angekommen", body, tag: "push-test" }, s }), 3600);
  await ref.update({ "push.test.result": r.ok ? "ok" : "fehler", "push.test.sentAt": s, "push.test.ok": r.ok, "push.test.fail": r.fail, "push.test.errors": r.errors, "push.test.removed": r.removed });
  await addLog(ref, { s, kind: "test", ok: r.ok, fail: r.fail, errors: r.errors });
  console.log(`${userDoc.id}: Test an ${r.ok} von ${tokens.length} Gerät(en)`);
}

async function handleUser(userDoc) {
  const u = userDoc.data(), cfg = u.push?.cfg, tokens = u.push?.tokens || [];
  if (!cfg) return;
  const now = localNow(cfg.tz || "Europe/Berlin");
  if (!maybeDue(cfg, now)) return;
  const ref = userDoc.ref;

  const day = (await ref.collection("days").doc(now.date).get()).data() || {};
  const done = day.done || {};
  const todoSnap = await ref.collection("todos").where("done", "==", false).get();
  const dueTodos = todoSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(t => !t.due || t.due <= now.date);

  // Was fällig ist, in einer Transaktion als verbraucht markieren – erst danach senden.
  // So kommt jede Erinnerung höchstens einmal, auch wenn zwei Läufe gleichzeitig starten.
  const stateRef = ref.collection("meta").doc("push");
  const plan = await db.runTransaction(async tx => {
    const st = (await tx.get(stateRef)).data() || {};
    const fired = st.date === now.date ? (st.fired || []) : [];
    const p = planReminders({ cfg, now, done, dueTodos, fired, goalLog: u.yearGoals || {} });
    if (p.claim.length) tx.set(stateRef, { date: now.date, fired: [...fired, ...p.claim], at: Date.now() });
    return p;
  });
  // Senden vorübergehend unmöglich (Firebase gestört): wieder freigeben, der nächste Lauf versucht es erneut
  const release = ids => db.runTransaction(async tx => {
    const st = (await tx.get(stateRef)).data() || {};
    if (st.date === now.date) tx.set(stateRef, { ...st, fired: (st.fired || []).filter(x => !ids.includes(x)) });
  }).catch(e => console.log("Freigeben:", e.message));

  const push = async (kind, items, style, ids, ttl) => {
    const s = Date.now();
    if (!tokens.length) { await addLog(ref, { s, kind, n: items.length, ok: 0, fail: 0, errors: ["keine-geraete"] }); console.log(`${userDoc.id}: fällig, aber kein Gerät gespeichert`); return; }
    const r = await sendAll(ref, tokens, packPayload({ date: now.date, total: plan.total, items, style }, s), ttl);
    if (r.retry) await release(ids);
    await addLog(ref, { s, kind, n: items.length, ok: r.ok, fail: r.fail, errors: r.errors });
    console.log(`${userDoc.id}: ${items.length} Punkt(e) an ${r.ok} von ${tokens.length} Gerät(en)`);
  };
  if (plan.summary.length) await push("summary", plan.summary, cfg.style === "each" ? "each" : "one", plan.summaryIds, TTL_SUMMARY);
  // eigene Uhrzeiten: immer einzeln mit „✓ Erledigt“; was schon in der Sammelnachricht steht, fehlt hier
  const single = plan.single.filter(s => !plan.summary.some(x => x.id === s.id));
  if (single.length) await push("single", single, "each", plan.singleIds, TTL_SINGLE);
}

// ---------- Support: neue Wünsche per E-Mail + Push an alle Admins ----------
// Secrets (optional für die E-Mail): GMAIL_USER, GMAIL_APP_PASSWORD, FEEDBACK_TO (Empfänger, sonst GMAIL_USER)
async function handleFeedback() {
  const snap = await db.collection("feedback").where("mailed", "==", false).limit(20).get();
  if (snap.empty) return;
  let mailer = null;
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    try { const nm = (await import("nodemailer")).default; mailer = nm.createTransport({ service: "gmail", auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } }); }
    catch (e) { console.log("nodemailer nicht verfügbar:", e.message); }
  }
  const admins = await db.collection("admins").get(), tokens = [];
  for (const a of admins.docs) { const u = (await db.collection("users").doc(a.id).get()).data(); (u?.push?.tokens || []).forEach(t => tokens.push(t)); }
  const CAT = { design: "Design", idee: "Neue Funktion", fehler: "Fehler", sonst: "Sonstiges" };
  for (const d of snap.docs) {
    const f = d.data(), cat = CAT[f.cat] || "Sonstiges", who = f.name || "Jemand";
    let mailed = !mailer;   // ohne E-Mail-Zugang nur Push, damit nichts doppelt kommt
    if (mailer) {
      try {
        await mailer.sendMail({ from: `"Tracker-App" <${process.env.GMAIL_USER}>`, to: process.env.FEEDBACK_TO || process.env.GMAIL_USER,
          subject: `Neuer Wunsch (${cat}) von ${who}`,
          text: `${who} hat über die Tracker-App geschrieben:\n\nKategorie: ${cat}\n\n${f.text}\n\n—\nGesendet: ${new Date(f.at || Date.now()).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}\nAlle Nachrichten: App → Einstellungen → Support → Postfach` });
        mailed = true;
      } catch (e) { console.log("E-Mail fehlgeschlagen:", e.message); }
    }
    const payload = JSON.stringify({ msg: { title: `Neuer Wunsch von ${who}`, body: `${cat}: ${String(f.text || "").slice(0, 140)}`, tag: "fb-" + d.id, open: "inbox" } });
    if (!f.pushed) for (const token of tokens) { try { await messaging.send({ token, data: { payload }, webpush: { headers: { Urgency: "high", TTL: "86400" } } }); } catch (e) { console.log("Push an Admin fehlgeschlagen:", e.code); } }
    await d.ref.update({ pushed: true, ...(mailed ? { mailed: true } : {}) });
  }
  console.log(`Support: ${snap.size} neue Nachricht(en) weitergeleitet`);
}

{
  const start = Date.now(), base = Math.floor(start / 1000) * 1000, later = [];   // later: was in diesem Lauf noch genau pünktlich verschickt wird
  try { await handleFeedback(); } catch (e) { console.error("Support:", e); }

  // Test-Anfragen auch dann bearbeiten, wenn Push (noch) nicht eingeschaltet ist
  const runTest = async d => {
    try { await handleTest(d); } catch (e) { console.error(d.id, "Test:", e); }
    await d.ref.update({ "push.test.pending": false }).catch(() => {});
  };
  const tests = await db.collection("users").where("push.test.pending", "==", true).get();
  for (const d of tests.docs) {
    const due = d.data().push?.test?.due || 0, wait = due - Date.now();
    if (wait <= 0) await runTest(d);
    else if (wait <= LOOKAHEAD * 1000) later.push({ at: due, ref: d.ref, run: async x => { if (x.data()?.push?.test?.pending) await runTest(x); } });
    // sonst: bleibt offen, ein späterer Lauf übernimmt
  }

  const users = await db.collection("users").where("push.enabled", "==", true).get();
  for (const d of users.docs) {
    try {
      const cfg = d.data().push?.cfg;
      if (cfg) for (const sec of upcoming(cfg, localNow(cfg.tz || "Europe/Berlin", new Date(base)), LOOKAHEAD)) later.push({ at: base + sec * 1000, ref: d.ref, run: async x => { if (x.data()?.push?.enabled) await handleUser(x); } });
      await handleUser(d);
    } catch (e) { console.error(d.id, e); }
  }

  // Auf die genaue Uhrzeit warten, dann den Stand frisch lesen (inzwischen Erledigtes fehlt) und senden
  for (const at of [...new Set(later.map(x => x.at))].sort((a, b) => a - b)) {
    await sleep(at - Date.now() + 150);
    await Promise.all(later.filter(x => x.at === at).map(async x => { try { await x.run(await x.ref.get()); } catch (e) { console.error(x.ref.id, e); } }));
  }
  console.log(`Fertig – ${users.size} Nutzer geprüft, ${tests.size} Test(s), ${later.length} auf die Minute genau.`);
}
process.exit(0);
