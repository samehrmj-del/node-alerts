/**
 * Trade simulator = signal manager state machine (spec §9, §10). Runtime-agnostic and JSON-serialisable, so the SAME code
 * drives the backtest (1m files) and the live Worker (1m bar each minute, state in D1).
 *  - 3 staged limit entries E1/E2/E3 with risk weights 30/30/40: size_i = (risk × w_i)/|E_i − SL| → each tranche risks w_i R.
 *    Here risk$ = 1, so every P&L number is directly in R.
 *  - 3 staged exits: TP1 40% (→ stop to average fill = BE), TP2 35% (→ stop to TP1), TP3 25% with a trailing stop.
 *  - PENDING → ACTIVE (E1 filled) → TP1 → TP2 → CLOSED; terminal reasons SL, BE, TP1_STOP, TRAIL, TP3, TIME_STOP, EXPIRED, CANCELLED, END.
 *  - Before E1 fills: SL or TP1 touched → CANCELLED (missed); 8 bars without E1 → EXPIRED.
 *  - Intrabar: one 1m bar at a time; if the stop in force at the bar start AND a take-profit are both touched in the same
 *    1m bar → SL first (spec §3). Otherwise the OHLC path heuristic orders the touches.
 *  - Costs: fee × notional per side, slippage adverse on every fill, optional fixed spread (spot XAU).
 */
import type { Candle } from './types.js';
import type { Levels } from './signal-build.js';
import type { Dir } from './setups.js';
import { MS } from './time.js';

export type TradeState = 'PENDING' | 'ACTIVE' | 'TP1' | 'TP2' | 'CLOSED';
export type ExitReason = 'SL' | 'BE' | 'TP1_STOP' | 'TRAIL' | 'TP3' | 'TIME_STOP' | 'EXPIRED' | 'CANCELLED' | 'END';
export interface CostProfile { fee: number; slippage: number; spread_usd: number }
export interface TradeEvent { type: string; ts: number; price: number; qty?: number }
export interface Trade {
  id: string; asset: string; setup: 'A' | 'B'; dir: Dir; score: number;
  signalTs: number; validUntil: number;
  entries: [number, number, number]; weights: [number, number, number]; sl0: number; tp: [number, number, number];
  riskPx: number; avgEntryPlan: number;
  qtyPlan: [number, number, number]; filled: [boolean, boolean, boolean]; fillPx: [number, number, number];
  entriesOpen: boolean;              // unfilled entries still working
  openQty: number; costBasis: number; // Σ qty × exec price of the open position
  baseQty: number;                   // filled qty when TP1 hit (exit fractions refer to it)
  stop: number; tpHit: [boolean, boolean, boolean];
  state: TradeState; activatedTs: number | null; barsActive: number; mfeR: number;
  realized: number; fees: number; exit?: ExitReason; closedTs?: number; rNet?: number;
  slFirstTies: number; fallback15: number;
  events: TradeEvent[];
}

export function newTrade(id: string, asset: string, setup: 'A' | 'B', dir: Dir, score: number, signalTs: number, lv: Levels, cfg: any): Trade {
  const q = lv.entries.map((e, k) => lv.weights[k] / Math.abs(e - lv.sl)) as [number, number, number];
  return {
    id, asset, setup, dir, score, signalTs, validUntil: signalTs + cfg.entries.signal_valid_candles * 15 * MS.minute,
    entries: [...lv.entries] as any, weights: [...lv.weights] as any, sl0: lv.sl, tp: [...lv.tp] as any,
    riskPx: lv.risk, avgEntryPlan: lv.avgEntry, qtyPlan: q, filled: [false, false, false], fillPx: [NaN, NaN, NaN], entriesOpen: true,
    openQty: 0, costBasis: 0, baseQty: 0, stop: lv.sl, tpHit: [false, false, false],
    state: 'PENDING', activatedTs: null, barsActive: 0, mfeR: 0, realized: 0, fees: 0, slFirstTies: 0, fallback15: 0,
    events: [{ type: 'SIGNAL', ts: signalTs, price: lv.avgEntry }],
  };
}

function avgFill(t: Trade): number { let q = 0, x = 0; for (let k = 0; k < 3; k++) if (t.filled[k]) { q += t.qtyPlan[k]; x += t.qtyPlan[k] * t.fillPx[k]; } return q > 0 ? x / q : t.avgEntryPlan; }
const isOpen = (t: Trade) => t.state === 'ACTIVE' || t.state === 'TP1' || t.state === 'TP2';
/** d·(a − b) > 0 ⇔ a is beyond b in the trade direction */
const beyond = (d: Dir, a: number, b: number) => d * (a - b) > 0;

function fee(c: CostProfile, qty: number, px: number) { return c.fee * qty * px + (c.spread_usd / 2) * qty; }
function openFill(t: Trade, k: number, px: number, ts: number, c: CostProfile) {
  const q = t.qtyPlan[k], ex = px * (1 + t.dir * c.slippage);
  t.filled[k] = true; t.fillPx[k] = px; t.openQty += q; t.costBasis += q * ex; t.fees += fee(c, q, ex);
  if (t.state === 'PENDING') { t.state = 'ACTIVE'; t.activatedTs = ts; }
  t.events.push({ type: `FILL_E${k + 1}`, ts, price: px, qty: q });
}
function closeQty(t: Trade, q: number, px: number, ts: number, type: string, c: CostProfile) {
  q = Math.min(q, t.openQty); if (q <= 0) return;
  const avg = t.costBasis / t.openQty, ex = px * (1 - t.dir * c.slippage);
  t.realized += t.dir * q * (ex - avg); t.fees += fee(c, q, ex);
  t.costBasis -= q * avg; t.openQty -= q; if (t.openQty < 1e-12) { t.openQty = 0; t.costBasis = 0; }
  t.events.push({ type, ts, price: px, qty: q });
}
function finish(t: Trade, reason: ExitReason, ts: number) {
  t.state = 'CLOSED'; t.exit = reason; t.closedTs = ts; t.entriesOpen = false; t.rNet = t.realized - t.fees;
}
function stopReason(t: Trade): ExitReason {
  if (t.state === 'ACTIVE') return 'SL';
  if (t.state === 'TP1') return 'BE';
  return Math.abs(t.stop - t.tp[0]) < 1e-12 ? 'TP1_STOP' : 'TRAIL';
}
function stopOut(t: Trade, px: number, ts: number, c: CostProfile) {
  const r = stopReason(t); closeQty(t, t.openQty, px, ts, `STOP_${r}`, c); finish(t, r, ts);
}
function hitTp(t: Trade, n: 0 | 1 | 2, ts: number, c: CostProfile, cfg: any) {
  const fr = cfg.targets.tp_size as number[];
  if (n === 0) {
    t.baseQty = t.openQty;
    if (cfg.sim.cancel_unfilled_on_tp1) t.entriesOpen = false;
    closeQty(t, fr[0] * t.baseQty, t.tp[0], ts, 'TP1', c); t.tpHit[0] = true; t.state = 'TP1';
    const fq = t.filled.map((f, k) => f ? t.qtyPlan[k] : 0), sq = fq.reduce((a, b) => a + b, 0);
    t.stop = fq.reduce((a, q, k) => a + q * (t.filled[k] ? t.fillPx[k] : 0), 0) / sq;          // BE = average fill
  } else if (n === 1) {
    closeQty(t, fr[1] * t.baseQty, t.tp[1], ts, 'TP2', c); t.tpHit[1] = true; t.state = 'TP2'; t.stop = t.tp[0];
  } else {
    closeQty(t, t.openQty, t.tp[2], ts, 'TP3', c); t.tpHit[2] = true; finish(t, 'TP3', ts);
  }
}
const nextTp = (t: Trade): number => t.tpHit[0] ? (t.tpHit[1] ? (t.tpHit[2] ? -1 : 2) : 1) : 0;

/** Process one CLOSED 1m bar (open time k.ts). */
export function stepM1(t: Trade, k: Candle, c: CostProfile, cfg: any): void {
  if (t.state === 'CLOSED' || k.ts < t.signalTs) return;
  const d = t.dir, ts = k.ts + MS.minute;              // events stamped at the bar close (known then)
  if (k.ts >= t.validUntil) {
    if (t.state === 'PENDING') { finish(t, 'EXPIRED', t.validUntil); return; }
    if (cfg.sim.cancel_unfilled_after_validity) t.entriesOpen = false;
  }
  const adverseExt = d > 0 ? k.l : k.h, favExt = d > 0 ? k.h : k.l;
  // 1) limit entries resting beyond the open fill at the open (e.g. E1 above the market at signal time)
  if (t.entriesOpen) for (let j = 0; j < 3; j++) if (!t.filled[j] && !beyond(d, k.o, t.entries[j])) openFill(t, j, k.o, ts, c);
  // gap through the stop at the open → stopped at the open price
  if (isOpen(t) && !beyond(d, k.o, t.stop)) { stopOut(t, k.o, ts, c); return; }
  // 2) SL-first: stop in force at the bar start AND the next TP both touched inside this 1m bar → stop first (spec §3)
  if (isOpen(t)) {
    const n = nextTp(t);
    if (!beyond(d, adverseExt, t.stop) && n >= 0 && !beyond(d, (t.tp as number[])[n], favExt)) {
      if (t.entriesOpen) for (let j = 0; j < 3; j++) if (!t.filled[j] && beyond(d, t.entries[j], t.stop)) openFill(t, j, t.entries[j], ts, c);
      t.slFirstTies++; stopOut(t, t.stop, ts, c); return;
    }
  }
  // 3) path heuristic: bullish O→L→H→C, bearish O→H→L→C
  const path = k.c >= k.o ? [k.o, k.l, k.h, k.c] : [k.o, k.h, k.l, k.c];
  for (let s = 1; s < path.length; s++) {
    const p1 = path[s], adverse = d * (p1 - path[s - 1]) < 0;
    if (adverse) {
      if (t.entriesOpen) for (let j = 0; j < 3; j++) if (!t.filled[j] && !beyond(d, p1, t.entries[j])) openFill(t, j, t.entries[j], ts, c);
      if (t.state === 'PENDING' && !beyond(d, p1, t.sl0)) { finish(t, 'CANCELLED', ts); return; }
      if (isOpen(t) && !beyond(d, p1, t.stop)) { stopOut(t, t.stop, ts, c); return; }
    } else {
      if (t.state === 'PENDING') { if (!beyond(d, t.tp[0], p1)) { finish(t, 'CANCELLED', ts); return; } continue; }
      if (isOpen(t)) {
        t.mfeR = Math.max(t.mfeR, d * (p1 - avgFill(t)) / t.riskPx);   // progress from the actual average fill
        for (let n = nextTp(t); n >= 0 && !beyond(d, (t.tp as number[])[n], p1); n = nextTp(t)) { hitTp(t, n as 0 | 1 | 2, ts, c, cfg); if ((t.state as TradeState) === 'CLOSED') return; }
      }
    }
  }
}

/** Fallback when a 15m bar has no 1m data: treat the 15m bar as one "1m" bar (SL-first on conflicts). Counted. */
export function stepBarNo1m(t: Trade, bar15: Candle, c: CostProfile, cfg: any): void {
  if (t.state === 'CLOSED') return;
  t.fallback15++;
  stepM1(t, { ...bar15, ts: bar15.ts + 14 * MS.minute }, c, cfg);   // stamped at the 15m close
}

/** Trailing level for the TP3 runner at bar i: min(lowest low of last N bars, EMA20) for longs (mirrored for shorts). */
export function trailLevel(c15: Candle[], ema20: number, i: number, d: Dir, n: number): number {
  let x = d > 0 ? Infinity : -Infinity;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) x = d > 0 ? Math.min(x, c15[j].l) : Math.max(x, c15[j].h);
  return d > 0 ? Math.min(x, ema20) : Math.max(x, ema20);
}

/** Called once per CLOSED 15m bar (after its 1m bars): validity, time stop, trailing. */
export function onBar15Close(t: Trade, bar15: Candle, trail: number, c: CostProfile, cfg: any): void {
  if (t.state === 'CLOSED') return;
  const close = bar15.ts + 15 * MS.minute, d = t.dir;
  if (close >= t.validUntil) {
    if (t.state === 'PENDING') { finish(t, 'EXPIRED', t.validUntil); return; }
    if (cfg.sim.cancel_unfilled_after_validity) t.entriesOpen = false;
  }
  if (!isOpen(t)) return;
  if (t.activatedTs !== null && t.activatedTs < close) t.barsActive++;
  const T = cfg.sim.time_stop;
  if (t.state === 'ACTIVE' && t.barsActive >= T.bars && t.mfeR < T.min_progress_r) {
    closeQty(t, t.openQty, bar15.c, close, 'TIME_STOP', c); finish(t, 'TIME_STOP', close); return;
  }
  if (t.state === 'TP2' && Number.isFinite(trail) && beyond(d, bar15.c, trail) && beyond(d, trail, t.stop)) t.stop = trail;
}

export function closeAtEnd(t: Trade, px: number, ts: number, c: CostProfile): void {
  if (t.state === 'CLOSED') return;
  if (isOpen(t)) closeQty(t, t.openQty, px, ts, 'END', c);
  finish(t, 'END', ts);
}
export const tradeIsLive = (t: Trade) => t.state !== 'CLOSED';
export const tradeFilled = (t: Trade) => t.activatedTs !== null;
