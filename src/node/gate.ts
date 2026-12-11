/**
 * Research pre-registration 1, gate 1 (DECISIONS.md R2/R4). NODE-ONLY diagnostics on already-seen data.
 *  - simulateLevels: one trade, alone, with the SAME sim.ts functions and the same per-bar order as runBacktest
 *    (1m bars of the bar → onBar15Close with the TP3 trail). Pre-cost R from the raw event prices; post-cost R = rNet.
 *  - templates: geometry of each real signal in ATR15 units relative to the signal-bar close (R multiples preserved).
 *  - regime strata: (UTC hour, ADX1h bucket, ATR15/SMA50 bucket); eligibility: range, warm-up, news, gold hours.
 *  - controls: A = random direction 50/50; B = direction from the strategy's own 1h+4h trend rule at the random bar.
 */
import type { MarketCtx } from '../core/context.js';
import { newTrade, stepM1, stepBarNo1m, onBar15Close, closeAtEnd, trailLevel, type CostProfile, type Trade } from '../core/sim.js';
import type { Levels } from '../core/signal-build.js';
import { trend1hOk, trend4hOk, type Dir } from '../core/setups.js';
import { newsBlocked, isGoldClosed, type NewsEvent } from '../core/veto.js';
import { mulberry32, mean } from '../core/metrics.js';
import { MS } from '../core/time.js';

const Q = 15 * MS.minute;
export interface M1Like { bars15(ts: number): { ts: number; o: number; h: number; l: number; c: number; v: number }[] }
export interface Outcome { filled: boolean; nFilled: number; rPre: number; rNet: number; exit: string; tp1: boolean }

export interface Geo { entries: [number, number, number]; weights: [number, number, number]; sl: number; tp: [number, number, number] }
export function levelsOf(g: Geo, dir: Dir): Levels {
  const avg = g.entries[0] * g.weights[0] + g.entries[1] * g.weights[1] + g.entries[2] * g.weights[2], risk = dir * (avg - g.sl);
  return { entries: g.entries, weights: g.weights, avgEntry: avg, sl: g.sl, risk, riskAtr: NaN, tp: g.tp, tpR: g.tp.map((x) => dir * (x - avg) / risk) as any, roomR: Infinity };
}
/** Pre-cost R from the raw event prices (fills and exits); costs never change the path. */
export function preCostR(t: Trade): number {
  let x = 0;
  for (const e of t.events) {
    if (e.qty === undefined) continue;
    x += (e.type.startsWith('FILL_') ? -1 : 1) * e.qty * e.price;
  }
  return t.dir * x;
}
/** Simulate one trade from signalTs (= close of signal bar iSig) until closed or the end bar iEnd (inclusive). */
export function simulateLevels(ctx: MarketCtx, ema20: number[], m1: M1Like, cost: CostProfile, cfg: any, iSig: number, dir: Dir, g: Geo, iEnd: number, endPx: number): Outcome {
  const signalTs = ctx.c15[iSig].ts + Q;
  const t = newTrade('x', ctx.asset, 'A', dir, 0, signalTs, levelsOf(g, dir), cfg);
  for (let i = iSig + 1; i <= iEnd && (t.state as string) !== 'CLOSED'; i++) {
    const bar = ctx.c15[i], k1 = m1.bars15(bar.ts);
    if (k1.length) { for (const k of k1) { stepM1(t, k, cost, cfg); if ((t.state as string) === 'CLOSED') break; } }
    else stepBarNo1m(t, bar, cost, cfg);
    if ((t.state as string) !== 'CLOSED') onBar15Close(t, bar, trailLevel(ctx.c15, ema20[i], i, dir, cfg.sim.tp3_trail.lookback_bars), cost, cfg);
  }
  if (t.state !== 'CLOSED') closeAtEnd(t, endPx, ctx.c15[iEnd].ts + Q, cost);
  const filled = t.activatedTs !== null && t.exit !== 'END';
  return { filled, nFilled: t.filled.filter(Boolean).length, rPre: filled ? preCostR(t) : 0, rNet: filled ? t.rNet! : 0, exit: t.exit!, tp1: t.tpHit[0] };
}

/** Geometry template of a real signal (offsets in ATR15 from the signal-bar close, direction-normalised). */
export interface Template { off: number[]; weights: [number, number, number] }   // off = [E1,E2,E3,SL,TP1,TP2,TP3]
export function templateOf(ctx: MarketCtx, i: number, dir: Dir, g: Geo): Template {
  const C = ctx.c15[i].c, A = ctx.atr15[i];
  return { off: [...g.entries, g.sl, ...g.tp].map((x) => dir * (x - C) / A), weights: g.weights };
}
export function geoAt(ctx: MarketCtx, i: number, dir: Dir, tp: Template): Geo {
  const C = ctx.c15[i].c, A = ctx.atr15[i], p = tp.off.map((o) => C + dir * o * A);
  return { entries: [p[0], p[1], p[2]], weights: tp.weights, sl: p[3], tp: [p[4], p[5], p[6]] };
}

export const adxBucket = (x: number) => x < 18 ? 0 : x < 25 ? 1 : x < 35 ? 2 : 3;
export const volBucket = (x: number) => x < 0.8 ? 0 : x <= 1.5 ? 1 : 2;
export interface BarInfo { eligible: Uint8Array; key: Int32Array; trendDir: Int8Array }
/** Per-bar regime key (hour*100 + adxB*10 + volB), eligibility and the 1h+4h trend direction (0 = none). */
export function barInfo(ctx: MarketCtx, from: number, to: number, warm: number, news: NewsEvent[], cfg: any): BarInfo {
  const n = ctx.c15.length, eligible = new Uint8Array(n), key = new Int32Array(n).fill(-1), trendDir = new Int8Array(n);
  const gold = cfg.veto_detail.gold_assets.includes(ctx.asset);
  for (let i = warm; i < n; i++) {
    const asOf = ctx.c15[i].ts + Q; if (asOf < from || asOf > to + Q) continue;
    const h1 = ctx.h1At[i], adx = h1 >= 0 ? ctx.ind1h.adx[h1] : NaN, vr = ctx.atr15[i] / ctx.atrSma[i];
    if (!Number.isFinite(adx) || !Number.isFinite(vr) || !(ctx.atr15[i] > 0)) continue;
    if (newsBlocked(asOf, news, cfg)) continue;
    if (gold && isGoldClosed(asOf, cfg)) continue;
    eligible[i] = 1; key[i] = new Date(asOf - Q).getUTCHours() * 100 + adxBucket(adx) * 10 + volBucket(vr);
    trendDir[i] = trend1hOk(ctx, i, 1) && trend4hOk(ctx, i, 1) ? 1 : trend1hOk(ctx, i, -1) && trend4hOk(ctx, i, -1) ? -1 : 0;
  }
  return { eligible, key, trendDir };
}
/** Regime key of the real signal bar (computed the same way, regardless of eligibility). */
export function keyOf(ctx: MarketCtx, i: number): number {
  const h1 = ctx.h1At[i]; return new Date(ctx.c15[i].ts).getUTCHours() * 100 + adxBucket(ctx.ind1h.adx[h1]) * 10 + volBucket(ctx.atr15[i] / ctx.atrSma[i]);
}
export interface Pools { byKey: Map<number, number[]>; byHourAdx: Map<number, number[]>; byHour: Map<number, number[]> }
export function pools(info: BarInfo, trendOnly: boolean): Pools {
  const p: Pools = { byKey: new Map(), byHourAdx: new Map(), byHour: new Map() };
  const add = (m: Map<number, number[]>, k: number, i: number) => { let a = m.get(k); if (!a) m.set(k, (a = [])); a.push(i); };
  for (let i = 0; i < info.eligible.length; i++) {
    if (!info.eligible[i] || (trendOnly && info.trendDir[i] === 0)) continue;
    const k = info.key[i]; add(p.byKey, k, i); add(p.byHourAdx, Math.floor(k / 10), i); add(p.byHour, Math.floor(k / 100), i);
  }
  return p;
}
/** Pool for a real signal's regime key, with the pre-registered fallbacks; level 0 = exact stratum. */
export function poolFor(p: Pools, k: number): { pool: number[]; level: number } {
  const a = p.byKey.get(k); if (a?.length) return { pool: a, level: 0 };
  const b = p.byHourAdx.get(Math.floor(k / 10)); if (b?.length) return { pool: b, level: 1 };
  const c = p.byHour.get(Math.floor(k / 100)); if (c?.length) return { pool: c, level: 2 };
  return { pool: [], level: 3 };
}
/** One control run: one random bar per template from its pool; direction 50/50 (A) or the trend direction (B). */
export function sampleRun(rnd: () => number, poolsPer: number[][], info: BarInfo, control: 'A' | 'B'): { i: number; dir: Dir }[] {
  return poolsPer.map((pool) => {
    const i = pool[Math.floor(rnd() * pool.length)];
    const dir: Dir = control === 'B' ? (info.trendDir[i] as Dir) : rnd() < 0.5 ? 1 : -1;
    return { i, dir };
  });
}
export const runSeed = (control: 'A' | 'B', rep: number) => (control === 'A' ? 20261211 : 20261212) * 1000 + rep;
export function repRng(control: 'A' | 'B', rep: number) { return mulberry32(runSeed(control, rep)); }

/** Δ = mean(real) − mean(control run means); 95% percentile bootstrap over real trades and control runs. */
export function diffCI(real: number[], runMeans: number[], reps = 10000, seed = 42) {
  const rnd = mulberry32(seed), n = real.length, m = runMeans.length, D: number[] = [];
  for (let b = 0; b < reps; b++) {
    let s = 0; for (let k = 0; k < n; k++) s += real[Math.floor(rnd() * n)];
    let u = 0; for (let k = 0; k < m; k++) u += runMeans[Math.floor(rnd() * m)];
    D.push(s / n - u / m);
  }
  D.sort((a, b) => a - b);
  const q = (p: number) => D[Math.min(D.length - 1, Math.max(0, Math.floor(p * D.length)))];
  const pct = runMeans.filter((x) => x <= mean(real)).length / m;
  return { diff: mean(real) - mean(runMeans), ci: [q(0.025), q(0.975)] as [number, number], percentile: pct };
}
