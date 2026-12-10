import type { DataCfg } from '../config-types.js';
import type { Candle, Tf } from '../types.js';
import { httpGet, sleep } from '../http.js';
import { tfMs, MS } from '../time.js';
import { log } from '../log.js';
const UNIT_CHECK_LOOKBACK_BARS = 8;
const RES: Partial<Record<Tf, string>> = { '15m': '15', '1h': '60', '4h': '240' };
/** Nobitex UDF returns at most N bars, newest-first clamp → page backwards with `to`. Times are seconds. */
export async function nobitexRange(cfg: DataCfg, symbol: string, tf: Tf, from: number, to: number, now: number, divisor: number): Promise<Candle[]> {
  const res = RES[tf]; if (!res) throw new Error(`nobitex tf ${tf} unsupported`);
  const step = tfMs(tf);
  const map = new Map<number, Candle>();
  let hi = to;
  for (;;) {
    const url = `${cfg.nobitex.base_url}${cfg.nobitex.udf_path}?symbol=${symbol}&resolution=${res}&from=${Math.floor(from / MS.second)}&to=${Math.floor((hi + step) / MS.second)}`;
    const d = await httpGet(url, cfg.http);
    if (d.s === 'no_data' || !d.t?.length) break;
    if (d.s !== 'ok') throw new Error(`nobitex ${symbol}: ${JSON.stringify(d).slice(0, 200)}`);
    for (let i = 0; i < d.t.length; i++) {
      const ts = d.t[i] * MS.second;
      if (ts < from || ts > to || ts + step > now) continue;   // drop still-open candle
      map.set(ts, { ts, o: d.o[i] / divisor, h: d.h[i] / divisor, l: d.l[i] / divisor, c: d.c[i] / divisor, v: d.v[i] });
    }
    const earliest = d.t[0] * MS.second;
    if (earliest <= from || d.t.length < cfg.nobitex.max_bars_per_request) break;
    hi = earliest - step;
    await sleep(cfg.http.min_interval_ms);
  }
  return [...map.values()].sort((a, b) => a.ts - b.ts);
}
/**
 * Unit validation (spec §2): compare UDF last close with /market/stats (documented as RIAL).
 * Returns divisor that converts UDF prices to TOMAN (1 if UDF already toman, 10 if rial).
 */
export async function detectNobitexDivisor(cfg: DataCfg, now: number): Promise<{ divisor: number; udfClose: number; statsRial: number }> {
  const n = cfg.nobitex, sc = n.stats_check;
  const stats = await httpGet(`${n.base_url}${n.stats_path}?srcCurrency=${sc.src}&dstCurrency=${sc.dst}`, cfg.http);
  const statsRial = Number(stats.stats[`${sc.src}-${sc.dst}`].latest);
  const step = tfMs('15m');
  const d = await httpGet(`${n.base_url}${n.udf_path}?symbol=${sc.symbol}&resolution=15&from=${Math.floor((now - UNIT_CHECK_LOOKBACK_BARS * step) / MS.second)}&to=${Math.floor(now / MS.second)}`, cfg.http);
  const udfClose = d.c[d.c.length - 1];
  const asToman = statsRial / n.rial_per_toman;
  let divisor: number;
  if (Math.abs(udfClose / asToman - 1) <= n.unit_ratio_tolerance) divisor = 1;
  else if (Math.abs(udfClose / statsRial - 1) <= n.unit_ratio_tolerance) divisor = n.rial_per_toman;
  else throw new Error(`nobitex unit check inconclusive: udf=${udfClose} statsRial=${statsRial}`);
  log('info', 'nobitex unit', { udfClose, statsRial, udfUnit: divisor === 1 ? 'TOMAN' : 'RIAL', divisor });
  return { divisor, udfClose, statsRial };
}
