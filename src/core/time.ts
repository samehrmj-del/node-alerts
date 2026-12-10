import type { Tf } from './types.js';
export const MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const;
const TF_MS: Record<Tf, number> = { '1m': MS.minute, '15m': 15 * MS.minute, '1h': MS.hour, '4h': 4 * MS.hour };
export function tfMs(tf: Tf): number { const v = TF_MS[tf]; if (!v) throw new Error(`unknown tf ${tf}`); return v; }
export function floorTo(ts: number, stepMs: number): number { return Math.floor(ts / stepMs) * stepMs; }
/** A candle is closed once its full interval has elapsed. */
export function isClosed(openTs: number, tf: Tf, now: number): boolean { return openTs + tfMs(tf) <= now; }
/** Open time of the most recent fully closed candle. */
export function lastClosedOpen(tf: Tf, now: number): number { return floorTo(now, tfMs(tf)) - tfMs(tf); }
const p2 = (n: number) => String(n).padStart(2, '0');
/** UTC 'YYYY-MM-DD' built by hand (this runtime patches Date#toISOString, so never rely on it). */
export function ymd(ts: number): string { const d = new Date(ts); return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`; }
/** UTC 'YYYY-MM-DDTHH:MMZ'. */
export function iso(ts: number): string { const d = new Date(ts); return `${ymd(ts)}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}Z`; }
export function monthsBack(now: number, months: number): number {
  const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - months); d.setUTCHours(0, 0, 0, 0); return d.getTime();
}
