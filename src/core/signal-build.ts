/**
 * Signal levels (spec §9). Long shown; short mirrored with d = −1.
 * E1 = zh (30%), E2 = mid (30%), E3 = zl + 0.15×(zh−zl) (40%); SL = min(zl, lowest retest low) − 0.5×ATR.
 * R = weighted mean entry − SL. TPs measured from the weighted mean entry, using opposing nodes known at bar i.
 */
import type { Candidate, Dir } from './setups.js';
import type { NodeZone } from './nodes.js';

export interface Levels {
  entries: [number, number, number]; weights: [number, number, number]; avgEntry: number;
  sl: number; risk: number; riskAtr: number;
  tp: [number, number, number]; tpR: [number, number, number];
  /** room from avg entry to the nearest opposing node edge, in R (Infinity if none) */
  roomR: number;
}

export function buildLevels(c: Candidate, atr: number, nodesNow: NodeZone[], cfg: any): Levels {
  const d: Dir = c.dir, z = c.zone, w = cfg.entries.weights as [number, number, number], B = cfg.signal_build;
  const zh = d > 0 ? z.high : z.low, zl = d > 0 ? z.low : z.high, m = (z.low + z.high) / 2;
  const entries: [number, number, number] = [zh, m, zl + B.e3_frac * (zh - zl)];
  const avgEntry = entries[0] * w[0] + entries[1] * w[1] + entries[2] * w[2];
  const worst = d > 0 ? Math.min(zl, c.confirm.extreme) : Math.max(zl, c.confirm.extreme);
  const sl = worst - d * cfg.stops.sl_buffer_atr * atr;
  const risk = d * (avgEntry - sl);
  // opposing nodes: entirely beyond the entry zone in the trade direction; distance to their NEAR edge
  const opp = nodesNow.filter((n) => d > 0 ? n.low > z.high : n.high < z.low)
    .map((n) => ({ n, r: d * ((d > 0 ? n.low : n.high) - avgEntry) / risk })).sort((a, b) => a.r - b.r);
  const [r1, r2, r3] = cfg.targets.tp_r as number[];
  const [a1, b1] = B.tp1_node_window_r as number[];
  const at = (r: number) => avgEntry + d * r * risk;
  const n1 = opp.find((o) => o.r >= a1 && o.r <= b1);
  const tp1R = n1 ? n1.r : r1;
  // TP2 = nearest opposing node ≥ 1.8R but below the 3R cap (a node beyond 3R is not "near"; keeps TP1 < TP2 < TP3), else 1.8R
  const n2 = opp.find((o) => o.r >= r2 && o.r < r3);
  const tp2R = n2 ? n2.r : r2;
  // TP3 = next major node beyond TP2 inside [2.5R, 3R] (closer one wins), else 3R
  const n3 = opp.find((o) => o.r > tp2R && o.r >= B.tp3_min_r && o.r <= r3);
  const tp3R = n3 ? n3.r : r3;
  return { entries, weights: w, avgEntry, sl, risk, riskAtr: risk / atr, tp: [at(tp1R), at(tp2R), at(tp3R)], tpR: [tp1R, tp2R, tp3R], roomR: opp.length ? opp[0].r : Infinity };
}
