// `npm run alerts:fanout` — multi-user delivery tick (DECISIONS.md A22, A26–A29). NOT part of the scheduled sandbox tick (the runner
// is unchanged). Reads the runner's logged events/state (the node computation already ran once per symbol per candle), applies the
// stale-data guard and the owner kill switch, queues per subscriber in the app DB (APP_DB, default data/app.sqlite), drains the user
// queue, and handles the owner monitoring lane. Transport: Telegram only with ALERTS_MODE=telegram + TELEGRAM_BOT_TOKEN; otherwise
// dry-run (user sends recorded in send_log, owner monitoring written to data/alerts/monitor-dryrun.jsonl).
// The owner's chat (TELEGRAM_CHAT_ID, private one-week test) already gets the runner's own messages → excluded from user fan-out.
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { loadConfig, ROOT } from '../src/node/config.js';
import { AppDb } from '../src/node/app-db.js';
import { DryRunTransport, TelegramTransport } from '../src/node/send-queue.js';
import { deliveryTick, monitorLogPath } from '../src/node/delivery-tick.js';
import { staleMaxBarsFromEnv } from '../src/node/guards.js';
import { formatAlert, nextHighImpact } from '../src/alert/format.js';
import { newsFromJson } from '../src/core/news.js';
import { accessFromEnv } from '../src/alert/receive.js';

const cfg: any = loadConfig(), A = cfg.alerts;
const access = accessFromEnv(process.env);
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const db = new AppDb(process.env.APP_DB ?? path.join(ROOT, 'data', 'app.sqlite'));
const news = newsFromJson(JSON.parse(readFileSync(path.join(ROOT, 'data/news/usd-high-impact.json'), 'utf8')));
const live = process.env.ALERTS_MODE === 'telegram' && !!process.env.TELEGRAM_BOT_TOKEN;
const transport = live ? new TelegramTransport(process.env.TELEGRAM_BOT_TOKEN!) : new DryRunTransport();
const s = await deliveryTick({ db, dir, cfg, now: Date.now(), clock: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), transport, ownerChatId: access.ownerChatId,
  excludeUserIds: [process.env.TELEGRAM_CHAT_ID, access.ownerUserId].filter((x): x is string => !!x), staleMaxBars: staleMaxBarsFromEnv(process.env),
  latencyThresholdMs: Number(process.env.MON_LATENCY_SEC ?? 120) * 1000, monitor: { dryRunLog: live ? null : monitorLogPath(dir) }, maxRunMs: Number(process.env.QUEUE_MAX_RUN_MS ?? 55_000),
  format: (ev) => formatAlert(ev, { toman: null, nextNews: nextHighImpact(news, ev.asOf, cfg.veto_detail.news_impact_keywords), disclaimer: A.disclaimer }) });
console.log(JSON.stringify({ ...s, mode: transport.mode }));
db.close();
