/**
 * Veto filters (spec §7). Every veto is evaluated (no short-circuit) so the backtest can count hits per veto.
 * Time-based checks use the signal time = close of the confirmation bar (asOf), UTC.
 */
import type { MarketCtx } from './context.js';
import type { Candidate } from './setups.js';
import type { Levels } from './signal-build.js';
import { MS } from './time.js';

export type VetoId = 'counter_trend_4h' | 'adx_1h' | 'news' | 'gold_hours' | 'atr_regime' | 'rr_tp2' | 'risk_atr' | 'dedup' | 'circuit_breaker';
export interface NewsEvent { ts: number; currency: string; impact: string; title: string; /** A16: false = date/time not confirmed by the official source */ confirmed?: boolean }
export interface RiskState { consecutiveLosses: number; dayLossR: number; dayKey: number /* UTC day start ms */ }
export interface VetoInput { ctx: MarketCtx; cand: Candidate; lv: Levels; asOf: number; lastSignalTs: number | null; news: NewsEvent[]; risk: RiskState;
  /** step 4 (trade simulator / signal manager present): a PENDING or ACTIVE trade exists on this asset. undefined = detection-only mode */
  active?: boolean; lastSignalDir?: 1 | -1 | null }

export function isGoldClosed(asOf: number, cfg: any): boolean {
  const V = cfg.veto_detail, d = new Date(asOf), dow = d.getUTCDay(), hm = d.getUTCHours() + d.getUTCMinutes() / 60;
  const [h0, h1] = cfg.filters.xau_hours_utc as number[];
  if (hm < h0 || hm > h1) return true;
  // weekly close Fri 19:00 → Sun 22:00 UTC
  const wk = (x: number, h: number) => x * 24 + h, t = wk(dow, hm);
  const c = wk(V.gold_week_close.dow, V.gold_week_close.hour), o = wk(V.gold_week_open.dow, V.gold_week_open.hour);
  return c > o ? (t >= c || t < o) : (t >= c && t < o);
}
export function newsBlocked(asOf: number, news: NewsEvent[], cfg: any): boolean {
  const F = cfg.filters, kw: string[] = cfg.veto_detail.news_impact_keywords;
  return news.some((n) => n.impact.toLowerCase() === 'high' && kw.some((k) => n.title.toLowerCase().includes(k.toLowerCase()))
    && asOf >= n.ts - F.news_block_before_min * MS.minute && asOf <= n.ts + F.news_block_after_min * MS.minute);
}
export function circuitBroken(r: RiskState, asOf: number, cfg: any): boolean {
  const today = Math.floor(asOf / MS.day) * MS.day;
  if (r.dayKey !== today) return false;                  // the stop lasts until 00:00 UTC
  return r.consecutiveLosses >= cfg.filters.max_consecutive_losses || r.dayLossR >= cfg.filters.daily_loss_r;
}

export function evaluateVetoes(v: VetoInput, cfg: any): VetoId[] {
  const { ctx, cand, lv, asOf } = v, i = cand.i, d = cand.dir, F = cfg.filters, V = cfg.veto_detail, hits: VetoId[] = [];
  const h4 = ctx.h4At[i], h1 = ctx.h1At[i];
  const e4 = h4 >= 0 ? ctx.ind4h.ema[50][h4] : NaN;
  if (!Number.isFinite(e4) || d * (ctx.c15[i].c - e4) <= 0) hits.push('counter_trend_4h');
  const adx = h1 >= 0 ? ctx.ind1h.adx[h1] : NaN;
  if (!(adx >= F.adx_1h_min)) hits.push('adx_1h');
  if (newsBlocked(asOf, v.news, cfg)) hits.push('news');
  if (V.gold_assets.includes(ctx.asset) && isGoldClosed(asOf, cfg)) hits.push('gold_hours');
  const ar = ctx.atr15[i] / ctx.atrSma[i];
  if (!Number.isFinite(ar) || ar > V.atr_regime_max || ar < V.atr_regime_min) hits.push('atr_regime');
  const room = V.rr_room_check === 'nearest_opposing_node' ? lv.roomR : Infinity;   // 'tp2_only' = check TP2 as built (≥1.8R by construction)
  if (!(lv.risk > 0) || room < F.min_rr_tp2 || lv.tpR[1] < F.min_rr_tp2) hits.push('rr_tp2');
  if (!(lv.risk > 0) || lv.riskAtr > F.max_risk_atr) hits.push('risk_atr');
  const recent = v.lastSignalTs !== null && cand.ts - v.lastSignalTs < V.dedup_bars * 15 * MS.minute;
  if (v.active === undefined ? recent                                       // detection-only (step 3): any signal on the asset in the last 8 bars
    : (v.active || (recent && v.lastSignalDir === cand.dir))) hits.push('dedup'); // spec §7: active/pending on the asset, or same direction in the last 8 bars
  if (circuitBroken(v.risk, asOf, cfg)) hits.push('circuit_breaker');
  return hits;
}

/** Feed one CLOSED trade into the circuit-breaker state (spec §7: 3 losses in a row or −3R in the UTC day → stop until 00:00 UTC).
 * A new UTC day resets the day's R; a consecutive-loss streak that already tripped the breaker is reset at the day change
 * (the stop was served). Loss = net result (after costs) < 0. */
export function applyTradeResult(r: RiskState, closeTs: number, rNet: number, cfg: any): RiskState {
  const day = Math.floor(closeTs / MS.day) * MS.day;
  if (day !== r.dayKey) { r.dayKey = day; r.dayLossR = 0; if (r.consecutiveLosses >= cfg.filters.max_consecutive_losses) r.consecutiveLosses = 0; }
  if (rNet < 0) r.consecutiveLosses++; else r.consecutiveLosses = 0;
  r.dayLossR = Math.max(0, r.dayLossR - rNet);      // net day loss in R (positive when losing)
  return r;
}
