// Service Worker: macht die App installierbar, offline nutzbar und kümmert sich um Benachrichtigungen
const CACHE = "tracker-v19";
const SHELL = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./badge-2.png",
  "./snd/fortschritt.mp3", "./snd/bestwert.mp3", "./snd/stufe.mp3", "./snd/god.mp3"];
// Aussehen jeder Benachrichtigung: badge = weiße Form auf durchsichtigem Grund (Statusleiste), icon = App-Symbol.
// Ohne icon malt Chrome selbst eine graue Fläche. Kein großes Bild (image).
const LOOK = { badge: "./badge-2.png", icon: "./icon-192.png" };
const PROJECT = "fir-8213f";

// Firebase-Anmeldung auch im Hintergrund nutzen (für „✓ Erledigt“ direkt aus der Benachrichtigung)
let auth = null;
try {
  importScripts(
    "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js",
    "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js"
  );
  firebase.initializeApp({
    apiKey: "AIzaSyAl3xIGQSwkXTr3LlgOuPdg9hfM4He8Jcg",
    authDomain: "fir-8213f.firebaseapp.com",
    projectId: PROJECT,
    appId: "1:354733643310:web:c87d3676b0e49f9740f1bf",
  });
  auth = firebase.auth();
} catch (e) { auth = null; }

self.addEventListener("install", e => {
  // einzeln laden: fehlt eine Datei, klappt die Installation trotzdem
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k !== CACHE && k !== "tracker-state").map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});

// Eigene Dateien: erst Netz (damit Updates sofort ankommen), sonst Cache
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.endsWith(".mp4")) return;
  // Standbilder der Übungen ändern sich nicht: sofort aus dem Cache, nur beim ersten Mal aus dem Netz
  if (url.pathname.includes("/fig/")) { e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(n => { if (n.ok) { const copy = n.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return n; }))); return; }
  e.respondWith(
    // cache: "no-cache" fragt GitHub jedes Mal nach der neuesten Version (sonst hält der Browser Dateien bis zu 10 Min. fest)
    fetch(e.request.url, { cache: "no-cache" }).then(r => {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request).then(r => r || caches.match("./index.html")))
  );
});

// ---------- Hilfen ----------
const pad = n => String(n).padStart(2, "0");
// der Tag beginnt wie in der App um 3 Uhr
const todayKey = () => { const d = new Date(Date.now() - 3 * 3600e3); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3);
async function readState() {
  const c = await caches.open("tracker-state");
  const r = await c.match("state");
  return { c, st: r ? await r.json() : {} };
}

// ---------- Empfangsprotokoll: wann kam welche Server-Nachricht auf diesem Gerät an? (zeigt die App unter „Erinnerungen“) ----------
let logQ = Promise.resolve();   // nacheinander schreiben, damit zwei gleichzeitige Nachrichten sich nicht überschreiben
const logPush = sent => logQ = logQ.then(async () => {
  const c = await caches.open("tracker-state"), r = await c.match("push-log"), list = r ? await r.json() : [];
  await c.put("push-log", new Response(JSON.stringify([...list, { s: sent || 0, got: Date.now() }].slice(-20))));
}).catch(() => {});

// ---------- Aussehen und Knöpfe der Nachrichten ----------
// Sammelnachricht: Titel „Noch 3 offen“, darunter die Liste zum Abhaken (○ offen, ✓ erledigt), rechts ein Ring mit dem Tagesfortschritt.
// Android zeigt höchstens zwei Knöpfe: Sie gehören immer zu den nächsten beiden offenen Punkten und rücken nach jedem Abhaken weiter.
// Gewicht und Schritte: Eingabefeld direkt in der Nachricht, wenn der Browser das kann; sonst öffnet der Knopf die Eingabe in der App.
const short = (t, n = 40) => { const a = [...String(t || "").trim()]; return a.length > n ? a.slice(0, n - 1).join("").trimEnd() + "…" : a.join(""); };
const isNum = it => it.kind === "steps" || (it.kind === "weight" && !!it.slot);
const canDo = it => !it.ok && (it.kind === "todo" ? !!it.todoId : it.kind === "goal" ? !!it.goalId : !!it.key && (it.kind !== "weight" || !!it.slot));
const button = (it, i, solo) => isNum(it) ? { action: "in" + i, type: "text", title: solo ? "Eintragen" : short(it.t, 18), placeholder: it.kind === "steps" ? "z. B. 9500" : "z. B. 82,4" } : { action: "ok" + i, title: solo ? (it.kind === "goal" ? "Geübt" : "Erledigt") : "✓ " + short(it.t, 16) };
const ring = (done, total) => total > 0 ? `./nic/r${pad(Math.max(0, Math.min(20, Math.round(done / total * 20))))}.png` : LOOK.icon;
const ICONS = { weight: "./nic/gewicht.png", steps: "./nic/schritte.png", goal: "./nic/ziel.png" };
async function notify(title, o) {
  try { await self.registration.showNotification(title, o); }
  catch (e) { await self.registration.showNotification(title, { ...o, actions: (o.actions || []).map(a => ({ action: a.action, title: a.title })) }); }   // Browser kennt das Eingabefeld nicht
}
// quiet: Nachricht nach dem Abhaken an Ort und Stelle erneuern, ohne Ton
async function showSummary(p, quiet) {
  const all = p.items || [], open = all.filter(it => !it.ok), n = Math.max((p.n || 0) - (all.length - open.length), open.length), hidden = n - open.length, done = p.dn == null ? null : p.dn + all.filter(it => it.ok && it.kind !== "todo" && it.kind !== "goal").length;
  const more = hidden > 0 ? `… und ${hidden} weitere` : "", hint = p.hint ? p.hint + "\n" : "";
  const body = !n ? (done != null && p.total ? `${Math.min(done, p.total)} von ${p.total} Aufgaben geschafft` : "Für heute ist alles abgehakt")
    : n <= 10 ? [...all.map(it => (it.ok ? "✓ " : "○ ") + short(it.t) + (it.v ? " · " + it.v : "")), more].filter(Boolean).join("\n") : open.map(it => short(it.t)).join(" · ") + (more ? " " + more : "");
  await notify(n ? `Noch ${n} offen` : "Alles erledigt", {
    body: hint + body, tag: "summary-" + (p.date || todayKey()), renotify: !quiet, silent: !!quiet, ...LOOK, icon: done == null ? LOOK.icon : ring(done, p.total),
    data: { ...p, hint: "", sum: 1, open: "" }, actions: all.map((it, i) => [it, i]).filter(([it]) => canDo(it)).slice(0, 2).map(([it, i]) => button(it, i)),
  });
}
// Einzelne Nachricht für einen Punkt (eigene Uhrzeit)
async function showOne(it, p, hint) {
  const steps = it.kind === "steps", weight = it.kind === "weight";
  await notify(short(it.t), {
    body: hint || (steps ? "Wie viele Schritte waren es heute?" : weight ? "Was zeigt die Waage?" : it.kind === "goal" ? it.s || "Heute für dein Ziel" : it.kind === "todo" ? "Steht noch auf deiner Liste" : "Heute noch offen"),
    tag: it.id, renotify: !hint, ...LOOK, icon: ICONS[it.kind] || LOOK.icon,
    data: { ...it, items: [it], date: p.date, total: p.total }, actions: canDo(it) ? [button(it, 0, true)] : [{ action: "open", title: "Eintragen" }],
  });
}
async function showItems(p) {
  if (p.style === "one" && (p.items || []).length) return showSummary(p);
  const items = (p.items || []).slice(0, 8);
  for (const it of items) await showOne(it, p);
  const rest = Math.max(p.n || 0, (p.items || []).length) - items.length;
  if (rest > 0) await self.registration.showNotification(`… und ${rest} weitere offen`, { tag: "more", ...LOOK, data: {} });
}

// Push vom Server (kommt auch, wenn die App geschlossen ist)
self.addEventListener("push", e => {
  let p = {};
  try {
    const j = e.data ? e.data.json() : {};
    const raw = j.data?.payload ?? j.payload ?? null;
    p = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : j;
  } catch (err) { p = {}; }
  e.waitUntil(logPush(p.s));
  // Nachricht an den Admin (z. B. neuer Wunsch über „Support“)
  if (p.msg) { e.waitUntil(self.registration.showNotification(p.msg.title || "Tracker", { body: p.msg.body || "", ...LOOK, tag: p.msg.tag || "msg", data: { open: p.msg.open || "" } })); return; }
  e.waitUntil((p.items && p.items.length) ? showItems(p)
    : self.registration.showNotification("Tracker", { body: "Schau mal in deine Aufgaben.", ...LOOK, tag: "tracker" }));
});

// Lokale Erinnerung aus der geöffneten App
self.addEventListener("message", e => {
  if (e.data?.type === "show") e.waitUntil(showItems(e.data.payload));
});

// ---------- Tippen auf eine Benachrichtigung ----------
const readNum = (txt, kind) => { const s = String(txt).trim(), v = kind === "steps" ? parseInt(s.replace(/[.\s]/g, ""), 10) : parseFloat(s.replace(",", ".")); return kind === "steps" ? (v >= 0 && v <= 200000 ? v : null) : (v >= 20 && v <= 400 ? Math.round(v * 10) / 10 : null); };
const openApp = what => self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
  for (const w of list) if ("focus" in w) { if (what) w.postMessage({ type: "open", what }); return w.focus(); }
  return self.clients.openWindow(what ? "./?open=" + encodeURIComponent(what) : "./");
});
self.addEventListener("notificationclick", e => {
  const d = e.notification.data || {}, m = /^(ok|in)(\d+)$/.exec(e.action || ""), i = m ? +m[2] : 0, it = m ? (d.items || [])[i] : e.action === "done" ? d : null;
  if (it && !(m && m[1] === "in")) { if (!d.sum) e.notification.close(); e.waitUntil(tick(d, i, it)); return; }
  if (it && e.reply) {   // Zahl direkt in der Nachricht eingetippt
    const v = readNum(e.reply, it.kind);
    if (v == null) { const h = it.kind === "steps" ? "Bitte nur die Zahl, z. B. 9500" : "Bitte nur die Zahl, z. B. 82,4"; e.waitUntil(d.sum ? showSummary({ ...d, hint: h }, true) : showOne(it, d, h)); return; }
    if (!d.sum) e.notification.close();
    e.waitUntil(tick(d, i, it, v)); return;
  }
  e.notification.close();
  const t = it || d;
  e.waitUntil(openApp(t.kind === "steps" ? "steps" : t.kind === "weight" && t.key ? "enter:" + t.key : t.kind === "goal" ? "goals" : d.open || ""));
});
async function tick(d, i, it, v) {
  const ok = it.kind !== "steps" || v >= (it.goal || 10000), txt = v == null ? "" : it.kind === "steps" ? v.toLocaleString("de-DE") : String(v).replace(".", ",") + " kg";
  // Nachricht von gestern: Zahl nicht still beim falschen Tag speichern, sondern nachfragen
  if (v != null && d.date && d.date !== todayKey()) return notify(short(it.t), { body: `${txt} ist noch nicht gespeichert, die Nachricht war von gestern. Tippe hier, um es für heute einzutragen.`, tag: it.id || "enter-" + it.key, ...LOOK, icon: ICONS[it.kind] || LOOK.icon, data: { kind: it.kind, key: it.key } });
  if (d.sum) await showSummary({ ...d, items: d.items.map((x, j) => j === i ? { ...x, ok: ok ? 1 : 0, v: txt } : x) }, true);
  await markDone({ ...it, date: d.date, total: d.total, v, ok });
}

// „✓ Erledigt“: direkt in Firebase speichern; klappt das nicht, beim nächsten Öffnen der App nachholen
// nacheinander speichern: zwei schnelle Tipps dürfen sich beim Zählen nicht überholen
let doneQ = Promise.resolve();
const markDone = d => doneQ = doneQ.then(() => saveDone(d), () => saveDone(d));
async function saveDone(d) {
  try {
    if (!auth) throw new Error("no auth");
    const user = auth.currentUser || await new Promise(res => { const off = auth.onAuthStateChanged(u => { off(); res(u); }); });
    if (!user) throw new Error("not signed in");
    const token = await user.getIdToken();
    const base = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/users/${user.uid}`;
    const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
    if (d.kind === "todo") {
      const r = await fetch(`${base}/todos/${d.todoId}?updateMask.fieldPaths=done&updateMask.fieldPaths=doneDay`, {
        method: "PATCH", headers: H, body: JSON.stringify({ fields: { done: { booleanValue: true }, doneDay: { stringValue: todayKey() } } }) });
      if (!r.ok) throw new Error("todo " + r.status);
    } else if (d.kind === "goal") {   // Ziel: nur der eine Tag in seinem Übungs-Protokoll
      const date = d.date || todayKey(), map = f => ({ mapValue: { fields: f } });
      const r = await fetch(`${base}?updateMask.fieldPaths=${encodeURIComponent("yearGoals.`" + d.goalId + "`.log.`" + date + "`")}`, { method: "PATCH", headers: H, body: JSON.stringify({ fields: { yearGoals: map({ [d.goalId]: map({ log: map({ [date]: { integerValue: "1" } }) }) }) } }) });
      if (!r.ok) throw new Error("goal " + r.status);
    } else {
      const date = d.date || todayKey();
      const g = await fetch(`${base}/days/${date}`, { headers: H });
      let fields = {};
      if (g.ok) fields = (await g.json()).fields || {};
      else if (g.status !== 404) throw new Error("get " + g.status);
      const doneMap = fields.done?.mapValue?.fields || {};
      const was = !!doneMap[d.key]?.booleanValue, ok = d.ok !== false;
      if (was && d.v == null) return;
      const count = Object.values(doneMap).filter(v => v.booleanValue).length + (ok && !was ? 1 : 0);
      const total = +(fields.total?.integerValue || d.total || count);
      const val = d.v == null ? {} : d.kind === "steps" ? { steps: { integerValue: String(d.v) } } : { weight: { mapValue: { fields: { [d.slot]: { doubleValue: d.v } } } } };
      const mask = [...(ok ? ["done.`" + d.key + "`"] : []), ...(d.v == null ? [] : [d.kind === "steps" ? "steps" : "weight.`" + d.slot + "`"]), "count", "total", "complete", "date"].map(f => "updateMask.fieldPaths=" + encodeURIComponent(f)).join("&");
      const r = await fetch(`${base}/days/${date}?${mask}`, {
        method: "PATCH", headers: H,
        body: JSON.stringify({ fields: {
          ...(ok ? { done: { mapValue: { fields: { [d.key]: { booleanValue: true } } } } } : {}), ...val,
          count: { integerValue: String(count) }, total: { integerValue: String(total) },
          complete: { booleanValue: count >= total }, date: { stringValue: date },
        } }) });
      if (!r.ok) throw new Error("patch " + r.status);
    }
  } catch (err) {
    const { c, st } = await readState();
    const pending = [...(st.pending || []), { kind: d.kind, key: d.key, todoId: d.todoId, goalId: d.goalId, slot: d.slot, v: d.v, date: d.date || todayKey() }];
    await c.put("state", new Response(JSON.stringify({ ...st, pending })));
  }
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  list.forEach(w => w.postMessage({ type: "refresh", ...(d.goalId ? { goal: d.goalId, date: d.date || todayKey() } : {}) }));
}

// ---------- Lokale Erinnerung im Hintergrund (nur ohne Push; Android entscheidet über den Zeitpunkt) ----------
self.addEventListener("periodicsync", e => {
  if (e.tag === "tracker-reminder") e.waitUntil(backgroundReminder());
});
async function backgroundReminder() {
  const { c, st } = await readState();
  const plan = st.plan; if (!plan || plan.pushOn) return;
  const k = todayKey(), now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  if (plan.date !== k) return;
  const fired = st.firedDate === k ? (st.fired || []) : [];
  const recent = t => toMin(t) <= nowMin && nowMin - toMin(t) <= 90;
  const genItems = [], items = [], seen = new Set();
  const add = (arr, into) => arr.forEach(it => { if (!seen.has(it.id)) { seen.add(it.id); into.push(it); } });
  const gen = (plan.general || []).filter(recent).filter(t => !fired.includes("g" + t)).pop();
  if (gen) add(plan.items || [], genItems);
  (plan.general || []).filter(t => toMin(t) <= nowMin).forEach(t => fired.includes("g" + t) || fired.push("g" + t));
  for (const t of plan.tasks || []) {
    const id = "t" + t.key + t.time;
    if (fired.includes(id) || toMin(t.time) > nowMin) continue;
    if (!t.done && recent(t.time)) add([t], items);
    fired.push(id);
  }
  // erst merken, dann zeigen: so kommt nichts doppelt, falls Android den Hintergrundlauf abbricht
  await c.put("state", new Response(JSON.stringify({ ...st, firedDate: k, fired })));
  if (genItems.length) await showItems({ date: plan.date, total: plan.total, items: genItems, style: plan.style || "one" });
  if (items.length) await showItems({ date: plan.date, total: plan.total, items, style: "each" });
}
