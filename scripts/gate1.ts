// Gate 1 driver (DECISIONS.md R2/R4; locked at tag research-prereg-1). Node only, 2022-01-01..2026-12-09 (already-seen data).
// usage:
//   tsx scripts/gate1.ts real    --asset BTCUSDT --src binance            → data/gate1/<asset>@<src>-real.json (real + inverted, parity check vs step-4 backtest)
//   tsx scripts/gate1.ts control --asset BTCUSDT --src binance --control A --reps 0-200 [--budget 100]  → data/gate1/<asset>@<src>-<ctl>/rep-<n>.json (resumable)
//   tsx scripts/gate1.ts report                                           → data/gate1/gate1-summary.json
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { loadAsset, type AssetSpec } from '../src/node/backtest.js';
import { newsFromJson } from '../src/core/news.js';
import { mean } from '../src/core/metrics.js';
import { MS } from '../src/core/time.js';
import { simulateLevels, templateOf, geoAt, barInfo, keyOf, pools, poolFor, sampleRun, repRng, diffCI, type Outcome, type Geo } from '../src/node/gate.js';
import type { Dir } from '../src/core/setups.js';

const cfg: any = loadConfig();
const phase = process.argv[2];
const arg = (k: string, d?: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = path.join(ROOT, 'data', 'gate1'); mkdirSync(OUT, { recursive: true });
const FROM = Date.parse('2022-01-01T00:00:00Z'), TO = Date.parse('2026-12-09T23:45:00Z'), WARM = 900, Q = 15 * MS.minute;
const SETS = [['BTCUSDT', 'binance'], ['BTCUSDT', 'okx'], ['PAXGUSDT', 'binance'], ['PAXGUSDT', 'kucoin']];
const btFile = (src: string) => path.join(ROOT, 'data', 'step4', src === 'binance' ? 'bt-binance-news.json' : 'bt-live-news.json');
const logLine = (s: string) => appendFileSync(path.join(OUT, 'gate1-log.txt'), `${new Date().toISOString()} ${s}\n`);

function prep(asset: string, src: string) {
  const L = loadAsset({ asset, sym: asset, src: src as any } as AssetSpec, cfg, true), ctx = L.ctx;
  const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
  const bt = JSON.parse(readFileSync(btFile(src), 'utf8'));
  const real = (bt.trades as any[]).filter((t) => t.asset === asset && t.signalTs >= FROM && t.signalTs <= TO).sort((a, b) => a.signalTs - b.signalTs);
  let iEnd = ctx.c15.length - 1; while (ctx.c15[iEnd].ts > TO) iEnd--;
  const endPx = ctx.c15[ctx.c15.length - 1].c, ema20 = ctx.ind15.ema[20];
  const sig = real.map((t) => ({ t, i: L.idx.get(t.signalTs - Q)!, dir: t.dir as Dir, g: { entries: t.e, weights: cfg.entries.weights, sl: t.sl, tp: t.tp } as Geo }));
  const sim = (i: number, dir: Dir, g: Geo): Outcome => simulateLevels(ctx, ema20, L.m1, L.cost, cfg, i, dir, g, iEnd, endPx);
  return { L, ctx, news, sig, sim };
}

if (phase === 'real') {
  const asset = arg('asset')!, src = arg('src')!, P = prep(asset, src);
  const rows = P.sig.map(({ t, i, dir, g }) => {
    const o = P.sim(i, dir, g);
    const tpl = templateOf(P.ctx, i, dir, g), gi = geoAt(P.ctx, i, (-dir) as Dir, tpl), inv = P.sim(i, (-dir) as Dir, gi);
    return { id: t.id, setup: t.setup, dir, i, key: keyOf(P.ctx, i), btR: t.rNet, btFilled: t.activatedTs !== null && t.exit !== 'END', ...o, inv, tpl };
  });
  const mism = rows.filter((r) => r.filled !== r.btFilled || (r.filled && Math.abs(r.rNet - r.btR) > 1e-3));
  writeFileSync(path.join(OUT, `${asset}@${src}-real.json`), JSON.stringify({ asset, src, n: rows.length, parityMismatches: mism.length, rows }));
  const f = rows.filter((r) => r.filled), fi = rows.filter((r) => r.inv.filled);
  logLine(`real ${asset}@${src} n=${rows.length} filled=${f.length} parityMismatch=${mism.length}`);
  console.log(asset, src, 'signals', rows.length, 'filled', f.length, 'parity mismatches vs step-4 backtest', mism.length, mism.slice(0, 3).map((r) => `${r.id} ${r.rNet} vs ${r.btR}`));
}

if (phase === 'control') {
  const asset = arg('asset')!, src = arg('src')!, ctl = arg('control') as 'A' | 'B', [r0, r1] = arg('reps', '0-1000')!.split('-').map(Number);
  const budget = +arg('budget', '100')! * 1000, t0 = Date.now();
  const P = prep(asset, src), realJ = JSON.parse(readFileSync(path.join(OUT, `${asset}@${src}-real.json`), 'utf8'));
  const info = barInfo(P.ctx, FROM, TO, WARM, P.news, cfg), pl = pools(info, ctl === 'B');
  const pp = realJ.rows.map((r: any) => poolFor(pl, r.key)), poolsPer = pp.map((x: any) => x.pool);
  const fallbacks = [0, 0, 0, 0]; for (const x of pp) fallbacks[x.level]++;
  if (pp.some((x: any) => !x.pool.length)) throw new Error('empty pool');
  const dir = path.join(OUT, `${asset}@${src}-${ctl}`); mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'pools.json'), JSON.stringify({ fallbacks, poolSizes: poolsPer.map((p: number[]) => p.length) }));
  const cache = new Map<string, Outcome>(); let done = 0;
  for (let rep = r0; rep < r1; rep++) {
    const f = path.join(dir, `rep-${rep}.json`); if (existsSync(f)) continue;
    if (Date.now() - t0 > budget) break;
    const picks = sampleRun(repRng(ctl, rep), poolsPer, info, ctl);
    const out = picks.map(({ i, dir: d }, j) => {
      const k = `${j}|${i}|${d}`; let o = cache.get(k);
      if (!o) { o = P.sim(i, d, geoAt(P.ctx, i, d, realJ.rows[j].tpl)); cache.set(k, o); }
      return o;
    });
    const fl = out.filter((o) => o.filled);
    writeFileSync(f, JSON.stringify({ rep, n: out.length, filled: fl.length, pre: mean(fl.map((o) => o.rPre)), post: mean(fl.map((o) => o.rNet)),
      tp1: fl.filter((o) => o.tp1).length / fl.length, long: picks.filter((p) => p.dir > 0).length,
      bySetup: Object.fromEntries(['A', 'B'].map((s) => { const x = out.filter((o, j) => o.filled && realJ.rows[j].setup === s); return [s, { n: x.length, pre: mean(x.map((o) => o.rPre)), post: mean(x.map((o) => o.rNet)) }]; })),
      byStages: Object.fromEntries([1, 2, 3].map((s) => { const x = fl.filter((o) => o.nFilled === s); return [s, { n: x.length, pre: mean(x.map((o) => o.rPre)), post: mean(x.map((o) => o.rNet)) }]; })),
    }));
    done++;
  }
  const have = readdirSync(dir).filter((x) => x.startsWith('rep-')).length;
  console.log(asset, src, ctl, 'done this run', done, 'total reps', have, 'fallbacks', fallbacks.join('/'), ((Date.now() - t0) / 1000).toFixed(0) + 's');
}

if (phase === 'report') {
  const summary: any = { lock: 'research-prereg-1', generatedAt: new Date().toISOString(), sets: {} };
  for (const [asset, src] of SETS) {
    const rj = path.join(OUT, `${asset}@${src}-real.json`); if (!existsSync(rj)) continue;
    const R = JSON.parse(readFileSync(rj, 'utf8')), f = R.rows.filter((r: any) => r.filled), fi = R.rows.filter((r: any) => r.inv.filled);
    const pre = f.map((r: any) => r.rPre), post = f.map((r: any) => r.rNet), ipre = fi.map((r: any) => r.inv.rPre), ipost = fi.map((r: any) => r.inv.rNet);
    const S: any = { signals: R.n, filled: f.length, parityMismatches: R.parityMismatches, real: { pre: mean(pre), post: mean(post), tp1: f.filter((r: any) => r.tp1).length / f.length },
      inverted: { filled: fi.length, pre: mean(ipre), post: mean(ipost) }, controls: {}, breakdown: {} };
    for (const ctl of ['A', 'B']) {
      const d = path.join(OUT, `${asset}@${src}-${ctl}`); if (!existsSync(d)) continue;
      const reps = readdirSync(d).filter((x) => x.startsWith('rep-')).map((x) => JSON.parse(readFileSync(path.join(d, x), 'utf8')));
      const mp = reps.map((r) => r.pre), mq = reps.map((r) => r.post);
      S.controls[ctl] = { reps: reps.length, pools: JSON.parse(readFileSync(path.join(d, 'pools.json'), 'utf8')).fallbacks,
        meanPre: mean(mp), meanPost: mean(mq), meanFilled: mean(reps.map((r) => r.filled)), meanLongFrac: mean(reps.map((r) => r.long / r.n)),
        sdPre: Math.sqrt(mean(mp.map((x) => (x - mean(mp)) ** 2))),
        realVsPre: diffCI(pre, mp), realVsPost: diffCI(post, mq), invVsPre: diffCI(ipre, mp), invVsPost: diffCI(ipost, mq),
        bySetup: Object.fromEntries(['A', 'B'].map((s) => [s, { pre: mean(reps.map((r) => r.bySetup[s].pre).filter(Number.isFinite)), post: mean(reps.map((r) => r.bySetup[s].post).filter(Number.isFinite)) }])),
        byStages: Object.fromEntries([1, 2, 3].map((s) => [s, { n: mean(reps.map((r) => r.byStages[s].n)), pre: mean(reps.map((r) => r.byStages[s].pre).filter(Number.isFinite)) }])) };
    }
    // real − inverted on the same signals (paired over signals filled in both? no: two independent means, bootstrap each)
    S.realMinusInvPre = diffCI(pre, ipre.length ? ipre : [0], 10000, 43);
    const grp = (name: string, fn: (r: any) => any) => {
      const g: Record<string, any> = {};
      for (const r of f) { const k = String(fn(r)); (g[k] ??= []).push(r); }
      S.breakdown[name] = Object.fromEntries(Object.entries(g).sort().map(([k, v]: any) => [k, { n: v.length, pre: mean(v.map((r: any) => r.rPre)), post: mean(v.map((r: any) => r.rNet)) }]));
    };
    grp('stages', (r) => r.nFilled); grp('setup', (r) => r.setup); grp('dir', (r) => (r.dir > 0 ? 'long' : 'short')); grp('setup_dir', (r) => `${r.setup}-${r.dir > 0 ? 'L' : 'S'}`);
    summary.sets[`${asset}@${src}`] = S;
  }
  const pass = (k: string, c: string) => summary.sets[k]?.controls[c]?.realVsPre.ci[0] > 0;
  const btc = ['BTCUSDT@binance', 'BTCUSDT@okx'];
  const beatsB = btc.every((k) => pass(k, 'B')), beatsA = btc.every((k) => pass(k, 'A'));
  summary.verdict = beatsB ? 'PASS' : beatsA ? 'TREND_NOT_NODE' : 'FAIL_BOTH';
  summary.paxg = { beatsA: ['PAXGUSDT@binance', 'PAXGUSDT@kucoin'].every((k) => pass(k, 'A')), beatsB: ['PAXGUSDT@binance', 'PAXGUSDT@kucoin'].every((k) => pass(k, 'B')) };
  writeFileSync(path.join(OUT, 'gate1-summary.json'), JSON.stringify(summary, null, 1));
  logLine(`report verdict=${summary.verdict}`);
  console.log(JSON.stringify(summary, (k, v) => typeof v === 'number' ? +v.toFixed(4) : v, 1));
}
