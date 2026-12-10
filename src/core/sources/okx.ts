/**
 * OKX public market data (Worker-safe: fetch only). Free, no key.
 *  - /api/v5/market/candles          → most recent ~1440 bars, limit ≤ 300
 *  - /api/v5/market/history-candles  → older bars, limit ≤ 100, paginate with `after=<ts>` (returns bars OLDER than ts)
 * Row: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]. For SPOT pairs `vol` is in BASE currency (BTC / PAXG),
 * same unit as Binance kline volume → we use `vol`. `confirm` = "1" only for a closed bar → open bars are dropped.
 * Bars are newest-first; we return them ascending. ts = open time UTC ms. Bar names: 15m, 1H, 4H (UTC-aligned).
 */
import type { Candle, Tf } from '../types.js';
import { httpGet, sleep, type HttpCfg } from '../http.js';
import { tfMs } from '../time.js';

export interface OkxCfg { base_url: string; history_limit: number; recent_limit: number; min_interval_ms: number }
export const OKX_BAR: Record<Tf, string> = { '1m': '1m', '15m': '15m', '1h': '1H', '4h': '4H' };
/** BTCUSDT → BTC-USDT */
export const okxInstId = (sym: string) => sym.includes('-') ? sym.toUpperCase() : sym.toUpperCase().replace(/(USDT|USDC|USD)$/, '-$1');

export function parseOkxRows(rows: any[][], now: number, tf: Tf): Candle[] {
  const step = tfMs(tf); const out: Candle[] = [];
  for (const r of rows) {
    const ts = Number(r[0]);
    if (r[8] !== '1' || ts + step > now) continue;      // only confirmed + fully elapsed bars
    out.push({ ts, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** Closed candles with open time in [from, to], walking backwards from `to` with history-candles. */
export async function okxRange(cfg: OkxCfg, http: HttpCfg, symbol: string, tf: Tf, from: number, to: number, now: number,
  onPage?: (rows: Candle[]) => void | Promise<void>): Promise<Candle[]> {
  const inst = okxInstId(symbol), bar = OKX_BAR[tf]; const out = new Map<number, Candle>();
  let after = Math.min(to + tfMs(tf), now + tfMs(tf));      // `after` is exclusive: bars with ts < after
  for (;;) {
    const url = `${cfg.base_url}/api/v5/market/history-candles?instId=${inst}&bar=${bar}&limit=${cfg.history_limit}&after=${after}`;
    const r = await httpGet(url, http);
    if (r.code !== '0') throw new Error(`OKX ${r.code} ${r.msg}`);
    const rows: any[][] = r.data ?? [];
    if (!rows.length) break;
    const page = parseOkxRows(rows, now, tf).filter((k) => k.ts >= from && k.ts <= to);
    for (const k of page) out.set(k.ts, k);
    if (onPage) await onPage(page);
    const oldest = Math.min(...rows.map((x) => Number(x[0])));
    if (oldest <= from || oldest >= after) break;
    after = oldest;
    await sleep(cfg.min_interval_ms);
  }
  return [...out.values()].sort((a, b) => a.ts - b.ts);
}

/** Last ~recent_limit closed bars (live tick path: one request). */
export async function okxRecent(cfg: OkxCfg, http: HttpCfg, symbol: string, tf: Tf, now: number): Promise<Candle[]> {
  const r = await httpGet(`${cfg.base_url}/api/v5/market/candles?instId=${okxInstId(symbol)}&bar=${OKX_BAR[tf]}&limit=${cfg.recent_limit}`, http);
  if (r.code !== '0') throw new Error(`OKX ${r.code} ${r.msg}`);
  return parseOkxRows(r.data ?? [], now, tf);
}
export async function okxLast(cfg: OkxCfg, http: HttpCfg, symbol: string): Promise<number> {
  const r = await httpGet(`${cfg.base_url}/api/v5/market/ticker?instId=${okxInstId(symbol)}`, http);
  return Number(r.data?.[0]?.last);
}
