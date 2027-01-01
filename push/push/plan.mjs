// Reine Rechnung für die Erinnerungen, ohne Datenbank. Wird vom Versand-Skript und vom Test benutzt.
export const WINDOW = 30;   // Erinnerungen höchstens so viele Minuten nach der Uhrzeit nachholen (19:30 → spätestens 20:00)
const DAY_START = 180;       // der Tag der App beginnt um 3 Uhr: 0:00 bis 2:59 zählt noch zum Vortag (wie appNow() in der App)
// Aktuelles Datum, Uhrzeit und Wochentag in der Zeitzone des Nutzers (Sommer-/Winterzeit macht Intl selbst).
// min = Minuten seit Mitternacht des App-Tages: 23:55 → 1435, 0:05 danach → 1445. So geht um Mitternacht keine Erinnerung verloren.
export function localNow(tz, at = new Date()) {
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(at).map(p => [p.type, p.value]));
  } catch { return localNow("Europe/Berlin", at); }   // unbekannte Zeitzone → deutsche Zeit
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.weekday];
  const min = +parts.hour * 60 + +parts.minute, sec = +parts.second;
  if (min >= DAY_START) return { date: `${parts.year}-${parts.month}-${parts.day}`, min, sec, wd };
  return { date: new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day - 1)).toISOString().slice(0, 10), min: min + 1440, sec, wd: (wd + 6) % 7 };
}
const toMin = t => { const m = +String(t).slice(0, 2) * 60 + +String(t).slice(3, 5); return m < DAY_START ? m + 1440 : m; };
const okTime = t => /^\d\d:\d\d$/.test(String(t || ""));

// Alle Uhrzeiten, zu denen bei diesem Nutzer etwas fällig werden kann
function allTimes(cfg) {
  return [...(cfg.general || []), ...(cfg.tasks || []).flatMap(t => Array.isArray(t.reminds) && t.reminds.length ? t.reminds : t.remind ? [t.remind] : []),
    ...(cfg.todoRem || []).map(t => t.remind), ...(cfg.goals || []).map(g => g.at)].filter(okTime);
}
// In wie vielen Sekunden wird in den nächsten `ahead` Sekunden etwas fällig? (Der Lauf wartet dann genau bis dahin.)
export function upcoming(cfg, now, ahead) {
  const secs = allTimes(cfg).map(t => ((((toMin(t) - now.min) * 60 - now.sec) % 86400) + 86400) % 86400);
  return [...new Set(secs)].filter(s => s > 0 && s <= ahead).sort((a, b) => a - b);
}
// Kann jetzt etwas (nach)zuholen sein? Sonst spart sich der Lauf alle weiteren Datenbank-Abfragen.
export function maybeDue(cfg, now) {
  if (!cfg.todoRem) return true;   // Stand einer alten App-Version: To-Do-Uhrzeiten stehen nicht im Plan, also nachsehen
  return allTimes(cfg).some(t => toMin(t) <= now.min && now.min - toMin(t) <= WINDOW);
}

// ---------- Inhalt der Push-Nachricht ----------
// Firebase erlaubt höchstens 4096 Byte. Die Sammelnachricht braucht nur die Namen, so passen alle offenen Aufgaben hinein (n = echte Anzahl).
// Die ersten 12 Punkte bekommen ihre Kennung mit, damit man sie direkt in der Nachricht abhaken kann. Einzelne Nachrichten: höchstens 8.
// dn = heute schon erledigte Aufgaben (für den Fortschritts-Ring)
export const MAX_BYTES = 2600;
const cut = (t, n) => { const a = [...String(t || "").replace(/\s+/g, " ").trim()]; return a.length > n ? a.slice(0, n - 1).join("").trimEnd() + "…" : a.join(""); };
export function packPayload({ date, total, items, style }, sentAt = Date.now()) {
  const dn = style === "one" ? Math.max(0, total - items.filter(it => it.kind !== "todo" && it.kind !== "goal").length) : undefined;
  let list = style === "one" ? items.slice(0, 40).map(({ id, ...it }, i) => i < 12 ? { ...it, t: cut(it.t, 40) } : { t: cut(it.t, 40) }) : items.slice(0, 8).map(it => ({ ...it, t: cut(it.t, 60) }));
  for (;;) {
    const p = JSON.stringify({ date, total, dn, n: items.length, items: list, style, s: sentAt });
    if (new TextEncoder().encode(p).length <= MAX_BYTES || list.length <= 1) return p;
    list = list.slice(0, -1);
  }
}

// ---------- Fehler beim Senden einordnen ----------
// "gone": das Gerät gibt es nicht mehr (Token austragen) · "retry": vorübergehend (nochmal versuchen) · "other": Fehler auf unserer Seite, Token BEHALTEN
export function errorKind(e) {
  const c = String(e?.code || ""), m = String(e?.message || "");
  if (c === "messaging/registration-token-not-registered" || c === "messaging/invalid-registration-token") return "gone";
  // "invalid-argument" meldet Firebase auch bei zu großen Nachrichten – nur austragen, wenn es wirklich um das Token geht
  if (c === "messaging/invalid-argument" && /registration token/i.test(m)) return "gone";
  if (/^messaging\/(server-unavailable|internal-error|message-rate-exceeded|unknown-error)$/.test(c) || /^app\/network/.test(c) || /ECONN|ETIMEDOUT|EAI_AGAIN|socket/i.test(m)) return "retry";
  return "other";
}

// Welche Erinnerungen sind jetzt fällig? Reine Rechnung ohne Datenbank (wird auch im Test benutzt).
// Gibt die Nachrichten zurück und die IDs, die als „erledigt“ gelten (auch verpasste, damit nichts verspätet nachkommt).
// goalLog: Ziele des Nutzers (Kennung → { log, done, off }), damit heute schon Geübtes nicht erinnert wird
export function planReminders({ cfg, now, done, dueTodos, fired, goalLog = {} }) {
  // getauschte Trainingstage: die App schickt das tatsächliche Training der nächsten Tage mit (dayPlans), sonst gilt der Wochenplan
  const dp = cfg.dayPlans?.[now.date];
  const rest = dp ? !!dp.rest : (cfg.restDays || []).includes(now.wd);
  const trainName = dp ? dp.n : cfg.weekNames?.[now.wd];
  const tasks = (cfg.tasks || [])
    .filter(t => !t.days || t.days.includes(now.wd))
    .filter(t => !t.training || !rest)
    .map(t => t.training ? { ...t, t: `Training: ${trainName || ""}`.trim() } : t);
  const openTasks = tasks.filter(t => !done[t.key])
    .map(t => ({ id: "task-" + t.key, key: t.key, t: t.t, kind: t.kind === "weight" ? "weight" : t.kind === "steps" ? "steps" : "task", ...(t.slot ? { slot: t.slot } : {}), ...(t.goal ? { goal: t.goal } : {}) }));
  const openTodos = dueTodos.map(t => ({ id: "todo-" + t.id, todoId: t.id, t: t.text, kind: "todo" }));
  const recent = t => toMin(t) <= now.min && now.min - toMin(t) <= WINDOW;

  const claim = [];                 // neu als verbraucht markieren
  const isFired = id => fired.includes(id) || claim.includes(id);
  const summary = [], single = [], seen = new Set(), summaryIds = [], singleIds = [];
  const add = (arr, into) => arr.forEach(it => { if (!seen.has(it.id)) { seen.add(it.id); into.push(it); } });

  // Allgemeine Uhrzeiten (Standard 19:30): eine Sammelnachricht mit allem, was noch offen ist
  const general = (cfg.general || []).filter(okTime).sort();
  const gen = general.filter(recent).filter(t => !isFired("g" + t)).pop();
  general.filter(t => toMin(t) <= now.min).forEach(t => isFired("g" + t) || claim.push("g" + t));
  if (gen) { add([...openTasks, ...openTodos], summary); summaryIds.push("g" + gen); }

  // Eigene Uhrzeiten pro Aufgabe
  for (const t of tasks) {
    const times = Array.isArray(t.reminds) && t.reminds.length ? t.reminds : t.remind ? [t.remind] : [];
    for (const time of times.filter(okTime)) {
      const id = "t" + t.key + time;
      if (isFired(id) || toMin(time) > now.min) continue;
      if (!done[t.key] && recent(time)) { add(openTasks.filter(o => o.key === t.key), single); singleIds.push(id); }
      claim.push(id);
    }
  }
  // To-Dos mit eigener Uhrzeit
  for (const t of dueTodos) {
    if (!okTime(t.remind)) continue;
    const id = "d" + t.id + t.remind;
    if (isFired(id) || toMin(t.remind) > now.min) continue;
    if (recent(t.remind)) { add(openTodos.filter(o => o.todoId === t.id), single); singleIds.push(id); }
    claim.push(id);
  }
  // Ziele (Handstand lernen …) an ihren Übungstagen zur eigenen Uhrzeit, solange heute noch nicht geübt wurde
  for (const g of cfg.goals || []) {
    const id = "z" + g.id + g.at, s = goalLog[g.id] || {};
    if (!okTime(g.at) || !(g.days || []).includes(now.wd) || isFired(id) || toMin(g.at) > now.min) continue;
    if (!s.log?.[now.date] && !s.done && !s.off && recent(g.at)) { add([{ id: "goal-" + g.id, goalId: g.id, t: g.t, s: g.s || "", kind: "goal" }], single); singleIds.push(id); }
    claim.push(id);
  }
  // summaryIds/singleIds: welche IDs hinter den Nachrichten stecken – klappt das Senden nicht, werden sie wieder freigegeben
  return { summary, single, claim, summaryIds, singleIds, total: tasks.length };
}
