/**
 * Score 0–100 (spec §8). Weights from config (score.weights; backtest overrides cross_confirm → 0 via effectiveWeights).
 * Each component is a 0..1 quality × its weight. Sub-formulas are interpretations (spec gives weights only); knobs in score_detail.
 */
import type { MarketCtx } from './context.js';
import type { Candidate } from './setups.js';
import { effectiveWeights, type ScoreWeights } from './score-weights.js';

export const lin = (x: number, a: number, b: number) => !Number.isFinite(x) ? 0 : Math.max(0, Math.min(1, (x - a) / (b - a)));
export type ScoreParts = Record<keyof ScoreWeights, number>;
export interface ScoreResult { total: number; parts: ScoreParts; max: number }

export function sessionQuality(asset: string, asOf: number, cfg: any): number {
  const S = cfg.score_detail, d = new Date(asOf), h = d.getUTCHours() + d.getUTCMinutes() / 60, dow = d.getUTCDay();
  const gold = cfg.veto_detail.gold_assets.includes(asset);
  if (!gold && (dow === 0 || dow === 6)) return S.session_weekend_frac;
  const [a, b] = gold ? S.session_full_hours_utc.GOLD : S.session_full_hours_utc.BTC;
  return h >= a && h <= b ? 1 : S.session_off_frac;
}

/** hidden divergence: price makes a higher low (long) than the prior extreme while RSI makes a lower low */
export function hiddenDivergence(ctx: MarketCtx, i: number, d: 1 | -1, lookback: number): boolean {
  const s = Math.max(0, i - lookback), e = i - 3; if (e <= s) return false;
  let j = s; for (let k = s; k <= e; k++) if (d > 0 ? ctx.c15[k].l < ctx.c15[j].l : ctx.c15[k].h > ctx.c15[j].h) j = k;
  const pNow = d > 0 ? ctx.c15[i].l : ctx.c15[i].h, pThen = d > 0 ? ctx.c15[j].l : ctx.c15[j].h;
  const rNow = ctx.ind15.rsi[i], rThen = ctx.ind15.rsi[j];
  return d * (pNow - pThen) > 0 && d * (rNow - rThen) < 0;
}

export function scoreCandidate(ctx: MarketCtx, c: Candidate, asOf: number, cfg: any, mode: 'live' | 'backtest', crossConfirm = 0): ScoreResult {
  const W = effectiveWeights(cfg, mode), S = cfg.score_detail, V = cfg.veto_detail, i = c.i, d = c.dir, a = ctx.atr15[i];
  const h1 = ctx.h1At[i], h4 = ctx.h4At[i], close = ctx.c15[i].c;
  // trend: 1h (aligned + EMA50/200 separation) and 4h (aligned + distance from EMA50)
  let f1 = 0, f4 = 0;
  if (h1 >= 0) {
    const e50 = ctx.ind1h.ema[50][h1], e200 = ctx.ind1h.ema[200][h1], a1 = ctx.ind1h.atr[h1];
    if (d * (e50 - e200) > 0 && d * (close - e50) > 0) f1 = 0.5 + 0.5 * lin(d * (e50 - e200) / a1, 0, S.trend_sep_full_atr1h);
  }
  if (h4 >= 0) {
    const e50 = ctx.ind4h.ema[50][h4], a4 = ctx.ind4h.atr[h4];
    if (d * (close - e50) > 0) f4 = 0.5 + 0.5 * lin(d * (close - e50) / a4, 0, S.trend_dist_full_atr4h);
  }
  const q: ScoreParts = {
    trend: 0.5 * f1 + 0.5 * f4,
    node_strength: Math.max(0, Math.min(1, c.zone.strength / 100)),
    breakout: c.setup === 'A' && c.breakout
      ? (lin(c.breakout.closeBeyondAtr, cfg.setup.breakout_min_close_atr, S.breakout_close_full_atr) + lin(c.breakout.bodyPct, cfg.setup.breakout_body_pct, S.breakout_body_full)
        + lin(c.breakout.volRatio, cfg.setup.breakout_volume_mult, S.breakout_vol_full)) / 3
      : 1 - lin(c.emaDistAtr ?? Infinity, 0, cfg.setup_detail.b_ema_max_dist_atr),          // B: node/EMA confluence
    retest: 0.5 * (c.confirm.engulfing ? 1 : lin(c.confirm.wickPct, 0, S.retest_wick_full))
      + 0.5 * (1 - lin(c.confirm.penetration, 0, c.zone.high - c.zone.low)),              // shallow touch of the edge = best; reaching the far edge = 0
    volume: lin(1 - c.confirm.pullbackVol / c.confirm.refVol, 0, 1 - S.volume_ratio_full),
    momentum: S.momentum_split[0] * (1 - lin(Math.abs(c.confirm.rsi - (d > 0 ? S.rsi_center : 100 - S.rsi_center)), 0, S.rsi_halfwidth))
      + S.momentum_split[1] * (hiddenDivergence(ctx, i, d, S.divergence_lookback) ? 1 : 0),
    vol_regime: (() => { const r = a / ctx.atrSma[i], [lo, hi] = S.vol_regime_band;
      return r >= lo && r <= hi ? 1 : r < lo ? lin(r, V.atr_regime_min, lo) : 1 - lin(r, hi, V.atr_regime_max); })(),
    session: sessionQuality(ctx.asset, asOf, cfg),
    cross_confirm: Math.max(0, Math.min(1, crossConfirm)),
  };
  const parts = {} as ScoreParts; let total = 0, max = 0;
  for (const k of Object.keys(W) as (keyof ScoreWeights)[]) { parts[k] = W[k] * q[k]; total += parts[k]; max += W[k]; }
  if (S.normalize_missing_weights && max > 0 && max !== 100) { const f = 100 / max; for (const k of Object.keys(parts) as (keyof ScoreWeights)[]) parts[k] *= f; total *= f; max = 100; }
  return { total, parts, max };
}

/** Threshold for this candidate: base 75; BTC weekend 80; setup B 80 (max of applicable). */
export function thresholdFor(asset: string, setup: 'A' | 'B', asOf: number, cfg: any): number {
  let t = cfg.score.threshold;
  const dow = new Date(asOf).getUTCDay();
  if (cfg.veto_detail.weekend_assets.includes(asset) && (dow === 0 || dow === 6)) t = Math.max(t, cfg.score.weekend_threshold);
  if (setup === 'B') t = Math.max(t, cfg.setup_detail.b_min_score);
  return t;
}
