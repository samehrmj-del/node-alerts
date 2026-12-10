import type { DataCfg } from '../config-types.js';
import type { Candle, Tf } from '../types.js';
import { httpGet, sleep } from '../http.js';
import { tfMs } from '../time.js';
/** Closed candles in [from, to] (open times). Binance kline: [openTime, o, h, l, c, v, closeTime, ...] */
export async function binanceRange(cfg: DataCfg, symbol: string, tf: Tf, from: number, to: number, now: number): Promise<Candle[]> {
  const out: Candle[] = [];
  let start = from;
  while (start <= to) {
    const url = `${cfg.binance.base_url}?symbol=${symbol}&interval=${tf}&startTime=${start}&endTime=${to}&limit=${cfg.binance.limit}`;
    const rows: any[] = await httpGet(url, cfg.http);
    if (!rows.length) break;
    for (const r of rows) {
      const closeTime = Number(r[6]);
      if (closeTime >= now) continue;           // still-open candle: never store
      out.push({ ts: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
    }
    const last = Number(rows[rows.length - 1][0]);
    if (rows.length < cfg.binance.limit) break;
    start = last + tfMs(tf);
    await sleep(cfg.http.min_interval_ms);
  }
  return out;
}
