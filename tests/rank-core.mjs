// Holt die echte Rang-Berechnung aus index.html, damit sie ohne Browser und ohne Datenbank geprüft werden kann.
import { readFileSync } from "node:fs";
const cut = (s, a, b) => { const i = s.indexOf(a); if (i < 0) throw new Error("nicht gefunden: " + a); return s.slice(i, s.indexOf(b, i) + b.length); };
export const PARTS = ["const RANKS = [@\n];", "const GAIN = @\n", "const rankOf = @\n", "const dayNr = @\n", "const rankFixed = @\n", "const rankBonus = @\n", "const rankSolid = @\n", "function rankFreeze(@\n}", "function dayGain(@\n}", "function rankState()@\n}",
  "function woComplete(@\n}", "const parseDur = @\n};", "const exMode = @\n", "const setFilled = @\n", "const hasContent = @\n", "const DEFAULT_WEEK = @\n", "const keyOf = @\n", "const fromKey = @\n", "const addDays = @\n", "const planForDate = @\n"];
export function rankApp({ today, days, workouts = [], user = {}, html = readFileSync(new URL("../index.html", import.meta.url), "utf8"), fresh = true }) {
  const code = PARTS.map(x => cut(html.replace(/\r\n/g, "\n"), ...x.split("@"))).join("\n");
  const S = { uid: "test", days, allWo: workouts, daysFull: true, userFresh: fresh, daysFresh: fresh, woFresh: fresh, planSwaps: user.planSwaps || {}, rankRest: user.rankRest || null, rankAdj: user.rankAdj || [] };
  const env = { today, types: user.plan?.types || [], week: user.plan?.week || {}, mode: user.planMode || "week", trainKey: (user.tasks || []).find(t => t.training)?.key || "training", writes: [] };
  const app = new Function("S", "env", `
    const pad = n => String(n).padStart(2, "0"), todayKey = () => env.today, trainKey = () => env.trainKey, planByName = n => env.types.find(p => p.name === n), pmMode = () => env.mode;
    const numv = x => { const v = parseFloat(String(x ?? "").replace(",", ".")); return isNaN(v) ? 0 : v; }, userRef = () => "user", setDoc = async (r, d) => { env.writes.push(JSON.parse(JSON.stringify(d))); };
    const planFor = wd => env.mode !== "week" ? { name: "Rest Day", type: "rest" } : planByName({ ...DEFAULT_WEEK, ...env.week }[wd]) || { name: "Frei", type: "rest" };
    const dayInfo = k => ({ total: S.days[k]?.total ?? 5, count: S.days[k]?.count ?? 0 });
    ${code}
    return { rankState, rankFreeze, RANKS };`)(S, env);
  return { ...app, S, env };
}
