// research-2 driver (docs/prereg-research-2.md, tag research-prereg-2; run interpretations in research2.yaml). Node only.
//   tsx scripts/research2.ts scan                       → setup-A scans (3 retest windows) + H2-3 candidates, cached (data/hist/r2cache)
//   tsx scripts/research2.ts futures                    → H2-4 data completeness → data/research2/h2-4-data.json
//   tsx scripts/research2.ts wf --hyp H2-1|H2-2|H2-4    → walk-forward (6m/2m, stage-4 grid & selection) → data/research2/<hyp>.json
//   tsx scripts/research2.ts poc                        → H2-3 fixed rules on dev → data/research2/H2-3.json
//   tsx scripts/research2.ts controls --hyp <hyp>       → random controls A/B (1000 runs each) → data/research2/<hyp>-controls.json
//   tsx scripts/research2.ts report                     → criteria, Holm → data/research2/summary.json
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { loadConfig, ROOT } from '../src/node/config.js';
import { load15, M1Store } from '../src/node/bt-data.js';
import { newsFromJson } from '../src/core/news.js';
import { summarize, mean } from '../src/core/metrics.js';
import { MS } from '../src/core/time.js';
import type { Dir } from '../src/core/setups.js';
import { buildTfCtx, type TfCtx } from '../src/research2/tf.js';
import { scanA, stepPoc, type ScanBar, type PocCand, type PocState } from '../src/research2/engine.js';
import { runSet, type AssetRun, type RTrade } from '../src/research2/run.js';
import { templateOf, levelsAt, simulateAlone, barInfoTf, keyOf, pools, poolFor, repRng, pValue, holm, type Outcome } from '../src/research2/controls.js';
import { loadFutures, completeness, fundingOiFilter } from '../src/research2/futures.js';
import { computeNodesAtTf } from '../src/research2/tf.js';
import type { CostSet } from '../src/research2/trade.js';

const base: any = loadConfig(), R2: any = YAML.parse(readFileSync(path.join(ROOT, 'research2.yaml'), 'utf8'));
const phase = process.argv[2], arg = (k: string, d?: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.join(ROOT, 'data', 'research2'), CACHE = path.join(ROOT, 'data', 'hist', 'r2cache'); mkdirSync(OUT, { recursive: true }); mkdirSync(CACHE, { recursive: true });
const FROM = Date.parse(R2.dev.from), TO = Date.parse(R2.dev.to), BASE = R2.tf.base_min * MS.minute, WARM = 900;
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const clone = (x: any) => JSON.parse(JSON.stringify(x));
const G = base.walk_forward.grid;
const TAKER: CostSet = { entry: R2.costs.taker, exit: R2.costs.taker }, MAKER: CostSet = { entry: R2.costs.maker_entry, exit: R2.costs.taker };
const HYP: Record<string, { assets: string[]; costs: CostSet; maker: boolean; futures: boolean; adxTf: 'mid' | 'base' }> = {
  'H2-1': { assets: R2.units['H2-1'], costs: TAKER, maker: false, futures: false, adxTf: 'mid' },
  'H2-2': { assets: R2.units['H2-2'], costs: MAKER, maker: true, futures: false, adxTf: 'mid' },
  'H2-3': { assets: R2.units['H2-3'], costs: TAKER, maker: false, futures: false, adxTf: 'base' },
  'H2-4': { assets: R2.units['H2-4'], costs: TAKER, maker: false, futures: true, adxTf: 'mid' },
};
const log = (...a: any[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0)}s]`, ...a); const T0 = Date.now();

function loadCtx(asset: string, withM1 = true) {
  const c15 = load15('binance', asset, base);
  const ctx = buildTfCtx(asset, c15, BASE, R2.tf.mid_min * MS.minute, R2.tf.top_min * MS.minute, base.indicators, base.veto_detail.atr_regime_len);
  const idx = new Map<number, number>(); ctx.c15.forEach((k, i) => idx.set(k.ts, i));
  return { ctx, idx, m1: withM1 ? new M1Store('binance', asset) : (null as any) };
}
const range = (ctx: TfCtx, from: number, to: number) => {
  let i0 = 0; while (i0 < ctx.c15.length && ctx.c15[i0].ts + BASE < from - 60 * BASE) i0++;
  let i1 = ctx.c15.length - 1; while (i1 > 0 && ctx.c15[i1].ts + BASE > to) i1--;
  return [Math.max(i0, WARM), i1];
};
const cfgFor = (thr: number, buf: number, tp1: number, rw: number[]) => { const c = clone(base); c.score.threshold = thr; c.stops.sl_buffer_atr = buf; c.targets.tp_r[0] = tp1; c.setup.retest_window = rw; return c; };
const rwKey = (rw: number[]) => rw.join('-');
const lean = (t: RTrade) => ({ id: t.id, asset: t.asset, dir: t.dir, iSig: t.iSig, signalTs: t.signalTs, activatedTs: t.activatedTs, closedTs: t.closedTs, exit: t.exit, rNet: t.rNet, tp1: t.tpHit[0], tp2: t.tpHit[1], tp3: t.tpHit[2],
  entries: t.entries, weights: t.weights, sl: t.sl0, tp: t.tp, filledTranches: t.filled.filter(Boolean).length, rejected: (t as any).rejected ?? 0, fallback: t.fallback15, ties: t.slFirstTies, score: t.score });
const asTrade = (x: any) => ({ ...x, tpHit: [x.tp1, x.tp2, x.tp3], fees: 0, riskPx: 1, avgEntryPlan: 1, slFirstTies: x.ties, fallback15: x.fallback });
function metrics(tr: any[], from: number, to: number) {
  const s = summarize(tr.map(asTrade) as any, from, to, true);
  return { signals: s.signals, filled: s.filled, tp1Rate: s.tp1Rate, winRate: s.winRate, pf: s.pf, expectancyR: s.expectancyR, ci95: s.ci?.expectancy, pfCi95: s.ci?.pf, maxDDR: s.maxDDR, thirdsPF: s.thirdsPF, totalR: s.totalR, exits: s.exits, fallback15: s.fallback15, slFirstTies: s.slFirstTies };
}

if (phase === 'scan') {
  for (const asset of ['BTCUSDT', 'PAXGUSDT']) {
    const { ctx } = loadCtx(asset, false), [i0, i1] = range(ctx, FROM, TO);
    log(asset, 'base bars', ctx.c15.length, 'scan', i0, i1, new Date(ctx.c15[i0].ts).getTime());
    // H2-3 candidates (independent of WF params)
    const P = R2.h2_3, st: PocState = { exc: null }, poc: PocCand[] = [];
    for (let i = i0; i <= i1; i++) { const c = stepPoc(ctx, i, st, P, base); if (c) poc.push(c); }
    writeFileSync(path.join(CACHE, `scanP-${asset}.json`), JSON.stringify(poc)); log(asset, 'H2-3 candidates', poc.length);
    for (const rw of G.retest_window) {
      const f = path.join(CACHE, `scanA-${asset}-${rwKey(rw)}.json`); if (existsSync(f)) continue;
      const sc = scanA(ctx, i0, i1, cfgFor(75, 0.5, 1.0, rw));
      writeFileSync(f, JSON.stringify(sc)); log(asset, 'rw', rwKey(rw), 'bars with candidates', sc.length);
    }
  }
}

function assetRuns(assets: string[], withScan: boolean, rw?: number[]): AssetRun[] {
  return assets.map((a) => {
    const L = loadCtx(a, true), r: AssetRun = { ctx: L.ctx, m1: L.m1, idx: L.idx };
    if (withScan) r.scan = new Map((JSON.parse(readFileSync(path.join(CACHE, `scanA-${a}-${rwKey(rw!)}.json`), 'utf8')) as ScanBar[]).map((s) => [s.i, s]));
    else r.poc = new Map((JSON.parse(readFileSync(path.join(CACHE, `scanP-${a}.json`), 'utf8')) as PocCand[]).map((c) => [c.i, c]));
    return r;
  });
}

if (phase === 'futures') {
  const F = loadFutures(path.join(ROOT, 'data', 'hist', 'futures')), c = completeness(F, FROM, TO);
  writeFileSync(path.join(OUT, 'h2-4-data.json'), JSON.stringify({ rule: R2.h2_4.completeness, ...c, missingDays: c.missingDays.slice(0, 50), missingDaysCount: c.missingDays.length, thinDays: c.thinDays.slice(0, 50), thinDaysCount: c.thinDays.length }, null, 1));
  log(JSON.stringify({ complete: c.complete, missing: c.missingDays.length, thin: c.thinDays.length, maxGapOiMin: c.maxGapOiMin, maxGapFundingH: c.maxGapFundingH, fundingCovers: c.fundingCovers }));
}

if (phase === 'wf') {
  const hyp = arg('hyp')!, H = HYP[hyp], W = base.walk_forward;
  let extra: any;
  if (H.futures) {
    const dj = JSON.parse(readFileSync(path.join(OUT, 'h2-4-data.json'), 'utf8')); if (!dj.complete) throw new Error('H2-4 data incomplete → DROPPED');
    extra = fundingOiFilter(loadFutures(path.join(ROOT, 'data', 'hist', 'futures')));
  }
  const runs: { key: string; p: number[]; trades: any[] }[] = [];
  for (let r = 0; r < G.retest_window.length; r++) {
    const rw = G.retest_window[r], A = assetRuns(H.assets, true, rw);
    for (let a = 0; a < G.threshold.length; a++) for (let b = 0; b < G.sl_buffer_atr.length; b++) for (let c = 0; c < G.tp1_r.length; c++) {
      const tr = runSet(A, cfgFor(G.threshold[a], G.sl_buffer_atr[b], G.tp1_r[c], rw), { from: FROM, to: TO, news, costs: H.costs, flags: { maker: H.maker }, extra, mode: 'A' });
      runs.push({ key: `${a}${b}${c}${r}`, p: [G.threshold[a], G.sl_buffer_atr[b], G.tp1_r[c], rw[1]], trades: tr.map(lean) });
    }
    log(hyp, 'rw', rwKey(rw), 'done; combos', runs.length);
  }
  const addM = (t: number, m: number) => { const d = new Date(t); d.setUTCMonth(d.getUTCMonth() + m); return d.getTime(); };
  const idxOfKey = new Map(runs.map((r, k) => [r.key, k]));
  const neighbours = (key: string) => { const out = [key]; for (let p = 0; p < 4; p++) for (const s of [-1, 1]) { const v = [...key].map(Number); v[p] += s; const k2 = v.join(''); if (idxOfKey.has(k2)) out.push(k2); } return out; };
  const baseKey = `${G.threshold.indexOf(base.score.threshold)}${G.sl_buffer_atr.indexOf(base.stops.sl_buffer_atr)}${G.tp1_r.indexOf(base.targets.tp_r[0])}${G.retest_window.findIndex((x: number[]) => x[1] === base.setup.retest_window[1])}`;
  const filledIn = (tr: any[], asset: string, a: number, b: number) => tr.filter((t) => t.asset === asset && t.signalTs >= a && t.signalTs < b && t.activatedTs !== null && t.exit !== 'END');
  const windows: any[] = [], oos: any[] = [];
  for (let t = FROM; addM(t, W.train_months + W.test_months) <= addM(TO, 1); t = addM(t, W.test_months)) {
    const tr0 = t, tr1 = addM(t, W.train_months), te1 = Math.min(addM(tr1, W.test_months), TO + 1), row: any = { train: [tr0, tr1], test: [tr1, te1], choice: {} };
    for (const asset of H.assets) {
      const obj = new Map(runs.map((r) => { const f = filledIn(r.trades, asset, tr0, tr1); return [r.key, f.length >= W.min_train_trades ? mean(f.map((x) => x.rNet)) : NaN]; }));
      let best = baseKey, bestV = -Infinity;
      for (const r of runs) { const v = neighbours(r.key).map((k) => obj.get(k)!).filter(Number.isFinite); if (v.length && mean(v) > bestV && Number.isFinite(obj.get(r.key)!)) { bestV = mean(v); best = r.key; } }
      const chosen = runs[idxOfKey.get(best)!], te = chosen.trades.filter((x) => x.asset === asset && x.signalTs >= tr1 && x.signalTs < te1);
      oos.push(...te.map((x) => ({ ...x, params: chosen.p })));
      row.choice[asset] = { params: chosen.p, fallbackToV1: bestV === -Infinity, trainSmoothedExpR: Number.isFinite(bestV) ? bestV : null, testSignals: te.length };
    }
    windows.push(row);
  }
  const oosFrom = windows[0].test[0], oosTo = windows[windows.length - 1].test[1] - 1;
  oos.sort((a, b) => a.signalTs - b.signalTs);
  const v1 = runs[idxOfKey.get(baseKey)!].trades;
  const res = { hyp, assets: H.assets, costs: H.costs, period: { dev: [FROM, TO], oos: [oosFrom, oosTo] }, windows,
    oos: { all: metrics(oos, oosFrom, oosTo), per: Object.fromEntries(H.assets.map((a) => [a, metrics(oos.filter((x) => x.asset === a), oosFrom, oosTo)])) },
    diagnostic_v1_fullDev: { all: metrics(v1, FROM, TO), per: Object.fromEntries(H.assets.map((a) => [a, metrics(v1.filter((x: any) => x.asset === a), FROM, TO)])) },
    makerRejectedTranches: H.maker ? oos.reduce((s, x) => s + x.rejected, 0) : undefined, trades: oos };
  writeFileSync(path.join(OUT, `${hyp}.json`), JSON.stringify(res));
  log(hyp, 'OOS', JSON.stringify(res.oos.all), 'v1-full', JSON.stringify(res.diagnostic_v1_fullDev.all));
}

if (phase === 'poc') {
  const A = assetRuns(HYP['H2-3'].assets, false);
  const tr = runSet(A, base, { from: FROM, to: TO, news, costs: TAKER, flags: {}, mode: 'P' }).map(lean);
  const res = { hyp: 'H2-3', assets: HYP['H2-3'].assets, period: { dev: [FROM, TO], eval: [FROM, TO] }, rules: R2.h2_3,
    eval: { all: metrics(tr, FROM, TO), per: Object.fromEntries(HYP['H2-3'].assets.map((a: string) => [a, metrics(tr.filter((x) => x.asset === a), FROM, TO)])) }, trades: tr };
  writeFileSync(path.join(OUT, 'H2-3.json'), JSON.stringify(res));
  log('H2-3', JSON.stringify(res.eval.all));
}

if (phase === 'controls') {
  const hyp = arg('hyp')!, H = HYP[hyp], J = JSON.parse(readFileSync(path.join(OUT, `${hyp}.json`), 'utf8'));
  const [from, to] = hyp === 'H2-3' ? J.period.eval : J.period.oos, real = J.trades.filter((t: any) => t.signalTs >= from && t.signalTs <= to);
  const realFilled = real.filter((t: any) => t.activatedTs !== null && t.exit !== 'END'), realMean = mean(realFilled.map((t: any) => t.rNet));
  const L: Record<string, ReturnType<typeof loadCtx>> = {}; for (const a of H.assets) L[a] = loadCtx(a, true);
  const flags = { maker: H.maker, market: hyp === 'H2-3' }, seeds = R2.controls.seeds, reps = R2.controls.reps;
  const out: any = { hyp, realSignals: real.length, realFilled: realFilled.length, realMeanR: realMean, controls: {} };
  for (const ctl of ['A', 'B'] as const) {
    const info: Record<string, any> = {}, pl: Record<string, any> = {}, iEnd: Record<string, number> = {};
    for (const a of H.assets) { const c = L[a].ctx; info[a] = barInfoTf(c, from, to, WARM, news, base, H.adxTf); pl[a] = pools(info[a], ctl === 'B'); let e = c.c15.length - 1; while (c.c15[e].ts + BASE > to) e--; iEnd[a] = e; }
    const T = real.map((t: any) => { const c = L[t.asset].ctx; return { asset: t.asset, tpl: templateOf(c, t.iSig, t.dir, { entries: hyp === 'H2-3' ? [c.c15[t.iSig].c, c.c15[t.iSig].c, c.c15[t.iSig].c] : t.entries, sl: t.sl, tp: t.tp, weights: t.weights }), pf: poolFor(pl[t.asset], keyOf(c, t.iSig, H.adxTf)) }; });
    const fallbacks = [0, 0, 0, 0]; for (const x of T) fallbacks[x.pf.level]++;
    const cache = new Map<string, Outcome>(), runMeans: number[] = [], runPre: number[] = [], runTp1: number[] = [];
    for (let rep = 0; rep < reps; rep++) {
      const rnd = repRng(ctl, rep, seeds), os: Outcome[] = [];
      for (let j = 0; j < T.length; j++) {
        const pool = T[j].pf.pool as number[]; if (!pool.length) continue;
        const i = pool[Math.floor(rnd() * pool.length)], d: Dir = ctl === 'B' ? (info[T[j].asset].trendDir[i] as Dir) : rnd() < 0.5 ? 1 : -1;
        const k = `${j}|${i}|${d}`; let o = cache.get(k);
        if (!o) { const c = L[T[j].asset]; o = simulateAlone(c.ctx, c.m1, i, d, levelsAt(c.ctx, i, d, T[j].tpl), flags, H.costs, iEnd[T[j].asset], base); cache.set(k, o); }
        os.push(o);
      }
      const f = os.filter((o) => o.filled); runMeans.push(mean(f.map((o) => o.rNet))); runPre.push(mean(f.map((o) => o.rPre))); runTp1.push(f.filter((o) => o.tp1).length / f.length);
    }
    const ok = runMeans.filter(Number.isFinite);
    out.controls[ctl] = { reps, fallbacks, emptyPools: T.filter((x: any) => !x.pf.pool.length).length, meanR: mean(ok), meanPreR: mean(runPre.filter(Number.isFinite)), meanTp1: mean(runTp1.filter(Number.isFinite)),
      p: Number.isFinite(realMean) ? pValue(realMean, ok) : 1, sims: cache.size, runMeans: ok };
    log(hyp, ctl, 'control mean R', mean(ok).toFixed(3), 'real', realMean?.toFixed(3), 'p', out.controls[ctl].p.toFixed(4), 'sims', cache.size);
  }
  // real vs inverted (same bars, opposite direction, mirrored geometry) — reported only
  const inv = real.map((t: any) => { const c = L[t.asset]; const tpl = templateOf(c.ctx, t.iSig, t.dir, { entries: hyp === 'H2-3' ? [c.ctx.c15[t.iSig].c, c.ctx.c15[t.iSig].c, c.ctx.c15[t.iSig].c] : t.entries, sl: t.sl, tp: t.tp, weights: t.weights });
    let e = c.ctx.c15.length - 1; while (c.ctx.c15[e].ts + BASE > to) e--;
    return simulateAlone(c.ctx, c.m1, t.iSig, (-t.dir) as Dir, levelsAt(c.ctx, t.iSig, (-t.dir) as Dir, tpl), flags, H.costs, e, base); }).filter((o: Outcome) => o.filled);
  out.inverted = { filled: inv.length, meanR: mean(inv.map((o: Outcome) => o.rNet)) };
  out.p = Math.max(out.controls.A.p, out.controls.B.p);
  writeFileSync(path.join(OUT, `${hyp}-controls.json`), JSON.stringify(out));
}

if (phase === 'report') {
  const A = base.acceptance, rows: any = {};
  for (const hyp of ['H2-1', 'H2-2', 'H2-3', 'H2-4']) {
    const f = path.join(OUT, `${hyp}.json`);
    if (!existsSync(f)) { rows[hyp] = { status: 'DROPPED', p: 1 }; continue; }
    const J = JSON.parse(readFileSync(f, 'utf8')), m = hyp === 'H2-3' ? J.eval.all : J.oos.all, C = existsSync(path.join(OUT, `${hyp}-controls.json`)) ? JSON.parse(readFileSync(path.join(OUT, `${hyp}-controls.json`), 'utf8')) : null;
    rows[hyp] = { status: 'TESTED', metrics: m, per: hyp === 'H2-3' ? J.eval.per : J.oos.per, p: C ? C.p : 1, pA: C?.controls.A.p, pB: C?.controls.B.p, ctlMeanA: C?.controls.A.meanR, ctlMeanB: C?.controls.B.meanR, inverted: C?.inverted, diag: J.diagnostic_v1_fullDev?.all, period: hyp === 'H2-3' ? J.period.eval : J.period.oos };
  }
  const order = ['H2-1', 'H2-2', 'H2-3', 'H2-4'], adj = holm(order.map((h) => rows[h].p));
  order.forEach((h, k) => {
    const r = rows[h]; r.pHolm = adj[k]; if (r.status !== 'TESTED') return;
    const m = r.metrics;
    r.criteria = { c1_signals_ge_300: m.signals >= A.min_signals, c2_tp1_ge_60: m.tp1Rate >= A.min_tp1_rate, c3_pf_ge_1_5: m.pf >= A.min_pf,
      c4_exp_ge_0_25_and_ciLow_gt_0: m.expectancyR >= A.min_expectancy_r && m.ci95?.[0] > 0, c5_dd_le_10_and_thirds_gt_1_2: m.maxDDR <= A.max_dd_r && m.thirdsPF.every((x: number) => x > A.min_third_pf),
      c6_holm_p_lt_0_05: adj[k] < 0.05, c7_holdout: null };
    r.devPass = Object.entries(r.criteria).filter(([k2]) => k2 !== 'c7_holdout').every(([, v]) => v === true);
  });
  writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ lock: R2.lock, generatedAt: new Date().toISOString(), holm_m: 4, rows }, null, 1));
  console.log(JSON.stringify(rows, (k, v) => k === 'runMeans' ? undefined : typeof v === 'number' ? +v.toFixed(4) : v, 1));
}
