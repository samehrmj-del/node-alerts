// `npm run alerts:fanout` — multi-user delivery (DECISIONS.md A22). NOT part of the scheduled sandbox tick (the runner is unchanged).
// Reads the events the runner logged (data/alerts/alerts.jsonl — the node computation already ran once per symbol per candle),
// queues them per subscriber in the app DB (APP_DB, default data/app.sqlite) and drains the persistent send queue.
// Transport: Telegram only with ALERTS_MODE=telegram + TELEGRAM_BOT_TOKEN in the environment; otherwise dry-run (send_log only).
// The owner's chat (TELEGRAM_CHAT_ID, private one-week test) already gets the runner's own messages → excluded here.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { loadConfig, ROOT } from '../src/node/config.js';
import { files, readJsonl } from '../src/node/alerts-runner.js';
import { AppDb } from '../src/node/app-db.js';
import { fanout, eventsFromLog } from '../src/node/fanout.js';
import { drainQueue, DryRunTransport, TelegramTransport } from '../src/node/send-queue.js';
import { formatAlert, nextHighImpact } from '../src/alert/format.js';
import { newsFromJson } from '../src/core/news.js';

const cfg: any = loadConfig(), A = cfg.alerts;
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const db = new AppDb(process.env.APP_DB ?? path.join(ROOT, 'data', 'app.sqlite'));
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const now = Date.now();
const f = fanout({ db, now, dailyCap: A.daily_cap, maxAgeMin: A.max_alert_age_min, events: eventsFromLog(readJsonl(files(dir).alerts)),
  excludeUserIds: [process.env.TELEGRAM_CHAT_ID, process.env.OWNER_USER_ID].filter((x): x is string => !!x),
  format: (ev) => formatAlert(ev, { toman: null, nextNews: nextHighImpact(news, ev.asOf, cfg.veto_detail.news_impact_keywords), disclaimer: A.disclaimer }) });
const transport = process.env.ALERTS_MODE === 'telegram' && process.env.TELEGRAM_BOT_TOKEN ? new TelegramTransport(process.env.TELEGRAM_BOT_TOKEN) : new DryRunTransport();
const d = await drainQueue({ db, transport, clock: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), maxRunMs: Number(process.env.QUEUE_MAX_RUN_MS ?? 55_000) });
console.log(JSON.stringify({ fanout: f, drain: d, mode: transport.mode }));
db.close();
