/**
 * research-2 random controls (same construction as research 1 / src/node/gate.ts, generalised to the base timeframe):
 * every real signal becomes a geometry template (levels in ATR of the base TF relative to the signal-bar close); a control run
 * places one trade per template at a random eligible bar of the same regime stratum (UTC hour × ADX bucket × volatility
 * bucket), direction 50/50 (A) or from the 1h-role + 4h-role trend rule (B), simulated alone with the same trade layer,
 * management, flags (maker / market) and costs. 1000 runs, fixed seeds.
 */
import type { Dir } from '../core/setups.js';
import { trend1hOk, trend4hOk } from '../core/setups.js';
import { newsBlocked, isGoldClosed, type NewsEvent } from '../core/veto.js';
import { mulberry32, mean } from '../core/metrics.js';
import { adxBucket, volBucket, pools, poolFor, type BarInfo } from '../node/gate.js';
import type { Levels } from '../core/signal-build.js';
import type { TfCtx } from './tf.js';
import { newTradeTf, stepBaseBar, finishAt, netFromEvents, preCostR, m1Bars, type M1Src, type CostSet, type TradeFlags } from './trade.js';

export interface Template { off: number[]; weights: [number, number, number] }   // [E1,E2,E3,SL,TP1,TP2,TP3] in ATR, direction-normalised
export const adxOf = (ctx: TfCtx, i: number, which: 'mid' | 'base') => which === 'base' ? ctx.ind15.adx[i] : (ctx.h1At[i] >= 0 ? ctx.ind1h.adx[ctx.h1At[i]] : NaN);

export function templateOf(ctx: TfCtx, i: number, dir: Dir, lv: { entries: number[]; sl: number; tp: number[]; weights: [number, number, number] }): Template {
  const C = ctx.c15[i].c, A = ctx.atr15[i];
  return { off: [...lv.entries, lv.sl, ...lv.tp].map((x) => dir * (x - C) / A), weights: lv.weights };
}
export function levelsAt(ctx: TfCtx, i: number, dir: Dir, tp: Template): Levels {
  const C = ctx.c15[i].c, A = ctx.atr15[i], p = tp.off.map((o) => C + dir * o * A), w = tp.weights;
  const entries: [number, number, number] = [p[0], p[1], p[2]], avg = entries[0] * w[0] + entries[1] * w[1] + entries[2] * w[2], risk = dir * (avg - p[3]);
  return { entries, weights: w, avgEntry: avg, sl: p[3], risk, riskAtr: risk / A, tp: [p[4], p[5], p[6]], tpR: [p[4], p[5], p[6]].map((x) => dir * (x - avg) / risk) as any, roomR: Infinity };
}
export interface Outcome { filled: boolean; rNet: number; rPre: number; tp1: boolean; exit: string }
/** One trade alone from the close of bar iSig until closed or bar iEnd. */
export function simulateAlone(ctx: TfCtx, m1: M1Src, iSig: number, dir: Dir, lv: Levels, flags: TradeFlags, costs: CostSet, iEnd: number, cfg: any): Outcome {
  const signalTs = ctx.c15[iSig].ts + ctx.baseMs;
  const t = newTradeTf('x', ctx.asset, 'A', dir, 0, signalTs, lv, ctx.c15[iSig].c, ctx.baseMs, cfg, flags);
  for (let i = iSig + 1; i <= iEnd && t.state !== 'CLOSED'; i++) stepBaseBar(t, ctx.c15, ctx.ind15.ema[20], i, m1Bars(m1, ctx.c15[i].ts, ctx.baseMs), ctx.baseMs, costs.exit, cfg);
  if (t.state !== 'CLOSED') finishAt(t, ctx.c15[iEnd].c, ctx.c15[iEnd].ts + ctx.baseMs, costs.exit);
  const filled = t.activatedTs !== null && t.exit !== 'END';
  return { filled, rNet: filled ? netFromEvents(t, costs) : 0, rPre: filled ? preCostR(t) : 0, tp1: t.tpHit[0], exit: t.exit! };
}

/** Eligible bars (inside [from,to], warm, news not blocked, gold open, ATR/ADX valid), stratum key and trend direction. */
export function barInfoTf(ctx: TfCtx, from: number, to: number, warm: number, news: NewsEvent[], cfg: any, adxTf: 'mid' | 'base'): BarInfo {
  const n = ctx.c15.length, eligible = new Uint8Array(n), key = new Int32Array(n).fill(-1), trendDir = new Int8Array(n), gold = cfg.veto_detail.gold_assets.includes(ctx.asset);
  for (let i = warm; i < n; i++) {
    const asOf = ctx.c15[i].ts + ctx.baseMs; if (asOf < from || asOf > to) continue;
    const adx = adxOf(ctx, i, adxTf), vr = ctx.atr15[i] / ctx.atrSma[i];
    if (!Number.isFinite(adx) || !Number.isFinite(vr) || !(ctx.atr15[i] > 0)) continue;
    if (newsBlocked(asOf, news, cfg) || (gold && isGoldClosed(asOf, cfg))) continue;
    eligible[i] = 1; key[i] = keyOf(ctx, i, adxTf);
    trendDir[i] = trend1hOk(ctx, i, 1) && trend4hOk(ctx, i, 1) ? 1 : trend1hOk(ctx, i, -1) && trend4hOk(ctx, i, -1) ? -1 : 0;
  }
  return { eligible, key, trendDir };
}
export const keyOf = (ctx: TfCtx, i: number, adxTf: 'mid' | 'base') => new Date(ctx.c15[i].ts).getUTCHours() * 100 + adxBucket(adxOf(ctx, i, adxTf)) * 10 + volBucket(ctx.atr15[i] / ctx.atrSma[i]);
export { pools, poolFor };
export const repRng = (ctl: 'A' | 'B', rep: number, seeds: { A: number; B: number }) => mulberry32((ctl === 'A' ? seeds.A : seeds.B) * 1000 + rep);

/** One-sided p-value: share of control runs whose mean is >= the real mean (with +1 smoothing). */
export function pValue(real: number, runMeans: number[]): number { return (1 + runMeans.filter((x) => x >= real).length) / (runMeans.length + 1); }
/** Holm step-down adjusted p-values (same order as input). */
export function holm(p: number[]): number[] {
  const m = p.length, ord = p.map((x, k) => [x, k] as [number, number]).sort((a, b) => a[0] - b[0]), adj = new Array(m).fill(1);
  let run = 0;
  ord.forEach(([x, k], j) => { run = Math.max(run, Math.min(1, (m - j) * x)); adj[k] = run; });
  return adj;
}
export { mean };
