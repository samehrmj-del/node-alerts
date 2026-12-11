// `npm run alerts:api` — LOCAL mini-app API (A13) on 127.0.0.1:${PORT:-8787}. Not deployed. Needs TELEGRAM_BOT_TOKEN in the environment
// (server-side only; never in the repo or chat). Every journal read requires verified Telegram initData (Authorization: tma <initData>).
import http from 'node:http';
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { AppDb } from '../src/node/app-db.js';
import { accessFromEnv } from '../src/alert/receive.js';
import { handleApi } from '../src/alert/api.js';
import { TokenBuckets } from '../src/alert/ratelimit.js';
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) { console.error('TELEGRAM_BOT_TOKEN is not set'); process.exit(1); }
// A21: multi-user — same app DB as the bot; owner = admin, invited (BETA_OPEN=1) = user, others 403 beta_closed.
const db = new AppDb(process.env.APP_DB ?? path.join(ROOT, 'data', 'app.sqlite')), journal = db.journal;
const app = Object.assign(db, { access: accessFromEnv(process.env) });
const rateLimit = new TokenBuckets(Number(process.env.API_REQ_PER_MIN ?? 60), 60_000);   // A28 per-user token bucket
const port = Number(process.env.PORT ?? 8787);
http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) { body += c; if (body.length > 16_384) break; }
  const r = await handleApi({ method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers as any, body },
    { botToken: token, journal, now: Date.now, maxAgeSec: Number(process.env.INITDATA_MAX_AGE_SEC ?? 3600), allowOrigin: process.env.ALERTS_APP_ORIGIN, app, rateLimit });
  res.writeHead(r.status, r.headers); res.end(r.body === null ? '' : JSON.stringify(r.body));
}).listen(port, '127.0.0.1', () => console.log(`alerts API on http://127.0.0.1:${port}`));
