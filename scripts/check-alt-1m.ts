// Consistency of the OKX / KuCoin 1m files with the same exchange's 15m candles (alt DB): aggregate 1m → 15m and compare OHLC.
// Also reports 1m coverage (bars present / minutes) per series. Output: data/step4/alt-1m-check.json
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { M1Store, load15 } from '../src/node/bt-data.js';
import { MS } from '../src/core/time.js';
const cfg: any = loadConfig(); const res: any = {};
for (const [src, sym] of [['okx', 'BTCUSDT'], ['kucoin', 'PAXGUSDT'], ['binance', 'BTCUSDT'], ['binance', 'PAXGUSDT']] as const) {
  const m = new M1Store(src, sym), c15 = load15(src, sym, cfg).filter((k) => k.ts >= m.t0);
  let cmp = 0, exact = 0, maxRel = 0, no1m = 0, partial = 0;
  for (const k of c15) {
    const b = m.bars15(k.ts); if (!b.length) { no1m++; continue; } if (b.length < 15) partial++;
    const h = Math.max(...b.map((x) => x.h)), l = Math.min(...b.map((x) => x.l)), o = b[0].o, c = b[b.length - 1].c; cmp++;
    const rel = Math.max(Math.abs(h - k.h), Math.abs(l - k.l), Math.abs(o - k.o), Math.abs(c - k.c)) / k.c; maxRel = Math.max(maxRel, rel); if (rel < 1e-9) exact++;
  }
  res[`${src}_${sym}`] = { from: new Date(m.t0).toISOString(), minutes: m.n, bars1m: m.count, coverage: m.count / m.n, bars15: c15.length, compared: cmp, exactOHLC: exact, exactPct: exact / cmp, maxRelDiff: maxRel, bars15_without_1m: no1m, bars15_partial_1m: partial };
  console.log(src, sym, JSON.stringify(res[`${src}_${sym}`]));
}
writeFileSync(path.join(ROOT, 'data', 'step4', 'alt-1m-check.json'), JSON.stringify(res, null, 1));
