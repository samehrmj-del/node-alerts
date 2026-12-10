// Node + indicator parity: Binance (main DB) vs OKX and KuCoin (data/alt-candles.sqlite), identical config.
// Samples every `step` 15m bars (default 16 = 4h) across the overlap window, after a warm-up.
// PASS RULE (fixed before running, see docs/parity-okx-binance.md):
//   (1) ≥ 80% of STRONG Binance nodes (strength ≥ 60) have a kept node in the other source whose center is ≤ 0.25 × ATR15 away
//   (2) POC within 0.3 × ATR15 in ≥ 80% of samples
// Output: work JSON at data/parity-results.json (consumed by the doc).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { computeIndicators, atr } from '../src/core/indicators.js';
import { computeNodesAt, type NodeZone } from '../src/core/nodes.js';
import { MS, iso } from '../src/core/time.js';
import type { Candle } from '../src/core/types.js';
const cfg: any = loadConfig();
// optional what-if overrides (mitigation experiments only; never written back): PARITY_OVERRIDE='{"nodes":{"hvn_ratio":1e9}}'
const OVR = process.env.PARITY_OVERRIDE ? JSON.parse(process.env.PARITY_OVERRIDE) : null;
if (OVR) for (const k of Object.keys(OVR)) cfg[k] = { ...cfg[k], ...OVR[k] };
const OUT = process.env.PARITY_OUT ?? 'parity-results.json';
const main = openDb(cfg.data.db_path), alt = openDb(cfg.data.okx.alt_db_path);
const STEP = Number(process.argv[2] ?? 16), WARM_DAYS = 12;
const RULE = { strong: 60, centerAtr: 0.25, strongPct: 0.8, pocAtr: 0.3, pocPct: 0.8 };
const q = (a: number[], p: number) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const mean = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;
const ctr = (z: { low: number; high: number }) => (z.low + z.high) / 2;
const iou = (a: NodeZone, b: NodeZone) => { const i = Math.max(0, Math.min(a.high, b.high) - Math.max(a.low, b.low)); const u = Math.max(a.high, b.high) - Math.min(a.low, b.low); return u > 0 ? i / u : 0; };
interface Series { c15: Candle[]; c1h: Candle[]; idx: Map<number, number>; ind: ReturnType<typeof computeIndicators>; a15: number[]; ind1h: ReturnType<typeof computeIndicators>; idx1h: Map<number, number> }
function load(db: any, asset: string): Series {
  const c15 = getCandles(db, asset, '15m'), c1h = getCandles(db, asset, '1h');
  return { c15, c1h, idx: new Map(c15.map((k, i) => [k.ts, i])), ind: computeIndicators(c15, cfg.indicators), a15: atr(c15, cfg.indicators.atr_len),
    ind1h: computeIndicators(c1h, cfg.indicators), idx1h: new Map(c1h.map((k, i) => [k.ts, i])) };
}
const results: any[] = [];
// variant: 'plain' = identical config; 'atrB' = other source uses Binance ATR15 (isolates the volume/shape effect from the ATR effect);
//          'self+1' = Binance vs Binance one 15m bar later (natural bar-to-bar jitter = noise floor of these metrics)
function compare(sym: string, srcName: string, B: Series, O: Series, variant: 'plain' | 'atrB' | 'self+1') {
    let Oatr = O.a15;
    if (variant === 'atrB') Oatr = O.c15.map((k) => { const j = B.idx.get(k.ts); return j === undefined ? NaN : B.a15[j]; });
    const start = Math.max(B.c15[0].ts, O.c15[0].ts) + WARM_DAYS * MS.day, end = Math.min(B.c15[B.c15.length - 1].ts, O.c15[O.c15.length - 1].ts);
    const m = { samples: 0, strongB: 0, strongBMatched: 0, strongO: 0, strongOMatched: 0, keptB: 0, keptBMatched: 0, keptO: 0, onlyB: 0, onlyO: 0,
      iou: [] as number[], cd: [] as number[], sdiff: [] as number[], pocD: [] as number[], vahD: [] as number[], valD: [] as number[],
      strongBMatchedLoose: 0,
      ind: { atrPct: [] as number[], ema20: [] as number[], ema50: [] as number[], ema200: [] as number[], rsi: [] as number[], adx: [] as number[], vwap: [] as number[],
        atr1hPct: [] as number[], adx1h: [] as number[], trend1hAgree: 0, trend1hN: 0 },
      worst: [] as any[] };
    for (let t = start; t <= end; t += STEP * 15 * MS.minute) {
      const ib = B.idx.get(t); let io = O.idx.get(variant === 'self+1' ? t + 15 * MS.minute : t); if (ib === undefined || io === undefined) continue;
      const nb = computeNodesAt(B.c15, ib, B.a15, B.c1h, cfg.nodes, cfg.node_detail), no = computeNodesAt(O.c15, io, Oatr, O.c1h, cfg.nodes, cfg.node_detail);
      if (!nb.profile || !no.profile) continue;
      m.samples++; const A = nb.atr;
      m.pocD.push(Math.abs(nb.profile.poc - no.profile.poc) / A); m.vahD.push(Math.abs(nb.profile.vah - no.profile.vah) / A); m.valD.push(Math.abs(nb.profile.val - no.profile.val) / A);
      const best = (z: NodeZone, pool: NodeZone[]) => { let bz: NodeZone | null = null, bd = Infinity; for (const y of pool) { const d = Math.abs(ctr(y) - ctr(z)) / A; if (d < bd) { bd = d; bz = y; } } return { bz, bd }; };
      const overl = (z: NodeZone, pool: NodeZone[]) => pool.some((y) => Math.min(z.high, y.high) > Math.max(z.low, y.low));
      for (const z of nb.nodes) {
        m.keptB++; const { bz, bd } = best(z, no.nodes); const ok = bz !== null && bd <= RULE.centerAtr;
        if (ok) m.keptBMatched++;
        if (!overl(z, no.nodes)) m.onlyB++;
        if (bz && overl(z, [bz])) { m.iou.push(iou(z, bz)); m.cd.push(bd); m.sdiff.push(Math.abs(z.strength - bz.strength)); }
        if (z.strength >= RULE.strong) { m.strongB++; if (ok) m.strongBMatched++; if (overl(z, no.nodes)) m.strongBMatchedLoose++;
          else if (m.worst.length < 5) m.worst.push({ at: iso(t), node: [z.low, z.high, Math.round(z.strength)], other: no.nodes.map((y) => [y.low, y.high, Math.round(y.strength)]) }); }
      }
      for (const z of no.nodes) { m.keptO++; if (!overl(z, nb.nodes)) m.onlyO++; if (z.strength >= RULE.strong) { m.strongO++; const { bz, bd } = best(z, nb.nodes); if (bz && bd <= RULE.centerAtr) m.strongOMatched++; } }
      // indicators (15m at this bar; 1h at the last closed 1h bar)
      const I = B.ind, J = O.ind;
      m.ind.atrPct.push(Math.abs(I.atr[ib] / J.atr[io] - 1) * 100);
      for (const L of [20, 50, 200] as const) (m.ind as any)['ema' + L].push(Math.abs(I.ema[L][ib] - J.ema[L][io]) / A);
      m.ind.rsi.push(Math.abs(I.rsi[ib] - J.rsi[io])); m.ind.adx.push(Math.abs(I.adx[ib] - J.adx[io])); m.ind.vwap.push(Math.abs(I.vwap[ib] - J.vwap[io]) / A);
      const h = t + 15 * MS.minute - MS.hour - ((t + 15 * MS.minute) % MS.hour); // open of last 1h bar closed by asOf
      const hb = B.idx1h.get(h), ho = O.idx1h.get(h);
      if (hb !== undefined && ho !== undefined) {
        m.ind.atr1hPct.push(Math.abs(B.ind1h.atr[hb] / O.ind1h.atr[ho] - 1) * 100); m.ind.adx1h.push(Math.abs(B.ind1h.adx[hb] - O.ind1h.adx[ho]));
        const tb = B.ind1h.ema[50][hb] > B.ind1h.ema[200][hb], to = O.ind1h.ema[50][ho] > O.ind1h.ema[200][ho]; m.ind.trend1hN++; if (tb === to) m.ind.trend1hAgree++;
      }
    }
    const pct = (a: number, b: number) => b ? +(100 * a / b).toFixed(1) : NaN;
    const pocOk = m.pocD.filter((x) => x <= RULE.pocAtr).length / m.pocD.length;
    const strongOk = m.strongB ? m.strongBMatched / m.strongB : NaN;
    const s = (a: number[], d = 3) => ({ mean: +mean(a).toFixed(d), p50: +q(a, 0.5).toFixed(d), p90: +q(a, 0.9).toFixed(d), max: +Math.max(...a).toFixed(d) });
    results.push({ sym, src: srcName, variant, window: [iso(start), iso(end)], samples: m.samples,
      strongB: m.strongB, strongMatchedPct: pct(m.strongBMatched, m.strongB), strongOverlapPct: pct(m.strongBMatchedLoose, m.strongB), strongO: m.strongO, strongOMatchedPct: pct(m.strongOMatched, m.strongO),
      keptB: m.keptB, keptO: m.keptO, keptBMatchedPct: pct(m.keptBMatched, m.keptB), onlyBPct: pct(m.onlyB, m.keptB), onlyOPct: pct(m.onlyO, m.keptO),
      nodesPerSampleB: +(m.keptB / m.samples).toFixed(2), nodesPerSampleO: +(m.keptO / m.samples).toFixed(2),
      iou: s(m.iou), centerAtr: s(m.cd), strengthDiff: s(m.sdiff, 1), pocAtr: s(m.pocD), vahAtr: s(m.vahD), valAtr: s(m.valD), pocWithinPct: +(100 * pocOk).toFixed(1),
      ind: { atrPct: s(m.ind.atrPct, 2), ema20Atr: s(m.ind.ema20), ema50Atr: s(m.ind.ema50), ema200Atr: s(m.ind.ema200), rsi: s(m.ind.rsi, 2), adx: s(m.ind.adx, 2), vwapAtr: s(m.ind.vwap),
        atr1hPct: s(m.ind.atr1hPct, 2), adx1h: s(m.ind.adx1h, 2), trend1hAgreePct: pct(m.ind.trend1hAgree, m.ind.trend1hN) },
      pass: { strong: strongOk >= RULE.strongPct, poc: pocOk >= RULE.pocPct }, worst: m.worst });
    const r = results[results.length - 1];
    console.log(sym, srcName, variant, 'samples', r.samples, 'strong', r.strongB, 'matched%', r.strongMatchedPct, 'overlap%', r.strongOverlapPct, 'poc%', r.pocWithinPct, 'PASS', JSON.stringify(r.pass), 'center p50/p90', r.centerAtr.p50, r.centerAtr.p90, 'keptMatch', r.keptBMatchedPct);
}
for (const sym of ['BTCUSDT', 'PAXGUSDT']) {
  const B = load(main, sym);
  const src: Record<string, Series> = {};
  for (const n of ['OKX', 'KUCOIN']) { const S = load(alt, `${n}_${sym}`); if (S.c15.length) src[n] = S; }
  compare(sym, 'BINANCE', B, B, 'self+1');
  for (const [n, S] of Object.entries(src)) { compare(sym, n, B, S, 'plain'); compare(sym, n, B, S, 'atrB'); }
  if (src.OKX && src.KUCOIN) compare(sym, 'OKX~KUCOIN', src.KUCOIN, src.OKX, 'plain');
}
writeFileSync(path.join(ROOT, 'data', OUT), JSON.stringify({ override: OVR, rule: RULE, step: STEP, results }, null, 1));
