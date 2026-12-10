import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/node/config.js';
import type { Candle } from '../src/core/types.js';
import { MS } from '../src/core/time.js';
import type { MarketCtx } from '../src/core/context.js';
import { buildCtx } from '../src/core/context.js';
import { detectBreakouts, checkRetest, detectSetupB, type Breakout, type Candidate } from '../src/core/setups.js';
import { buildLevels } from '../src/core/signal-build.js';
import { evaluateVetoes, isGoldClosed, newsBlocked, circuitBroken } from '../src/core/veto.js';
import { scoreCandidate, thresholdFor, lin } from '../src/core/score.js';
import { stepEngine, initialState, type Evaluated } from '../src/core/engine.js';
import type { NodeZone } from '../src/core/nodes.js';

const cfg: any = loadConfig();
const Q = 15 * MS.minute, T0 = Date.UTC(2026, 0, 5, 10);           // Monday 10:00 UTC
const K = (i: number, o: number, h: number, l: number, c: number, v = 10): Candle => ({ ts: T0 + i * Q, o, h, l, c, v });
const fill = (n: number, x: number) => new Array<number>(n).fill(x);
/** Synthetic context with hand-set indicators: ATR15 = 1, vol SMA = 10, RSI = 50, 1h/4h trend bullish unless overridden. */
function ctxOf(c: Candle[], o: Partial<{ rsi: number; adx: number; e50_1h: number; e200_1h: number; e50_4h: number; ema20: number; ema50: number; atrSma: number; asset: string }> = {}): MarketCtx {
  const n = c.length;
  const ind = (len: number, v: Record<string, number>) => ({ atr: fill(len, v.atr ?? 1), rsi: fill(len, o.rsi ?? 50), adx: fill(len, o.adx ?? 25), plusDi: fill(len, 0), minusDi: fill(len, 0),
    ema: { 20: fill(len, v.e20 ?? NaN), 50: fill(len, v.e50 ?? NaN), 200: fill(len, v.e200 ?? NaN) } as Record<number, number[]>, volSma: fill(len, 10), vwap: fill(len, NaN) });
  return { asset: o.asset ?? 'BTCUSDT', c15: c, ind15: ind(n, { e20: o.ema20 ?? 0, e50: o.ema50 ?? 0 }), atr15: fill(n, 1), atrSma: fill(n, o.atrSma ?? 1),
    c1h: [], ind1h: ind(1, { e50: o.e50_1h ?? 95, e200: o.e200_1h ?? 90, atr: 2 }), c4h: [], ind4h: ind(1, { e50: o.e50_4h ?? 95, atr: 4 }),
    h1At: new Int32Array(n).fill(0), h4At: new Int32Array(n).fill(0) };
}
const Z = (low: number, high: number, strength = 70): NodeZone => ({ low, high, strength, volRatio: 2, touches: 2, origin1h: false, lastTs: 0, sources: ['hvn'], parts: { volume: 0, touches: 0, origin_1h: 0, fresh: 0 } });
const node = Z(99, 100);                                           // zone 99..100, ATR = 1

// bars 0..1 inside the node, bar 2 = breakout (close 100.5 = +0.5 ATR, body 0.9/1.0, vol 20 = 2×SMA)
const base = (): Candle[] => [K(0, 99.5, 99.9, 99.2, 99.6), K(1, 99.6, 99.95, 99.3, 99.8), K(2, 99.6, 100.6, 99.6, 100.5, 20)];
const pullback = (c: Candle[], n: number) => { for (let j = 0; j < n; j++) { const i = c.length; c.push(K(i, 100.9, 101.2, 100.6, 100.8, 8)); } return c; };

describe('setup A — breakout (spec §6 A2)', () => {
  it('long breakout triggers: close ≥ edge+0.2×ATR, body ≥ 55%, volume ≥ 1.3×SMA, previous close inside', () => {
    const b = detectBreakouts(ctxOf(base()), 2, [node], cfg);
    expect(b.length).toBe(1); expect(b[0].dir).toBe(1); expect(b[0].closeBeyondAtr).toBeCloseTo(0.5); expect(b[0].volRatio).toBeCloseTo(2);
  });
  it('rejected: close only 0.1×ATR beyond / body < 55% / volume < 1.3× / previous close already above', () => {
    const t = (k: Candle, prev?: Candle) => { const c = base(); c[2] = k; if (prev) c[1] = prev; return detectBreakouts(ctxOf(c), 2, [node], cfg).length; };
    expect(t(K(2, 99.6, 100.15, 99.6, 100.1, 20))).toBe(0);
    expect(t(K(2, 100.0, 101.0, 99.4, 100.5, 20))).toBe(0);           // body 0.5/1.6
    expect(t(K(2, 99.6, 100.6, 99.6, 100.5, 12))).toBe(0);
    expect(t(K(2, 99.6, 100.6, 99.6, 100.5, 20), K(1, 99.6, 100.3, 99.5, 100.2))).toBe(0);
  });
  it('short breakout is the mirror', () => {
    const c = [K(0, 99.5, 99.8, 99.1, 99.4), K(1, 99.4, 99.7, 99.1, 99.2), K(2, 99.4, 99.4, 98.4, 98.5, 20)];
    const b = detectBreakouts(ctxOf(c), 2, [node], cfg); expect(b.length).toBe(1); expect(b[0].dir).toBe(-1);
  });
  it('outermost node crossed is chosen', () => {
    const c = base(); c[2] = K(2, 98.0, 101.6, 98.0, 101.5, 20); c[1] = K(1, 97.9, 98.2, 97.6, 98.0);
    const b = detectBreakouts(ctxOf(c), 2, [Z(97.5, 98.5), Z(100, 101)], cfg); expect(b[0].zone.high).toBe(101);
  });
});

describe('setup A — retest + confirmation (spec §6 A3–A4)', () => {
  const bo = (c: Candle[]) => detectBreakouts(ctxOf(c), 2, [node], cfg)[0];
  const confirm = (i: number, v = 8) => K(i, 100.3, 100.6, 99.9, 100.5, v);   // low 99.9 touches the band; lower wick 0.4/0.7 = 57%
  it('too early (k < 3) → wait even with a perfect confirmation bar', () => {
    const c = base(); c.push(confirm(3)); expect(checkRetest(ctxOf(c), 3, bo(c), cfg).status).toBe('wait');
  });
  it('k in [3,16], touch ≤ edge+0.25×ATR, wick ≥ 50%, close > mid, pullback vol < breakout vol, RSI in range → candidate', () => {
    const c = pullback(base(), 3); c.push(confirm(c.length)); const i = c.length - 1;
    const r = checkRetest(ctxOf(c), i, bo(c), cfg); expect(r.status).toBe('candidate'); expect(r.cand!.setup).toBe('A');
    expect(r.cand!.confirm.wickPct).toBeCloseTo(0.4 / 0.7); expect(r.cand!.confirm.extreme).toBeCloseTo(99.9);
  });
  it('no touch of the retest band → wait', () => {
    const c = pullback(base(), 3); c.push(K(c.length, 100.9, 101.2, 100.3, 101.1, 8)); expect(checkRetest(ctxOf(c), c.length - 1, bo(c), cfg).status).toBe('wait');
  });
  it('RSI outside [40,65] → wait', () => {
    const c = pullback(base(), 3); c.push(confirm(c.length)); expect(checkRetest(ctxOf(c, { rsi: 70 }), c.length - 1, bo(c), cfg).status).toBe('wait');
  });
  it('pullback volume ≥ breakout volume → wait', () => {
    const c = pullback(base(), 3); c.push(confirm(c.length, 60)); expect(checkRetest(ctxOf(c), c.length - 1, bo(c), cfg).status).toBe('wait');
  });
  it('close below mid of the node → wait; weak wick but bullish engulfing → candidate', () => {
    const c1 = pullback(base(), 3); c1.push(K(c1.length, 100.0, 100.2, 99.0, 99.4, 8)); expect(checkRetest(ctxOf(c1), c1.length - 1, bo(c1), cfg).status).toBe('wait');
    const c2 = pullback(base(), 3); const p = c2.length; c2.push(K(p, 100.6, 100.7, 100.1, 100.2, 8)); c2.push(K(p + 1, 100.15, 100.9, 100.0, 100.8, 8));
    const r = checkRetest(ctxOf(c2), p + 1, bo(c2), cfg); expect(r.status).toBe('candidate'); expect(r.cand!.confirm.engulfing).toBe(true);
  });
  it('a close below far edge − 0.3×ATR kills the breakout; after 16 bars it expires', () => {
    const c = base(); c.push(K(3, 99.5, 99.6, 98.4, 98.6, 8)); expect(checkRetest(ctxOf(c), 3, bo(c), cfg).status).toBe('dead');
    const e = pullback(base(), 15); expect(checkRetest(ctxOf(e), e.length - 1, bo(e), cfg).status).toBe('wait');      // k = 15
    const f = pullback(base(), 17); expect(checkRetest(ctxOf(f), f.length - 1, bo(f), cfg).status).toBe('expired');   // k = 17 > 16
  });
});

describe('setup B — trend pullback to a strong node near EMA20/50 (spec §6 B)', () => {
  const mk = () => { const c: Candle[] = []; for (let i = 0; i < 9; i++) c.push(K(i, 101, 101.4, 100.7, 101.2)); c.push(K(9, 100.4, 100.6, 99.7, 100.5, 6)); return c; };
  it('strong node (≥60) with EMA20 inside it, price returns into it and rejects → candidate', () => {
    const r = detectSetupB(ctxOf(mk(), { ema20: 99.5 }), 9, [Z(99, 100, 65)], cfg); expect(r.length).toBe(1); expect(r[0].setup).toBe('B'); expect(r[0].dir).toBe(1);
  });
  it('node strength < 60, EMA too far (> 0.5×ATR), or 1h trend not aligned → none', () => {
    expect(detectSetupB(ctxOf(mk(), { ema20: 99.5 }), 9, [Z(99, 100, 55)], cfg).length).toBe(0);
    expect(detectSetupB(ctxOf(mk(), { ema20: 97, ema50: 97 }), 9, [Z(99, 100, 65)], cfg).length).toBe(0);
    expect(detectSetupB(ctxOf(mk(), { ema20: 99.5, e50_1h: 85 }), 9, [Z(99, 100, 65)], cfg).length).toBe(0);
  });
  it('pullback volume above the SMA → none', () => {
    const c = mk(); for (let i = 7; i <= 9; i++) c[i] = { ...c[i], v: 30 }; expect(detectSetupB(ctxOf(c, { ema20: 99.5 }), 9, [Z(99, 100, 65)], cfg).length).toBe(0);
  });
});

// one ready-made candidate for veto/score/level tests
function candA(o: Parameters<typeof ctxOf>[1] = {}, nodesNow: NodeZone[] = []) {
  const c = pullback(base(), 3); c.push(K(c.length, 100.3, 100.6, 99.9, 100.5, 8)); const ctx = ctxOf(c, o), i = c.length - 1;
  const bo = detectBreakouts(ctx, 2, [node], cfg)[0] as Breakout; const cand = checkRetest(ctx, i, bo, cfg).cand as Candidate;
  return { ctx, i, cand, lv: buildLevels(cand, 1, nodesNow, cfg), asOf: c[i].ts + Q };
}

describe('signal levels (spec §9)', () => {
  it('E1 = zh, E2 = mid, E3 = zl + 0.15×width; SL = min(zl, retest low) − 0.5×ATR; TPs 1/1.8/3 R without opposing nodes', () => {
    const { lv } = candA();
    expect(lv.entries).toEqual([100, 99.5, 99.15]);
    expect(lv.sl).toBeCloseTo(98.5);
    const avg = 0.3 * 100 + 0.3 * 99.5 + 0.4 * 99.15; expect(lv.avgEntry).toBeCloseTo(avg); expect(lv.risk).toBeCloseTo(avg - 98.5);
    expect(lv.tpR).toEqual([1, 1.8, 3]); expect(lv.roomR).toBe(Infinity);
  });
  it('opposing node between 0.8R and 1.3R becomes TP1', () => {
    const { lv } = candA({}, [Z(100.6, 101.2)]); expect(lv.tpR[0]).toBeGreaterThanOrEqual(0.8); expect(lv.tpR[0]).toBeLessThanOrEqual(1.3); expect(lv.tp[0]).toBeCloseTo(100.6);
  });
});

describe('signal levels — TP ordering', () => {
  it('TP1 < TP2 < TP3 even with a far node (> 3R) or one node in the TP2/TP3 overlap', () => {
    const base = candA(); const R = base.lv.risk, at = (r: number) => base.lv.avgEntry + r * R;
    for (const nodes of [[Z(at(3.9), at(4.2))], [Z(at(2.6), at(2.8))], [Z(at(1.9), at(2.0)), Z(at(2.7), at(2.8))]]) {
      const lv = candA({}, nodes).lv; expect(lv.tpR[0]).toBeLessThan(lv.tpR[1]); expect(lv.tpR[1]).toBeLessThan(lv.tpR[2]);
    }
    const lv = candA({}, [Z(at(1.9), at(2.0)), Z(at(2.7), at(2.8))]).lv; expect(lv.tpR[1]).toBeCloseTo(1.9); expect(lv.tpR[2]).toBeCloseTo(2.7);
  });
});

describe('veto filters (spec §7) — each one alone', () => {
  const V = (o: Parameters<typeof ctxOf>[1] = {}, extra: any = {}, nodesNow: NodeZone[] = []) => {
    const a = candA(o, nodesNow); return evaluateVetoes({ ctx: a.ctx, cand: a.cand, lv: extra.lv ?? a.lv, asOf: extra.asOf ?? a.asOf, lastSignalTs: extra.last ?? null, news: extra.news ?? [], risk: extra.risk ?? { consecutiveLosses: 0, dayLossR: 0, dayKey: 0 } }, cfg);
  };
  it('clean candidate → no veto', () => { expect(V()).toEqual([]); });
  it('counter 4h trend', () => { expect(V({ e50_4h: 105 })).toEqual(['counter_trend_4h']); });
  it('ADX 1h < 18', () => { expect(V({ adx: 15 })).toEqual(['adx_1h']); });
  it('high-impact news from 30 min before to 15 min after', () => {
    const a = candA(); const n = (dt: number) => [{ ts: a.asOf + dt, currency: 'USD', impact: 'High', title: 'CPI m/m' }];
    expect(V({}, { news: n(20 * MS.minute) })).toEqual(['news']); expect(V({}, { news: n(-10 * MS.minute) })).toEqual(['news']);
    expect(V({}, { news: n(45 * MS.minute) })).toEqual([]); expect(V({}, { news: n(-20 * MS.minute) })).toEqual([]);
    expect(newsBlocked(a.asOf, [{ ts: a.asOf, currency: 'USD', impact: 'Low', title: 'CPI' }], cfg)).toBe(false);
  });
  it('gold hours 07–20 UTC and Fri 19:00 → Sunday night closed (gold assets only)', () => {
    expect(V({ asset: 'PAXGUSDT' })).toEqual([]);                                   // Mon 11:30
    const at = (d: number, h: number, m = 0) => Date.UTC(2026, 0, 4 + d, h, m);     // 2026-01-04 is a Sunday
    expect(isGoldClosed(at(1, 6), cfg)).toBe(true); expect(isGoldClosed(at(1, 7), cfg)).toBe(false); expect(isGoldClosed(at(1, 20, 15), cfg)).toBe(true);
    expect(isGoldClosed(at(5, 18, 45), cfg)).toBe(false); expect(isGoldClosed(at(5, 19, 30), cfg)).toBe(true);
    expect(isGoldClosed(at(6, 12), cfg)).toBe(true); expect(isGoldClosed(at(0, 12), cfg)).toBe(true);
    expect(V({ asset: 'PAXGUSDT' }, { asOf: at(1, 5) })).toEqual(['gold_hours']); expect(V({ asset: 'BTCUSDT' }, { asOf: at(1, 5) })).toEqual([]);
  });
  it('ATR15 > 3× or < 0.5× its 50-bar mean', () => { expect(V({ atrSma: 0.3 })).toEqual(['atr_regime']); expect(V({ atrSma: 2.5 })).toEqual(['atr_regime']); });
  it('legacy mode nearest_opposing_node: room to the nearest opposing node < 1.5R', () => {
    const old = cfg.veto_detail.rr_room_check; cfg.veto_detail.rr_room_check = 'nearest_opposing_node';
    try { expect(V({}, {}, [Z(100.6, 101.2)])).toEqual(['rr_tp2']); expect(V({}, {}, [Z(103, 104)])).toEqual([]); } finally { cfg.veto_detail.rr_room_check = old; }
  });
  it('config v1 (tp2_only): a near opposing node does NOT veto; only the computed TP2 is checked', () => {
    expect(cfg.veto_detail.rr_room_check).toBe('tp2_only');
    expect(V({}, {}, [Z(100.6, 101.2)])).toEqual([]);
  });
  it('risk > 2.5×ATR15', () => { const a = candA(); expect(V({}, { lv: { ...a.lv, riskAtr: 2.6 } })).toEqual(['risk_atr']); });
  it('dedup: a signal on the same asset in the last 8 bars', () => { const a = candA(); expect(V({}, { last: a.cand.ts - 5 * Q })).toEqual(['dedup']); expect(V({}, { last: a.cand.ts - 8 * Q })).toEqual([]); });
  it('circuit breaker: 3 losses in a row or −3R today, until 00:00 UTC', () => {
    const a = candA(), day = Math.floor(a.asOf / MS.day) * MS.day;
    expect(V({}, { risk: { consecutiveLosses: 3, dayLossR: 0, dayKey: day } })).toEqual(['circuit_breaker']);
    expect(circuitBroken({ consecutiveLosses: 0, dayLossR: 3, dayKey: day }, a.asOf, cfg)).toBe(true);
    expect(circuitBroken({ consecutiveLosses: 5, dayLossR: 9, dayKey: day - MS.day }, a.asOf, cfg)).toBe(false);
  });
});

describe('score (spec §8) and threshold', () => {
  it('weights come from config; cross-confirmation 0 in backtest, up to 5 live', () => {
    const { ctx, cand, asOf } = candA();
    const b = scoreCandidate(ctx, cand, asOf, cfg, 'backtest', 1), l = scoreCandidate(ctx, cand, asOf, cfg, 'live', 1);
    expect(b.parts.cross_confirm).toBe(0); expect(l.parts.cross_confirm).toBe(5); expect(l.max).toBe(100);
    // config v1: backtest score normalised to 100 (weights sum 95 → ×100/95)
    expect(cfg.score_detail.normalize_missing_weights).toBe(true); expect(b.max).toBe(100);
    const raw = scoreCandidate(ctx, cand, asOf, { ...cfg, score_detail: { ...cfg.score_detail, normalize_missing_weights: false } }, 'backtest', 1);
    expect(raw.max).toBe(95); expect(b.total).toBeCloseTo(raw.total * 100 / 95); expect(l.total - raw.total).toBeCloseTo(5);
  });
  it('components: node 70 → 10.5/15; trend fully aligned → 20; session 11:30 UTC BTC → 5; vol regime 1 → 5', () => {
    const { ctx, cand, asOf } = candA({ e50_1h: 98, e200_1h: 90, e50_4h: 90 }); const s = scoreCandidate(ctx, cand, asOf, { ...cfg, score_detail: { ...cfg.score_detail, normalize_missing_weights: false } }, 'backtest');
    expect(s.parts.node_strength).toBeCloseTo(10.5); expect(s.parts.trend).toBeCloseTo(20); expect(s.parts.session).toBe(5); expect(s.parts.vol_regime).toBe(5);
    // breakout: close +0.5 ATR (0.75), body 0.9 (1), vol 2× (0.583) → 15 × mean
    expect(s.parts.breakout).toBeCloseTo(15 * (lin(0.5, 0.2, 0.6) + 1 + lin(2, 1.3, 2.5)) / 3);
    expect(s.parts.volume).toBeCloseTo(10 * lin(1 - 8 / 20, 0, 0.5));
    for (const v of Object.values(s.parts)) expect(v).toBeGreaterThanOrEqual(0);
    expect(s.total).toBeLessThanOrEqual(s.max);
  });
  it('weak trend (1h aligned barely, 4h close to EMA) scores less than a strong one', () => {
    const w = candA({ e50_1h: 90.1, e200_1h: 90, e50_4h: 100.4 }), s = candA({ e50_1h: 98, e200_1h: 90, e50_4h: 90 });
    expect(scoreCandidate(w.ctx, w.cand, w.asOf, cfg, 'backtest').parts.trend).toBeLessThan(scoreCandidate(s.ctx, s.cand, s.asOf, cfg, 'backtest').parts.trend);
  });
  it('threshold 75; BTC weekend 80; setup B 80; gold weekend unchanged', () => {
    const mon = Date.UTC(2026, 0, 5, 12), sat = Date.UTC(2026, 0, 10, 12);
    expect(thresholdFor('BTCUSDT', 'A', mon, cfg)).toBe(75); expect(thresholdFor('BTCUSDT', 'A', sat, cfg)).toBe(80);
    expect(thresholdFor('BTCUSDT', 'B', mon, cfg)).toBe(80); expect(thresholdFor('PAXGUSDT', 'A', sat, cfg)).toBe(75);
  });
});

// ── engine: decision rule, no lookahead, state persistence ──
function trendWalk(n: number, seed = 3): Candle[] {
  let x = seed, p = 100; const out: Candle[] = []; const t0 = Date.UTC(2025, 0, 6);
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2 ** 31; const r = x / 2 ** 31 - 0.5; const drift = 0.04 * Math.sin(i / 700);
    const o = p; p = Math.max(1, p + r * 1.2 + drift);
    out.push({ ts: t0 + i * Q, o, h: Math.max(o, p) + Math.abs(r) * 0.6, l: Math.min(o, p) - Math.abs(r) * 0.6, c: p, v: 5 + ((x >> 8) % 40) * (1 + Math.abs(r)) });
  }
  return out;
}
const agg = (c: Candle[], k: number): Candle[] => { const out: Candle[] = []; const step = k * Q;
  for (let i = 0; i < c.length;) { const b = Math.floor(c[i].ts / step) * step; let j = i; const g: Candle[] = []; while (j < c.length && Math.floor(c[j].ts / step) * step === b) g.push(c[j++]);
    if (g.length === k) out.push({ ts: b, o: g[0].o, h: Math.max(...g.map((y) => y.h)), l: Math.min(...g.map((y) => y.l)), c: g[g.length - 1].c, v: g.reduce((s, y) => s + y.v, 0) }); i = j; }
  return out; };
const ctxFrom = (c: Candle[]) => buildCtx('BTCUSDT', c, agg(c, 4), agg(c, 16), cfg.indicators, cfg.veto_detail.atr_regime_len);
const run = (c: Candle[], from: number, to: number, st = initialState()) => { const ctx = ctxFrom(c), ev: Evaluated[] = []; for (let i = from; i <= to; i++) ev.push(...stepEngine(ctx, i, st, cfg, { mode: 'backtest' }).evaluated); return { ev, st }; };
const strip = (e: Evaluated[]) => JSON.parse(JSON.stringify(e.map((x) => ({ ts: x.cand.ts, setup: x.cand.setup, dir: x.cand.dir, s: x.score.total, v: x.vetoes, sig: x.signal, lv: x.levels }))));

describe('engine', () => {
  const full = trendWalk(4200), CUT = 3600, FROM = 1000;
  const A = run(full.slice(0, CUT + 1), FROM, CUT);
  it('produces candidates on synthetic data (sanity)', () => { expect(A.ev.length).toBeGreaterThan(0); });
  it('signal ⇔ 1h trend ∧ no veto ∧ score ≥ threshold', () => {
    for (const e of A.ev) expect(e.signal).toBe(e.trend1h && e.vetoes.length === 0 && e.score.total >= e.threshold);
  });
  it('NO LOOKAHEAD: appending 600 future bars (15m, 1h, 4h) does not change any past evaluation', () => {
    const B = run(full, FROM, CUT); expect(strip(B.ev)).toEqual(strip(A.ev));
  });
  it('NO LOOKAHEAD: a perturbed FUTURE bar changes nothing before it', () => {
    const f2 = full.map((k) => ({ ...k })); f2[CUT + 1] = { ...f2[CUT + 1], h: f2[CUT + 1].h + 50, c: f2[CUT + 1].c + 40, v: 1e6 };
    expect(strip(run(f2, FROM, CUT).ev)).toEqual(strip(A.ev));
  });
  it('state is JSON-serialisable: stop, persist, resume = continuous run', () => {
    const ctx = ctxFrom(full.slice(0, CUT + 1)); const st1 = initialState(), ev1: Evaluated[] = [];
    for (let i = FROM; i <= 2500; i++) ev1.push(...stepEngine(ctx, i, st1, cfg, { mode: 'backtest' }).evaluated);
    const st2 = JSON.parse(JSON.stringify(st1));
    for (let i = 2501; i <= CUT; i++) ev1.push(...stepEngine(ctx, i, st2, cfg, { mode: 'backtest' }).evaluated);
    expect(strip(ev1)).toEqual(strip(A.ev));
  });
  it('chunked run with a 60-bar warm-up equals the continuous run (used by scripts/step3-signals.ts)', () => {
    const ctx = ctxFrom(full.slice(0, CUT + 1)); const st = initialState(), ev: Evaluated[] = [];
    for (let i = 2300 - 60; i <= CUT; i++) { const r = stepEngine(ctx, i, st, cfg, { mode: 'backtest' }); if (i >= 2300) ev.push(...r.evaluated); }
    expect(strip(ev)).toEqual(strip(A.ev.filter((e) => e.cand.ts >= full[2300].ts)));
  });
});

describe('node.clamp_after_merge flag', () => {
  it('config v1 = true; true caps every zone at 1.2×ATR', async () => {
    const { computeNodesAt } = await import('../src/core/nodes.js'); const { atr } = await import('../src/core/indicators.js');
    const c = trendWalk(1200, 9), a = atr(c, 14), h = agg(c, 4);
    expect(cfg.nodes.clamp_after_merge).toBe(true);
    const on = computeNodesAt(c, 1100, a, h, { ...cfg.nodes, clamp_after_merge: true }, cfg.node_detail);
    for (const z of on.all) expect(z.high - z.low).toBeLessThanOrEqual(cfg.node_detail.hvn_width_atr[1] * on.atr + 1e-9);
  });
});
