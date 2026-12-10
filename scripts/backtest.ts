// Step-4 backtest CLI (Node only). usage:
//   tsx scripts/backtest.ts --set binance|live [--news on|off] [--from 2022-01-01] [--to 2026-12-09] [--assets BTCUSDT,PAXGUSDT] [--detect] [--tag name]
// set binance = BTC & PAXG on Binance; set live = BTC on OKX, PAXG on KuCoin (config data.live_source). Output: data/step4/bt-<tag>.json
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { loadAsset, runBacktest, type AssetSpec } from '../src/node/backtest.js';
import { summarize, acceptance } from '../src/core/metrics.js';
import { newsFromJson } from '../src/core/news.js';
const cfg: any = loadConfig();
// diagnostic what-if only (never written back): --override '{"score":{"threshold":85}}'  (deep merge, one level per key)
{ const i = process.argv.indexOf('--override'); if (i > 0) { const o = JSON.parse(process.argv[i + 1]); for (const k of Object.keys(o)) cfg[k] = typeof o[k] === 'object' && !Array.isArray(o[k]) ? { ...cfg[k], ...o[k] } : o[k]; } }
const arg = (k: string, d?: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const set = arg('set', 'binance')!, newsOn = arg('news', 'on') === 'on', detect = process.argv.includes('--detect');
const from = Date.parse(arg('from', '2022-01-01') + 'T00:00:00Z'), to = Date.parse(arg('to', '2026-12-09') + 'T23:45:00Z');
const assets = arg('assets', 'BTCUSDT,PAXGUSDT')!.split(',');
const tag = arg('tag', `${set}-${newsOn ? 'news' : 'nonews'}${detect ? '-detect' : ''}`);
const specs: AssetSpec[] = assets.map((a) => ({ asset: a, sym: a, src: set === 'binance' ? 'binance' : cfg.data.live_source[a] }));
const news = newsOn ? newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8'))) : [];
const t0 = Date.now();
const L = specs.map((s) => loadAsset(s, cfg, !detect));
console.log('loaded', specs.map((s, k) => `${s.asset}@${s.src} 15m=${L[k].ctx.c15.length} 1m=${L[k].m1?.count ?? 0}`).join(' | '), ((Date.now() - t0) / 1000).toFixed(1) + 's');
const r = runBacktest(L, cfg, { from, to, news, detectionOnly: detect });
const per: Record<string, any> = {};
for (const s of specs) {
  const tr = r.trades.filter((t) => t.asset === s.asset), sm = summarize(tr, from, to);
  per[`${s.asset}@${s.src}`] = { summary: sm, acceptance: acceptance(sm, cfg), funnel: r.funnel[s.asset], m1Bars: r.m1Bars[s.asset], missing1mBars: r.missing1mBars[s.asset] };
}
const all = summarize(r.trades, from, to);
const bySetup: Record<string, any> = {};
for (const su of ['A', 'B']) for (const s of specs) bySetup[`${s.asset}-${su}`] = summarize(r.trades.filter((t) => t.asset === s.asset && t.setup === su), from, to, false);
const out = { tag, set, news: newsOn, detect, from, to, sources: specs, per, combined: { summary: all }, bySetup,
  trades: r.trades.map((t) => ({ id: t.id, asset: t.asset, setup: t.setup, dir: t.dir, score: +t.score.toFixed(1), signalTs: t.signalTs, activatedTs: t.activatedTs, closedTs: t.closedTs,
    exit: t.exit, rNet: t.rNet !== undefined ? +t.rNet.toFixed(4) : null, fees: +t.fees.toFixed(4), tp1: t.tpHit[0], tp2: t.tpHit[1], tp3: t.tpHit[2], ties: t.slFirstTies, fb: t.fallback15,
    e: t.entries, sl: t.sl0, tp: t.tp, filled: t.filled })),
  runtime_s: (Date.now() - t0) / 1000 };
mkdirSync(path.join(ROOT, 'data', 'step4'), { recursive: true });
writeFileSync(path.join(ROOT, 'data', 'step4', `bt-${tag}.json`), JSON.stringify(out));
for (const [k, v] of Object.entries(per)) { const s = v.summary; console.log(k, 'signals', s.signals, 'filled', s.filled, 'E[R]', s.expectancyR?.toFixed(3), 'CI', s.ci?.expectancy.map((x: number) => x.toFixed(3)).join('..'), 'PF', s.pf?.toFixed(2), 'CI', s.ci?.pf.map((x: number) => x.toFixed(2)).join('..'), 'DD', s.maxDDR?.toFixed(1), 'TP1', (s.tp1Rate * 100).toFixed(1) + '%', 'thirds', s.thirdsPF.map((x: number) => x.toFixed(2)).join('/'), 'missing1m', v.missing1mBars, v.acceptance.pass ? 'PASS' : 'FAIL'); }
for (const [k, v] of Object.entries(per)) console.log(k, 'funnel', JSON.stringify(v.funnel));
console.log('runtime', out.runtime_s.toFixed(1), 's');
