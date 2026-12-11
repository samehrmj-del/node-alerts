/** /nodes data (A12) from the alert runner's 15m store — NODE-ONLY. Same node algorithm and windows as the runner, but the list is
 *  every node with strength ≥ nodes.min_strength, WITHOUT the 4×ATR distance limit (display only; alert thresholds unchanged). */
import { existsSync, readFileSync } from 'node:fs';
import type { Candle } from '../core/types.js';
import { aggregate } from '../core/aggregate.js';
import { buildCtx } from '../core/context.js';
import { computeNodesAt } from '../core/nodes.js';
import { windowsEndingAt, zoneInfo, Q } from '../alert/engine.js';
import type { NodesSnapshot } from '../alert/commands.js';
import { files } from './alerts-runner.js';

const r = (x: number) => Math.round(x * 1e6) / 1e6;
export function nodesSnapshotFromCandles(asset: string, c15: Candle[], cfg: any): NodesSnapshot | null {
  if (!c15.length) return null;
  const wm = c15[c15.length - 1].ts + Q, c1h = aggregate(c15, '15m', '1h', wm), c4h = aggregate(c1h, '1h', '4h', wm);
  const w = windowsEndingAt(c15, c15.length - 1, c1h, c4h, cfg.alerts.windows), i = w.c15.length - 1;
  const ctx = buildCtx(asset, w.c15, w.c1h, w.c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
  const res = computeNodesAt(w.c15, i, ctx.atr15, w.c1h, cfg.nodes, cfg.node_detail);
  return { asset, barTs: w.c15[i].ts, asOf: w.c15[i].ts + Q, close: w.c15[i].c, atr: r(res.atr), profile: res.profile ? { poc: r(res.profile.poc), vah: r(res.profile.vah), val: r(res.profile.val) } : null,
    nodes: res.all.filter((z) => z.strength >= cfg.nodes.min_strength).map(zoneInfo) };
}
export const storeNodesProvider = (dir: string, cfg: any) => (asset: string) => {
  const f = files(dir).store(asset);
  return existsSync(f) ? nodesSnapshotFromCandles(asset, JSON.parse(readFileSync(f, 'utf8')), cfg) : null;
};

/** A45: market context for the mini-app dashboard — DISPLAY ONLY (no alert threshold uses it). Values at the last closed 15m bar,
 *  HTF values from the last CLOSED 1h / 4h bar (no lookahead), same indicator settings as config.yaml › indicators. */
export interface MarketContext {
  asset: string; asOf: number;
  trend1h: 'up' | 'down' | 'mixed' | null; trend4h: 'up' | 'down' | 'mixed' | null;
  ema50_1h: number | null; ema200_1h: number | null; ema50_4h: number | null;
  adx1h: number | null; rsi15: number | null; atr15: number | null; atrRatio: number | null;
  change24hPct: number | null;
}
const fin = (x: number | undefined | null) => (typeof x === 'number' && Number.isFinite(x) ? r(x) : null);
const trendOf = (close: number | null, e50: number | null, e200: number | null): MarketContext['trend1h'] => {
  if (close === null || e50 === null) return null;
  if (e200 === null) return close > e50 ? 'up' : 'down';
  if (e50 > e200 && close > e50) return 'up';
  if (e50 < e200 && close < e50) return 'down';
  return 'mixed';
};
export function marketContextFromCandles(asset: string, c15: Candle[], cfg: any): MarketContext | null {
  if (!c15.length) return null;
  const wm = c15[c15.length - 1].ts + Q, c1h = aggregate(c15, '15m', '1h', wm), c4h = aggregate(c1h, '1h', '4h', wm);
  const w = windowsEndingAt(c15, c15.length - 1, c1h, c4h, cfg.alerts.windows), i = w.c15.length - 1;
  const ctx = buildCtx(asset, w.c15, w.c1h, w.c4h, cfg.indicators, cfg.veto_detail.atr_regime_len);
  const h1 = ctx.h1At[i], h4 = ctx.h4At[i];
  const e50h = h1 >= 0 ? fin(ctx.ind1h.ema[50]?.[h1]) : null, e200h = h1 >= 0 ? fin(ctx.ind1h.ema[200]?.[h1]) : null, e50_4 = h4 >= 0 ? fin(ctx.ind4h.ema[50]?.[h4]) : null;
  const e200_4 = h4 >= 0 ? fin(ctx.ind4h.ema[200]?.[h4]) : null;
  const close1h = h1 >= 0 ? ctx.c1h[h1].c : null, close4h = h4 >= 0 ? ctx.c4h[h4].c : null;
  const a = fin(ctx.atr15[i]), as = fin(ctx.atrSma[i]);
  const back = c15.length - 1 - 96, prev = back >= 0 ? c15[back].c : null;
  return { asset, asOf: w.c15[i].ts + Q, trend1h: trendOf(close1h, e50h, e200h), trend4h: trendOf(close4h, e50_4, e200_4),
    ema50_1h: e50h, ema200_1h: e200h, ema50_4h: e50_4, adx1h: h1 >= 0 ? fin(ctx.ind1h.adx[h1]) : null, rsi15: fin(ctx.ind15.rsi[i]),
    atr15: a, atrRatio: a !== null && as ? r(a / as) : null, change24hPct: prev ? r((c15[c15.length - 1].c / prev - 1) * 100) : null };
}
