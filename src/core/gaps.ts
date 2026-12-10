import type { DataCfg } from './config-types.js';
import { MS, ymd } from './time.js';
export interface Gap { start: number; end: number; missing: number; }
/** Missing slots in [from, to] (inclusive candle-open times) for a series with fixed step. */
export function detectGaps(tsSorted: number[], stepMs: number, from: number, to: number): Gap[] {
  const gaps: Gap[] = [];
  let expected = from;
  const push = (a: number, b: number) => { if (b >= a) gaps.push({ start: a, end: b, missing: (b - a) / stepMs + 1 }); };
  for (const ts of tsSorted) {
    if (ts < from || ts > to) continue;
    if (ts > expected) push(expected, ts - stepMs);
    expected = Math.max(expected, ts + stepMs);
  }
  push(expected, to);
  return gaps;
}
/** True when a metals market is normally closed at this slot (weekend, daily break, listed holiday). */
export function metalExpectedClosed(ts: number, g: DataCfg['gaps']): boolean {
  const d = new Date(ts);
  const dow = d.getUTCDay(), hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  const w = g.metal_weekend_close;
  const weekHour = (dow * 24 + hour);
  const fromWH = w.from_dow * 24 + w.from_hour, toWH = w.to_dow * 24 + w.to_hour;
  const inWeekend = fromWH <= toWH ? weekHour >= fromWH && weekHour < toWH
    : weekHour >= fromWH || weekHour < toWH;
  if (inWeekend) return true;
  const b = g.metal_daily_break;
  if (hour >= b.from_hour && hour < b.to_hour) return true;
  const day = ymd(ts);
  const prev = ymd(ts - MS.day);
  // holiday: the whole UTC day, plus the evening break spill-over into the next morning
  return g.metal_holiday_dates.includes(day) || (g.metal_holiday_dates.includes(prev) && hour < b.to_hour);
}
export function classifyGap(gap: Gap, stepMs: number, market: 'crypto' | 'metal', g: DataCfg['gaps']): 'expected_market_closed' | 'unexpected' {
  if (market !== 'metal') return 'unexpected';
  for (let t = gap.start; t <= gap.end; t += stepMs) if (!metalExpectedClosed(t, g)) return 'unexpected';
  return 'expected_market_closed';
}
