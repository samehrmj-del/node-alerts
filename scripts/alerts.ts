// `npm run alerts` — one idempotent alert tick (DECISIONS.md A5). Sandbox: every 15 min. VPS: every minute with `-- --tick`.
// Mode: dry-run unless ALERTS_MODE=telegram with TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID set in the environment.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { runAlerts, files } from '../src/node/alerts-runner.js';
import { binanceFetchers } from '../src/node/alerts-io.js';
import { makeSender } from '../src/alert/sender.js';
import { writeAppData } from '../src/node/alerts-app.js';

const cfg: any = loadConfig();
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
if (process.argv.includes('--intrabar') || process.env.ALERTS_INTRABAR === '1') cfg.alerts.intrabar.enabled = true;   // VPS only (A6)
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const sender = makeSender(process.env, files(dir).outbox);
const s = await runAlerts({ dir, cfg, news, now: Date.now(), fetchers: binanceFetchers(cfg), sender, tick: process.argv.includes('--tick'),
  afterRun: (st) => writeAppData({ dir, cfg, state: st, out: path.join(ROOT, 'web', 'alerts-app'), owner: process.env.ALERTS_OWNER_ID ?? 'owner', journalDb: path.join(ROOT, 'data', 'journal.sqlite') }) });
console.log(JSON.stringify(s));
