/**
 * KuCoin public market data (Worker-safe: fetch only). Fallback for OKX.
 *  GET /api/v1/market/candles?type=15min&symbol=BTC-USDT&startAt=<s>&endAt=<s>  (seconds; ≤1500 bars per call, newest first; endAt EXCLUSIVE)
 * Row: [time(s), open, CLOSE, HIGH, LOW, volume(BASE), turnover(quote)] — note the o,c,h,l order.
 * KuCoin has no "confirmed" flag: a bar is closed iff open + tf ≤ now (the newest bar is usually still open).
 */
import type { Candle, Tf } from '../types.js';
import { httpGet, sleep, type HttpCfg } from '../http.js';
import { tfMs } from '../time.js';
export interface KucoinCfg { base_url: string; max_bars: number; min_interval_ms: number }
export const KUCOIN_TYPE: Record<Tf, string> = { '1m': '1min', '15m': '15min', '1h': '1hour', '4h': '4hour' };
export const kucoinSymbol = (sym: string) => sym.includes('-') ? sym.toUpperCase() : sym.toUpperCase().replace(/(USDT|USDC)$/, '-$1');
export function parseKucoinRows(rows: any[][], now: number, tf: Tf): Candle[] {
  const step = tfMs(tf);
  return rows.map((r) => ({ ts: Number(r[0]) * 1000, o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5] }))
    .filter((k) => k.ts + step <= now).map(({ ts, o, h, l, c, v }) => ({ ts, o, h, l, c, v })).sort((a, b) => a.ts - b.ts);
}
export async function kucoinRange(cfg: KucoinCfg, http: HttpCfg, symbol: string, tf: Tf, from: number, to: number, now: number): Promise<Candle[]> {
  const step = tfMs(tf), out = new Map<number, Candle>();
  let end = Math.min(to, now);
  while (end >= from) {
    const start = Math.max(from, end - (cfg.max_bars - 1) * step);
    const r = await httpGet(`${cfg.base_url}/api/v1/market/candles?type=${KUCOIN_TYPE[tf]}&symbol=${kucoinSymbol(symbol)}&startAt=${Math.floor(start / 1000)}&endAt=${Math.floor((end + step) / 1000)}`   /* endAt is EXCLUSIVE (verified 2026-12-10) → +1 bar so `end` is included */, http);
    if (r.code !== '200000') throw new Error(`KuCoin ${r.code} ${r.msg}`);
    const rows: any[][] = r.data ?? [];
    for (const k of parseKucoinRows(rows, now, tf)) if (k.ts >= from && k.ts <= to) out.set(k.ts, k);
    if (!rows.length) break;
    end = start - step;
    await sleep(cfg.min_interval_ms);
  }
  return [...out.values()].sort((a, b) => a.ts - b.ts);
}
export async function kucoinLast(cfg: KucoinCfg, http: HttpCfg, symbol: string): Promise<number> {
  const r = await httpGet(`${cfg.base_url}/api/v1/market/orderbook/level1?symbol=${kucoinSymbol(symbol)}`, http);
  return Number(r.data?.price);
}
