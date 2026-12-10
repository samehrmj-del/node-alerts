import type { Candle, Tf } from './types.js';
import { tfMs, floorTo } from './time.js';
/**
 * Build higher-tf candles from lower-tf candles.
 * A bucket is emitted only when it has fully elapsed AND the source is known complete up to its end
 * (`watermark` = time up to which child data has been fetched, capped at now) → never emits an open candle.
 * `offsetMs` shifts bucket boundaries (Nobitex bars align to Tehran hours = UTC+30min).
 * Buckets with missing children (e.g. gold session breaks) are built from the children that exist.
 */
export function aggregate(children: Candle[], fromTf: Tf, toTf: Tf, watermark: number, offsetMs = 0): Candle[] {
  const step = tfMs(toTf), child = tfMs(fromTf);
  if (step <= child || step % child !== 0) throw new Error(`cannot aggregate ${fromTf} -> ${toTf}`);
  const out: Candle[] = [];
  let cur: Candle | null = null;
  const sorted = [...children].sort((a, b) => a.ts - b.ts);
  const flush = () => { if (cur && cur.ts + step <= watermark) out.push(cur); };
  for (const k of sorted) {
    const b = floorTo(k.ts - offsetMs, step) + offsetMs;
    if (!cur || cur.ts !== b) { flush(); cur = { ts: b, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }; }
    else { cur.h = Math.max(cur.h, k.h); cur.l = Math.min(cur.l, k.l); cur.c = k.c; cur.v += k.v; }
  }
  flush();
  return out;
}
