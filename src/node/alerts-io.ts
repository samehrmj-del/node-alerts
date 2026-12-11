/** Real network fetchers for the alert runner (Binance = the one fixed source; Nobitex = display only). NODE-ONLY. */
import { httpGet, sleep } from '../core/http.js';
import type { Candle } from '../core/types.js';
import { fetchNobitex } from '../alert/nobitex.js';
import type { AlertFetchers } from './alerts-runner.js';

export function binanceFetchers(cfg: any): AlertFetchers {
  const A = cfg.alerts, base = A.source_base_url, http = A.http, Q = 15 * 60_000;
  return {
    async c15(asset, from, to, now) {
      const out: Candle[] = []; let start = from;
      while (start <= to) {
        const rows: any[] = await httpGet(`${base}/klines?symbol=${asset}&interval=15m&startTime=${start}&endTime=${to}&limit=1000`, http);
        if (!rows.length) break;
        for (const r of rows) if (Number(r[6]) < now) out.push({ ts: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] });
        if (rows.length < 1000) break;
        start = Number(rows[rows.length - 1][0]) + Q; await sleep(http.min_interval_ms);
      }
      return out;
    },
    async ticker(asset) { const j = await httpGet(`${base}${A.intrabar.ticker_path}?symbol=${asset}`, http); return Number(j.price); },
    nobitex: () => fetchNobitex(A.nobitex.base_url, A.nobitex.timeout_ms),
  };
}
