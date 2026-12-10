// NODE-ONLY data access for the step-4 backtest.
//  - 15m: Binance = aggregated from the 1m archive files (identical to the DB's 15m on the overlap, see tests);
//         OKX / KuCoin = data/alt-candles.sqlite (OKX_<SYM>, KUCOIN_<SYM>).
//  - 1m (intrabar): Binance data/1m/<SYM>/, OKX/KuCoin data/1m-alt/<SRC>_<SYM>/ — monthly gz CSV (ts,o,h,l,c,v).
// 1h/4h are always aggregated in memory from the 15m series (same as the DB's 1h/4h).
import { readFileSync, existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { ROOT } from './config.js';
import { openDb, getCandles } from './db.js';
import { aggregate } from '../core/aggregate.js';
import { MS } from '../core/time.js';
import type { Candle } from '../core/types.js';

export type SrcId = 'binance' | 'okx' | 'kucoin';
export function m1DirFor(src: SrcId, sym: string): string {
  return src === 'binance' ? path.join(ROOT, 'data', '1m', sym) : path.join(ROOT, 'data', '1m-alt', `${src.toUpperCase()}_${sym}`);
}
function parseCsvGz(f: string): Candle[] {
  const t = gunzipSync(readFileSync(f)).toString('utf8').trim(); if (!t) return [];
  return t.split('\n').map((l) => { const a = l.split(','); return { ts: +a[0], o: +a[1], h: +a[2], l: +a[3], c: +a[4], v: +a[5] }; });
}
/** All 1m files of a series, in time order. */
export function m1Files(src: SrcId, sym: string): string[] {
  const d = m1DirFor(src, sym); return existsSync(d) ? readdirSync(d).filter((f) => /^\d{4}-\d{2}\.csv\.gz$/.test(f)).sort().map((f) => path.join(d, f)) : [];
}

/** Dense 1m store: minute index → o,h,l,c (NaN = no 1m bar). */
export class M1Store {
  t0 = 0; n = 0; o!: Float64Array; h!: Float64Array; l!: Float64Array; c!: Float64Array; count = 0;
  constructor(public src: SrcId, public sym: string) {
    const files = m1Files(src, sym); if (!files.length) { this.o = this.h = this.l = this.c = new Float64Array(0); return; }
    const first = Date.parse(path.basename(files[0]).slice(0, 7) + '-01T00:00:00Z');
    const lastF = path.basename(files[files.length - 1]).slice(0, 7), e = new Date(lastF + '-01T00:00:00Z'); e.setUTCMonth(e.getUTCMonth() + 1);
    this.t0 = first; this.n = Math.round((e.getTime() - first) / MS.minute);
    this.o = new Float64Array(this.n).fill(NaN); this.h = new Float64Array(this.n).fill(NaN); this.l = new Float64Array(this.n).fill(NaN); this.c = new Float64Array(this.n).fill(NaN);
    for (const f of files) for (const k of parseCsvGz(f)) {
      const j = Math.round((k.ts - this.t0) / MS.minute); if (j < 0 || j >= this.n) continue;
      this.o[j] = k.o; this.h[j] = k.h; this.l[j] = k.l; this.c[j] = k.c; this.count++;
    }
  }
  /** 1m bars with open time in [ts, ts + 15m) that exist. */
  bars15(ts: number): Candle[] {
    const out: Candle[] = []; const j0 = Math.round((ts - this.t0) / MS.minute);
    for (let j = j0; j < j0 + 15; j++) if (j >= 0 && j < this.n && !Number.isNaN(this.o[j])) out.push({ ts: this.t0 + j * MS.minute, o: this.o[j], h: this.h[j], l: this.l[j], c: this.c[j], v: 0 });
    return out;
  }
}

/** 15m candles for a source. Binance: aggregated from 1m files (complete history); others: alt DB. */
export function load15(src: SrcId, sym: string, cfg: any): Candle[] {
  if (src === 'binance') {
    const files = m1Files('binance', sym), cache = path.join(ROOT, 'data', 'step4', 'cache', `binance15-${sym}.json`);
    const sig = files.map((f) => `${path.basename(f)}:${statSync(f).size}`).join('|');
    if (existsSync(cache)) { const j = JSON.parse(readFileSync(cache, 'utf8')); if (j.sig === sig) return j.c15; }
    const out: Candle[] = [];
    for (const f of files) { const m = parseCsvGz(f); if (m.length) out.push(...aggregate(m, '1m', '15m', m[m.length - 1].ts + MS.minute)); }
    mkdirSync(path.dirname(cache), { recursive: true }); writeFileSync(cache, JSON.stringify({ sig, c15: out }));
    return out;
  }
  const db = openDb(cfg.data.okx.alt_db_path);
  const rows = getCandles(db, `${src.toUpperCase()}_${sym}`, '15m'); db.close(); return rows;
}
export function htf(c15: Candle[]): { c1h: Candle[]; c4h: Candle[] } {
  const wm = c15.length ? c15[c15.length - 1].ts + 15 * MS.minute : 0;
  const c1h = aggregate(c15, '15m', '1h', wm);
  return { c1h, c4h: aggregate(c1h, '1h', '4h', wm) };
}
