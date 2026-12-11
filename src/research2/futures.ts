/**
 * H2-4 data: Binance USDT-M BTCUSDT funding (fapi history) and open interest (data.binance.vision daily metrics, 5-min snapshots).
 * Completeness rule (research2.yaml h2_4.completeness) is checked before H2-4 may run; otherwise H2-4 is DROPPED.
 * Filter (no lookahead): funding = latest fundingTime <= signal time; OI now = latest snapshot <= signal − 5 min,
 * OI then = latest snapshot <= (that time) − 24 h.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { MS, ymd } from '../core/time.js';

export interface FuturesData { fT: number[]; fR: number[]; oT: number[]; oV: number[] }
export function loadFutures(dir: string): FuturesData {
  const fr = readFileSync(path.join(dir, 'funding-BTCUSDT.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).sort((a, b) => a.fundingTime - b.fundingTime);
  const oi: [number, number][] = [];
  const md = path.join(dir, 'metrics');
  for (const f of existsSync(md) ? readdirSync(md).sort() : []) {
    for (const l of readFileSync(path.join(md, f), 'utf8').trim().split('\n').slice(1)) {
      const a = l.split(','); if (a.length < 3) continue;
      const t = Date.parse(a[0].replace(' ', 'T') + 'Z'), v = +a[2]; if (Number.isFinite(t) && Number.isFinite(v)) oi.push([t, v]);
    }
  }
  oi.sort((a, b) => a[0] - b[0]);
  return { fT: fr.map((x) => x.fundingTime), fR: fr.map((x) => +x.fundingRate), oT: oi.map((x) => x[0]), oV: oi.map((x) => x[1]) };
}
const lastLE = (a: number[], t: number) => { let lo = 0, hi = a.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m] <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r; };

export function completeness(F: FuturesData, from: number, to: number) {
  const days: Record<string, number> = {}; let maxGapOi = 0, maxGapF = 0;
  for (let k = 0; k < F.oT.length; k++) {
    const t = F.oT[k]; if (t < from - MS.day || t > to) continue;
    const d = ymd(t); days[d] = (days[d] ?? 0) + 1;
    if (k > 0 && t >= from) maxGapOi = Math.max(maxGapOi, t - F.oT[k - 1]);
  }
  for (let k = 1; k < F.fT.length; k++) if (F.fT[k] >= from && F.fT[k] <= to + 8 * MS.hour) maxGapF = Math.max(maxGapF, F.fT[k] - F.fT[k - 1]);
  const missingDays: string[] = [], thinDays: string[] = [];
  for (let t = from; t <= to; t += MS.day) { const d = ymd(t); if (!days[d]) missingDays.push(d); else if (days[d] < 280) thinDays.push(`${d}:${days[d]}`); }
  const fundingCovers = F.fT.length > 0 && F.fT[0] <= from && F.fT[F.fT.length - 1] >= to - 8 * MS.hour - 5 * MS.minute;
  const complete = missingDays.length === 0 && thinDays.length === 0 && maxGapOi <= MS.hour && maxGapF <= 8 * MS.hour + 5 * MS.minute && fundingCovers;
  return { complete, missingDays, thinDays, maxGapOiMin: maxGapOi / MS.minute, maxGapFundingH: maxGapF / MS.hour, fundingRows: F.fT.length, oiRows: F.oT.length, fundingCovers };
}

export function fundingOiFilter(F: FuturesData) {
  return (asset: string, dir: 1 | -1, asOf: number): boolean => {
    if (asset !== 'BTCUSDT') return false;
    const f = lastLE(F.fT, asOf); if (f < 0) return false;
    if (dir * F.fR[f] < 0) return false;
    const now = lastLE(F.oT, asOf - 5 * MS.minute); if (now < 0) return false;
    const then = lastLE(F.oT, F.oT[now] - MS.day); if (then < 0) return false;
    return F.oV[now] > F.oV[then];
  };
}
