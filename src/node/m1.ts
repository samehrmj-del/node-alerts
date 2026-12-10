// NODE-ONLY: reads the Binance 1m archive files (data/1m/<SYM>/<YYYY-MM>.csv.gz, ts,o,h,l,c,v) used by the
// backtest for intrabar SL/TP resolution. These files are deliberately NOT in the database (decision D).
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { ROOT } from './config.js';
import type { Candle } from '../core/types.js';
export function m1Dir(cfg: any, sym: string): string { return path.join(ROOT, cfg.backtest?.intrabar?.dir_1m ?? 'data/1m', sym); }
export function m1Months(cfg: any, sym: string): string[] {
  const d = m1Dir(cfg, sym); return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.csv.gz')).map((f) => f.slice(0, 7)).sort() : [];
}
export function loadM1Month(cfg: any, sym: string, ym: string): Candle[] {
  const f = path.join(m1Dir(cfg, sym), `${ym}.csv.gz`);
  if (!existsSync(f)) return [];
  return gunzipSync(readFileSync(f)).toString('utf8').trim().split('\n').map((l) => {
    const [ts, o, h, l2, c, v] = l.split(','); return { ts: +ts, o: +o, h: +h, l: +l2, c: +c, v: +v };
  });
}
/** 1m candles with open time in [from, to]. */
export function loadM1(cfg: any, sym: string, from: number, to: number): Candle[] {
  const out: Candle[] = [];
  const d = new Date(Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), 1));
  while (d.getTime() <= to) {
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    for (const k of loadM1Month(cfg, sym, ym)) if (k.ts >= from && k.ts <= to) out.push(k);
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}
