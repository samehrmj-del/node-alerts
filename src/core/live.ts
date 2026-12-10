/**
 * Live tick (Cloudflare Worker, Cron every minute). Runtime-agnostic: no fs, no Buffer. ALL state goes through JSON
 * (D1 row) between ticks: engine state per asset + signal manager (open trades, circuit breaker).
 * Per tick, per asset: the 1m bars closed since the last tick → manager; when a 15m bar has just closed, its window
 * (last N 15m / 1h / 4h bars from D1) → 15m close processing (validity, time stop, trailing) → settle → engine → new trades.
 * Same order and same functions as the backtest (src/node/backtest.ts) → replay parity is testable.
 */
import type { Candle } from './types.js';
import { buildCtx } from './context.js';
import { stepEngine, initialState, type EngineState, type Evaluated } from './engine.js';
import { initialManager, onM1, onMissing1m, onBar15, settle, activeOn, open, type ManagerState } from './manager.js';
import { trailLevel, type Trade, type CostProfile } from './sim.js';
import type { NewsEvent } from './veto.js';
import { MS } from './time.js';

export interface LiveState { v: 1; engines: Record<string, EngineState>; mgr: ManagerState; lastM1: Record<string, number>; m1InBucket: Record<string, number> }
export interface Closed15 { c15: Candle[]; c1h: Candle[]; c4h: Candle[] }    // windows ending with the bar that just closed
export interface AssetFeed { asset: string; cost: CostProfile; m1: Candle[]; closed15?: Closed15 }
export interface TickOut { stateJson: string; signals: Evaluated[]; opened: Trade[]; closed: Trade[] }
export const initialLive = (assets: string[]): LiveState => ({ v: 1, engines: Object.fromEntries(assets.map((a) => [a, initialState()])), mgr: initialManager(),
  lastM1: Object.fromEntries(assets.map((a) => [a, -1])), m1InBucket: Object.fromEntries(assets.map((a) => [a, 0])) });

export function liveTick(stateJson: string | null, feeds: AssetFeed[], cfg: any, news: NewsEvent[], opts: { openSignals?: boolean; mode?: 'live' | 'backtest'; crossConfirm?: Record<string, number> } = {}): TickOut {
  const S: LiveState = stateJson ? JSON.parse(stateJson) : initialLive(feeds.map((f) => f.asset));
  const signals: Evaluated[] = [], opened: Trade[] = [];
  for (const f of feeds) {
    for (const k of f.m1) {
      if (k.ts <= S.lastM1[f.asset]) continue;                         // idempotent: a 1m bar is processed once
      if (S.mgr.trades.some((t) => t.asset === f.asset)) { onM1(S.mgr, f.asset, k, f.cost, cfg); S.m1InBucket[f.asset]++; }
      S.lastM1[f.asset] = k.ts;
    }
  }
  const closing = feeds.filter((f) => f.closed15);
  const ctxs = new Map<string, ReturnType<typeof buildCtx>>();
  for (const f of closing) {
    const w = f.closed15!, ctx = buildCtx(f.asset, w.c15, w.c1h, w.c4h, cfg.indicators, cfg.veto_detail.atr_regime_len), i = w.c15.length - 1;
    ctxs.set(f.asset, ctx);
    if (S.m1InBucket[f.asset] === 0 && activeOn(S.mgr, f.asset)) onMissing1m(S.mgr, f.asset, w.c15[i], f.cost, cfg);
    const e20 = ctx.ind15.ema[20][i];
    onBar15(S.mgr, f.asset, w.c15[i], (d) => trailLevel(ctx.c15, e20, i, d, cfg.sim.tp3_trail.lookback_bars), f.cost, cfg);
    S.m1InBucket[f.asset] = 0;
  }
  const closed = closing.length ? settle(S.mgr, cfg) : [];
  for (const f of closing) {
    const ctx = ctxs.get(f.asset)!, i = ctx.c15.length - 1, st = S.engines[f.asset];
    st.risk = S.mgr.risk;                                              // one breaker for both assets
    const r = stepEngine(ctx, i, st, cfg, { mode: opts.mode ?? 'live', news, active: activeOn(S.mgr, f.asset), crossConfirm: opts.crossConfirm?.[f.asset] ?? 0 });
    for (const e of r.evaluated) if (e.signal) { signals.push(e); if (opts.openSignals !== false) opened.push(open(S.mgr, e, cfg)); }
  }
  for (const a of Object.keys(S.engines)) S.engines[a].risk = S.mgr.risk;
  return { stateJson: JSON.stringify(S), signals, opened, closed };
}
/** Window slices as the Worker would read them from D1 at the close of 15m bar `ts`. */
export function windowsAt(c15: Candle[], i15: number, c1h: Candle[], c4h: Candle[], win: { c15: number; c1h: number; c4h: number }): Closed15 {
  const asOf = c15[i15].ts + 15 * MS.minute;
  const upto = (a: Candle[], step: number) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].ts + step <= asOf) lo = m + 1; else hi = m; } return lo; };
  const n1 = upto(c1h, MS.hour), n4 = upto(c4h, 4 * MS.hour);
  return { c15: c15.slice(Math.max(0, i15 + 1 - win.c15), i15 + 1), c1h: c1h.slice(Math.max(0, n1 - win.c1h), n1), c4h: c4h.slice(Math.max(0, n4 - win.c4h), n4) };
}
