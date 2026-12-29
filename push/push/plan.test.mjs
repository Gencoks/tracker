// Test der Erinnerungs-Rechnung (ohne Firebase): node --test push/push/plan.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { localNow, planReminders, upcoming, maybeDue, packPayload, errorKind, MAX_BYTES } from "./plan.mjs";

const cfg = {
  tz: "Europe/Berlin", general: ["19:30"], restDays: [6], weekNames: { 1: "Push" },
  tasks: [
    { key: "wasser", t: "Wasser trinken" },
    { key: "lesen", t: "Lesen", reminds: ["12:00"] },
    { key: "training", t: "Training", training: true },
  ],
};
const at = (date, hm) => ({ ...localNow("Europe/Berlin", new Date(`${date}T12:00:00Z`)), min: +hm.slice(0, 2) * 60 + +hm.slice(3) });

test("Winterzeit: 18:30 UTC ist 19:30 in Berlin", () => {
  const n = localNow("Europe/Berlin", new Date("2026-12-22T18:30:00Z"));
  assert.equal(n.min, 19 * 60 + 30); assert.equal(n.date, "2026-12-22");
});
test("Sommerzeit: 17:30 UTC ist 19:30 in Berlin", () => {
  const n = localNow("Europe/Berlin", new Date("2026-07-15T17:30:00Z"));
  assert.equal(n.min, 19 * 60 + 30);
});
test("Unbekannte Zeitzone fällt auf Berlin zurück", () => {
  assert.equal(localNow("Mars/Olympus", new Date("2026-12-22T18:30:00Z")).min, 19 * 60 + 30);
});
test("19:30 mit offenen Aufgaben: eine Sammelnachricht", () => {
  const p = planReminders({ cfg, now: at("2026-12-21", "19:31"), done: { wasser: true }, dueTodos: [{ id: "x", text: "Einkaufen" }], fired: [] });
  assert.deepEqual(p.summary.map(i => i.id), ["task-lesen", "task-training", "todo-x"]);
  assert.equal(p.summary[1].t, "Training: Push");
  assert.ok(p.claim.includes("g19:30"));
});
test("Alles erledigt: keine Nachricht, aber 19:30 gilt als verbraucht", () => {
  const p = planReminders({ cfg, now: at("2026-12-21", "19:35"), done: { wasser: true, lesen: true, training: true }, dueTodos: [], fired: [] });
  assert.equal(p.summary.length, 0); assert.equal(p.single.length, 0);
  assert.ok(p.claim.includes("g19:30"));
});
test("Zweiter Lauf am selben Abend schickt nichts doppelt", () => {
  const first = planReminders({ cfg, now: at("2026-12-21", "19:30"), done: {}, dueTodos: [], fired: [] });
  const second = planReminders({ cfg, now: at("2026-12-21", "19:40"), done: {}, dueTodos: [], fired: first.claim });
  assert.ok(first.summary.length > 0); assert.equal(second.summary.length, 0); assert.equal(second.claim.length, 0);
});
test("Nach 20:00 kommt die 19:30-Nachricht nicht mehr verspätet", () => {
  const p = planReminders({ cfg, now: at("2026-12-21", "20:01"), done: {}, dueTodos: [], fired: [] });
  assert.equal(p.summary.length, 0); assert.ok(p.claim.includes("g19:30"));
});
test("Vor 19:30 passiert nichts", () => {
  const p = planReminders({ cfg, now: at("2026-12-21", "19:25"), done: {}, dueTodos: [], fired: [] });
  assert.equal(p.summary.length, 0); assert.ok(!p.claim.includes("g19:30"));
});
test("Neuer Tag: gestern verbrauchte IDs zählen nicht (das Skript leert fired bei neuem Datum)", () => {
  const p = planReminders({ cfg, now: at("2026-12-22", "19:30"), done: {}, dueTodos: [], fired: [] });
  assert.ok(p.summary.length > 0);
});
test("Ruhetag: Training fehlt in der Liste", () => {
  const sat = at("2026-12-26", "19:30");   // Samstag
  assert.equal(sat.wd, 6);
  const p = planReminders({ cfg, now: sat, done: {}, dueTodos: [], fired: [] });
  assert.ok(!p.summary.some(i => i.key === "training"));
});
test("Getauschter Tag: Training aus dayPlans statt Wochenplan", () => {
  const now = at("2026-12-21", "19:30");   // Montag, laut Wochenplan „Push“
  const p = planReminders({ cfg: { ...cfg, dayPlans: { "2026-12-21": { n: "Pull", rest: false } } }, now, done: {}, dueTodos: [], fired: [] });
  assert.equal(p.summary.find(i => i.key === "training").t, "Training: Pull");
});
test("Ruhetag auf einen Trainingstag getauscht: Training erscheint, getauschter Ruhetag ohne Training", () => {
  const sat = at("2026-12-26", "19:30");   // Samstag ist eigentlich Ruhetag
  const a = planReminders({ cfg: { ...cfg, dayPlans: { "2026-12-26": { n: "Push", rest: false } } }, now: sat, done: {}, dueTodos: [], fired: [] });
  assert.ok(a.summary.some(i => i.key === "training"));
  const mon = at("2026-12-21", "19:30");
  const b = planReminders({ cfg: { ...cfg, dayPlans: { "2026-12-21": { n: "Rest Day", rest: true } } }, now: mon, done: {}, dueTodos: [], fired: [] });
  assert.ok(!b.summary.some(i => i.key === "training"));
});
test("Eigene Uhrzeit pro Aufgabe kommt einzeln und nur einmal", () => {
  const a = planReminders({ cfg, now: at("2026-12-21", "12:05"), done: {}, dueTodos: [], fired: [] });
  assert.deepEqual(a.single.map(i => i.id), ["task-lesen"]);
  const b = planReminders({ cfg, now: at("2026-12-21", "12:10"), done: {}, dueTodos: [], fired: a.claim });
  assert.equal(b.single.length, 0);
});
test("Kaputte Uhrzeiten werden ignoriert statt abzustürzen", () => {
  const p = planReminders({ cfg: { ...cfg, general: ["", null, "7:5", "19:30"] }, now: at("2026-12-21", "19:30"), done: {}, dueTodos: [{ id: "y", text: "A", remind: "xx" }], fired: [] });
  assert.ok(p.summary.length > 0);
});
test("Voraus schauen: um 19:26:10 ist 19:30 in 230 Sekunden fällig", () => {
  const now = localNow("Europe/Berlin", new Date("2026-12-22T18:26:10Z"));
  assert.deepEqual(upcoming({ ...cfg, todoRem: [{ id: "x", remind: "19:28" }] }, now, 360), [110, 230]);
  assert.deepEqual(upcoming(cfg, now, 60), []);
});
test("Kurz nach Mitternacht zählt noch der alte Tag (wie in der App bis 3 Uhr)", () => {
  const n = localNow("Europe/Berlin", new Date("2026-12-31T23:01:00Z"));   // 1. Januar, 0:01 Uhr
  assert.equal(n.date, "2026-12-31"); assert.equal(n.min, 1441); assert.equal(n.wd, 4);
  const p = planReminders({ cfg: { ...cfg, general: ["23:58"] }, now: n, done: {}, dueTodos: [], fired: [] });
  assert.ok(p.summary.length > 0); assert.deepEqual(p.summaryIds, ["g23:58"]);
});
test("maybeDue: nur im Zeitfenster nachsehen, alte App-Stände immer", () => {
  const c = { ...cfg, todoRem: [] };
  assert.equal(maybeDue(c, at("2026-12-21", "15:00")), false); assert.equal(maybeDue(c, at("2026-12-21", "19:45")), true); assert.equal(maybeDue(cfg, at("2026-12-21", "15:00")), true);
});
test("Nachricht bleibt unter der Firebase-Grenze, die echte Anzahl steht in n", () => {
  const items = [...Array(60)].map((_, i) => ({ id: "todo-" + i, todoId: "" + i, t: "Ä".repeat(300), kind: "todo" }));
  const s = packPayload({ date: "2026-12-21", total: 60, items, style: "one" }, 1);
  assert.ok(new TextEncoder().encode(s).length <= MAX_BYTES); assert.equal(JSON.parse(s).n, 60);
});
test("Sammelnachricht enthält alle offenen Aufgaben, einzelne Nachrichten behalten ihre Kennung", () => {
  const items = Array.from({ length: 25 }, (_, i) => ({ id: "task-a" + i, key: "a" + i, t: `Tägliche Aufgabe mit Namen ${i}`, kind: "task" }));
  const one = JSON.parse(packPayload({ date: "2026-12-29", total: 25, items, style: "one" }, 1)); assert.equal(one.items.length, 25); assert.equal(one.items[24].t, items[24].t);
  const each = JSON.parse(packPayload({ date: "2026-12-29", total: 25, items, style: "each" }, 1)); assert.equal(each.items.length, 8); assert.equal(each.items[0].key, "a0");
});
test("Fehler einordnen: nur wirklich tote Geräte austragen", () => {
  assert.equal(errorKind({ code: "messaging/registration-token-not-registered" }), "gone");
  assert.equal(errorKind({ code: "messaging/invalid-argument", message: "The registration token is not a valid FCM registration token" }), "gone");
  assert.equal(errorKind({ code: "messaging/invalid-argument", message: "Message too big" }), "other");
  assert.equal(errorKind({ code: "messaging/server-unavailable" }), "retry");
});
