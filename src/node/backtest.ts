// NODE-ONLY step-4 backtest driver. Same core code as the live Worker: stepEngine (detection/vetoes/score) + signal manager
// (sim.ts staged entries/exits on 1m bars) + shared circuit breaker. Never runs on Workers.
// Per 15m bar t (all assets of the set, in this order): 1m bars of t → 15m close (validity/time stop/trailing) → settle
// (closed trades → breaker) → engine at t (active flag from the manager) → new signals become PENDING from t+15m.
import type { Candle } from '../core/types.js';
import { buildCtx, type MarketCtx } from '../core/context.js';
import { stepEngine, initialState, decide, type EngineState, type Scored } from '../core/engine.js';
import { initialManager, onM1, onMissing1m, onBar15, settle, activeOn, open, closeAll, type ManagerState } from '../core/manager.js';
import { trailLevel, type Trade, type CostProfile } from '../core/sim.js';
import type { NewsEvent, VetoId } from '../core/veto.js';
import type { NodeZone } from '../core/nodes.js';
import { MS } from '../core/time.js';
import { load15, htf, M1Store, type SrcId } from './bt-data.js';

export interface AssetSpec { asset: string; src: SrcId; sym: string }
export interface Loaded { spec: AssetSpec; ctx: MarketCtx; m1: M1Store; cost: CostProfile; idx: Map<number, number> }
export function loadAsset(spec: AssetSpec, cfg: any, withM1 = true): Loaded {
  const c15 = load15(spec.src, spec.sym, cfg), { c1h, c4h } = htf(c15);
  const ctx = buildCtx(spec.asset, c15, c1h, c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
  const idx = new Map<number, number>(); c15.forEach((k, i) => idx.set(k.ts, i));
  return { spec, ctx, m1: withM1 ? new M1Store(spec.src, spec.sym) : (null as any), cost: cfg.sim.cost_profiles[spec.src], idx };
}
export interface Funnel { candidates: number; trend1h: number; noVeto: number; aboveThr: number; signals: number; vetoHits: Partial<Record<VetoId, number>>; onlyVeto: Partial<Record<VetoId, number>> }
export interface Collected { asset: string; i: number; asOf: number; scored: Scored[]; nodes: NodeZone[] }
export interface BtResult { trades: Trade[]; funnel: Record<string, Funnel>; from: number; to: number; m1Bars: Record<string, number>; missing1mBars: Record<string, number>; collected?: Collected[] }

const warm = 900;   // first engine bar index per asset (EMA200 on 1h + node windows), as in step 3
export function runBacktest(L: Loaded[], cfg: any, o: { from: number; to: number; news: NewsEvent[]; detectionOnly?: boolean; collect?: boolean }): BtResult {
  const m: ManagerState = initialManager(); const st: Record<string, EngineState> = {};
  const funnel: Record<string, Funnel> = {}, trades: Trade[] = [], m1Bars: Record<string, number> = {}, missing: Record<string, number> = {};
  const collected: Collected[] = [];
  for (const a of L) { st[a.spec.asset] = initialState(); funnel[a.spec.asset] = { candidates: 0, trend1h: 0, noVeto: 0, aboveThr: 0, signals: 0, vetoHits: {}, onlyVeto: {} }; m1Bars[a.spec.asset] = 0; missing[a.spec.asset] = 0; }
  const times = [...new Set(L.flatMap((a) => a.ctx.c15.map((k) => k.ts)))].filter((t) => t >= o.from - 60 * 15 * MS.minute && t <= o.to).sort((a, b) => a - b);
  for (const ts of times) {
    const here = L.map((a) => ({ a, i: a.idx.get(ts) })).filter((x) => x.i !== undefined) as { a: Loaded; i: number }[];
    if (!o.detectionOnly) {
      for (const { a, i } of here) {
        const bar = a.ctx.c15[i], has = m.trades.some((t) => t.asset === a.spec.asset);
        if (!has) continue;
        const k1 = a.m1.bars15(ts);
        if (k1.length) { m1Bars[a.spec.asset] += k1.length; for (const k of k1) onM1(m, a.spec.asset, k, a.cost, cfg); }
        else { missing[a.spec.asset]++; onMissing1m(m, a.spec.asset, bar, a.cost, cfg); }
      }
      for (const { a, i } of here) {
        const e20 = a.ctx.ind15.ema[20][i];
        onBar15(m, a.spec.asset, a.ctx.c15[i], (d) => trailLevel(a.ctx.c15, e20, i, d, cfg.sim.tp3_trail.lookback_bars), a.cost, cfg);
      }
      trades.push(...settle(m, cfg));
    }
    for (const { a, i } of here) {
      if (i < warm) continue;
      const s = st[a.spec.asset]; s.risk = m.risk;                       // one breaker for the whole set
      const r = stepEngine(a.ctx, i, s, cfg, { mode: 'backtest', news: o.news, active: o.detectionOnly ? undefined : activeOn(m, a.spec.asset) });
      const rec = ts >= o.from;                                          // the first 60 bars only warm the engine state
      if (o.collect && r.scored.length) collected.push({ asset: a.spec.asset, i, asOf: ts + 15 * MS.minute, scored: r.scored, nodes: r.nodes });
      for (const e of r.evaluated) {
        if (!rec) continue;
        const f = funnel[a.spec.asset]; f.candidates++;
        if (e.trend1h) f.trend1h++; if (!e.vetoes.length) f.noVeto++; if (e.score.total >= e.threshold) f.aboveThr++;
        for (const v of e.vetoes) f.vetoHits[v] = (f.vetoHits[v] ?? 0) + 1;
        if (e.vetoes.length === 1 && e.trend1h && e.score.total >= e.threshold) f.onlyVeto[e.vetoes[0]] = (f.onlyVeto[e.vetoes[0]] ?? 0) + 1;
        if (e.signal) { f.signals++; if (!o.detectionOnly) open(m, e, cfg); }
      }
    }
  }
  if (!o.detectionOnly) {
    const last: Record<string, number> = {}, costs: Record<string, CostProfile> = {};
    for (const a of L) { const k = a.ctx.c15[a.ctx.c15.length - 1]; last[a.spec.asset] = k.c; costs[a.spec.asset] = a.cost; }
    trades.push(...closeAll(m, last, o.to + 15 * MS.minute, costs));
  }
  return { trades, funnel, from: o.from, to: o.to, m1Bars, missing1mBars: missing, collected: o.collect ? collected : undefined };
}

/**
 * Walk-forward replay: the SAME loop as runBacktest, but the per-bar scan (nodes, setups, scores — independent of the four tuned
 * parameters except the retest window) is taken from a collected run, and only decide() (levels, vetoes, threshold) + the trade
 * simulator run per parameter set. Verified equal to runBacktest for the locked v1 parameters (scripts/walk-forward.ts).
 */
export function replayBacktest(L: Loaded[], col: Map<string, Map<number, Collected>>, cfg: any, o: { from: number; to: number; news: NewsEvent[] }): Trade[] {
  const m: ManagerState = initialManager(); const st: Record<string, EngineState> = {}; const trades: Trade[] = [];
  for (const a of L) st[a.spec.asset] = initialState();
  const times = [...new Set(L.flatMap((a) => a.ctx.c15.map((k) => k.ts)))].filter((t) => t >= o.from - 60 * 15 * MS.minute && t <= o.to).sort((a, b) => a - b);
  for (const ts of times) {
    const here = L.map((a) => ({ a, i: a.idx.get(ts) })).filter((x) => x.i !== undefined) as { a: Loaded; i: number }[];
    for (const { a, i } of here) {
      if (!m.trades.some((t) => t.asset === a.spec.asset)) continue;
      const k1 = a.m1.bars15(ts);
      if (k1.length) for (const k of k1) onM1(m, a.spec.asset, k, a.cost, cfg); else onMissing1m(m, a.spec.asset, a.ctx.c15[i], a.cost, cfg);
    }
    for (const { a, i } of here) { const e20 = a.ctx.ind15.ema[20][i]; onBar15(m, a.spec.asset, a.ctx.c15[i], (d) => trailLevel(a.ctx.c15, e20, i, d, cfg.sim.tp3_trail.lookback_bars), a.cost, cfg); }
    trades.push(...settle(m, cfg));
    for (const { a, i } of here) {
      if (i < warm) continue;
      const c = col.get(a.spec.asset)!.get(i); if (!c) continue;
      const s = st[a.spec.asset]; s.risk = m.risk;
      const ev = decide(a.ctx, i, c.asOf, c.scored, c.nodes, s, cfg, { mode: 'backtest', news: o.news, active: activeOn(m, a.spec.asset) });
      if (ts >= o.from) for (const e of ev) if (e.signal) open(m, e, cfg);
    }
  }
  const last: Record<string, number> = {}, costs: Record<string, CostProfile> = {};
  for (const a of L) { const k = a.ctx.c15[a.ctx.c15.length - 1]; last[a.spec.asset] = k.c; costs[a.spec.asset] = a.cost; }
  trades.push(...closeAll(m, last, o.to + 15 * MS.minute, costs));
  return trades;
}
