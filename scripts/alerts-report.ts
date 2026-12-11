// `npm run alerts:report [YYYY-MM-DD]`            → daily report (Tehran day; default today) incl. run metrics → ../docs/alerts-daily/<day>.md
// `npm run alerts:report -- --range FROM TO`      → period metrics (FROM/TO: YYYY-MM-DD Tehran day start, or ISO time) → ../docs/alerts-daily/range-….md
// `npm run alerts:report -- --all`                → metrics from the first logged run to now
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { buildReport, buildRangeReport, tehranDay, firstRunAt, parseWhen } from '../src/node/alerts-report.js';
import { v02Split } from '../src/node/release-marks.js';
import { intrabarModeEnv } from '../src/node/alerts-runner.js';
const split = v02Split(ROOT), intrabarEnv = intrabarModeEnv(process.env);   // A17 exact tag instant (git, else recorded constant); A18 mode
const a = process.argv.slice(2), dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const out = path.join(ROOT, '..', 'docs', 'alerts-daily'); mkdirSync(out, { recursive: true });
let f: string;
if (a[0] === '--range' || a[0] === '--all') {
  const now = Date.now(), from = a[0] === '--all' ? (firstRunAt(dir) ?? now) : parseWhen(a[1]), to = a[0] === '--all' ? now : (a[2] ? parseWhen(a[2]) : now);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error('usage: --range FROM TO (YYYY-MM-DD or ISO)');
  f = path.join(out, a[0] === '--all' ? 'range-all.md' : `range-${a[1]}_${a[2] ?? 'now'}.md`.replace(/[:]/g, ''));
  writeFileSync(f, buildRangeReport(dir, from, to, { now, split, intrabarEnv }));
} else {
  const day = a[0] ?? tehranDay(Date.now());
  f = path.join(out, `${day}.md`); writeFileSync(f, buildReport(dir, day, Number(process.env.ALERTS_EVERY_MIN ?? 15), { split, intrabarEnv }));
}
console.log(f);
