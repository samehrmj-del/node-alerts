import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import { newTrade, stepM1, onBar15Close, stepBarNo1m, trailLevel, type CostProfile } from '../src/core/sim.js';
import { applyTradeResult, circuitBroken } from '../src/core/veto.js';
import { summarize, acceptance, bootstrapCI, pfOf, maxDrawdown } from '../src/core/metrics.js';
import type { Levels } from '../src/core/signal-build.js';
import { MS } from '../src/core/time.js';
const cfg: any = loadConfig();
const T0 = Date.UTC(2026, 0, 5, 12, 0);           // signal time (close of the confirmation bar)
const zero: CostProfile = { fee: 0, slippage: 0, spread_usd: 0 };
// long: E1 100, E2 99, E3 98, SL 97 → tranche risks 3, 2, 1 → qty .1, .15, .4 ; avg entry plan = 98.9, risk 1.9
const lvL = (): Levels => ({ entries: [100, 99, 98], weights: [0.3, 0.3, 0.4], avgEntry: 98.9, sl: 97, risk: 1.9, riskAtr: 1, tp: [100.8, 102.32, 104.6], tpR: [1, 1.8, 3], roomR: Infinity });
const m1 = (k: number, o: number, h: number, l: number, c: number) => ({ ts: T0 + k * MS.minute, o, h, l, c, v: 1 });
const mk = (lv = lvL()) => newTrade('t', 'BTCUSDT', 'A', 1, 80, T0, lv, cfg);

describe('simulator: staged entries (spec §9)', () => {
  it('sizes each tranche so it risks w_i R; fills E1, E2 on a dip to 98.5 but not E3', () => {
    const t = mk(); expect(t.qtyPlan.map((q) => +q.toFixed(4))).toEqual([0.1, 0.15, 0.4]);
    stepM1(t, m1(0, 100.5, 100.6, 98.5, 98.7), zero, cfg);
    expect(t.filled).toEqual([true, true, false]); expect(t.state).toBe('ACTIVE'); expect(t.openQty).toBeCloseTo(0.25);
  });
  it('E1 above the market at signal time fills at the open (limit or better)', () => {
    const t = mk(); stepM1(t, m1(0, 99.6, 99.8, 99.5, 99.7), zero, cfg);
    expect(t.filled).toEqual([true, false, false]); expect(t.fillPx[0]).toBe(99.6);
  });
  it('all three filled then SL → exactly −1R before costs', () => {
    const t = mk(); stepM1(t, m1(0, 100.2, 100.3, 97.9, 98.2), zero, cfg); stepM1(t, m1(1, 98.2, 98.3, 96.9, 97.1), zero, cfg);
    expect(t.state).toBe('CLOSED'); expect(t.exit).toBe('SL'); expect(t.rNet!).toBeCloseTo(-1, 10);
  });
});

describe('simulator: staged exits and stop moves (spec §9, §10)', () => {
  it('TP1 40% → stop to average fill; TP2 35% → stop to TP1; TP3 25% → closed; R matches a hand calculation', () => {
    const t = mk();
    stepM1(t, m1(0, 100.2, 100.3, 98.9, 99.1), zero, cfg);                 // E1 + E2 filled (qty .1 @100, .15 @99)
    const q = 0.25, avg = (0.1 * 100 + 0.15 * 99) / q;
    stepM1(t, m1(1, 99.2, 100.9, 99.1, 100.85), zero, cfg);                // TP1 100.8 hit
    expect(t.state).toBe('TP1'); expect(t.entriesOpen).toBe(false); expect(t.stop).toBeCloseTo(avg); expect(t.openQty).toBeCloseTo(0.6 * q);
    stepM1(t, m1(2, 100.9, 102.4, 100.85, 102.3), zero, cfg);              // TP2
    expect(t.state).toBe('TP2'); expect(t.stop).toBeCloseTo(100.8);
    stepM1(t, m1(3, 102.3, 104.7, 102.2, 104.5), zero, cfg);               // TP3
    expect(t.exit).toBe('TP3');
    const exp = 0.4 * q * (100.8 - avg) + 0.35 * q * (102.32 - avg) + 0.25 * q * (104.6 - avg);
    expect(t.rNet!).toBeCloseTo(exp, 10);
  });
  it('after TP1 a return to the average fill exits at BE (≈ +TP1 part only)', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg); stepM1(t, m1(1, 100, 100.9, 99.95, 100.85), zero, cfg);
    stepM1(t, m1(2, 100.85, 100.9, 99.8, 99.9), zero, cfg);
    expect(t.exit).toBe('BE'); expect(t.rNet!).toBeCloseTo(0.4 * 0.1 * 0.8, 10);
  });
  it('after TP2 the runner trails under min(last-5 lows, EMA20) at 15m closes, never loosening', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg); stepM1(t, m1(1, 100, 102.4, 99.95, 102.3), zero, cfg);
    expect(t.state).toBe('TP2');
    onBar15Close(t, { ts: T0, o: 100, h: 102.4, l: 99.9, c: 102.3, v: 1 }, 101.5, zero, cfg); expect(t.stop).toBe(101.5);
    onBar15Close(t, { ts: T0 + 15 * MS.minute, o: 102, h: 102.5, l: 101.9, c: 102.2, v: 1 }, 101.2, zero, cfg); expect(t.stop).toBe(101.5);
    const c = [{ l: 5 }, { l: 4 }, { l: 6 }].map((x, k) => ({ ts: k, o: 0, h: 0, c: 0, v: 0, l: x.l }));
    expect(trailLevel(c as any, 4.5, 2, 1, 5)).toBe(4); expect(trailLevel(c as any, 3.5, 2, 1, 5)).toBe(3.5);
  });
});

describe('simulator: SL-first tie rule (spec §3)', () => {
  it('stop in force and TP1 both touched in the SAME 1m bar → SL first', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg);     // E1 filled, stop 97
    stepM1(t, m1(1, 100, 101, 96.9, 99), zero, cfg);                          // low ≤ 97 and high ≥ 100.8 in one bar
    expect(t.exit).toBe('SL'); expect(t.slFirstTies).toBe(1); expect(t.tpHit[0]).toBe(false);
    expect(t.rNet!).toBeCloseTo(-1, 10);                                      // E2/E3 also filled on the way down
  });
  it('touches in DIFFERENT 1m bars are ordered by time (no tie)', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg);
    stepM1(t, m1(1, 100, 101, 99.95, 100.9), zero, cfg); stepM1(t, m1(2, 100.9, 100.95, 96.5, 97), zero, cfg);
    expect(t.tpHit[0]).toBe(true); expect(t.exit).toBe('BE'); expect(t.slFirstTies).toBe(0);
  });
  it('15m fallback without 1m data uses the same SL-first rule and is counted', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg);
    stepBarNo1m(t, { ts: T0 + 15 * MS.minute, o: 100, h: 101, l: 96.9, c: 99, v: 1 }, zero, cfg);
    expect(t.exit).toBe('SL'); expect(t.fallback15).toBe(1);
  });
  it('a gap through the stop fills at the (worse) open', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 97.9, 98), zero, cfg); stepM1(t, m1(1, 96, 96.5, 95.8, 96.2), zero, cfg);
    expect(t.exit).toBe('SL'); expect(t.rNet!).toBeLessThan(-1);
  });
});

describe('simulator: lifecycle before fill / validity / time stop', () => {
  it('TP1 touched before E1 → CANCELLED (missed), no result', () => {
    const t = mk(newLv(101.5)); stepM1(t, m1(0, 101.6, 103, 101.55, 102.9), zero, cfg);
    expect(t.exit).toBe('CANCELLED'); expect(t.activatedTs).toBeNull();
  });
  it('8 bars without E1 → EXPIRED at signal + 8×15m', () => {
    const t = mk(newLv(101.5));
    for (let b = 0; b < 8; b++) onBar15Close(t, { ts: T0 + b * 15 * MS.minute, o: 101.6, h: 101.7, l: 101.55, c: 101.6, v: 1 }, NaN, zero, cfg);
    expect(t.exit).toBe('EXPIRED'); expect(t.closedTs).toBe(T0 + 8 * 15 * MS.minute);
  });
  it('12 bars after activation with < +0.5R progress and no TP1 → TIME_STOP at that close', () => {
    const t = mk(); stepM1(t, m1(0, 100.1, 100.2, 99.9, 100), zero, cfg);
    for (let b = 0; b < 12; b++) onBar15Close(t, { ts: T0 + b * 15 * MS.minute, o: 100, h: 100.1, l: 99.9, c: 100, v: 1 }, NaN, zero, cfg);
    expect(t.exit).toBe('TIME_STOP'); expect(t.barsActive).toBe(12);
  });
});

describe('costs (spec §13)', () => {
  it('fee 0.1% per side + slippage 0.02% adverse on every fill, in R', () => {
    const c: CostProfile = { fee: 0.001, slippage: 0.0002, spread_usd: 0 };
    const t = mk(); stepM1(t, m1(0, 100.2, 100.3, 97.9, 98.2), c, cfg); stepM1(t, m1(1, 98.2, 98.3, 96.9, 97.1), c, cfg);
    const qs = [0.1, 0.15, 0.4], es = [100, 99, 98];
    const entryEx = es.map((e) => e * 1.0002), exitEx = 97 * (1 - 0.0002);
    const fees = qs.reduce((a, q, k) => a + 0.001 * q * entryEx[k], 0) + 0.001 * 0.65 * exitEx;
    const gross = qs.reduce((a, q, k) => a + q * (exitEx - entryEx[k]), 0);
    expect(t.fees).toBeCloseTo(fees, 10); expect(t.rNet!).toBeCloseTo(gross - fees, 10); expect(t.rNet!).toBeLessThan(-1);
  });
  it('short is the mirror (fills above, SL above, slippage still adverse)', () => {
    const lv: Levels = { entries: [100, 101, 102], weights: [0.3, 0.3, 0.4], avgEntry: 101.1, sl: 103, risk: 1.9, riskAtr: 1, tp: [99.2, 97.68, 95.4], tpR: [1, 1.8, 3], roomR: Infinity };
    const t = newTrade('s', 'BTCUSDT', 'A', -1, 80, T0, lv, cfg);
    stepM1(t, m1(0, 99.8, 102.1, 99.7, 101.9), zero, cfg); stepM1(t, m1(1, 102, 103.1, 101.9, 103), zero, cfg);
    expect(t.exit).toBe('SL'); expect(t.rNet!).toBeCloseTo(-1, 10);
  });
});

describe('circuit breaker fed by trade results (spec §7) and metrics', () => {
  it('3 losses in a row → broken until 00:00 UTC; reset the next day', () => {
    const r = { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 }, d = Date.UTC(2026, 0, 5);
    applyTradeResult(r, d + 1e6, -0.5, cfg); applyTradeResult(r, d + 2e6, -0.5, cfg); expect(circuitBroken(r, d + 3e6, cfg)).toBe(false);
    applyTradeResult(r, d + 3e6, -0.2, cfg); expect(circuitBroken(r, d + 4e6, cfg)).toBe(true);
    expect(circuitBroken(r, d + MS.day + 1, cfg)).toBe(false);
    applyTradeResult(r, d + MS.day + 1e6, -0.1, cfg); expect(r.consecutiveLosses).toBe(1); expect(circuitBroken(r, d + MS.day + 2e6, cfg)).toBe(false);
  });
  it('−3R in a day trips it; a win resets the streak but not the day loss', () => {
    const r = { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 }, d = Date.UTC(2026, 0, 6);
    applyTradeResult(r, d + 1, -1.6, cfg); applyTradeResult(r, d + 2, 0.2, cfg); applyTradeResult(r, d + 3, -1.7, cfg);
    expect(r.consecutiveLosses).toBe(1); expect(r.dayLossR).toBeCloseTo(3.1); expect(circuitBroken(r, d + 4, cfg)).toBe(true);
  });
  it('PF, drawdown, bootstrap CI and the unchanged §13 acceptance', () => {
    expect(pfOf([2, -1, 1, -1])).toBe(1.5); expect(maxDrawdown([1, -2, 1, -1, 3])).toBe(2);
    const ci = bootstrapCI([1, -1, 0.5, 0.2, -0.3, 2, -1], 2000, 1); expect(ci.expectancy[0]).toBeLessThan(ci.expectancy[1]);
    expect(cfg.acceptance).toEqual({ min_signals: 300, min_tp1_rate: 0.6, min_pf: 1.5, min_expectancy_r: 0.25, max_dd_r: 10, min_third_pf: 1.2 });
    const s = summarize([], 0, MS.day * 10); expect(acceptance(s, cfg).pass).toBe(false);
  });
});
function newLv(e1: number): Levels { const l = lvL(); l.entries = [e1, 99, 98]; return l; }
