// Vor jedem Update laufen lassen:  node --test tests/rank.test.mjs
// Erfundene Beispielkonten müssen immer denselben Rang behalten, damit eine Änderung nie unbemerkt Ränge verschiebt.
import test from "node:test"; import assert from "node:assert/strict"; import { rankApp } from "./rank-core.mjs";
const key = d => d.toISOString().slice(0, 10), R = { name: "Rest Day", type: "rest" }, G = { name: "Kraft", type: "gym" };
const week = train => Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, train.includes(d) ? "Kraft" : "Rest Day"]));
const mk = (from, to, f) => { const o = {}; for (let d = new Date(from + "T12:00Z"), i = 0; key(d) <= to; d.setUTCDate(d.getUTCDate() + 1), i++) { const v = f(i, d.getUTCDay()); if (v) o[key(d)] = { date: key(d), total: 5, done: {}, ...v }; } return o; };
const A = { days: mk("2026-10-20", "2026-12-28", i => ({ count: 1 + i % 2 })), user: { plan: { types: [G, R], week: week([]) } } };
const B = { days: mk("2026-10-20", "2026-12-28", (i, wd) => ({ count: 4, done: [1, 3, 5].includes(wd) ? { training: true } : {} })), user: { plan: { types: [G, R], week: week([1, 3, 5]) } } };
const C = { days: mk("2026-11-01", "2026-12-01", () => ({ count: 5 })), user: { plan: { types: [G, R], week: week([1, 2, 3, 4, 5, 6]) } } };
const at = (acc, today = "2026-12-29", extra = {}) => rankApp({ today, days: acc.days, user: { ...acc.user, ...extra } });
const r = x => Math.round(x.rankState().rp * 10) / 10;

test("Beispielkonten behalten ihren Rang", () => {
  assert.deepEqual([A, B, C].map(x => { const s = at(x).rankState(); return [Math.round(s.rp * 10) / 10, s.tier]; }), [[171, 2], [482, 3], [49, 0]]);
});
test("Festschreiben ändert den Rang am Tag der Umstellung nicht", () => {
  for (const x of [A, B, C]) { const a = at(x), vor = r(a); a.rankFreeze(); assert.equal(r(a), vor); assert.equal(a.env.writes.length, 1); }
});
test("neuer Wochenplan wirkt nicht mehr rückwirkend", () => {
  const a = at(A), vor = a.rankState(); a.rankFreeze(); a.env.week = week([0, 1, 2, 3, 4, 5, 6]); const nach = a.rankState();
  assert.equal(nach.tier, vor.tier); assert.equal(Math.round((vor.rp - nach.rp) * 10) / 10, 5);   // nur der Ruhetag-Bonus von HEUTE fällt weg
  assert.equal(at(A, "2026-12-29", { plan: { types: [G, R], week: week([0, 1, 2, 3, 4, 5, 6]) } }).rankState().tier < vor.tier, true);   // Gegenprobe ohne Festschreiben: der alte Fehler
});
test("es wird nur angehängt, nichts Festgeschriebenes geändert", () => {
  const a = at(A, "2026-12-20"); a.rankFreeze(); const v1 = a.S.rankRest.v; a.rankFreeze(); assert.equal(a.env.writes.length, 1);
  a.env.today = "2026-12-29"; a.env.week = week([0, 1, 2, 3, 4, 5, 6]); a.rankFreeze(); assert.equal(a.S.rankRest.v.startsWith(v1), true); assert.equal(a.S.rankRest.v.length, v1.length + 9); assert.equal(a.S.rankRest.v.slice(v1.length), "000000000");
});
test("unvollständig geladen (offline): nichts festschreiben oder speichern", () => { const a = rankApp({ today: "2026-12-29", days: {}, user: A.user, fresh: false }); a.rankFreeze(); assert.equal(a.env.writes.length, 0); assert.equal(a.S.rankRest, null); });
test("Gutschrift zählt genau einmal", () => { const vor = r(at(C)), nach = at(C, "2026-12-29", { rankAdj: [{ d: "2026-12-29", rp: 100 }, { d: "2026-12-29", rp: "x" }] }); assert.equal(Math.round((r(nach) - vor) * 10) / 10, 100); });
test("gelöschte Trainings-Aufgabe oder Trainingsart nimmt alten Tagen nichts weg", () => { const a = at(B); a.rankFreeze(); const vor = r(a); a.env.trainKey = "anders"; a.env.types = [R]; assert.ok(r(a) >= vor); });
test("Wochenziele/Reihenfolge: Ruhetage hängen nicht vom heutigen Wochentag ab", () => { const a = at(A, "2026-12-29", { planMode: "cycle" }); a.rankFreeze(); assert.match(a.S.rankRest.v, /^r+$/); });
test("Zeitumstellung verschiebt keine Tage", () => { const d = mk("2026-10-20", "2027-04-05", (i, wd) => ({ count: 1 })), a = rankApp({ today: "2027-04-06", days: d, user: B.user }); a.rankFreeze(); assert.equal(a.S.rankRest.v.length, 168); assert.equal(a.S.rankRest.v.slice(0, 7), "r0r0rr0"); assert.equal(a.S.rankRest.v.slice(-2), "r0"); });
