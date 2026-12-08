// m5-gold-bot Edge Function: Telegram webhook + state API for the GitHub runner.
//   POST .../tg            Telegram webhook (X-Telegram-Bot-Api-Secret-Token checked against Vault; only CHAT_ID)
//   GET|POST .../state     GitHub Actions only (OIDC JWT: this repo, main branch)
//   POST .../admin/setup   GitHub Actions only: store secrets in Vault, set webhook, announce once
//   GET .../health
//   GET .../watch          Setup-watch tripwire (owner order 2026-11-30): the exact /setup evaluation
//                          plus the Confirm port, as a minimal public JSON — NO prices or levels,
//                          only the decision + Confirm diagnostics. Polled every 5 min by the hook;
//                          v5.10: a qualifying setup also makes the Edge send the alert card
//                          itself (owner + group, deduped in bot_state), so the hook wakes no agent.
//                          v5.11: every emitted setup card is also logged to public.signal_log
//                          (source setup/watch, key, Confirm, sent_to) for the daily outcome check.
//                          v5.12: stale-zone suppression (near edge farther than max($2,
//                          0.5xATR5) is not emitted), level-based dedup (same day/side,
//                          entry midpoint within $1, ignoring credibility and band),
//                          and a 2h cooldown (no same-direction setup within $2 of an
//                          emitted level); suppressed re-emissions carry duplicate:true.
// /calibrate: owner-entered DaryaGold price + live Dukascopy 1-minute bid/ask -> public.price_observations (service role only).
// State: one row in public.bot_state (jsonb), optimistic versioning; secrets: Supabase Vault via RPC (service_role).
import { CAL, CAL_HELP, STATUS_FA, basisStats, basisStatus, parseDuka, pickFeed, sessionOf, statsLines } from "./calib.js";
import { sessionDate, offsetOf, CHAT_ID, teh, normalize, handle, send, tg, dispatch, verifyOidc, ANNOUNCE, HELP, menuCalls, MENU_VERSION, weekendClosed, alertWindow, closedLine, channelChat, publicReply, MIRROR_CMDS, GROUP_CMDS, GROUP_COOLDOWN_MS, forexOpen, newsOk, faDate } from "./lib.js";
import * as A from "./assist.js";
import * as C from "./confirm.js";

export const BUILD = "2026-12-08-assistant-v5.12-efficiency";
const DUKA = (side, ts) => "https://freeserv.dukascopy.com/2.0/index.php?path=chart%2Fjson3&instrument=XAU%2FUSD" +
  `&offer_side=${side}&interval=1MIN&splits=true&stocks=true&limit=30&time_direction=N&timestamp=${ts}&jsonp=_cb`;
const r2 = (x) => Math.round(x * 100) / 100;
const sgn = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(r2(x));
// v5.10 alert card (2026-11-30): the canonical signal format (SIGNAL_FORMAT_SPEC.md,
// research system) adapted for the live bot — TEXT, HTML parse mode via render(),
// all Latin digits (v5.9), no setupName (the bot has no pattern classification),
// «اعتبار» instead of a probability (no model exists), timeframe M5, the bot's
// real /setup expiry (~45 min) for مهلت ورود. R:R is worst-fill gross: BUY fills
// at the top of the entry range, SELL at the bottom. AMBER shows TP1 only.
// The reason block is omitted when the candidate's reason is the "no standout
// factor" fallback. Private and group copies are the same text (no Toman).
const BAND_FA = { GREEN: "سبز", AMBER: "کهربایی" };
const REASON_NONE = "نکته‌ی مثبت یا منفی برجسته‌ای ندارد";
export function alertCard(best, v, now) {
  const c = best.c, conf = best.confirm, band = best.qd.band;
  const dirLine = c.side === "BUY" ? "**🟢 BUY | خرید**" : "**🔴 SELL | فروش**";
  const risk = c.dir === 1 ? c.hi - c.sl : c.sl - c.lo;
  const fill = c.dir === 1 ? c.hi : c.lo;
  const rr1 = c.dir === 1 ? (c.tp1 - fill) / risk : (fill - c.tp1) / risk;
  const rr2 = c.dir === 1 ? (c.tp2 - fill) / risk : (fill - c.tp2) / risk;
  const rr = (x) => `1:${x.toFixed(2)}`;
  const n1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : "—");
  const n0 = (x) => (Number.isFinite(x) ? String(Math.round(x)) : "—");
  const L = ["XAUUSD / GOLD", "", dirLine, "", "محدوده ورود (Entry)", `**${A.px(c.lo)} – ${A.px(c.hi)}**`, "",
    `حد ضرر (SL): \`${A.px(c.sl)}\``,
    `هدف اول (TP1): \`${A.px(c.tp1)}\``];
  if (band === "GREEN") L.push(`هدف دوم (TP2): \`${A.px(c.tp2)}\``);
  L.push("", "━━━━━━━━━━━━━━", "",
    `اعتبار: ${c.score} از 100`,
    `تایید: ${n1(conf.score)} ${BAND_FA[band] || band} · CHOP ${n1(conf.chop)} · ADX15 ${n0(conf.adx15)} · RSI ${n0(conf.rsi)}`,
    band === "GREEN" ? `R:R | TP1: ${rr(rr1)} | TP2: ${rr(rr2)}` : `R:R | TP1: ${rr(rr1)}`,
    "", "تایم‌فریم: M15 و M5 تحلیل | M5 ورود",
    `مهلت ورود: تا ${A.hmOf(v.untilMs)}`);
  if (c.reason && c.reason !== REASON_NONE) L.push("", "دلیل ورود:", c.reason);
  const t = teh(now);
  L.push("", "━━━━━━━━━━━━━━", "", `${t.date.replace(/-/g, "/")} | ${t.hm} تهران`);
  return L.join("\n");
}

// v5.11 (2026-12-06): signal log row — one row per emitted setup card, for the
// daily outcome check (main). No Toman, no balance, no personal data. The checker
// dedups by setup_key: the same setup emitted via /setup and later via /watch
// carries the same key. Confirm fields are null on the /setup path (Confirm is
// only computed in watchEval); the checker treats them as missing, not zero.
function signalRow({ now, nowMs, source, side, lo, hi, sl, tp1, tp2, credibility, confirm, band, validUntilMs, key, sentTo }) {
  const t = teh(now), conf = confirm || null;
  return { emitted_at: new Date(nowMs).toISOString(), tehran_date: t.date, tehran_time: t.hm,
    source, side, entry_lo: lo, entry_hi: hi, sl, tp1, tp2: tp2 ?? null, credibility,
    confirm_score: conf ? conf.score : null, confirm_band: band || null,
    chop: conf ? conf.chop : null, adx15: conf ? conf.adx15 : null, rsi: conf ? conf.rsi : null,
    valid_until: new Date(validUntilMs).toISOString(), setup_key: key, sent_to: sentTo };
}

export function makeApp(cfg) {
  const { url: SB, key: KEY } = cfg;   // SUPABASE_URL, service-role key
  const clock = cfg.clock || (() => new Date());   // injectable for tests (market hours)
  const MIRROR = MIRROR_CMDS, GROUPS = GROUP_CMDS;
  const hdr = { apikey: KEY, authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  const rpc = async (fn, args = {}) => {
    const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: hdr, body: JSON.stringify(args) });
    if (!r.ok) throw new Error(`rpc ${fn} ${r.status}`);
    const t = await r.text();   // void functions answer 204 with no body
    return t ? JSON.parse(t) : null;
  };
  const loadRow = async () => {
    const r = await fetch(`${SB}/rest/v1/bot_state?id=eq.1&select=state,news,version`, { headers: hdr });
    if (!r.ok) throw new Error(`load ${r.status}`);
    const [row] = await r.json();
    return row;
  };
  let SEC = null, SEC_AT = 0;   // warm-instance cache (5 min)
  const secrets = async () => {
    if (!SEC || Date.now() - SEC_AT > 300000) {
      const [t, g, w] = await Promise.all([rpc("bot_secret", { p_name: "telegram_bot_token" }),
        rpc("bot_secret", { p_name: "gh_dispatch_token" }), rpc("bot_webhook_secret")]);
      SEC = { TELEGRAM_BOT_TOKEN: t, GH_DISPATCH_TOKEN: g, WEBHOOK: w }; SEC_AT = Date.now();
    }
    return SEC;
  };
  // read-modify-write with optimistic concurrency (GitHub merges can land between read and write)
  const mutate = async (fn) => {
    for (let i = 0; i < 4; i++) {
      const row = await loadRow();
      const s = normalize(row.state);
      const out = await fn(s);
      if (out === null) return null;
      s.updated_at_tehran = teh().full;
      if (await rpc("bot_save", { p_state: s, p_version: row.version })) return out;
    }
    throw new Error("state busy");
  };

  async function feedNow(nowMs) {
    try {
      const ts = nowMs - (nowMs % 60000) - 20 * 60000;
      const [b, a] = await Promise.all(["B", "A"].map((side) => fetch(DUKA(side, ts), {
        headers: { "user-agent": "Mozilla/5.0", referer: "https://freeserv.dukascopy.com/" },
        signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))));
      return pickFeed(parseDuka(b), parseDuka(a), nowMs);
    } catch { return null; }
  }
  async function onCalibrate(c) {
    const now = clock(), nowMs = now.getTime(), t = teh(now);
    const s0 = normalize((await loadRow()).state);
    const cur = offsetOf(s0);
    const L = [];
    if (c.show) L.push(CAL_HELP, "");
    else {
      const f = await feedNow(nowMs);
      const ok = !!f && f.age_s <= CAL.MAX_FEED_AGE_S;
      const ref = f ? (f.feed_ask !== null && f.feed_ask > f.feed_bid ? r2((f.feed_bid + f.feed_ask) / 2) : r2(f.feed_bid + A.FEED_HALF_SPREAD)) : null;
      const basis = ok ? r2(c.price - ref) : null;   // ONE basis: DaryaGold - Dukascopy mid
      const status = basisStatus(basis, cur, ok);
      const r = await fetch(`${SB}/rest/v1/price_observations`, { method: "POST", headers: { ...hdr, prefer: "return=minimal" },
        body: JSON.stringify({ observed_at: now.toISOString(), source: "telegram_calibrate", darya_price: c.price, darya_ask: c.ask,
          reference: "dukascopy_mid", feed_bid: f ? f.feed_bid : null, feed_ask: f ? f.feed_ask : null, feed_ref: ref,
          feed_bar_at: f ? f.bar_at : null, feed_age_s: f ? f.age_s : null, basis_usd: basis, session: sessionOf(t.hm), status }) });
      if (!r.ok) throw new Error(`insert ${r.status}`);
      L.push("**🎯 قیمت دریاگلد ثبت شد**", `~~${t.hm} · دریاگلد \`${c.price}\`` + (ok ? ` · مرجع \`${ref}\`` : "") + "~~", "");
      L.push(ok ? `اختلاف ${sgn(basis)} دلار · ${STATUS_FA[status]}` : `${STATUS_FA[status]}؛ این نمونه در محاسبه حساب نمی‌شود`);
    }
    const since = new Date(nowMs - CAL.WINDOW_DAYS * 86400000).toISOString();
    const q = await fetch(`${SB}/rest/v1/price_observations?select=observed_at,basis_usd,reference,feed_bid,feed_ask,session,status&observed_at=gte.${encodeURIComponent(since)}&order=observed_at.asc`, { headers: hdr });
    if (!q.ok) throw new Error(`select ${q.status}`);
    const st = basisStats(await q.json(), nowMs);
    let after = cur;
    await mutate(async (s) => {
      if (st.calibrated) { s.dg_offset = st.offset; s.dg_offset_source = "calibrate"; s.dg_offset_at = t.full; }
      else if (s.dg_offset_source === "calibrate") { s.dg_offset = null; s.dg_offset_source = null; s.dg_offset_at = t.full; }
      s.calibration = { status: st.calibrated ? "calibrated" : "not_calibrated", count: st.count, median: st.median, std: st.std,
        offset: st.offset, at: t.full };
      after = offsetOf(s);
      return true;
    });
    if (!c.show) L.push("");
    L.push(...statsLines(st, after));
    return L.join("\n");
  }

  // ---------------- REST helper; signals table = archive of the old automatic signals (written by the GitHub run) ----------------
  const rest = async (path, { method = "GET", body, prefer } = {}) => {
    const r = await fetch(`${SB}/rest/v1/${path}`, { method, headers: { ...hdr, ...(prefer ? { prefer } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`rest ${path.split("?")[0]} ${method} ${r.status}`);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  };
  const TRACK_OUT = ["no_fill", "open", "tp", "sl", "close"];
  const SIG_FIELDS = ["id", "sent_at", "session_date", "side", "unit", "entry", "sl", "tp", "valid_until", "net_rr", "risk_toman"];
  async function storeSignals(list) {
    const rows = (list || []).filter((x) => x && /^S-\d{8}-\d{3}$/.test(x.id || "") && ["BUY", "SELL"].includes(x.side) && ["1U", "0.5U"].includes(x.unit))
      .map((x) => Object.fromEntries(SIG_FIELDS.map((k) => [k, x[k] ?? null])));
    if (!rows.length) return 0;
    await rest("signals?on_conflict=id", { method: "POST", body: rows, prefer: "resolution=ignore-duplicates,return=minimal" });
    return rows.length;
  }
  // Phase 4: forward MFE/MAE of each signal (computed by the GitHub run from 1-minute data). Only fresh updates are written.
  async function storeTracking(list, nowMs) {
    let n = 0;
    for (const x of list || []) {
      const tr = x && x.track;
      if (!tr || !/^S-\d{8}-\d{3}$/.test(x.id || "") || !TRACK_OUT.includes(tr.outcome)) continue;
      const at = Date.parse(tr.tracked_at || "");
      if (!(at > nowMs - 30 * 60000)) continue;   // unchanged since an earlier run
      const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
      await rest(`signals?id=eq.${encodeURIComponent(x.id)}`, { method: "PATCH", prefer: "return=minimal",
        body: { track_outcome: tr.outcome, track_fill_at: tr.fill_at || null, mfe_usd: num(tr.mfe_usd), mae_usd: num(tr.mae_usd),
          mfe_r: num(tr.mfe_r), mae_r: num(tr.mae_r), tracked_at: new Date(at).toISOString() } });
      n++;
    }
    return n;
  }
  async function onCallback(env, u) {   // the bot sends no buttons any more; an old button just gets an empty answer
    await tg(env, "answerCallbackQuery", { callback_query_id: u.callback_query.id });
    return new Response("ok");
  }
  // ---------------- assistant: /setup /trend /e (owner t226u-t232u) ----------------
  const BAD_E = "**⚠️ قیمت ورود را بنویسید**\n~~نوشتن جهت (sell یعنی فروش، buy یعنی خرید) اختیاری است؛ قیمت را با نقطه بنویسید، مثل:~~\n\n`/e sell 3531.80`\n`/e 3531.80`";
  const NO_DIR = "**⚠️ جهت را بنویسید**\n~~جهت بازار الان روشن نیست، پس بنویسید خرید (buy) یا فروش (sell)، مثل:~~ `/e sell 3531.80`";
  const NO_FEED = "**⚠️ قیمت زنده در دسترس نیست**\n~~بدون قیمت لحظه‌ای ستاپ داده نمی‌شود؛ چند دقیقه‌ی دیگر دوباره بفرستید~~";
  async function marketNow(nowMs, opts) {
    try { return await A.fetchMarket(nowMs, opts); } catch (e) { console.error("feed:", String(e && e.message || e)); return null; }
  }
  async function logSetups(list, q, v, origin, nowMs, trend) {
    const stamp = new Date(nowMs + 210 * 60000).toISOString().replace(/\D/g, "").slice(0, 14);
    const tag = Math.random().toString(36).slice(2, 6);   // two requests in the same second never collide
    const rows = list.map((c, i) => ({ id: `U-${stamp}-${origin[0]}${c.side[0]}${i + 1}-${tag}`, created_at: new Date(nowMs).toISOString(), origin, side: c.side,
      rank: c.rank, entry_lo: c.lo, entry_hi: c.hi, better_half: c.half, sl: c.sl, tp1: c.tp1, tp2: c.tp2, score: c.score, factors: c.factors,
      reason: c.reason, price_at: q.dg, dg_bid_offset: q.bidOff, spread: q.spread, level_price: c.level.price,
      valid_until: new Date(v.untilMs).toISOString(), invalid_price: c.invalid, trend }));
    if (!rows.length) return 0;
    await rest("setups?on_conflict=id", { method: "POST", body: rows, prefer: "resolution=ignore-duplicates,return=minimal" });
    return rows.length;
  }
  // v5.11: signal log writer. Best-effort by design — a logging failure is
  // recorded in the Edge log and never blocks the answer or the alert.
  async function logSignal(rows) {
    if (!rows || !rows.length) return;
    try {
      await rest("signal_log", { method: "POST", body: rows, prefer: "return=minimal" });
    } catch (e) { console.error("signal_log:", String(e && e.message || e)); }
  }
  // ---------------- setup watch (owner order 2026-11-30): GET /watch ----------------
  // Tripwire for the 5-minute hook. It runs the EXACT /setup evaluation (validity,
  // buildSetups, unit-aware RR) plus the Confirm port, and returns NO prices or levels —
  // only the decision + Confirm diagnostics — so the public endpoint leaks no setup.
  // Alert bands (Has 2026-11-30): GREEN (>=65) alerts; AMBER (45-64) alerts only with
  // ZRV credibility >= 70 (TP1 only); RED, CHOP veto, gauge-direction mismatch or no
  // setup stay silent. The preamble below mirrors onAssist's data plumbing (loadRow,
  // marketNow, quote, trend, levels, atr5, ctx); the decision itself is shared pure
  // logic (validity / buildSetups / evaluateConfirm / qualifies), so a change to the
  // setup rules reaches both. v5.10 (2026-11-30): the Edge is stateful for alerts —
  // when a setup qualifies it sends the card itself (owner + group) and records
  // (key, band) in bot_state, so a later /watch poll with the same setup stays
  // silent. The hook only polls /watch to trigger the send; it wakes no worker.
  async function watchEval() {
    const now = clock(), nowMs = now.getTime();
    const base = { ok: true, alert: false, reason: null, key: null, band: null, dir: null,
      credibility: null, confirm: null, tehran: teh(now).full };
    if (!alertWindow(now)) return { ...base, reason: "outside_window" };
    const row = await loadRow(), s = normalize(row.state), snap = s.levels || null;
    const mkt = await marketNow(nowMs);
    const q = mkt ? A.quoteOf(mkt, A.midOffsetOf(s)) : null;
    const live = mkt ? A.trendsOf(mkt, "live") : null;
    const snapTrend = snap && snap.trend ? Object.fromEntries(A.TFS.map((tf) => [tf, (snap.trend[tf] || {}).trend || "خنثی"])) : null;
    const trend = live || snapTrend;
    // Alert fields (2026-11-30, v5.8): the per-timeframe trend (H4/H1/M15/M5, from the /trend
    // logic) rides on every /watch answer once known, so the alert worker can fill the
    // trend line without a separate /trend call. entryReason (below) is the candidate's own
    // one-sentence credibility explanation (scoreSetup reason); there is NO setup-pattern
    // name in the bot (no sweep/MSS/FVG classification exists), so /watch carries no
    // setupName — that template line must be dropped, not guessed.
    base.trend = trend;
    const levels = A.snapLevels(A.rebaseSnap(snap, A.levelOffset(s)));
    if (!levels.length) return { ...base, reason: "no_levels" };
    if (!q || !live) return { ...base, reason: "no_feed" };
    if (q.ageS > 600) return { ...base, reason: "stale_feed" };
    const m5 = A.withLive(mkt.native.M5, mkt.m1B, A.TF_MS.M5).closed;
    const m15 = A.withLive(mkt.native.M15, mkt.m1B, A.TF_MS.M15).closed;
    const atr5 = m5.length > 20 ? A.atrSeries(m5).at(-1) : (Number(snap.atr_m5) || 8);
    const adrUsed = Number(snap.adr_used_pct);
    const ctx = { levels, quote: q, atr5, trend, adrUsed: Number.isFinite(adrUsed) ? adrUsed : NaN, nowMs, news: row.news, unit: 1, newsFresh: newsOk(s, now) };
    const v = A.validity(ctx);
    if (v.closed) return { ...base, reason: "closed" };
    if (v.stale) return { ...base, reason: "stale_news" };
    if (v.news) return { ...base, reason: "in_news" };
    if (v.short) return { ...base, reason: "short_window" };
    const res = A.buildSetups(ctx);
    const picks = [];
    for (const side of ["SELL", "BUY"]) {
      const c = res[side][0];
      if (!c) continue;
      const confirm = C.evaluateConfirm(m5, m15, c.dir);
      picks.push({ c, confirm, qd: C.qualifies(c, confirm) });
    }
    const confOf = (p) => (p.confirm ? { score: p.confirm.score, chop: p.confirm.chop, adx15: p.confirm.adx15, rsi: p.confirm.rsi } : null);
    const good = picks.filter((p) => p.qd.alert);
    if (!good.length) {
      const first = picks[0];
      return { ...base, reason: first ? first.qd.reason : "no_setup", band: first ? first.qd.band : null,
        dir: first ? first.c.side : null, credibility: first ? first.c.score : null, confirm: first ? confOf(first) : null,
        entryReason: first ? first.c.reason : null };
    }
    good.sort((a, b) => ((b.qd.band === "GREEN" ? 1 : 0) - (a.qd.band === "GREEN" ? 1 : 0)) || b.confirm.score - a.confirm.score || b.c.score - a.c.score);
    const best = good[0];
    const key = C.watchKey(teh(now).date, best.c.side, best.c.lo, best.c.hi, best.c.sl);
    // v5.10 (2026-11-30): direct alert — the Edge itself sends the card to the owner
    // and the group the moment a setup qualifies (Has: "باید سریع بفرسته").
    // v5.12 (2026-12-08, Fix 2 + Fix 3): dedup is by LEVEL, not by the exact
    // key. The old (key, band) dedup let the same level re-alert whenever
    // lo/hi/sl shifted slightly (a fresh key) or the band changed — e.g. the
    // 7 Dec 11:39/11:44 pair, the 22:22/22:27 pair, and the 8 Dec 20:52/20:57
    // pair (same level/SL/TP, credibility 58.2 -> 59.5). Now an emission is
    // recorded in bot_state.emit_hist as {date, side, mid, atMs} and a new
    // emission is suppressed when (Fix 2) the same day, same side, entry
    // midpoint is within $1 — ignoring credibility and band, the same rule
    // the signal_log checker uses for grouping — or (Fix 3) within 2h a
    // same-direction setup sits within $2 of an emitted level (the four
    // 7 Dec evening SELLs at 3762-3765, 22:22/22:27/22:32/22:52, all filled
    // and all stopped out). The old (key, band) check is kept as a fallback
    // for state written before v5.12. The claim is atomic via mutate, so
    // concurrent /watch polls cannot double-send. The send is best-effort
    // and never blocks the tripwire answer below; a failed send is logged,
    // not retried. A suppressed emission is reported with duplicate:true so
    // the hook can tell it apart from a send failure.
    const mid = r2((best.c.lo + best.c.hi) / 2), today = teh(now).date;
    let sent = false, suppressed = null;
    try {
      const claim = await mutate(async (st) => {
        const last = st.last_alert || null;
        if (last && last.key === key && last.band === best.qd.band) { suppressed = "duplicate"; return null; }   // pre-v5.12 state
        const hist = Array.isArray(st.emit_hist) ? st.emit_hist : [];
        for (const e of hist) {
          if (e.side !== best.c.side) continue;
          const d = Math.abs(e.mid - mid);
          if (e.date === today && d <= 1) { suppressed = "duplicate"; return null; }   // Fix 2: same level, same day
          if (d <= 2 && nowMs - e.atMs <= 2 * 3600 * 1000) { suppressed = "cooldown"; return null; }   // Fix 3: nearby level, 2h
        }
        const kept = hist.filter((e) => e.date === today || nowMs - e.atMs <= 2 * 3600 * 1000);
        kept.push({ date: today, side: best.c.side, mid, atMs: nowMs });
        st.emit_hist = kept;
        st.last_alert = { key, band: best.qd.band, at: teh(now).full };
        return { channel: channelChat(st) };
      });
      if (claim) {
        const env = await secrets();
        const text = alertCard(best, v, now);
        const okOwner = await send(env, text, CHAT_ID);
        const okGroup = claim.channel ? await send(env, text, claim.channel) : true;
        sent = okOwner && okGroup;
        if (!sent) console.error("watch alert: send failed", JSON.stringify({ key, band: best.qd.band, okOwner, okGroup }));
        // v5.11: log the emitted alert card (source 'watch'). Only when at
        // least one copy actually went out; sent_to names where it landed.
        // The bot_state claim above already dedups by level, so /watch
        // never logs the same level twice.
        const ownerSent = okOwner, groupSent = claim.channel ? okGroup : false;
        if (ownerSent || groupSent) {
          await logSignal([signalRow({ now, nowMs, source: "watch", side: best.c.side, lo: best.c.lo, hi: best.c.hi,
            sl: best.c.sl, tp1: best.c.tp1, tp2: best.c.tp2, credibility: best.c.score,
            confirm: best.confirm, band: best.qd.band, validUntilMs: v.untilMs, key,
            sentTo: ownerSent && groupSent ? "both" : ownerSent ? "owner" : "group" })]);
        }
      }
    } catch (e) { console.error("watch alert:", String(e && e.message || e)); }
    const ans = { ...base, alert: true, reason: "ok", key,
      band: best.qd.band, dir: best.c.side, credibility: best.c.score, confirm: confOf(best),
      tp: best.qd.tp, lowCredibility: !!best.qd.lowCredibility, entryReason: best.c.reason, sent };
    if (suppressed) { ans.duplicate = true; ans.suppressReason = suppressed; }
    return ans;
  }
  async function onAssist(a, { group }) {
    const now = clock(), nowMs = now.getTime(), open = forexOpen(now);
    if (a.kind === "setup" && !open) return closedLine(now);
    let ent = null;
    if (a.kind === "e") {
      if (group) return null;
      try { ent = A.parseEntry(a.args || []); } catch { return BAD_E; }
    }
    const row = await loadRow(), s = normalize(row.state), snap = s.levels || null;
    const mkt = await marketNow(nowMs);
    const q = mkt ? A.quoteOf(mkt, A.midOffsetOf(s)) : null;
    const live = mkt ? A.trendsOf(mkt, "live") : null;
    const snapTrend = snap && snap.trend ? Object.fromEntries(A.TFS.map((tf) => [tf, (snap.trend[tf] || {}).trend || "خنثی"])) : null;
    const trend = live || snapTrend;
    const closedTail = open ? "" : "\n\n" + closedLine(now);
    if (a.kind === "trend") {
      if (!trend) return "**⚠️ داده‌ی قیمت در دسترس نیست**\n~~چند دقیقه‌ی دیگر دوباره بفرستید~~";
      return A.trendMsg(trend, { quote: q, dataAt: live ? q.barAt : A.tehMs(snap.computed_at_tehran), at: nowMs, stale: !live }) + closedTail;
    }
    const levels = A.snapLevels(A.rebaseSnap(snap, A.levelOffset(s)));
    if (!levels.length) return "**⚠️ داده‌ی سطوح در دسترس نیست**\n~~بعد از بررسی خودکار بعدی دوباره بفرستید~~";
    const age = A.snapAgeMin(snap, nowMs);
    // N-02 (2026-11-30): when the snapshot is from another day, name the day too —
    // "ساعت 23:15" alone is ambiguous on a Monday morning after the weekend.
    let snapNote = null;
    if (age !== null && age > 30) {
      const hm = String(snap.computed_at_tehran).slice(11, 16);
      const day = String(snap.computed_at_tehran).slice(0, 10);
      snapNote = `سطح‌ها مربوط به ساعت ${hm}${day !== teh(now).date ? ` ${faDate(new Date(A.tehMs(snap.computed_at_tehran)))}` : ""} است`;
    }
    const m5 = mkt ? A.withLive(mkt.native.M5, mkt.m1B, A.TF_MS.M5).closed : [];
    const atr5 = m5.length > 20 ? A.atrSeries(m5).at(-1) : (Number(snap.atr_m5) || 8);
    const adrUsed = Number(snap.adr_used_pct);
    if (a.kind === "e") {
      const d = ent.dir ? { dir: ent.dir, why: null } : (trend ? A.directionFrom(trend) : null);
      if (!d) return NO_DIR;
      const plan = A.planEntry({ levels, atr5 }, d.dir, ent.price);
      return A.entryMsg(plan, { quote: q, nowMs, dirWhy: d.why }) + (snapNote ? `\n~~${snapNote}~~` : "") + closedTail;
    }
    // /setup
    if (!q || !live) return NO_FEED;
    if (q.ageS > 600) return "**⚠️ داده‌ی قیمت عقب است**\n~~آخرین قیمت مال بیش از 10 دقیقه پیش است، پس ستاپ داده نمی‌شود~~";
    // N-01 wiring (2026-11-30): the owner's unit is 1 (chosen 2026-11-25), so RR is
    // computed unit-aware in assist.js with tpu 80000; production behaviour for 1U is unchanged.
    // newsFresh gates /setup on a fresh news calendar (newsOk, 30 h) — see validity().
    const ctx = { levels, quote: q, atr5, trend, adrUsed: Number.isFinite(adrUsed) ? adrUsed : NaN, nowMs, news: row.news, unit: 1, newsFresh: newsOk(s, now) };
    const v = A.validity(ctx);
    const ns = A.noSetupMsg(v, nowMs);
    if (ns) return ns;
    const res = A.buildSetups(ctx);
    const list = [...res.SELL.map((c, i) => ({ ...c, rank: i + 1 })), ...res.BUY.map((c, i) => ({ ...c, rank: i + 1 }))];
    try { await logSetups(list, q, v, group ? "group" : "owner", nowMs, trend); }
    catch (e) { console.error("setups log:", String(e && e.message || e)); }   // silent calibration log; never blocks the answer
    // v5.11: log every setup the /setup reply shows (source 'setup'). Confirm
    // is not computed on this path (null); the checker dedups by setup_key.
    await logSignal(list.map((c) => signalRow({ now, nowMs, source: "setup", side: c.side, lo: c.lo, hi: c.hi, sl: c.sl,
      tp1: c.tp1, tp2: c.tp2, credibility: c.score, confirm: null, band: null, validUntilMs: v.untilMs,
      key: C.watchKey(teh(now).date, c.side, c.lo, c.hi, c.sl), sentTo: group ? "group" : "owner" })));
    return A.setupMsg(res, ctx, v, { group, snapNote });
  }

  // Telegram menus: owner chat = full list, groups/default = the 4 member commands. Re-applied once per MENU_VERSION.
  async function syncMenus(env) {
    let ok = true;
    for (const [m, b] of menuCalls()) {
      const r = await tg(env, m, b);
      if (m === "setMyCommands" && !(r && r.ok)) ok = false;
    }
    return ok;
  }

  // ---------------- /tick: pg_cron every 2 min (Mon-Fri). Alerts go to the owner's private chat only. ----------------
  async function onTick(req) {
    const env = await secrets();
    if (!env.WEBHOOK || (req.headers.get("x-report-key") || "") !== env.WEBHOOK) return new Response("forbidden", { status: 403 });
    // alerts only in the bot window (from 07:00 Tehran while the market is open); commands follow forexOpen (hours.js)
    const now = clock(), nowMs = now.getTime(), open = alertWindow(now), out = { ok: true, sent: 0, setups: 0 };
    try {   // menus follow the code: applied on the first tick after a deploy that changes MENU_VERSION
      const s0 = normalize((await loadRow()).state);
      if (s0.menu_version !== MENU_VERSION && await syncMenus(env)) {
        await mutate(async (x) => { x.menu_version = MENU_VERSION; return true; });
        out.menus = MENU_VERSION;
      }
    } catch (e) { console.error("menus:", String(e && e.message || e)); }
    let pend = [];
    try {
      pend = await rest(`setups?status=in.(pending,filled)&created_at=gte.${encodeURIComponent(new Date(nowMs - 8 * 3.6e6).toISOString())}&select=*&order=created_at.asc&limit=50`);
    } catch (e) { out.setups_error = true; console.error("setups read:", String(e && e.message || e)); }
    if (!open && !pend.length) return Response.json({ ...out, skipped: "closed" });
    const mkt = await marketNow(nowMs, { tfs: open ? A.TFS : [] });
    if (!mkt) return Response.json({ ...out, feed: false });
    for (const r of pend) {
      const u = A.resolveSetup(r, mkt.m1B, nowMs);
      if (u.status === r.status && !!u.tp1_hit === !!r.tp1_hit && Number(u.mfe_usd) === Number(r.mfe_usd) && Number(u.mae_usd) === Number(r.mae_usd)) continue;
      try { await rest(`setups?id=eq.${encodeURIComponent(r.id)}`, { method: "PATCH", body: u, prefer: "return=minimal" }); out.setups++; }
      catch (e) { console.error("setups update:", String(e && e.message || e)); }
    }
    if (!open) return Response.json(out);
    const row = await loadRow(), s = normalize(row.state), st = { ...(s.assist || {}) };
    const q = A.quoteOf(mkt, A.midOffsetOf(s)), msgs = [], sent = { ...(st.sent || {}) };
    // 1) level touch: once per level per trading day, at most one batch per 10 min
    const snap = s.levels, day = sessionDate(teh(now)), age = A.snapAgeMin(snap, nowMs);
    if (snap && age !== null && age < 60 && !(nowMs - (Number(st.level_alert_ms) || 0) < 10 * 60000)) {
      const since = Math.max(Number(st.tick_ms) || 0, nowMs - 10 * 60000) - 60000, o = q.bidOff;
      const bars = mkt.m1B.filter((b) => b[0] >= since).map((b) => [b[0], b[1] + o, b[2] + o, b[3] + o, b[4] + o]);
      const la = A.levelAlerts(A.snapLevels(A.rebaseSnap(snap, A.levelOffset(s))), bars, { day, sent, snapAtMs: A.tehMs(snap.computed_at_tehran) });
      for (const x of la) { msgs.push(x.text); sent[x.key] = nowMs; }
      if (la.length) st.level_alert_ms = nowMs;
    }
    // 2) M15 / H1 trend change on completed bars, once per change
    const ct = A.trendsOf(mkt, "closed"), cur = { M15: ct.M15, H1: ct.H1 };
    msgs.push(...A.trendAlerts(st.trend, cur, A.trendSummary(ct), nowMs));
    st.trend = cur;
    // 3) volatility: entering "too volatile" / "too quiet", each at most once an hour
    const v = A.volState(A.withLive(mkt.native.M5, mkt.m1B, A.TF_MS.M5).closed, nowMs);
    if (v) {
      const va = { ...(st.vol_alert || {}) };
      if (v.state !== (st.vol || {}).state && v.state !== "normal" && nowMs - (Number(va[v.state]) || 0) > 3.6e6) {
        msgs.push(A.volAlert(v, nowMs)); va[v.state] = nowMs; st.vol_alert = va;
      }
      st.vol = { state: v.state, at: nowMs };
    }
    // 4) major news a few minutes ahead
    for (const n of A.newsAlerts(row.news, nowMs, sent)) { msgs.push(n.text); for (const k of n.keys) sent[k] = nowMs; }
    st.sent = Object.fromEntries(Object.entries(sent).filter(([, t]) => nowMs - Number(t) < 3 * 864e5));
    st.tick_ms = nowMs;
    await mutate(async (x) => { x.assist = { ...(x.assist || {}), ...st }; return true; });   // dedup first: a retry never repeats
    for (const m of msgs) { try { if (await send(env, m)) out.sent++; } catch { /* next alert */ } }
    return Response.json(out);
  }

  async function onTelegram(req) {
    const env = await secrets();
    if (!env.TELEGRAM_BOT_TOKEN || (req.headers.get("x-telegram-bot-api-secret-token") || "") !== env.WEBHOOK)
      return new Response("forbidden", { status: 403 });
    const u = await req.json();
    if (u.channel_post || u.edited_channel_post) return new Response("ok");
    if (u.callback_query) return await onCallback(env, u);
    const m = u.message || {};
    const chat = m.chat || {};
    const text = (m.text || "").trim();
    // Groups: only the «⬩ Z A R V A ⬩» group (bot_state.channel_id), only GROUP_CMDS, any member, read-only, cooldown per command.
    if (["group", "supergroup"].includes(chat.type)) return await onGroup(env, u, chat, text);
    // Everything else: commands only from the owner's private chat. Never reply anywhere else.
    if (chat.type === "channel") return new Response("ok");
    if (String(chat.id || "") !== CHAT_ID || !text.startsWith("/")) return new Response("ok");
    const res = await mutate(async (s) => {
      if ((s.seen_updates || []).includes(u.update_id)) return null;   // Telegram retry
      s.seen_updates = [...(s.seen_updates || []), u.update_id].slice(-50);
      const r = handle(s, text, teh(), clock());
      if (r.assist) return r;
      if (r.queue) {
        // a different command always gets its own run (a run already in progress may have pulled the state
        // before it was queued); only a repeat of a command that is still pending and was dispatched < 90 s ago is skipped
        // a pending group request answers only the group, so the owner always gets an item of their own
        const already = s.pending_cmds.some((x) => x.cmd === r.queue && x.origin !== "group");
        if (!already) s.pending_cmds.push({ id: u.update_id, cmd: r.queue, at: teh().full });
        r.recent = already && !!s.last_dispatch && Date.now() - s.last_dispatch < 90000;
        if (!r.recent) s.last_dispatch = Date.now();
      } else {
        r.mirror = channelChat(s);
      }
      return r;
    });
    if (!res) return new Response("ok");
    if (res.assist) {   // /setup /trend /e: live price at command time; owner's private chat only, never mirrored
      let msg;
      try { msg = await onAssist(res.assist, { group: false }); }
      catch (e) { console.error("assist:", String(e && e.message || e)); msg = "**⚠️ جواب آماده نشد**\n~~چند دقیقه‌ی دیگر دوباره بفرستید~~"; }
      if (msg) await send(env, msg);
      return new Response("ok");
    }
    if (res.calibrate) {
      let msg;
      try { msg = await onCalibrate(res.calibrate); }
      catch (e) { console.error("calibrate:", String(e && e.message || e)); msg = "**⚠️ ثبت نشد**\n~~ذخیره‌ی قیمت ممکن نشد؛ چند دقیقه‌ی دیگر دوباره بفرستید~~"; }
      await send(env, msg);   // owner's private chat only; never mirrored to the group
      return new Response("ok");
    }
    if (res.queue) {
      const d = res.recent ? { ok: true } : await dispatch(env, "command");
      await send(env, d.ok ? "**⏳ در حال بررسی…**\n~~جواب حدود یک دقیقه‌ی دیگر می‌رسد~~"
                           : "**⏳ در صف بررسی**\n~~جواب با بررسی خودکار بعدی می‌رسد~~");
      if (!d.ok) await mutate(async (s) => { s.last_dispatch = 0; s.last_dispatch_error = d.why; return true; });
    } else {
      await send(env, res.reply);
      const cmd = text.split(/\s+/)[0].split("@")[0].toLowerCase();
      const pub = (MIRROR.includes(cmd) && res.mirror) ? publicReply(cmd, res.reply) : null;
      if (pub) {
        try { await send(env, pub, res.mirror); } catch { /* a group failure must never break the owner's reply */ }
      }
    }
    return new Response("ok");
  }

  let BOT_USER = null;   // warm-instance cache of the bot's @username (for /levels@Name in groups)
  async function botUsername(env) {
    if (BOT_USER == null) {
      const r = await tg(env, "getMe", {});
      BOT_USER = String((r && r.ok && r.result && r.result.username) || "");
    }
    return BOT_USER;
  }

  // Group members («⬩ Z A R V A ⬩», formerly BAROBAX) may run GROUP_CMDS only. Replies are the group variants (publicReply / public_card):
  // no toman, no balance, no buttons. One answer per command per GROUP_COOLDOWN_MS; repeats are ignored silently.
  async function onGroup(env, u, chat, text) {
    const ok = new Response("ok");
    const head = text.split(/\s+/)[0] || "";
    if (!head.startsWith("/")) return ok;
    const [raw, at] = head.split("@");
    const cmd = GROUPS[raw.toLowerCase()];
    if (!cmd) return ok;
    if (at && at.toLowerCase() !== (await botUsername(env)).toLowerCase()) return ok;   // addressed to another bot
    const nowMs = clock().getTime();
    const res = await mutate(async (s) => {
      if (!channelChat(s) || String(chat.id) !== channelChat(s)) return null;   // other groups, or /groupoff
      if ((s.seen_updates || []).includes(u.update_id)) return null;
      s.seen_updates = [...(s.seen_updates || []), u.update_id].slice(-50);
      s.group_cmd_at = s.group_cmd_at && typeof s.group_cmd_at === "object" ? s.group_cmd_at : {};
      if (nowMs - (Number(s.group_cmd_at[cmd]) || 0) < GROUP_COOLDOWN_MS) return null;
      s.group_cmd_at[cmd] = nowMs;
      const r = handle(s, cmd, teh(), clock());   // read-only: assist, reply or queue
      if (r.assist) return { assist: r.assist, chat: String(chat.id) };
      if (r.queue) {
        const already = s.pending_cmds.some((x) => x.cmd === r.queue);
        if (!already) s.pending_cmds.push({ id: u.update_id, cmd: r.queue, at: teh().full, origin: "group" });
        r.recent = already && !!s.last_dispatch && Date.now() - s.last_dispatch < 90000;
        if (!r.recent) s.last_dispatch = Date.now();
      }
      return { queue: r.queue, recent: r.recent, reply: r.reply, chat: String(chat.id) };
    });
    if (!res) return ok;
    if (res.assist) {   // group variant: no toman, no balance; errors are never posted to the group
      let msg = null;
      try { msg = await onAssist(res.assist, { group: true }); } catch (e) { console.error("assist group:", String(e && e.message || e)); }
      if (msg && !msg.startsWith("**⚠️")) { try { await send(env, msg, res.chat); } catch { /* never retry into the group */ } }
      return ok;
    }
    if (res.queue) {   // the GitHub run answers in the group (group variant only); no "checking" line, to keep the group quiet
      if (!res.recent) {
        const d = await dispatch(env, "command");
        if (!d.ok) await mutate(async (s) => { s.last_dispatch = 0; s.last_dispatch_error = d.why; return true; });
      }
      return ok;
    }
    const pub = publicReply(cmd, res.reply);
    if (pub) { try { await send(env, pub, res.chat); } catch { /* never retry into the group */ } }
    return ok;
  }

  async function onSetup(req, origin) {
    const b = await req.json(), out = {};
    if (b.telegram_token) { await rpc("bot_set_secret", { p_name: "telegram_bot_token", p_value: b.telegram_token }); out.telegram_token = "stored"; }
    if (b.gh_token) { await rpc("bot_set_secret", { p_name: "gh_dispatch_token", p_value: b.gh_token }); out.gh_token = "stored"; }
    SEC = null;
    const env = await secrets();
    if (b.set_webhook) {
      const hook = `${origin}/tg`;
      const r = await tg(env, "setWebhook", { url: hook, secret_token: env.WEBHOOK, allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false, max_connections: 1 });
      out.webhook = !!r.ok;
      const info = (await tg(env, "getWebhookInfo", {})).result || {};
      out.webhook_url_ok = info.url === hook; out.pending_update_count = info.pending_update_count;
      out.last_error = info.last_error_message || null;
    }
    if (b.set_commands) {
      out.commands = await syncMenus(env);
    }
    if (b.send_help) out.help_sent = await send(env, HELP);
    if (b.announce) {
      const s = normalize((await loadRow()).state);
      if (!s.announced_at && out.webhook_url_ok) {
        out.announced = await send(env, ANNOUNCE);
        if (out.announced) await mutate(async (x) => { x.announced_at = teh().full; return true; });
      }
    }
    return Response.json(out);
  }

  return async function app(req, jwks) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, "");
    // public origin of this function as Telegram/GitHub see it
    const origin = `${SB}/functions/v1/tg-bot`;
    try {
      if (p.endsWith("/tg") && req.method === "POST") return await onTelegram(req);
      if (p.endsWith("/tick") && req.method === "POST") return await onTick(req);
      if (p.endsWith("/state") || p.endsWith("/admin/setup")) {
        if (!(await verifyOidc(req, jwks))) return new Response("unauthorized", { status: 401 });
        if (p.endsWith("/admin/setup")) return await onSetup(req, origin);
        if (req.method === "GET") {
          const row = await loadRow();
          return Response.json({ state: normalize(row.state), news_windows: row.news || null });
        }
        const b = await req.json();
        const merged = await rpc("bot_merge", { p_patch: b.patch || {}, p_done: b.done_cmds || [], p_news: b.news_windows || null });
        try {
          const n = await storeSignals((b.patch || {}).signals_sent); if (merged && n) merged.signals_stored = n;
          const k = await storeTracking((b.patch || {}).signals_sent, clock().getTime()); if (merged && k) merged.signals_tracked = k;
        } catch (e) { console.error("signals:", String(e && e.message || e)); if (merged) merged.signals_error = true; }
        return Response.json(merged);
      }
      if (p.endsWith("/watch")) return Response.json(await watchEval());   // public tripwire, no prices/levels; v5.10 sends the alert card as a side effect
      if (p.endsWith("/health")) {   // public, read-only: lets a deploy be checked without touching Telegram
        const closed = weekendClosed(clock());
        return Response.json({ ok: true, service: "m5-gold-bot", build: BUILD, tehran: teh().full, market_closed: closed,
          ...(closed ? { closed_line: closedLine(clock()) } : {}) });
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      console.error("tg-bot error:", String(e && e.message || e));
      // a 200 to Telegram avoids endless retries of one bad update; GitHub sees 500 and fails loudly
      return new Response("error", { status: p.endsWith("/tg") ? 200 : 500 });
    }
  };
}
