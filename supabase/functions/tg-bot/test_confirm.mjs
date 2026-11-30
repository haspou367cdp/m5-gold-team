// Unit tests for confirm.js (the ZRV Confirm port) — node >= 20, no network.
// usage: node test_confirm.mjs
import { emaSeries, smaSeries, rmaSeries, rsiSeries, chopSeries, waveTrend, dmiSeries,
  reactScore, momScore, regimeScore, finalScore, bandOf, evaluateConfirm, qualifies, watchKey } from "./confirm.js";
let fails = 0;
const check = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); if (!c) fails++; };
const near = (a, b, e = 0.5) => Math.abs(a - b) <= e;
// bars: [t, o, h, l, c], 5-min spacing, oldest first.
const T0 = Date.parse("2026-11-30T00:00:00Z");
const mk = (n, f) => Array.from({ length: n }, (_, i) => { const [o, h, l, c] = f(i); return [T0 + i * 300000, o, h, l, c]; });

// --- RSI: analytic cases
check("RSI all-up closes -> 100", near(rsiSeries(mk(40, (i) => [100 + i, 101 + i, 99 + i, 100 + i])).at(-1), 100, 0.01));
check("RSI all-down closes -> 0", near(rsiSeries(mk(40, (i) => [100 - i, 101 - i, 99 - i, 100 - i])).at(-1), 0, 0.01));
check("RSI flat closes -> 50", near(rsiSeries(mk(40, () => [100, 101, 99, 100])).at(-1), 50, 0.01));
// --- CHOP: analytic cases (14-bar window)
check("CHOP identical bars (TR=range) -> 100", near(chopSeries(mk(40, () => [100, 101, 100, 100.5])).at(-1), 100, 0.01));
check("CHOP steady march (+10/bar, range 1) -> ~0", chopSeries(mk(40, (i) => [100 + 10 * i, 101 + 10 * i, 100 + 10 * i, 100.5 + 10 * i])).at(-1) < 5);
// --- WaveTrend: flat bars -> 0
{ const { wt1, wt2 } = waveTrend(mk(60, () => [100, 101, 99, 100]));
  check("WaveTrend flat bars -> wt1/wt2 ~ 0", Math.abs(wt1.at(-1)) < 0.01 && Math.abs(wt2.at(-1)) < 0.01); }
// --- ADX/DMI: analytic cases
{ const d = dmiSeries(mk(80, (i) => [100 + i, 101 + i, 100 + i, 100.5 + i]));
  check("ADX strong uptrend -> DI+ ~66.7 (TR 1.5 vs +DM 1), DI- ~0, ADX > 25", near(d.diP.at(-1), 66.7, 1) && d.diM.at(-1) < 10 && d.adx.at(-1) > 25);
  const s = dmiSeries(mk(80, (i) => [100 + (i % 2 ? 0.5 : -0.5), 101, 99, 100 + (i % 2 ? 0.5 : -0.5)]));
  check("ADX sideways -> ADX < 25", s.adx.at(-1) < 25); }
// --- EMA/RMA seeding matches pandas/Pine conventions
check("EMA series seeds on the first value", emaSeries([10, 20, 30], 2)[0] === 10 && near(emaSeries([10, 20, 30], 2)[2], 25.56, 0.01));
check("RMA seeds on the SMA of the first n", near(rmaSeries([1, 2, 3, 4], 2)[1], 1.5, 0.01) && near(rmaSeries([1, 2, 3, 4], 2)[3], 3.125, 0.01));
// --- f_react: perfect bullish bounce on the last two bars -> 98.5
check("reactScore perfect bullish bounce -> 98.5",
  near(reactScore(1, [0, 100, 110, 90, 109], [0, 99, 109, 89, 108]), 98.5, 0.01));
// --- f_mom: exhaustion + cross + divergence -> 100; RSI guard zeroes exhaustion -> 60
check("momScore buy, oversold + cross + div -> 100", momScore(1, -60, 50, true, true) === 100);
check("momScore buy, RSI guard blocks exhaustion -> 60", momScore(1, -60, 75, true, true) === 60);
check("momScore sell, overbought + no cross/div -> 40", momScore(-1, 60, 50, false, false) === 40);
// --- f_regime
check("regimeScore chop 40 -> 100, no veto", (() => { const r = regimeScore(40); return r.score === 100 && r.veto === false; })());
check("regimeScore chop 55 -> 50, no veto", (() => { const r = regimeScore(55); return r.score === 50 && r.veto === false; })());
check("regimeScore chop 70 -> 0, veto", (() => { const r = regimeScore(70); return r.score === 0 && r.veto === true; })());
// --- f_final locks
check("finalScore veto caps at 35", finalScore(90, 90, 0, true, false, false) === 35);
check("finalScore counter-trend lock caps at 64", finalScore(60, 100, 100, false, true, true) === 64);
check("finalScore no locks: 0.4/0.35/0.25 weights", near(finalScore(100, 100, 100, false, false, false), 100, 0.01) && near(finalScore(50, 50, 50, false, false, false), 50, 0.01));
check("bandOf thresholds 65/45", bandOf(65) === "GREEN" && bandOf(64.9) === "AMBER" && bandOf(45) === "AMBER" && bandOf(44.9) === "RED");
// --- evaluateConfirm: too few bars -> null (fail closed)
check("evaluateConfirm too few bars -> null", evaluateConfirm(mk(30, () => [100, 101, 99, 100]), mk(30, () => [100, 101, 99, 100]), 1) === null);
// --- evaluateConfirm: choppy sideways -> veto / RED
{ const choppy = mk(120, (i) => { const c = 100 + (i % 2 ? 1 : -1); return [c, c + 1, c - 1, c]; });
  const m15 = mk(120, (i) => { const c = 100 + (i % 2 ? 1 : -1); return [c, c + 1, c - 1, c]; });
  const e = evaluateConfirm(choppy, m15, 1);
  console.log("  choppy confirm:", JSON.stringify(e));
  check("evaluateConfirm choppy -> veto and RED", e && e.veto === true && e.band === "RED" && e.chop > 61.8); }
// --- evaluateConfirm: decline then a SHORT bounce (2 bars) -> BUY confirm AMBER or better.
// The bounce must be short: after a long decline WT is deeply oversold and RSI is low,
// so the confirm fires at the turn, not 20 bars later when WT/RSI have already turned.
{ const bars = mk(120, (i) => {
    if (i < 118) { const c = 120 - 0.8 * i; return [c + 0.4, c + 0.5, c - 0.5, c]; }   // steady decline
    if (i === 118) return [25.8, 26.4, 24.2, 26.0];   // bounce bar 1: long lower wick, close near high
    return [26.0, 27.8, 25.4, 27.4];                  // bounce bar 2: close near high
  });
  const m15 = mk(120, (i) => { const c = i < 118 ? 120 - 2.4 * i : 26 + (i - 118) * 3; return [c, c + 0.5, c - 0.5, c]; });
  const e = evaluateConfirm(bars, m15, 1);
  console.log("  bounce BUY confirm:", JSON.stringify(e));
  check("evaluateConfirm decline+bounce BUY -> AMBER or GREEN, gauge BUY", e && (e.band === "GREEN" || e.band === "AMBER") && e.gaugeDir === 1);
  const eSell = evaluateConfirm(bars, m15, -1);
  console.log("  bounce SELL confirm:", JSON.stringify(eSell));
  check("evaluateConfirm same bars SELL -> gauge mismatch (gauge is BUY)", eSell && eSell.gaugeDir === 1 && eSell.dir === -1); }
// --- qualifies(): the decision table
const cand = (score, dir = 1) => ({ score, dir });
const conf = (band, gaugeDir = 1, veto = false, chop = 40) => ({ band, gaugeDir, veto, chop });
check("qualifies: no candidate -> no_setup", qualifies(null, conf("GREEN")).reason === "no_setup");
check("qualifies: no confirm -> confirm_unavailable", qualifies(cand(80), null).reason === "confirm_unavailable");
check("qualifies: gauge direction mismatch -> no alert", qualifies(cand(80, -1), conf("GREEN", 1)).reason === "direction_mismatch");
check("qualifies: veto -> no alert", qualifies(cand(90), conf("RED", 1, true, 70)).reason === "veto");
check("qualifies: RED -> no alert", qualifies(cand(90), conf("RED")).reason === "red");
check("qualifies: AMBER + credibility 69 -> no alert", qualifies(cand(69), conf("AMBER")).reason === "amber_low_credibility");
check("qualifies: AMBER + credibility 70 -> alert, TP1 only", (() => { const q = qualifies(cand(70), conf("AMBER")); return q.alert && q.tp === "TP1 only"; })());
check("qualifies: GREEN + credibility 80 -> alert, TP1+TP2", (() => { const q = qualifies(cand(80), conf("GREEN")); return q.alert && q.tp === "TP1+TP2"; })());
check("qualifies: GREEN + credibility 69 -> alert (first live GREEN would pass the floor)", (() => { const q = qualifies(cand(69), conf("GREEN")); return q.alert && q.tp === "TP1+TP2"; })());
check("qualifies: GREEN + credibility 40 -> alert, boundary of the floor", (() => { const q = qualifies(cand(40), conf("GREEN")); return q.alert && q.tp === "TP1+TP2"; })());
check("qualifies: GREEN + credibility 39 -> no alert", qualifies(cand(39), conf("GREEN")).reason === "green_low_credibility");
check("qualifies: GREEN + credibility 30 -> no alert (floor 40)", qualifies(cand(30), conf("GREEN")).reason === "green_low_credibility");
check("qualifies: GREEN + credibility 0 -> no alert", qualifies(cand(0), conf("GREEN")).reason === "green_low_credibility");
// --- watchKey: stable and distinct
check("watchKey stable, distinct per setup", watchKey("2026-11-30", "BUY", 3660, 3662, 3655) === watchKey("2026-11-30", "BUY", 3660, 3662, 3655) &&
  watchKey("2026-11-30", "BUY", 3660, 3662, 3655) !== watchKey("2026-11-30", "SELL", 3660, 3662, 3655));

console.log(`\n${fails} failed`); process.exit(fails ? 1 : 0);
