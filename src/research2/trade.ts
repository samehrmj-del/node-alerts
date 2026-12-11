/**
 * research-2 trade layer on top of the locked step-4 simulator (core/sim.ts: stepM1 = staged entries/exits on 1m bars,
 * SL-first when the stop and a TP are both touched in one 1m bar, path heuristic otherwise). Only the time constants
 * (8-bar validity, 15m close stamp) are generalised to the base bar length; the 1m logic is the same code.
 * Costs: the path never depends on costs, so net R is recomputed from the raw event prices with separate entry/exit cost
 * profiles (needed for H2-2 maker entries). For taker-only runs it equals the simulator's own rNet (tested).
 */
import type { Candle } from '../core/types.js';
import type { Levels } from '../core/signal-build.js';
import type { Dir } from '../core/setups.js';
import { newTrade, stepM1, onBar15Close, closeAtEnd, trailLevel, type Trade, type CostProfile } from '../core/sim.js';
import { MS } from '../core/time.js';

export interface TradeFlags { maker?: boolean; market?: boolean }
export interface CostSet { entry: CostProfile; exit: CostProfile }
export interface M1Src { t0: number; n: number; o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array }

/** 1m bars with open time in [ts, ts + baseMs) that exist. */
export function m1Bars(m: M1Src, ts: number, baseMs: number): Candle[] {
  const out: Candle[] = [], j0 = Math.round((ts - m.t0) / MS.minute), nb = baseMs / MS.minute;
  for (let j = j0; j < j0 + nb; j++) if (j >= 0 && j < m.n && !Number.isNaN(m.o[j])) out.push({ ts: m.t0 + j * MS.minute, o: m.o[j], h: m.h[j], l: m.l[j], c: m.c[j], v: 0 });
  return out;
}

/**
 * New trade at signal time (= close of the signal bar, close price C). Validity = signal_valid_candles BASE bars.
 *  - maker (H2-2, post-only): a tranche marketable at placement (d·(E − C) >= 0) is rejected: marked done with zero size.
 *    All rejected → CANCELLED at once.
 *  - market (H2-3): sized on C, all tranches filled at the first 1m open after the signal (taker).
 */
export function newTradeTf(id: string, asset: string, setup: 'A' | 'B', dir: Dir, score: number, signalTs: number, lv: Levels, C: number, baseMs: number, cfg: any, f: TradeFlags = {}): Trade & { rejected?: number } {
  const t: Trade & { rejected?: number } = newTrade(id, asset, setup, dir, score, signalTs, lv, cfg);
  t.validUntil = signalTs + cfg.entries.signal_valid_candles * baseMs;
  if (f.market) t.entries = [dir * Infinity, dir * Infinity, dir * Infinity] as any;
  if (f.maker) {
    let rej = 0;
    for (let k = 0; k < 3; k++) if (dir * (t.entries[k] - C) >= 0) { t.filled[k] = true; t.qtyPlan[k] = 0; t.fillPx[k] = 0; rej++; }
    t.rejected = rej;
    if (rej === 3) { t.state = 'CLOSED'; t.exit = 'CANCELLED'; t.closedTs = signalTs; t.entriesOpen = false; t.rNet = 0; }
  }
  return t;
}

/** Net R from the raw event prices: entries pay the entry profile, exits the exit profile (same formulas as core/sim.ts). */
export function netFromEvents(t: Trade, cs: CostSet): number {
  const d = t.dir; let pnl = 0, fee = 0;
  for (const e of t.events) {
    if (e.qty === undefined || e.qty <= 0) continue;
    if (e.type.startsWith('FILL_')) { const ex = e.price * (1 + d * cs.entry.slippage); pnl -= d * e.qty * ex; fee += cs.entry.fee * e.qty * ex + (cs.entry.spread_usd / 2) * e.qty; }
    else { const ex = e.price * (1 - d * cs.exit.slippage); pnl += d * e.qty * ex; fee += cs.exit.fee * e.qty * ex + (cs.exit.spread_usd / 2) * e.qty; }
  }
  return pnl - fee;
}
/** Pre-cost R from raw event prices. */
export function preCostR(t: Trade): number { let x = 0; for (const e of t.events) if (e.qty !== undefined) x += (e.type.startsWith('FILL_') ? -1 : 1) * e.qty * e.price; return t.dir * x; }

/** One closed BASE bar for one trade: its 1m bars (or the bar itself, SL-first, if none), then the bar-close step (validity, time stop, trail). */
export function stepBaseBar(t: Trade, ctxC: Candle[], ema20: number[], i: number, m1: Candle[], baseMs: number, cost: CostProfile, cfg: any): void {
  if (t.state === 'CLOSED') return;
  const bar = ctxC[i];
  if (m1.length) { for (const k of m1) { stepM1(t, k, cost, cfg); if ((t.state as string) === 'CLOSED') return; } }
  else { t.fallback15++; stepM1(t, { ...bar, ts: bar.ts + baseMs - MS.minute }, cost, cfg); if ((t.state as string) === 'CLOSED') return; }
  // onBar15Close stamps close = ts + 15m → pass the bar shifted so that its close is the real base-bar close
  onBar15Close(t, { ...bar, ts: bar.ts + baseMs - 15 * MS.minute }, trailLevel(ctxC, ema20[i], i, t.dir, cfg.sim.tp3_trail.lookback_bars), cost, cfg);
}
export function finishAt(t: Trade, px: number, ts: number, cost: CostProfile): void { closeAtEnd(t, px, ts, cost); }
