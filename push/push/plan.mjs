// Reine Rechnung für die Erinnerungen, ohne Datenbank. Wird vom Versand-Skript und vom Test benutzt.
export const WINDOW = 30;   // Erinnerungen höchstens so viele Minuten nach der Uhrzeit nachholen (19:30 → spätestens 20:00)
// Aktuelles Datum, Uhrzeit und Wochentag in der Zeitzone des Nutzers (Sommer-/Winterzeit macht Intl selbst)
export function localNow(tz, at = new Date()) {
  let parts;
  try {
    parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(at).map(p => [p.type, p.value]));
  } catch { return localNow("Europe/Berlin", at); }   // unbekannte Zeitzone → deutsche Zeit
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.weekday];
  return { date: `${parts.year}-${parts.month}-${parts.day}`, min: +parts.hour * 60 + +parts.minute, wd };
}
const toMin = t => +String(t).slice(0, 2) * 60 + +String(t).slice(3, 5);
const okTime = t => /^\d\d:\d\d$/.test(String(t || ""));

// Welche Erinnerungen sind jetzt fällig? Reine Rechnung ohne Datenbank (wird auch im Test benutzt).
// Gibt die Nachrichten zurück und die IDs, die als „erledigt“ gelten (auch verpasste, damit nichts verspätet nachkommt).
export function planReminders({ cfg, now, done, dueTodos, fired }) {
  // getauschte Trainingstage: die App schickt das tatsächliche Training der nächsten Tage mit (dayPlans), sonst gilt der Wochenplan
  const dp = cfg.dayPlans?.[now.date];
  const rest = dp ? !!dp.rest : (cfg.restDays || []).includes(now.wd);
  const trainName = dp ? dp.n : cfg.weekNames?.[now.wd];
  const tasks = (cfg.tasks || [])
    .filter(t => !t.days || t.days.includes(now.wd))
    .filter(t => !t.training || !rest)
    .map(t => t.training ? { ...t, t: `Training: ${trainName || ""}`.trim() } : t);
  const openTasks = tasks.filter(t => !done[t.key])
    .map(t => ({ id: "task-" + t.key, key: t.key, t: t.t, kind: t.kind === "weight" ? "weight" : t.kind === "steps" ? "steps" : "task" }));
  const openTodos = dueTodos.map(t => ({ id: "todo-" + t.id, todoId: t.id, t: t.text, kind: "todo" }));
  const recent = t => toMin(t) <= now.min && now.min - toMin(t) <= WINDOW;

  const claim = [];                 // neu als verbraucht markieren
  const isFired = id => fired.includes(id) || claim.includes(id);
  const summary = [], single = [], seen = new Set();
  const add = (arr, into) => arr.forEach(it => { if (!seen.has(it.id)) { seen.add(it.id); into.push(it); } });

  // Allgemeine Uhrzeiten (Standard 19:30): eine Sammelnachricht mit allem, was noch offen ist
  const general = (cfg.general || []).filter(okTime).sort();
  const gen = general.filter(recent).filter(t => !isFired("g" + t)).pop();
  general.filter(t => toMin(t) <= now.min).forEach(t => isFired("g" + t) || claim.push("g" + t));
  if (gen) add([...openTasks, ...openTodos], summary);

  // Eigene Uhrzeiten pro Aufgabe
  for (const t of tasks) {
    const times = Array.isArray(t.reminds) && t.reminds.length ? t.reminds : t.remind ? [t.remind] : [];
    for (const time of times.filter(okTime)) {
      const id = "t" + t.key + time;
      if (isFired(id) || toMin(time) > now.min) continue;
      if (!done[t.key] && recent(time)) add(openTasks.filter(o => o.key === t.key), single);
      claim.push(id);
    }
  }
  // To-Dos mit eigener Uhrzeit
  for (const t of dueTodos) {
    if (!okTime(t.remind)) continue;
    const id = "d" + t.id + t.remind;
    if (isFired(id) || toMin(t.remind) > now.min) continue;
    if (recent(t.remind)) add(openTodos.filter(o => o.todoId === t.id), single);
    claim.push(id);
  }
  return { summary, single, claim, total: tasks.length };
}
