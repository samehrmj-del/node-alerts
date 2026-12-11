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
