import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { backfillSeries } from './backfill.js';
import { writeReport } from './report.js';
import { log } from '../core/log.js';
import { sqliteStore } from './db.js';
import { collectOnce } from '../core/collector.js';
import { detectNobitexDivisor } from '../core/sources/nobitex.js';
const [cmd, ...args] = process.argv.slice(2);
const cfg = loadConfig();
const db = openDb(cfg.data.db_path);
const now = Date.now();
if (cmd === 'backfill') {
  const ctx = { cfg, db, now, deadline: now + cfg.data.run.time_budget_ms };
  const pick = cfg.data.series.filter((s) => !args.length || args.includes(s.asset));
  for (const s of pick) {
    try { const r = await backfillSeries(ctx, s); log('info', 'series', { asset: s.asset, ...r }); }
    catch (e: any) { log('error', 'series failed', { asset: s.asset, err: String(e.message ?? e) }); }
  }
} else if (cmd === 'collect') {
  const div = (await detectNobitexDivisor(cfg.data, now)).divisor;
  console.log(JSON.stringify(await collectOnce(cfg.data, sqliteStore(db), now, div)));
} else if (cmd === 'report') {
  writeReport(cfg, db, now);
} else { console.error('usage: tsx src/cli.ts backfill [ASSET...] | collect | report'); process.exit(1); }
