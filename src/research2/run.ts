/**
 * research-2 backtest loop (same order as stage-4 runBacktest, on BASE bars): for every base-bar close, across the assets of the
 * set: 1m bars of the bar for open trades → bar-close step → settle closed trades into the ONE shared circuit breaker →
 * decide at this bar → new trades become live from the next 1m bar. Signals at bar i use only bars <= i (scan/nodes/HTF closed).
 */
import type { Trade, CostProfile } from '../core/sim.js';
import type { NewsEvent } from '../core/veto.js';
import { applyTradeResult } from '../core/veto.js';
import type { TfCtx } from './tf.js';
import type { ScanBar, DecideState, ExtraFilter, PocCand } from './engine.js';
import { decideTf, pocVetoes, pocLevels } from './engine.js';
import { newTradeTf, stepBaseBar, finishAt, netFromEvents, m1Bars, type M1Src, type CostSet, type TradeFlags } from './trade.js';

export interface AssetRun { ctx: TfCtx; m1: M1Src; idx: Map<number, number>; scan?: Map<number, ScanBar>; poc?: Map<number, PocCand> }
export interface RunOpts { from: number; to: number; news: NewsEvent[]; costs: CostSet; flags: TradeFlags; extra?: ExtraFilter; mode: 'A' | 'P' }
export type RTrade = Trade & { C: number; iSig: number; rejected?: number };

export function runSet(A: AssetRun[], cfg: any, o: RunOpts): RTrade[] {
  const live: RTrade[] = [], done: RTrade[] = [], st: Record<string, DecideState> = {};
  const risk = { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 };
  for (const a of A) st[a.ctx.asset] = { lastSignalTs: null, lastSignalDir: null, risk };
  const baseMs = A[0].ctx.baseMs;
  const times = [...new Set(A.flatMap((a) => a.ctx.c15.map((k) => k.ts)))].filter((t) => t + baseMs > o.from - 60 * baseMs && t + baseMs <= o.to).sort((x, y) => x - y);
  const closed: RTrade[] = [];
  for (const ts of times) {
    const here = A.map((a) => ({ a, i: a.idx.get(ts) })).filter((x) => x.i !== undefined) as { a: AssetRun; i: number }[];
    for (const { a, i } of here) {
      const mine = live.filter((t) => t.asset === a.ctx.asset && t.state !== 'CLOSED'); if (!mine.length) continue;
      const k1 = m1Bars(a.m1, ts, baseMs);
      for (const t of mine) stepBaseBar(t, a.ctx.c15, a.ctx.ind15.ema[20], i, k1, baseMs, o.costs.exit, cfg);
    }
    // settle (deterministic order) with net R from the hypothesis' cost set
    for (let k = live.length - 1; k >= 0; k--) if (live[k].state === 'CLOSED') { closed.push(live[k]); live.splice(k, 1); }
    closed.sort((x, y) => (x.closedTs! - y.closedTs!) || (x.asset < y.asset ? -1 : x.asset > y.asset ? 1 : 0) || (x.id < y.id ? -1 : 1));
    for (const t of closed) { if (t.activatedTs !== null) { t.rNet = netFromEvents(t, o.costs); applyTradeResult(risk, t.closedTs!, t.rNet, cfg); } done.push(t); }
    closed.length = 0;
    const rec = ts + baseMs >= o.from;
    for (const { a, i } of here) {
      const active = live.some((t) => t.asset === a.ctx.asset), s = st[a.ctx.asset];
      if (o.mode === 'A') {
        const sb = a.scan!.get(i); if (!sb) continue;
        const sig = decideTf(a.ctx, sb, s, active, o.news, cfg, o.extra);
        if (sig && rec) live.push(Object.assign(newTradeTf(`${a.ctx.asset}-${sig.asOf}-${sig.dir > 0 ? 'L' : 'S'}`, a.ctx.asset, 'A', sig.dir, sig.score, sig.asOf, sig.levels, sig.C, baseMs, cfg, o.flags), { C: sig.C, iSig: i }));
      } else {
        const c = a.poc!.get(i); if (!c) continue;
        if (pocVetoes(a.ctx, c, s, active, o.news, cfg).length) continue;
        s.lastSignalTs = a.ctx.c15[i].ts; s.lastSignalDir = c.dir;
        if (rec) live.push(Object.assign(newTradeTf(`${a.ctx.asset}-${c.asOf}-${c.dir > 0 ? 'L' : 'S'}P`, a.ctx.asset, 'A', c.dir, 0, c.asOf, pocLevels(c, cfg), c.C, baseMs, cfg, { ...o.flags, market: true }), { C: c.C, iSig: i }));
      }
    }
  }
  for (const t of live) {
    const a = A.find((x) => x.ctx.asset === t.asset)!, k = a.ctx.c15[a.ctx.c15.length - 1];
    finishAt(t, k.c, o.to, o.costs.exit); if (t.activatedTs !== null) t.rNet = netFromEvents(t, o.costs); done.push(t);
  }
  for (const t of done) if (t.state === 'CLOSED' && t.activatedTs === null && t.rNet === undefined) t.rNet = 0;
  return done.sort((x, y) => x.signalTs - y.signalTs);
}
