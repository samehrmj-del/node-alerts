/**
 * DataSource abstraction (decision A, 2026-12-10). Every price source sits behind this interface so
 * the gold feed (PAXGUSDT today) can be swapped for real XAUUSD (Dukascopy / Twelve Data) by config only:
 *   data.gold_source: paxg | dukascopy | twelvedata
 * Runtime-agnostic (fetch only). All candle methods return CLOSED candles only, ts = open time UTC ms.
 */
import type { DataCfg } from '../config-types.js';
import type { Candle, Tf } from '../types.js';
import { httpGet } from '../http.js';
import { binanceRange } from './binance.js';
import { nobitexRange } from './nobitex.js';
import { okxRange, okxLast, type OkxCfg } from './okx.js';
import { kucoinRange, kucoinLast, type KucoinCfg } from './kucoin.js';

export interface DataSource {
  readonly id: string;
  /** Closed candles with open time in [from, to] (UTC ms). */
  fetchCandles(symbol: string, tf: Tf, from: number, to: number, now?: number): Promise<Candle[]>;
  /** Last traded / mid price, in the source's unit (USD, or TOMAN for Nobitex after unit normalisation). */
  latestPrice(symbol: string): Promise<number>;
}

export class NotImplementedSource extends Error {
  constructor(id: string, what: string) { super(`${id}: ${what} not implemented yet (stub; select another data.gold_source)`); }
}

export class BinanceVisionSource implements DataSource {
  readonly id = 'binance_vision';
  constructor(private cfg: DataCfg) {}
  fetchCandles(symbol: string, tf: Tf, from: number, to: number, now = Date.now()) { return binanceRange(this.cfg, symbol, tf, from, to, now); }
  async latestPrice(symbol: string): Promise<number> {
    const base = this.cfg.binance.base_url.replace(/\/klines$/, '');
    const r = await httpGet(`${base}/ticker/price?symbol=${symbol}`, this.cfg.http);
    return Number(r.price);
  }
}

export class NobitexSource implements DataSource {
  readonly id = 'nobitex';
  /** divisor converts UDF prices to TOMAN (1 = already toman; detected by detectNobitexDivisor). */
  constructor(private cfg: DataCfg, private divisor = 1) {}
  fetchCandles(symbol: string, tf: Tf, from: number, to: number, now = Date.now()) { return nobitexRange(this.cfg, symbol, tf, from, to, now, this.divisor); }
  /** symbol like 'usdtirt' → /market/stats src=usdt dst=rls; returns TOMAN mid of best bid/ask (spec §2). */
  async latestPrice(symbol: string): Promise<number> {
    const src = symbol.toLowerCase().replace(/irt$/, '');
    const n = this.cfg.nobitex;
    const r = await httpGet(`${n.base_url}${n.stats_path}?srcCurrency=${src}&dstCurrency=rls`, this.cfg.http);
    const s = r.stats[`${src}-rls`];
    const mid = (Number(s.bestBuy) + Number(s.bestSell)) / 2;
    return (mid > 0 ? mid : Number(s.latest)) / n.rial_per_toman;   // /market/stats is in RIAL
  }
}

/** Gold = PAXG (Binance), the spec's fallback for XAUUSD. Logical symbol XAUUSD maps to PAXGUSDT. */
export class PaxgAsGoldSource implements DataSource {
  readonly id = 'paxg_as_gold';
  private inner: BinanceVisionSource;
  constructor(cfg: DataCfg, private paxgSymbol = 'PAXGUSDT') { this.inner = new BinanceVisionSource(cfg); }
  fetchCandles(_symbol: string, tf: Tf, from: number, to: number, now?: number) { return this.inner.fetchCandles(this.paxgSymbol, tf, from, to, now); }
  latestPrice() { return this.inner.latestPrice(this.paxgSymbol); }
}

/** STUB. Real XAUUSD 1m BID from Dukascopy day files. Bulk decode needs Buffer+lzma → see src/node/sources/dukascopy.ts
 * (Node-only, used by the backfill). Live use is not possible: day files are published after the day ends. */
export class DukascopySource implements DataSource {
  readonly id = 'dukascopy';
  async fetchCandles(): Promise<Candle[]> { throw new NotImplementedSource(this.id, 'runtime-agnostic fetchCandles (use node backfill)'); }
  async latestPrice(): Promise<number> { throw new NotImplementedSource(this.id, 'latestPrice'); }
}

/** STUB. Twelve Data XAU/USD (needs a free API key in env TWELVEDATA_API_KEY). */
export class TwelveDataSource implements DataSource {
  readonly id = 'twelvedata';
  constructor(private apiKey?: string) {}
  async fetchCandles(): Promise<Candle[]> { throw new NotImplementedSource(this.id, this.apiKey ? 'fetchCandles' : 'fetchCandles (no API key)'); }
  async latestPrice(): Promise<number> { throw new NotImplementedSource(this.id, 'latestPrice'); }
}

/** OKX spot (live USD source for Cloudflare Workers Free, approved 2026-12-10). symbol BTCUSDT or BTC-USDT. */
export class OkxSource implements DataSource {
  readonly id = 'okx';
  constructor(private cfg: DataCfg) {}
  private get o(): OkxCfg { if (!this.cfg.okx) throw new Error('data.okx missing in config'); return this.cfg.okx; }
  fetchCandles(symbol: string, tf: Tf, from: number, to: number, now = Date.now()) { return okxRange(this.o, this.cfg.http, symbol, tf, from, to, now); }
  latestPrice(symbol: string) { return okxLast(this.o, this.cfg.http, symbol); }
}
/** KuCoin spot — fallback when OKX fails. */
export class KucoinSource implements DataSource {
  readonly id = 'kucoin';
  constructor(private cfg: DataCfg) {}
  private get k(): KucoinCfg { if (!this.cfg.kucoin) throw new Error('data.kucoin missing in config'); return this.cfg.kucoin; }
  fetchCandles(symbol: string, tf: Tf, from: number, to: number, now = Date.now()) { return kucoinRange(this.k, this.cfg.http, symbol, tf, from, to, now); }
  latestPrice(symbol: string) { return kucoinLast(this.k, this.cfg.http, symbol); }
}

export type GoldSourceId = 'paxg' | 'dukascopy' | 'twelvedata';
/** Source for a configured series; gold (logical XAUUSD) follows data.gold_source. */
export function sourceFor(cfg: DataCfg, source: string, opts: { nobitexDivisor?: number; twelveDataKey?: string } = {}): DataSource {
  switch (source) {
    case 'binance': return new BinanceVisionSource(cfg);
    case 'nobitex': return new NobitexSource(cfg, opts.nobitexDivisor ?? 1);
    case 'gold': return goldSource(cfg, opts);
    case 'okx': return new OkxSource(cfg);
    case 'kucoin': return new KucoinSource(cfg);
    case 'dukascopy': return new DukascopySource();
    case 'twelvedata': return new TwelveDataSource(opts.twelveDataKey);
    default: throw new Error(`unknown source ${source}`);
  }
}
export function goldSource(cfg: DataCfg, opts: { twelveDataKey?: string } = {}): DataSource {
  const g = (cfg.gold_source ?? 'paxg') as GoldSourceId;
  if (g === 'paxg') return new PaxgAsGoldSource(cfg);
  if (g === 'dukascopy') return new DukascopySource();
  if (g === 'twelvedata') return new TwelveDataSource(opts.twelveDataKey);
  throw new Error(`unknown data.gold_source ${g}`);
}
