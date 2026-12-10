/**
 * Runtime-agnostic incremental collector (fetch API only): meant for a Cloudflare Worker cron (every 1 min)
 * and usable from Node. For each live series it fetches from the last stored candle to the last CLOSED candle,
 * upserts, and rebuilds the affected higher-tf buckets. Never stores an open candle.
 */
import type { DataCfg } from './config-types.js';
import type { SeriesCfg, Tf } from './types.js';
import type { CandleStore } from './store.js';
import { tfMs, lastClosedOpen, floorTo, MS } from './time.js';
import { aggregate } from './aggregate.js';
import { sourceFor } from './sources/datasource.js';
import { log } from './log.js';
export const LIVE_SOURCES = new Set(['binance', 'nobitex']);
export async function collectSeries(cfg: DataCfg, store: CandleStore, s: SeriesCfg, now: number, nobitexDivisor: number): Promise<number> {
  const base = cfg.base_tf, step = tfMs(base);
  const last = lastClosedOpen(base, now);
  const stored = await store.lastTs(s.asset, base);
  const from = stored === null ? floorTo(now - cfg.nobitex.retention_days_15m * MS.day, step) : stored + step;
  if (from > last) return 0;
  const rows = await sourceFor(cfg, s.source, { nobitexDivisor }).fetchCandles(s.symbol, base, from, last, now);
  await store.upsert(s.asset, base, rows);
  if (rows.length) {
    const offset = s.source === 'nobitex' ? cfg.nobitex.bar_offset_minutes * MS.minute : 0;
    for (const tf of cfg.aggregate_tfs) {
      const big = tfMs(tf as Tf);
      const bucketStart = floorTo(rows[0].ts - offset, big) + offset;
      const kids = await store.range(s.asset, base, bucketStart, last);
      await store.upsert(s.asset, tf as Tf, aggregate(kids, base, tf as Tf, last + step, offset));
    }
  }
  log('info', 'collected', { asset: s.asset, rows: rows.length });
  return rows.length;
}
export async function collectOnce(cfg: DataCfg, store: CandleStore, now: number, nobitexDivisor: number): Promise<Record<string, number | string>> {
  const out: Record<string, number | string> = {};
  for (const s of cfg.series.filter((x) => LIVE_SOURCES.has(x.source))) {
    try { out[s.asset] = await collectSeries(cfg, store, s, now, nobitexDivisor); }
    catch (e: any) { out[s.asset] = `error: ${e?.message ?? e}`; log('error', 'collect failed', { asset: s.asset, err: String(e?.message ?? e) }); }
  }
  return out;
}
