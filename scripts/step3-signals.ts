// Step 3 detection over the full Binance 15m history (no trade simulation). Same stepEngine as live.
// usage: tsx scripts/step3-signals.ts <ASSET> [chunk=0] [chunks=1]
// Chunks overlap by WARM bars so engine state (breakouts ≤ 16 bars, dedup 8 bars) is identical to a continuous run;
// only bars ≥ chunk start are recorded. Output: data/step3/<ASSET>-<chunk>.json
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { openDb, getCandles } from '../src/node/db.js';
import { buildCtx } from '../src/core/context.js';
import { stepEngine, initialState } from '../src/core/engine.js';
const cfg: any = loadConfig();
// what-if only (never written back): STEP3_OVERRIDE='{"veto_detail":{"rr_room_check":"tp2_only"}}' STEP3_TAG=norr
const OVR = process.env.STEP3_OVERRIDE ? JSON.parse(process.env.STEP3_OVERRIDE) : null;
if (OVR) for (const k of Object.keys(OVR)) cfg[k] = { ...cfg[k], ...OVR[k] };
const TAG = process.env.STEP3_TAG ? '-' + process.env.STEP3_TAG : '';
const [asset, chunkS = '0', chunksS = '1'] = process.argv.slice(2), chunk = +chunkS, chunks = +chunksS;
const db = openDb(cfg.data.db_path);
const ctx = buildCtx(asset, getCandles(db, asset, '15m'), getCandles(db, asset, '1h'), getCandles(db, asset, '4h'), cfg.indicators, cfg.veto_detail.atr_regime_len);
const N = ctx.c15.length, FIRST = 900, WARM = 60;
const span = Math.ceil((N - FIRST) / chunks), s0 = FIRST + chunk * span, s1 = Math.min(N - 1, s0 + span - 1);
const st = initialState(); const ev: any[] = []; let breakouts = 0; const t0 = Date.now();
for (let i = Math.max(FIRST, s0 - WARM); i <= s1; i++) {
  const r = stepEngine(ctx, i, st, cfg, { mode: 'backtest' });
  if (i < s0) continue;
  breakouts += r.newBreakouts.length;
  for (const e of r.evaluated) ev.push({ ts: e.cand.ts, asOf: e.asOf, setup: e.cand.setup, dir: e.cand.dir, score: +e.score.total.toFixed(2),
    parts: Object.fromEntries(Object.entries(e.score.parts).map(([k, v]) => [k, +v.toFixed(2)])), threshold: e.threshold, trend1h: e.trend1h, vetoes: e.vetoes, signal: e.signal,
    zone: [e.cand.zone.low, e.cand.zone.high, Math.round(e.cand.zone.strength)], bo: e.cand.breakout ? e.cand.breakout.ts : null,
    lv: { e: e.levels.entries, sl: e.levels.sl, tp: e.levels.tp, tpR: e.levels.tpR.map((x) => +x.toFixed(2)), riskAtr: +e.levels.riskAtr.toFixed(2), roomR: Number.isFinite(e.levels.roomR) ? +e.levels.roomR.toFixed(2) : null } });
}
mkdirSync(path.join(ROOT, 'data', 'step3'), { recursive: true });
writeFileSync(path.join(ROOT, 'data', 'step3', `${asset}${TAG}-${chunk}.json`), JSON.stringify({ asset, from: ctx.c15[s0].ts, to: ctx.c15[s1].ts, bars: s1 - s0 + 1, breakouts, evaluated: ev }));
console.log(asset, chunk, 'bars', s1 - s0 + 1, 'breakouts', breakouts, 'candidates', ev.length, 'signals', ev.filter((e) => e.signal).length, 'sec', ((Date.now() - t0) / 1000).toFixed(1));
