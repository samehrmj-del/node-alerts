// Walk-forward (spec §13): rolling 6-month train / 2-month test; tune ONLY score threshold (70–85), SL buffer (0.3–0.7 ATR),
// TP1 R (0.8–1.2) and the retest window; choose by train expectancy averaged over the combo and its grid neighbours (stable
// region); apply to the NEXT 2 months only. Report-only: nothing is written back to config.yaml.
// usage: tsx scripts/walk-forward.ts --set binance|live [--from 2022-01-01] [--to 2026-12-09]
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { loadAsset, runBacktest, replayBacktest, type AssetSpec, type Collected } from '../src/node/backtest.js';
import { summarize, mean } from '../src/core/metrics.js';
import { newsFromJson } from '../src/core/news.js';
import type { Trade } from '../src/core/sim.js';
const base: any = loadConfig();
const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const set = arg('set', 'binance'), from = Date.parse(arg('from', '2022-01-01') + 'T00:00:00Z'), to = Date.parse(arg('to', '2026-12-09') + 'T23:45:00Z');
const W = base.walk_forward, G = W.grid;
const specs: AssetSpec[] = ['BTCUSDT', 'PAXGUSDT'].map((a) => ({ asset: a, sym: a, src: set === 'binance' ? 'binance' : base.data.live_source[a] }));
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const L = specs.map((s) => loadAsset(s, base));
const clone = (x: any) => JSON.parse(JSON.stringify(x));
const cfgFor = (thr: number, buf: number, tp1: number, rw: number[]) => { const c = clone(base); c.score.threshold = thr; c.stops.sl_buffer_atr = buf; c.targets.tp_r[0] = tp1; c.setup.retest_window = rw; return c; };
const t0 = Date.now();
// 1) collect the scan once per retest window
const runs: { key: string; p: number[]; trades: Trade[] }[] = [];
let equivalence: any = null;
for (let r = 0; r < G.retest_window.length; r++) {
  const rw = G.retest_window[r];
  const col0 = runBacktest(L, cfgFor(75, 0.5, 1.0, rw), { from, to, news, detectionOnly: true, collect: true }).collected!;
  const col = new Map<string, Map<number, Collected>>(); for (const a of L) col.set(a.spec.asset, new Map());
  for (const c of col0) col.get(c.asset)!.set(c.i, c);
  console.log('collected rw', rw.join('-'), col0.length, 'bars', ((Date.now() - t0) / 1000).toFixed(0) + 's');
  for (let a = 0; a < G.threshold.length; a++) for (let b = 0; b < G.sl_buffer_atr.length; b++) for (let c = 0; c < G.tp1_r.length; c++) {
    const cfg = cfgFor(G.threshold[a], G.sl_buffer_atr[b], G.tp1_r[c], rw);
    const tr = replayBacktest(L, col, cfg, { from, to, news });
    runs.push({ key: `${a}${b}${c}${r}`, p: [G.threshold[a], G.sl_buffer_atr[b], G.tp1_r[c], rw[1]], trades: tr });
    // equivalence check: the locked v1 combo through the replay == the full backtest
    if (G.threshold[a] === base.score.threshold && G.sl_buffer_atr[b] === base.stops.sl_buffer_atr && G.tp1_r[c] === base.targets.tp_r[0] && rw[1] === base.setup.retest_window[1]) {
      const full = runBacktest(L, base, { from, to, news }).trades;
      const A = new Map(full.map((t) => [t.id, t.rNet])), B = new Map(tr.map((t) => [t.id, t.rNet]));
      const diff = [...A.keys()].filter((k) => !B.has(k) || Math.abs((A.get(k) ?? 0) - (B.get(k) ?? 0)) > 1e-9).length + [...B.keys()].filter((k) => !A.has(k)).length;
      equivalence = { trades_full: full.length, trades_replay: tr.length, mismatches: diff, identical: diff === 0 };
      console.log('equivalence', JSON.stringify(equivalence));
    }
  }
}
console.log('replays', runs.length, ((Date.now() - t0) / 1000).toFixed(0) + 's');
// 2) rolling windows
const addM = (t: number, m: number) => { const d = new Date(t); d.setUTCMonth(d.getUTCMonth() + m); return d.getTime(); };
const idxOfKey = new Map(runs.map((r, k) => [r.key, k]));
const neighbours = (key: string) => { const out = [key]; for (let p = 0; p < 4; p++) for (const s of [-1, 1]) { const v = [...key].map(Number); v[p] += s; const k2 = v.join(''); if (idxOfKey.has(k2)) out.push(k2); } return out; };
const baseKey = `${G.threshold.indexOf(base.score.threshold)}${G.sl_buffer_atr.indexOf(base.stops.sl_buffer_atr)}${G.tp1_r.indexOf(base.targets.tp_r[0])}${G.retest_window.findIndex((x: number[]) => x[1] === base.setup.retest_window[1])}`;
const filledIn = (tr: Trade[], asset: string, a: number, b: number) => tr.filter((t) => t.asset === asset && t.signalTs >= a && t.signalTs < b && t.activatedTs !== null && t.exit !== 'END');
const windows: any[] = []; const oos: Record<string, Trade[]> = {}, oosBase: Record<string, Trade[]> = {};
for (const s of specs) { oos[s.asset] = []; oosBase[s.asset] = []; }
for (let t = from; addM(t, W.train_months + W.test_months) <= addM(to, 1); t = addM(t, W.test_months)) {
  const tr0 = t, tr1 = addM(t, W.train_months), te1 = Math.min(addM(tr1, W.test_months), to + 1);
  const row: any = { train: [tr0, tr1], test: [tr1, te1], choice: {} };
  for (const s of specs) {
    const obj = new Map(runs.map((r) => { const f = filledIn(r.trades, s.asset, tr0, tr1); return [r.key, f.length >= W.min_train_trades ? mean(f.map((x) => x.rNet!)) : NaN]; }));
    let best = baseKey, bestV = -Infinity;
    for (const r of runs) { const v = neighbours(r.key).map((k) => obj.get(k)!).filter(Number.isFinite); if (v.length && mean(v) > bestV && Number.isFinite(obj.get(r.key)!)) { bestV = mean(v); best = r.key; } }
    const chosen = runs[idxOfKey.get(best)!], baseRun = runs[idxOfKey.get(baseKey)!];
    const te = chosen.trades.filter((x) => x.asset === s.asset && x.signalTs >= tr1 && x.signalTs < te1), teB = baseRun.trades.filter((x) => x.asset === s.asset && x.signalTs >= tr1 && x.signalTs < te1);
    oos[s.asset].push(...te); oosBase[s.asset].push(...teB);
    const fte = te.filter((x) => x.activatedTs !== null && x.exit !== 'END');
    row.choice[s.asset] = { params: chosen.p, trainSmoothedExpR: bestV, trainTrades: filledIn(chosen.trades, s.asset, tr0, tr1).length, testTrades: fte.length, testExpR: mean(fte.map((x) => x.rNet!)), testSumR: fte.reduce((a, x) => a + x.rNet!, 0) };
  }
  windows.push(row);
}
const oosFrom = windows[0]?.test[0] ?? from, oosTo = windows[windows.length - 1]?.test[1] ?? to;
const res: any = { set, from, to, grid: G, equivalence, windows, oos: {}, oosLockedV1: {}, runtime_s: (Date.now() - t0) / 1000 };
for (const s of specs) { res.oos[s.asset] = summarize(oos[s.asset], oosFrom, oosTo); res.oosLockedV1[s.asset] = summarize(oosBase[s.asset], oosFrom, oosTo); }
// parameter stability: how often each value was chosen
res.stability = Object.fromEntries(specs.map((s) => [s.asset, [0, 1, 2, 3].map((p) => { const c: Record<string, number> = {}; for (const w of windows) { const v = String(w.choice[s.asset].params[p]); c[v] = (c[v] ?? 0) + 1; } return c; })]));
writeFileSync(path.join(ROOT, 'data', 'step4', `wf-${set}.json`), JSON.stringify(res));
for (const s of specs) { const o = res.oos[s.asset], b = res.oosLockedV1[s.asset];
  console.log(s.asset, 'WF-OOS filled', o.filled, 'E', o.expectancyR?.toFixed(3), 'PF', o.pf?.toFixed(2), '| locked-v1 same windows filled', b.filled, 'E', b.expectancyR?.toFixed(3), 'PF', b.pf?.toFixed(2)); }
console.log('stability', JSON.stringify(res.stability), 'runtime', res.runtime_s);
