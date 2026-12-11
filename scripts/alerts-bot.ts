// `npm run alerts:bot` — Telegram receive loop (long polling) for the multi-user bot (DECISIONS.md A21–A24). NOT deployed.
// Env (server only, never in the repo): TELEGRAM_BOT_TOKEN, OWNER_CHAT_ID (required; owner = admin), OWNER_USER_ID (optional),
// BETA_OPEN (default 0 = owner only, private one-week test; 1 = invited users), APP_DB (default data/app.sqlite).
// Replies go through the persistent send queue; run `npm run alerts:fanout` (or a queue worker) to deliver them.
import path from 'node:path';
import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { ROOT } from '../src/node/config.js';
import { AppDb } from '../src/node/app-db.js';
import { startLongPolling, accessFromEnv } from '../src/alert/receive.js';
import { handleBotUpdate } from '../src/node/bot.js';
import { files } from '../src/node/alerts-runner.js';
import { TokenBuckets } from '../src/alert/ratelimit.js';

const access = accessFromEnv(process.env);                    // throws before anything else when OWNER_CHAT_ID is missing
const db = new AppDb(process.env.APP_DB ?? path.join(ROOT, 'data', 'app.sqlite'));
const dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts'), logDir = path.join(dir, 'bot'); mkdirSync(logDir, { recursive: true });
const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
const cmdLimiter = new TokenBuckets(Number(process.env.BOT_CMD_PER_MIN ?? 20), 60_000);   // A28
const nodes = (asset: string) => { const f = files(dir).state; if (!existsSync(f)) return null; const s = JSON.parse(readFileSync(f, 'utf8')).assets?.[asset]?.lastNodes;
  return s ? { asset, barTs: s.barTs, asOf: s.asOf, close: s.close, atr: s.atr, profile: s.profile, nodes: s.nodes } : null; };
await startLongPolling({ env: process.env, fetch: fetch as any, store: db,
  logIgnored: (r) => appendFileSync(path.join(logDir, 'ignored.jsonl'), JSON.stringify(r) + '\n'),   // time, update_id, reason only
  handle: (role, uid, u) => handleBotUpdate(role, uid, u, { db, now: Date.now, ownerUserId: access.ownerUserId, nodes, betaCap: access.betaCap, cmdLimiter,
    sendDirect: async (chat, text) => { await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text }) }); } }) });
