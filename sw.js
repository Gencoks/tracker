// Service Worker: macht die App installierbar, offline nutzbar und kümmert sich um Benachrichtigungen
const CACHE = "tracker-v18";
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
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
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

// ---------- Eine Sammelnachricht: alle offenen Punkte in einer Benachrichtigung ----------
// Nur Text, kein Bild: Titel „3 Aufgaben offen“, darunter ALLE offenen Aufgaben.
// Bis 10 eine pro Zeile; bei mehr als Fließtext, weil Android lange Listen sonst unten abschneidet.
const short = t => { const a = [...String(t || "").trim()]; return a.length > 40 ? a.slice(0, 39).join("").trimEnd() + "…" : a.join(""); };
const countTitle = n => n === 1 ? "1 Aufgabe offen" : `${n} Aufgaben offen`;
async function showSummary(p) {
  const all = p.items || [], n = Math.max(p.n || 0, all.length), names = all.map(it => short(it.t));   // n = echte Anzahl (sehr lange Listen kürzt der Server)
  const more = n > all.length ? `… und ${n - all.length} weitere` : "";
  const body = n <= 10 ? [...names.map(t => "• " + t), more].filter(Boolean).join("\n") : names.join(" · ") + (more ? " " + more : "");
  // gleicher tag pro Tag: eine neuere Sammelnachricht ersetzt die ältere, statt sich zu stapeln
  await self.registration.showNotification(countTitle(n), {
    body, tag: "summary-" + (p.date || todayKey()), renotify: true, ...LOOK,
    data: { open: "", date: p.date, total: p.total },
  });
}

// ---------- Benachrichtigungen anzeigen: jeder offene Punkt einzeln, mit „✓ Erledigt“ ----------
async function showItems(p) {
  if (p.style === "one" && (p.items || []).length) return showSummary(p);
  const items = (p.items || []).slice(0, 8);
  for (const it of items) {
    const steps = it.kind === "steps", weight = it.kind === "weight" || steps;
    await self.registration.showNotification(short(it.t), {
      body: steps ? "Wie viele Schritte waren es heute?" : weight ? "Noch nicht eingetragen" : "Noch offen",
      tag: it.id, renotify: true, ...LOOK,
      data: { ...it, date: p.date, total: p.total },
      actions: weight ? [{ action: "open", title: "Eintragen" }] : [{ action: "done", title: "Erledigt" }],
    });
  }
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
self.addEventListener("notificationclick", e => {
  const d = e.notification.data || {};
  e.notification.close();
  if (e.action === "done") { e.waitUntil(markDone(d)); return; }
  const what = d.kind === "steps" ? "steps" : d.open || "";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const w of list) if ("focus" in w) { if (what) w.postMessage({ type: "open", what }); return w.focus(); }
    return self.clients.openWindow(what ? "./?open=" + what : "./");
  }));
});

// „✓ Erledigt“: direkt in Firebase speichern; klappt das nicht, beim nächsten Öffnen der App nachholen
async function markDone(d) {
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
    } else {
      const date = d.date || todayKey();
      const g = await fetch(`${base}/days/${date}`, { headers: H });
      let fields = {};
      if (g.ok) fields = (await g.json()).fields || {};
      else if (g.status !== 404) throw new Error("get " + g.status);
      const doneMap = fields.done?.mapValue?.fields || {};
      if (doneMap[d.key]?.booleanValue) return;
      const count = Object.values(doneMap).filter(v => v.booleanValue).length + 1;
      const total = +(fields.total?.integerValue || d.total || count);
      const mask = ["done.`" + d.key + "`", "count", "total", "complete", "date"].map(f => "updateMask.fieldPaths=" + encodeURIComponent(f)).join("&");
      const r = await fetch(`${base}/days/${date}?${mask}`, {
        method: "PATCH", headers: H,
        body: JSON.stringify({ fields: {
          done: { mapValue: { fields: { [d.key]: { booleanValue: true } } } },
          count: { integerValue: String(count) }, total: { integerValue: String(total) },
          complete: { booleanValue: count >= total }, date: { stringValue: date },
        } }) });
      if (!r.ok) throw new Error("patch " + r.status);
    }
  } catch (err) {
    const { c, st } = await readState();
    const pending = [...(st.pending || []), { kind: d.kind, key: d.key, todoId: d.todoId, date: d.date || todayKey() }];
    await c.put("state", new Response(JSON.stringify({ ...st, pending })));
  }
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  list.forEach(w => w.postMessage({ type: "refresh" }));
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
