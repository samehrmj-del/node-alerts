// `npm run alerts:report [YYYY-MM-DD]` (Tehran day; default today) → ../docs/alerts-daily/<day>.md
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { buildReport, tehranDay } from '../src/node/alerts-report.js';
const day = process.argv[2] ?? tehranDay(Date.now());
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const out = path.join(ROOT, '..', 'docs', 'alerts-daily'); mkdirSync(out, { recursive: true });
const f = path.join(out, `${day}.md`); writeFileSync(f, buildReport(dir, day, Number(process.env.ALERTS_EVERY_MIN ?? 15)));
console.log(f);
