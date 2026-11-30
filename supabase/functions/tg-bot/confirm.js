// ZRV Confirm port (2026-11-30, setup watch) — a JavaScript port of zrv_confirm.pine v1.0
// (ZARVA Map v2.1, merged into Map v2.3). The Pine indicator runs on the OANDA:XAUUSD
// 5-minute chart; this port runs on the Edge's Dukascopy M5/M15 bid bars (same instrument,
// D-01 data-source divergence applies: OANDA vs Dukascopy). All decisions use CLOSED bars
// only ([1] = last closed bar), exactly like the Pine "confirmed" series — never the
// forming bar. Thresholds are the Pine defaults (green 65, amber 45, CHOP veto 61.8,
// ADX trend 25, WT band ±53, RSI guard 70/30, reaction gate 70, wick 0.40, divergence 5).
// Bars are [t, o, h, l, c] (same as assist.js), oldest first.
//
// Fidelity notes (recorded in the sync register as W-01):
// - Pine's ta.ema/ta.rma seed on the first values; this port seeds identically
//   (EMA: first value; RMA: SMA of the first n values), so over the 300 bars the Edge
//   fetches the warm-up difference is negligible, but the two are NOT bit-identical.
// - The DaryaGold offset cancels out of every Confirm input (all are differences /
//   ratios of OHLC), so bid bars are used as-is, without the offset.
// - A flat/degenerate series guards to neutral values instead of Pine's na.
export const GREEN_THR = 65, AMBER_THR = 45, CHOP_VETO = 61.8, CHOP_CALM = 50;
// Watch credibility floors (decided 2026-11-30, main chat, under Has's delegation):
// GREEN also needs ZRV credibility >= 40 (the bot's own <40 high-risk line), AMBER >= 70.
export const GREEN_MIN_CRED = 40, AMBER_MIN_CRED = 70;
export const ADX_TREND = 25, ADX_LEN = 14, RSI_LEN = 14, CHOP_LEN = 14, WT_BAND = 53;
export const REACT_GATE = 70, WICK_THR = 0.4, DIV_LB = 5;
export const WT_LEN1 = 10, WT_LEN2 = 21, WT_SIG = 4, RSI_HI = 70, RSI_LO = 30;
const MIN_M5 = 60, MIN_M15 = 40;   // warm-up: WT 21+4, RSI 14, CHOP 14, divergence 5; ADX 2x14

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const nanTo = (x, d) => (Number.isFinite(x) ? x : d);

// EMA series, Pine ta.ema seeding (first value), alpha = 2/(n+1).
export function emaSeries(vals, n) {
  const a = 2 / (n + 1), out = [];
  let e = NaN;
  for (let i = 0; i < vals.length; i++) { e = Number.isFinite(e) ? a * vals[i] + (1 - a) * e : vals[i]; out.push(e); }
  return out;
}
export function smaSeries(vals, n) {
  const out = [];
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) { out.push(NaN); continue; }
    let s = 0; for (let j = i - n + 1; j <= i; j++) s += vals[j];
    out.push(s / n);
  }
  return out;
}
// Wilder's RMA, Pine ta.rma seeding (SMA of the first n values), alpha = 1/n.
export function rmaSeries(vals, n) {
  const a = 1 / n, out = [];
  let e = NaN;
  for (let i = 0; i < vals.length; i++) {
    if (i < n - 1) { out.push(NaN); continue; }
    if (!Number.isFinite(e)) { let s = 0; for (let j = 0; j <= i; j++) s += vals[j]; e = s / (i + 1); }
    else e = a * vals[i] + (1 - a) * e;
    out.push(e);
  }
  return out;
}
const trOf = (b, p) => (p ? Math.max(b[2] - b[3], Math.abs(b[2] - p[4]), Math.abs(b[3] - p[4])) : b[2] - b[3]);
export function trSeries(bars) { return bars.map((b, i) => trOf(b, i ? bars[i - 1] : null)); }
// RSI(14), Pine ta.rsi (Wilder). Flat series -> 50; all-up -> 100; all-down -> 0.
export function rsiSeries(bars, n = RSI_LEN) {
  const ch = bars.map((b, i) => (i ? b[4] - bars[i - 1][4] : 0));
  const up = rmaSeries(ch.map((x) => Math.max(x, 0)), n), dn = rmaSeries(ch.map((x) => Math.max(-x, 0)), n);
  return up.map((u, i) => {
    const d = dn[i];
    if (!Number.isFinite(u) || !Number.isFinite(d)) return NaN;
    if (d === 0) return u === 0 ? 50 : 100;
    return 100 - 100 / (1 + u / d);
  });
}
// Choppiness Index (Dreiss), Pine: 100*log10(sum(TR,14)/(highest(high,14)-lowest(low,14)))/log10(14).
export function chopSeries(bars, n = CHOP_LEN) {
  const tr = trSeries(bars), out = [];
  for (let i = 0; i < bars.length; i++) {
    if (i < n - 1) { out.push(NaN); continue; }
    let sum = 0, hi = -Infinity, lo = Infinity;
    for (let j = i - n + 1; j <= i; j++) { sum += tr[j]; hi = Math.max(hi, bars[j][2]); lo = Math.min(lo, bars[j][3]); }
    const rng = hi - lo, raw = rng > 0 ? 100 * Math.log10(sum / rng) / Math.log10(n) : NaN;
    out.push(Number.isFinite(raw) ? clamp(raw, 0, 100) : NaN);
  }
  return out;
}
// WaveTrend (LazyBear): ap=hlc3, esa=EMA(ap,10), d=EMA(|ap-esa|,10), ci=(ap-esa)/(0.015*d),
// wt1=EMA(ci,21), wt2=SMA(wt1,4). Returns { wt1, wt2 } series.
export function waveTrend(bars) {
  const ap = bars.map((b) => (b[2] + b[3] + b[4]) / 3);
  const esa = emaSeries(ap, WT_LEN1);
  const d = emaSeries(ap.map((x, i) => Math.abs(x - esa[i])), WT_LEN1);
  const ci = ap.map((x, i) => (d[i] === 0 ? 0 : (x - esa[i]) / (0.015 * d[i])));
  const wt1 = emaSeries(ci, WT_LEN2), wt2 = smaSeries(wt1, WT_SIG);
  return { wt1, wt2 };
}
// DMI/ADX, Pine ta.dmi(len, len): Wilder smoothing of TR, +DM, -DM; DX; ADX = RMA(DX).
export function dmiSeries(bars, n = ADX_LEN) {
  const tr = trSeries(bars);
  const plus = bars.map((b, i) => {
    if (!i) return 0;
    const up = b[2] - bars[i - 1][2], dn = bars[i - 1][3] - b[3];
    return up > dn && up > 0 ? up : 0;
  });
  const minus = bars.map((b, i) => {
    if (!i) return 0;
    const up = b[2] - bars[i - 1][2], dn = bars[i - 1][3] - b[3];
    return dn > up && dn > 0 ? dn : 0;
  });
  const trR = rmaSeries(tr, n), pR = rmaSeries(plus, n), mR = rmaSeries(minus, n);
  const diP = trR.map((t, i) => (t > 0 ? 100 * pR[i] / t : 0));
  const diM = trR.map((t, i) => (t > 0 ? 100 * mR[i] / t : 0));
  const dx = diP.map((p, i) => { const s = p + diM[i]; return s > 0 ? 100 * Math.abs(p - diM[i]) / s : 0; });
  return { diP, diM, adx: rmaSeries(dx, n) };
}
// Reaction to a level for one direction (Pine f_react), from the last two CLOSED bars
// (b1 = [1], b2 = [2]). Wick 50%, close position 30%, body agreement 20%. Output 0-100.
export function reactScore(dir, b1, b2, wickThr = WICK_THR) {
  const r1 = b1[2] - b1[3], r2 = b2[2] - b2[3];
  let w1 = 0, w2 = 0, cp = 0.5, bd = 0;
  if (dir === 1) {
    w1 = r1 > 0 ? (Math.min(b1[1], b1[4]) - b1[3]) / r1 : 0;
    w2 = r2 > 0 ? (Math.min(b2[1], b2[4]) - b2[3]) / r2 : 0;
    cp = r1 > 0 ? (b1[4] - b1[3]) / r1 : 0.5;
    const bb = b1[4] > b1[1], nu = (b1[4] - b2[1]) > 0;
    bd = bb && nu ? 1 : bb || nu ? 0.5 : 0;
  } else {
    w1 = r1 > 0 ? (b1[2] - Math.max(b1[1], b1[4])) / r1 : 0;
    w2 = r2 > 0 ? (b2[2] - Math.max(b2[1], b2[4])) / r2 : 0;
    cp = r1 > 0 ? (b1[2] - b1[4]) / r1 : 0.5;
    const br = b1[4] < b1[1], nd = (b1[4] - b2[1]) < 0;
    bd = br && nd ? 1 : br || nd ? 0.5 : 0;
  }
  const ws = clamp(((w1 + w2) / 2) / wickThr, 0, 1), cpc = clamp(cp, 0, 1);
  return 100 * (0.5 * ws + 0.3 * cpc + 0.2 * bd);
}
// Momentum for one direction (Pine f_mom): exhaustion 40%, cross 30%, divergence 30%.
// RSI guard: a buy with RSI >= 70 (or a sell with RSI <= 30) zeroes the exhaustion part.
export function momScore(dir, wt2v, rsiv, crossDir, divDir, wtBand = WT_BAND, rsiHi = RSI_HI, rsiLo = RSI_LO) {
  let ex = 0;
  if (dir === 1) { const block = Number.isFinite(rsiv) && rsiv >= rsiHi; ex = wt2v <= -wtBand && !block ? 1 : 0; }
  else { const block = Number.isFinite(rsiv) && rsiv <= rsiLo; ex = wt2v >= wtBand && !block ? 1 : 0; }
  return 100 * (0.4 * ex + 0.3 * (crossDir ? 1 : 0) + 0.3 * (divDir ? 1 : 0));
}
// Market regime from CHOP (Pine f_regime): [score 0-100, veto?].
export function regimeScore(chopVal, chopCalm = CHOP_CALM, chopVeto = CHOP_VETO) {
  const v = Number.isFinite(chopVal) && chopVal > chopVeto;
  return { score: !Number.isFinite(chopVal) ? 50 : v ? 0 : chopVal < chopCalm ? 100 : 50, veto: v };
}
// Final combination (Pine f_final): two locks — range veto caps at 35; counter-trend in a
// trending market (ADX15 > 25) with reaction < 70 caps at green-1 = 64.
export function finalScore(a, b, c, vetoed, trendRegime, counterTrend, reactGate = REACT_GATE, greenThr = GREEN_THR) {
  let conf = clamp(0.4 * a + 0.35 * b + 0.25 * c, 0, 100);
  if (vetoed) conf = Math.min(conf, 35);
  if (trendRegime && counterTrend && a < reactGate) conf = Math.min(conf, greenThr - 1);
  return conf;
}
export const bandOf = (score) => (score >= GREEN_THR ? "GREEN" : score >= AMBER_THR ? "AMBER" : "RED");

// Full Confirm evaluation for one setup direction, on CLOSED M5 bars (m5) and CLOSED M15
// bars (m15). Returns null when there are not enough bars (fail closed: the watch then
// refuses to alert). All values are taken at the last closed bar, like Pine's [1] series.
export function evaluateConfirm(m5, m15, dir) {
  if (!Array.isArray(m5) || m5.length < MIN_M5 || !Array.isArray(m15) || m15.length < MIN_M15) return null;
  const last = m5.length - 1, b1 = m5[last], b2 = m5[last - 1];
  const { wt1, wt2 } = waveTrend(m5);
  const rsi = rsiSeries(m5), chop = chopSeries(m5), dmi = dmiSeries(m15);
  const rsi1 = rsi[last], chop1 = chop[last], adx1 = dmi.adx[dmi.adx.length - 1];
  const diP1 = dmi.diP[dmi.diP.length - 1], diM1 = dmi.diM[dmi.diM.length - 1];
  // Cross in the last 3 closed bars (Pine crossUp[1]/[2]/[3]).
  const crossAt = (i) => (i > 0 && Number.isFinite(wt1[i]) && Number.isFinite(wt2[i]) && Number.isFinite(wt1[i - 1]) && Number.isFinite(wt2[i - 1]))
    ? (wt1[i - 1] <= wt2[i - 1] && wt1[i] > wt2[i] ? 1 : wt1[i - 1] >= wt2[i - 1] && wt1[i] < wt2[i] ? -1 : 0) : 0;
  let crossUp = false, crossDn = false;
  for (let k = 0; k < 3; k++) { const c = crossAt(last - k); if (c === 1) crossUp = true; if (c === -1) crossDn = true; }
  // Confirmed regular divergence (Pine divBullC/divBearC): last closed bar vs the 5-bar
  // window before it, on lows/highs and wt2.
  const lowMin = (from, n) => { let m = Infinity; for (let i = from; i > from - n; i--) m = Math.min(m, m5[i][3]); return m; };
  const highMax = (from, n) => { let m = -Infinity; for (let i = from; i > from - n; i--) m = Math.max(m, m5[i][2]); return m; };
  const wt2Min = (from, n) => { let m = Infinity; for (let i = from; i > from - n; i--) m = Math.min(m, wt2[i]); return m; };
  const wt2Max = (from, n) => { let m = -Infinity; for (let i = from; i > from - n; i--) m = Math.max(m, wt2[i]); return m; };
  const divBull = b1[3] < lowMin(last - 1, DIV_LB) && wt2[last] > wt2Min(last - 1, DIV_LB);
  const divBear = b1[2] > highMax(last - 1, DIV_LB) && wt2[last] < wt2Max(last - 1, DIV_LB);
  const aBuy = reactScore(1, b1, b2), aSell = reactScore(-1, b1, b2);
  const gaugeDir = aBuy >= aSell ? 1 : -1;
  const a = dir === 1 ? aBuy : aSell;
  const b = momScore(dir, wt2[last], rsi1, dir === 1 ? crossUp : crossDn, dir === 1 ? divBull : divBear);
  const { score: c, veto } = regimeScore(chop1);
  const trendRegime = Number.isFinite(adx1) && adx1 > ADX_TREND;
  const trendDir = diP1 > diM1 ? 1 : -1;
  const counterTrend = dir !== trendDir;
  const score = finalScore(a, b, c, veto, trendRegime, counterTrend);
  return { dir, gaugeDir, score: Math.round(score * 10) / 10, band: bandOf(score), veto,
    chop: Number.isFinite(chop1) ? Math.round(chop1 * 10) / 10 : null,
    adx15: Number.isFinite(adx1) ? Math.round(adx1) : null,
    rsi: Number.isFinite(rsi1) ? Math.round(rsi1) : null,
    a: Math.round(a * 10) / 10, b: Math.round(b * 10) / 10, c,
    div: dir === 1 ? divBull : divBear, cross: dir === 1 ? crossUp : crossDn,
    trendRegime, counterTrend, wt2: Number.isFinite(wt2[last]) ? Math.round(wt2[last] * 10) / 10 : null };
}

// Watch decision for one setup candidate (pure): the ZRV Confirm decision table
// (ZRV_CONFIRM_GUIDE.md) plus the gauge-direction match rule. candidate.score is the
// ZRV credibility 0-100. Returns { alert, reason, band, tp } — tp is "TP1+TP2" for
// green and "TP1 only" for amber. Credibility floors: GREEN also needs score >= 40
// (GREEN_MIN_CRED, decided 2026-11-30 — the bot's own <40 high-risk line), AMBER
// needs score >= 70. A GREEN setup below 40 returns reason "green_low_credibility".
export function qualifies(candidate, confirm) {
  if (!candidate) return { alert: false, reason: "no_setup", band: null, tp: null };
  if (!confirm) return { alert: false, reason: "confirm_unavailable", band: null, tp: null };
  if (confirm.gaugeDir !== candidate.dir) return { alert: false, reason: "direction_mismatch", band: confirm.band, tp: null };
  if (confirm.veto) return { alert: false, reason: "veto", band: confirm.band, tp: null, chop: confirm.chop };
  if (confirm.band === "RED") return { alert: false, reason: "red", band: "RED", tp: null };
  if (confirm.band === "AMBER" && candidate.score < AMBER_MIN_CRED)
    return { alert: false, reason: "amber_low_credibility", band: "AMBER", tp: null };
  if (confirm.band === "GREEN" && candidate.score < GREEN_MIN_CRED)
    return { alert: false, reason: "green_low_credibility", band: "GREEN", tp: null };
  return { alert: true, reason: "ok", band: confirm.band,
    tp: confirm.band === "AMBER" ? "TP1 only" : "TP1+TP2",
    lowCredibility: candidate.score < 40 };   // unreachable on an alert now (GREEN needs >=40, AMBER >=70); kept for the /watch shape
}
// Opaque dedupe token for a setup (date | side | entry range | SL): a short hash, no price
// is exposed in the clear. It only has to be stable for the same setup.
export function watchKey(date, side, lo, hi, sl) {
  const s = `${date}|${side}|${lo}|${hi}|${sl}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}
