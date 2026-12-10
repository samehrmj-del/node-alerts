// NODE-ONLY (Buffer + lzma). Dukascopy publishes day files after the day ends → bulk backfill only, not live.
import type { DataCfg } from '../config.js';
import type { Candle } from '../../core/types.js';
import { httpGet } from '../../core/http.js';
import { MS, floorTo } from '../../core/time.js';
import { createRequire } from 'node:module';
const lzma = createRequire(import.meta.url)('lzma') as { decompress(b: Uint8Array): number[] | Uint8Array };
const CANDLE_REC = 24, TICK_REC = 20;
const pad = (n: number) => String(n).padStart(2, '0');
/** Dukascopy paths use 0-based months. */
function dayPath(cfg: DataCfg, sym: string, day: number): string {
  const d = new Date(day);
  return `${cfg.dukascopy.base_url}/${sym}/${d.getUTCFullYear()}/${pad(d.getUTCMonth())}/${pad(d.getUTCDate())}`;
}
function unpack(buf: Uint8Array): Buffer { return buf.length ? Buffer.from(lzma.decompress(buf) as any) : Buffer.alloc(0); }
/** 1m BID candles for one UTC day; minutes with zero volume (market closed, flat filler) are dropped. */
export function decodeDay1m(raw: Uint8Array, day: number, scale: number): Candle[] {
  const b = unpack(raw), out: Candle[] = [];
  for (let off = 0; off + CANDLE_REC <= b.length; off += CANDLE_REC) {
    const v = b.readFloatBE(off + 20);
    if (!(v > 0)) continue;
    out.push({ ts: day + b.readInt32BE(off) * MS.second, o: b.readInt32BE(off + 4) / scale, c: b.readInt32BE(off + 8) / scale,
      l: b.readInt32BE(off + 12) / scale, h: b.readInt32BE(off + 16) / scale, v });
  }
  return out;
}
/** Ticks for one hour → 1m BID candles (used for the current, not-yet-published day). */
export function decodeHourTicks(raw: Uint8Array, hourTs: number, scale: number): Candle[] {
  const b = unpack(raw); const m = new Map<number, Candle>();
  for (let off = 0; off + TICK_REC <= b.length; off += TICK_REC) {
    const ts = hourTs + b.readInt32BE(off), bid = b.readInt32BE(off + 8) / scale, vol = b.readFloatBE(off + 16);
    const k = floorTo(ts, MS.minute); const c = m.get(k);
    if (!c) m.set(k, { ts: k, o: bid, h: bid, l: bid, c: bid, v: vol });
    else { c.h = Math.max(c.h, bid); c.l = Math.min(c.l, bid); c.c = bid; c.v += vol; }
  }
  return [...m.values()].sort((a, b) => a.ts - b.ts);
}
export async function dukascopyDay(cfg: DataCfg, sym: string, day: number): Promise<Candle[] | null> {
  const raw = await httpGet(`${dayPath(cfg, sym, day)}/BID_candles_min_1.bi5`, cfg.http, { binary: true, allow404: true, headers: { 'User-Agent': cfg.dukascopy.user_agent } });
  return raw === null ? null : decodeDay1m(raw, day, cfg.dukascopy.price_scale);
}
/** Completed hours of the current UTC day, from tick files. */
export async function dukascopyTodayHours(cfg: DataCfg, sym: string, day: number, now: number): Promise<Candle[]> {
  const out: Candle[] = [];
  for (let h = day; h + MS.hour <= now; h += MS.hour) {
    const raw = await httpGet(`${dayPath(cfg, sym, day)}/${pad(new Date(h).getUTCHours())}h_ticks.bi5`, cfg.http, { binary: true, allow404: true, headers: { 'User-Agent': cfg.dukascopy.user_agent } });
    if (raw) out.push(...decodeHourTicks(raw, h, cfg.dukascopy.price_scale));
  }
  return out;
}
