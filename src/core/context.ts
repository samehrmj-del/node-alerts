/**
 * Market context for one asset (spec §4): 15m candles + causal indicators, and the 1h / 4h series with their own
 * indicators. HTF values at 15m bar i are read from the LAST HTF BAR THAT HAD CLOSED by the close of bar i
 * (open + tf ≤ c15[i].ts + 15m) → no lookahead. Runtime-agnostic (Worker-safe).
 */
import type { Candle } from './types.js';
import { MS } from './time.js';
import { computeIndicators, atr, sma, type IndicatorCfg, type IndicatorSet } from './indicators.js';

export interface MarketCtx {
  asset: string;
  c15: Candle[]; ind15: IndicatorSet; atr15: number[]; atrSma: number[];
  c1h: Candle[]; ind1h: IndicatorSet;
  c4h: Candle[]; ind4h: IndicatorSet;
  /** index of the last closed 1h / 4h bar at 15m bar i (−1 if none) */
  h1At: Int32Array; h4At: Int32Array;
}

function htfIndex(c15: Candle[], htf: Candle[], step: number): Int32Array {
  const out = new Int32Array(c15.length).fill(-1); let j = -1;
  for (let i = 0; i < c15.length; i++) {
    const asOf = c15[i].ts + 15 * MS.minute;
    while (j + 1 < htf.length && htf[j + 1].ts + step <= asOf) j++;
    out[i] = j;
  }
  return out;
}

export function buildCtx(asset: string, c15: Candle[], c1h: Candle[], c4h: Candle[], ic: IndicatorCfg, atrRegimeLen: number): MarketCtx {
  const ind15 = computeIndicators(c15, ic), atr15 = ind15.atr.length ? ind15.atr : atr(c15, ic.atr_len);
  return {
    asset, c15, ind15, atr15, atrSma: sma(atr15, atrRegimeLen),
    c1h, ind1h: computeIndicators(c1h, ic), c4h, ind4h: computeIndicators(c4h, ic),
    h1At: htfIndex(c15, c1h, MS.hour), h4At: htfIndex(c15, c4h, 4 * MS.hour),
  };
}
