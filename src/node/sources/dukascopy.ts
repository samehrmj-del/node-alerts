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

// ── Step 4: polite, resumable, file-cached Dukascopy loader behind the DataSource interface ─────────────
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { DataSource } from '../../core/sources/datasource.js';
import type { Tf } from '../../core/types.js';
import { aggregate } from '../../core/aggregate.js';
import { HttpError } from '../../core/http.js';

export interface DukaPolicy { cache_dir: string; pace_ms: number; backoff_rounds_ms: number[]; transport?: 'fetch' | 'curl' }
/** curl transport: in this sandbox Node's fetch cannot reach datafeed.dukascopy.com (connect timeout) while curl (system proxy) can. */
function curlGet(url: string, ua: string, timeoutMs: number): Uint8Array | null {
  const tmp = path.join(os.tmpdir(), `duka-${process.pid}.bi5`);
  let code = 0;
  try { code = Number(execFileSync('curl', ['-s', '-A', ua, '-m', String(Math.ceil(timeoutMs / 1000)), '-o', tmp, '-w', '%{http_code}', url], { encoding: 'utf8' })); }
  catch { throw new Error('curl transport failed'); }
  if (code === 404) return null;
  if (code !== 200) throw new HttpError(code, `HTTP ${code} ${url}`);
  return new Uint8Array(readFileSync(tmp));
}
export class DukascopyBlocked extends Error {}
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Real XAUUSD (1m BID) from Dukascopy day files. Node-only (Buffer + lzma).
 * - every day is cached as data/dukascopy/<SYM>/<YYYY-MM-DD>.csv.gz (ts,o,h,l,c,v) → resume = skip cached days
 * - empty days (weekend/holiday, 0 bytes or 404) are cached as an empty file
 * - one request at a time, `pace_ms` between requests; on 429/503/network error: back off per `backoff_rounds_ms`
 *   (e.g. [60s, 180s]); if the request still fails after the last round → DukascopyBlocked (caller stops & reports)
 * Live use is impossible (files appear after the day ends) → latestPrice reads the newest completed tick hour.
 */
export class DukascopyNodeSource implements DataSource {
  readonly id = 'dukascopy';
  private last = 0;
  constructor(private cfg: DataCfg, private pol: DukaPolicy, private root: string) {}
  private file(sym: string, day: number) { const d = new Date(day); const p = (n: number) => String(n).padStart(2, '0');
    return path.join(this.root, this.pol.cache_dir, sym, `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}.csv.gz`); }
  cached(sym: string, day: number): Candle[] | null {
    const f = this.file(sym, day); if (!existsSync(f)) return null;
    const t = gunzipSync(readFileSync(f)).toString('utf8').trim();
    return t ? t.split('\n').map((l) => { const [ts, o, h, l2, c, v] = l.split(',').map(Number); return { ts, o, h, l: l2, c, v }; }) : [];
  }
  private save(sym: string, day: number, rows: Candle[]) {
    const f = this.file(sym, day); mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, gzipSync(rows.map((k) => `${k.ts},${k.o},${k.h},${k.l},${k.c},${k.v}`).join('\n')));
  }
  private async polite<T>(fn: () => Promise<T>): Promise<T> {
    const rounds = [0, ...this.pol.backoff_rounds_ms];
    let lastErr: any;
    for (const wait of rounds) {
      if (wait) await sleepMs(wait);
      const gap = this.last + this.pol.pace_ms - Date.now(); if (gap > 0) await sleepMs(gap);
      try { this.last = Date.now(); return await fn(); }
      catch (e: any) { lastErr = e; if (e instanceof HttpError && ![429, 503, 502, 500].includes(e.status)) throw e; }
    }
    throw new DukascopyBlocked(`Dukascopy still failing after ${this.pol.backoff_rounds_ms.length} backoff rounds: ${lastErr?.message ?? lastErr}`);
  }
  /** One UTC day of 1m candles (cache first). */
  async day(sym: string, day: number): Promise<Candle[]> {
    const c = this.cached(sym, day); if (c) return c;
    const http = { ...this.cfg.http, max_retries: 0 };
    const rows = await this.polite(async () => {
      const url = `${dayPath(this.cfg, sym, day)}/BID_candles_min_1.bi5`;
      const raw = this.pol.transport === 'curl' ? curlGet(url, this.cfg.dukascopy.user_agent, this.cfg.http.timeout_ms)
        : await httpGet(url, http, { binary: true, allow404: true, headers: { 'User-Agent': this.cfg.dukascopy.user_agent } });
      return raw === null ? [] : decodeDay1m(raw, day, this.cfg.dukascopy.price_scale);
    });
    this.save(sym, day, rows); return rows;
  }
  async fetchCandles(symbol: string, tf: Tf, from: number, to: number, now = Date.now()): Promise<Candle[]> {
    const out: Candle[] = [];
    for (let d = floorTo(from, MS.day); d <= to && d + MS.day <= now; d += MS.day) {
      const m1 = await this.day(symbol, d);
      const rows = tf === '1m' ? m1 : aggregate(m1, '1m', tf, d + MS.day);
      for (const k of rows) if (k.ts >= from && k.ts <= to) out.push(k);
    }
    return out;
  }
  /** Delayed: close of the newest completed tick hour (Dukascopy has no real-time public feed). */
  async latestPrice(symbol: string, now = Date.now()): Promise<number> {
    const day = floorTo(now, MS.day);
    const m = await this.polite(() => dukascopyTodayHours(this.cfg, symbol, day, now));
    if (!m.length) throw new Error('dukascopy: no completed tick hour today');
    return m[m.length - 1].c;
  }
}
