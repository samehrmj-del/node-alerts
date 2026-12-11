// `npm run alerts` — one idempotent alert tick (DECISIONS.md A5). Sandbox: every 15 min. VPS: every minute with `-- --tick`.
// Mode: dry-run unless ALERTS_MODE=telegram with TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID set in the environment.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { newsFromJson } from '../src/core/news.js';
import { runAlerts, files, intrabarFromEnv } from '../src/node/alerts-runner.js';
import { binanceFetchers } from '../src/node/alerts-io.js';
import { makeSender } from '../src/alert/sender.js';
import { writeAppData } from '../src/node/alerts-app.js';

const cfg: any = loadConfig();
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
// A18: ALERTS_INTRABAR defaults to 0 when unset (the temporary sandbox run is close-only); intrabar only with an explicit
// ALERTS_INTRABAR=1 or --intrabar (VPS, A6). ALERTS_INTRABAR=0 always wins over the flag. The mode is logged on every run_start.
cfg.alerts.intrabar.enabled = intrabarFromEnv(process.env, process.argv);
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const sender = makeSender(process.env, files(dir).outbox);
const s = await runAlerts({ dir, cfg, news, now: Date.now(), fetchers: binanceFetchers(cfg), sender, tick: process.argv.includes('--tick'),
  afterRun: (st) => writeAppData({ dir, cfg, state: st, out: path.join(ROOT, 'web', 'alerts-app'), apiBase: process.env.ALERTS_API_BASE ?? null }) });
console.log(JSON.stringify(s));
