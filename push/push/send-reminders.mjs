// Schickt fällige Erinnerungen als Push-Nachricht.
// Läuft über GitHub Actions: angestoßen alle 5 Minuten von außen (cron-job.org → workflow_dispatch),
// zusätzlich über den eigenen GitHub-Zeitplan als Reserve (der kommt oft Stunden zu spät).
// Braucht das Repository-Secret FIREBASE_SERVICE_ACCOUNT (Inhalt der Dienstkonto-JSON-Datei aus Firebase).
// Hier stehen keine Schlüssel – nur der Verweis auf das Secret.
import admin from "firebase-admin";
import { localNow, planReminders } from "./plan.mjs";

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
if (!sa.project_id) { console.error("Secret FIREBASE_SERVICE_ACCOUNT fehlt oder ist ungültig."); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const messaging = admin.messaging();

const TEST_MAX_AGE = 6 * 3600e3;   // Test-Anfragen, die älter sind, verfallen
const DEAD = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token", "messaging/invalid-argument"];

async function sendAll(ref, tokens, payload, ttl = 1800) {
  const bad = [], errors = [];
  let ok = 0;
  for (const token of tokens) {
    try {
      await messaging.send({ token, data: { payload }, webpush: { headers: { Urgency: "high", TTL: String(ttl) } } });
      ok++;
    } catch (e) {
      errors.push(e.code || e.message);
      console.log("Senden fehlgeschlagen:", e.code || e.message);
      if (DEAD.includes(e.code)) bad.push(token);
    }
  }
  if (bad.length) await ref.update({ "push.tokens": admin.firestore.FieldValue.arrayRemove(...bad) }).catch(() => {});
  return { ok, fail: tokens.length - ok, errors: [...new Set(errors)].slice(0, 3), removed: bad.length };
}

// Test-Knopf in der App: schreibt push.test.at, wir schicken eine Test-Nachricht und melden das Ergebnis zurück
async function handleTest(userDoc) {
  const u = userDoc.data(), test = u.push?.test, tokens = u.push?.tokens || [];
  if (!test?.at || test.doneAt) return;
  const ref = userDoc.ref;
  if (Date.now() - test.at > TEST_MAX_AGE) { await ref.update({ "push.test.doneAt": Date.now(), "push.test.result": "abgelaufen" }); return; }
  // erst als erledigt markieren (Transaktion), damit zwei gleichzeitige Läufe nicht doppelt schicken
  const mine = await db.runTransaction(async tx => {
    const fresh = (await tx.get(ref)).data()?.push?.test;
    if (!fresh?.at || fresh.doneAt || fresh.at !== test.at) return false;
    tx.update(ref, { "push.test.doneAt": Date.now(), "push.test.result": "läuft" });
    return true;
  });
  if (!mine) return;
  if (!tokens.length) { await ref.update({ "push.test.result": "keine-geraete" }); return; }
  const payload = JSON.stringify({ msg: { title: "🐐 Gotti sagt Hallo", body: "Test erfolgreich – Push-Nachrichten kommen auf diesem Gerät an.", tag: "push-test" } });
  const r = await sendAll(ref, tokens, payload, 3600);
  await ref.update({ "push.test.result": r.ok ? "ok" : "fehler", "push.test.ok": r.ok, "push.test.fail": r.fail, "push.test.errors": r.errors, "push.test.removed": r.removed });
  console.log(`${userDoc.id}: Test an ${r.ok} von ${tokens.length} Gerät(en)`);
}

async function handleUser(userDoc) {
  const u = userDoc.data(), cfg = u.push?.cfg, tokens = u.push?.tokens || [];
  if (!cfg || !tokens.length) return;
  const now = localNow(cfg.tz || "Europe/Berlin");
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
    const p = planReminders({ cfg, now, done, dueTodos, fired });
    if (p.claim.length) tx.set(stateRef, { date: now.date, fired: [...fired, ...p.claim], at: Date.now() });
    return p;
  });

  const style = cfg.style === "each" ? "each" : "one";
  let sent = 0;
  if (plan.summary.length) {
    const payload = JSON.stringify({ date: now.date, total: plan.total, items: plan.summary, style });
    sent += (await sendAll(ref, tokens, payload)).ok ? plan.summary.length : 0;
  }
  // eigene Uhrzeiten: immer einzeln mit „✓ Erledigt“; was schon in der Sammelnachricht steht, fehlt hier
  const single = plan.single.filter(s => !plan.summary.some(x => x.id === s.id));
  if (single.length) {
    const payload = JSON.stringify({ date: now.date, total: plan.total, items: single, style: "each" });
    sent += (await sendAll(ref, tokens, payload)).ok ? single.length : 0;
  }
  if (sent) console.log(`${userDoc.id}: ${sent} Erinnerung(en) geschickt`);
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
          subject: `💡 Neuer Wunsch (${cat}) von ${who}`,
          text: `${who} hat über die Tracker-App geschrieben:\n\nKategorie: ${cat}\n\n${f.text}\n\n—\nGesendet: ${new Date(f.at || Date.now()).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}\nAlle Nachrichten: App → Einstellungen → Support → Postfach` });
        mailed = true;
      } catch (e) { console.log("E-Mail fehlgeschlagen:", e.message); }
    }
    const payload = JSON.stringify({ msg: { title: `💡 Neuer Wunsch von ${who}`, body: `${cat}: ${String(f.text || "").slice(0, 140)}`, tag: "fb-" + d.id, open: "inbox" } });
    if (!f.pushed) for (const token of tokens) { try { await messaging.send({ token, data: { payload }, webpush: { headers: { Urgency: "high", TTL: "86400" } } }); } catch (e) { console.log("Push an Admin fehlgeschlagen:", e.code); } }
    await d.ref.update({ pushed: true, ...(mailed ? { mailed: true } : {}) });
  }
  console.log(`Support: ${snap.size} neue Nachricht(en) weitergeleitet`);
}

{
  try { await handleFeedback(); } catch (e) { console.error("Support:", e); }

  // Test-Anfragen auch dann bearbeiten, wenn Push (noch) nicht eingeschaltet ist
  const tests = await db.collection("users").where("push.test.pending", "==", true).get();
  for (const d of tests.docs) {
    try { await handleTest(d); } catch (e) { console.error(d.id, "Test:", e); }
    await d.ref.update({ "push.test.pending": false }).catch(() => {});
  }

  const users = await db.collection("users").where("push.enabled", "==", true).get();
  for (const d of users.docs) {
    try { await handleUser(d); } catch (e) { console.error(d.id, e); }
  }
  console.log(`Fertig – ${users.size} Nutzer geprüft, ${tests.size} Test(s).`);
}
