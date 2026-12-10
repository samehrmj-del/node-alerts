/**
 * Indicators (spec §4). Pure, runtime-agnostic, CAUSAL: out[i] depends only on candles[0..i]
 * (so it is valid to evaluate at bar i once bar i is closed). Warm-up values are NaN.
 *
 * Smoothing conventions (match TradingView Pine v6):
 *  - ATR, RSI, ADX use Wilder smoothing = Pine ta.rma: alpha = 1/len, seeded with the SMA of the first `len` values.
 *  - EMA is the standard EMA (alpha = 2/(len+1)), seeded with an SMA like Pine ta.ema. Wilder does NOT apply.
 *  - VWAP is cumulative Σ(hlc3·v)/Σv, reset at the anchor (00:00 UTC). Wilder does NOT apply.
 *  - Volume SMA is a plain rolling mean.
 */
import type { Candle } from './types.js';
import { MS, floorTo } from './time.js';

export function sma(src: number[], len: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let sum = 0, n = 0;
  for (let i = 0; i < src.length; i++) {
    const x = src[i];
    if (Number.isNaN(x)) { sum = 0; n = 0; continue; }
    sum += x; n++;
    if (n > len) { sum -= src[i - len]; n = len; }
    if (n === len) out[i] = sum / len;
  }
  return out;
}

/** Generic SMA-seeded exponential smoother; leading NaNs are skipped (series starts at first finite value). */
function seededSmooth(src: number[], len: number, alpha: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let start = 0; while (start < src.length && Number.isNaN(src[start])) start++;
  if (src.length - start < len) return out;
  let acc = 0;
  for (let i = start; i < start + len; i++) acc += src[i];
  let prev = acc / len; out[start + len - 1] = prev;
  for (let i = start + len; i < src.length; i++) { prev = alpha * src[i] + (1 - alpha) * prev; out[i] = prev; }
  return out;
}
export const ema = (src: number[], len: number) => seededSmooth(src, len, 2 / (len + 1));
/** Wilder / RMA (Pine ta.rma). */
export const rma = (src: number[], len: number) => seededSmooth(src, len, 1 / len);

/** True range; bar 0 has no previous close → NaN (Pine ta.tr(false)); ATR seeds from bar 1. */
export function trueRange(c: Candle[]): number[] {
  return c.map((k, i) => i === 0 ? NaN : Math.max(k.h - k.l, Math.abs(k.h - c[i - 1].c), Math.abs(k.l - c[i - 1].c)));
}
export const atr = (c: Candle[], len = 14) => rma(trueRange(c), len);

export function rsi(c: Candle[], len = 14): number[] {
  const up = c.map((k, i) => i === 0 ? NaN : Math.max(k.c - c[i - 1].c, 0));
  const dn = c.map((k, i) => i === 0 ? NaN : Math.max(c[i - 1].c - k.c, 0));
  const u = rma(up, len), d = rma(dn, len);
  return u.map((x, i) => Number.isNaN(x) ? NaN : d[i] === 0 ? 100 : x === 0 ? 0 : 100 - 100 / (1 + x / d[i]));
}

/** ADX as Pine ta.dmi(len, len): +DI/−DI from RMA(+DM)/RMA(TR), ADX = RMA(|+DI−−DI| / (+DI+−DI)) × 100. */
export function adx(c: Candle[], len = 14, adxLen = len): { adx: number[]; plusDi: number[]; minusDi: number[] } {
  const pdm = c.map((k, i) => { if (i === 0) return NaN; const up = k.h - c[i - 1].h, dn = c[i - 1].l - k.l; return up > dn && up > 0 ? up : 0; });
  const mdm = c.map((k, i) => { if (i === 0) return NaN; const up = k.h - c[i - 1].h, dn = c[i - 1].l - k.l; return dn > up && dn > 0 ? dn : 0; });
  const tr = rma(trueRange(c), len), p = rma(pdm, len), m = rma(mdm, len);
  const plusDi = p.map((x, i) => 100 * x / tr[i]), minusDi = m.map((x, i) => 100 * x / tr[i]);
  const dx = plusDi.map((x, i) => { const s = x + minusDi[i]; return Number.isNaN(s) ? NaN : Math.abs(x - minusDi[i]) / (s === 0 ? 1 : s); });
  return { adx: rma(dx, adxLen).map((x) => 100 * x), plusDi, minusDi };
}

/** Daily VWAP anchored at 00:00 UTC (each candle belongs to the UTC day of its OPEN time), source hlc3. */
export function vwapDaily(c: Candle[]): number[] {
  const out = new Array<number>(c.length).fill(NaN);
  let day = -1, pv = 0, vv = 0;
  for (let i = 0; i < c.length; i++) {
    const d = floorTo(c[i].ts, MS.day);
    if (d !== day) { day = d; pv = 0; vv = 0; }
    const tp = (c[i].h + c[i].l + c[i].c) / 3;
    pv += tp * c[i].v; vv += c[i].v;
    out[i] = vv > 0 ? pv / vv : tp;
  }
  return out;
}

export interface IndicatorCfg { atr_len: number; rsi_len: number; adx_len: number; ema_lens: number[]; vol_sma_len: number }
export interface IndicatorSet { atr: number[]; rsi: number[]; adx: number[]; plusDi: number[]; minusDi: number[]; ema: Record<number, number[]>; volSma: number[]; vwap: number[] }
export function computeIndicators(c: Candle[], cfg: IndicatorCfg): IndicatorSet {
  const close = c.map((k) => k.c);
  const d = adx(c, cfg.adx_len);
  return {
    atr: atr(c, cfg.atr_len), rsi: rsi(c, cfg.rsi_len), adx: d.adx, plusDi: d.plusDi, minusDi: d.minusDi,
    ema: Object.fromEntries(cfg.ema_lens.map((n) => [n, ema(close, n)])),
    volSma: sma(c.map((k) => k.v), cfg.vol_sma_len), vwap: vwapDaily(c),
  };
}
