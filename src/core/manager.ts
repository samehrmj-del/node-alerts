/**
 * Signal manager: owns the open trades of all assets and the shared circuit-breaker state (spec §7, §10).
 * Runtime-agnostic and JSON-serialisable. The backtest and the live tick call it in the SAME order per 15m bar:
 *   1m bars of the bar (each asset) → onBar15 (each asset) → settle() (closed trades → breaker, sorted) → engine (each asset) → open().
 */
import type { Candle } from './types.js';
import type { Evaluated } from './engine.js';
import type { RiskState } from './veto.js';
import { applyTradeResult } from './veto.js';
import { newTrade, stepM1, stepBarNo1m, onBar15Close, closeAtEnd, type Trade, type CostProfile } from './sim.js';

export interface ManagerState { trades: Trade[]; pendingClosed: Trade[]; risk: RiskState }
export const initialManager = (): ManagerState => ({ trades: [], pendingClosed: [], risk: { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 } });

function sweep(m: ManagerState) {
  const keep: Trade[] = [];
  for (const t of m.trades) (t.state === 'CLOSED' ? m.pendingClosed : keep).push(t);
  m.trades = keep;
}
export function onM1(m: ManagerState, asset: string, k: Candle, c: CostProfile, cfg: any): void {
  for (const t of m.trades) if (t.asset === asset) stepM1(t, k, c, cfg);
  sweep(m);
}
/** A 15m bar with no 1m data at all (counted as fallback on every open trade of the asset). */
export function onMissing1m(m: ManagerState, asset: string, bar15: Candle, c: CostProfile, cfg: any): void {
  for (const t of m.trades) if (t.asset === asset) stepBarNo1m(t, bar15, c, cfg);
  sweep(m);
}
export function onBar15(m: ManagerState, asset: string, bar15: Candle, trail: (d: 1 | -1) => number, c: CostProfile, cfg: any): void {
  for (const t of m.trades) if (t.asset === asset) onBar15Close(t, bar15, trail(t.dir), c, cfg);
  sweep(m);
}
/** Feed closed trades into the breaker in a deterministic order; returns them (caller stores/announces). */
export function settle(m: ManagerState, cfg: any): Trade[] {
  const out = m.pendingClosed.sort((a, b) => (a.closedTs! - b.closedTs!) || (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0) || (a.id < b.id ? -1 : 1));
  for (const t of out) if (t.activatedTs !== null) applyTradeResult(m.risk, t.closedTs!, t.rNet!, cfg);   // only filled trades have a result
  m.pendingClosed = [];
  return out;
}
export const activeOn = (m: ManagerState, asset: string) => m.trades.some((t) => t.asset === asset);
export function open(m: ManagerState, ev: Evaluated, cfg: any): Trade {
  const t = newTrade(`${ev.asset}-${ev.asOf}-${ev.cand.dir > 0 ? 'L' : 'S'}${ev.cand.setup}`, ev.asset, ev.cand.setup, ev.cand.dir, ev.score.total, ev.asOf, ev.levels, cfg);
  m.trades.push(t); return t;
}
export function closeAll(m: ManagerState, lastPx: Record<string, number>, ts: number, costs: Record<string, CostProfile>): Trade[] {
  for (const t of m.trades) closeAtEnd(t, lastPx[t.asset], ts, costs[t.asset]);
  sweep(m); const out = m.pendingClosed; m.pendingClosed = []; return out;
}
