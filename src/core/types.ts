export type Tf = '1m' | '15m' | '1h' | '4h';
export interface Candle { ts: number; o: number; h: number; l: number; c: number; v: number; }
export type Market = 'crypto' | 'metal';
export interface SeriesCfg { asset: string; source: 'binance' | 'nobitex' | 'dukascopy'; symbol: string; native_tf: Tf; market: Market; }
