// `npm run alerts:api` — LOCAL mini-app API (A13) on 127.0.0.1:${PORT:-8787}. Not deployed. Needs TELEGRAM_BOT_TOKEN in the environment
// (server-side only; never in the repo or chat). Every journal read requires verified Telegram initData (Authorization: tma <initData>).
import http from 'node:http';
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { SqliteJournal } from '../src/node/journal-db.js';
import { handleApi } from '../src/alert/api.js';
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) { console.error('TELEGRAM_BOT_TOKEN is not set'); process.exit(1); }
const journal = new SqliteJournal(process.env.JOURNAL_DB ?? path.join(ROOT, 'data', 'journal.sqlite'));
const port = Number(process.env.PORT ?? 8787);
http.createServer(async (req, res) => {
  const r = await handleApi({ method: req.method ?? 'GET', path: req.url ?? '/', headers: req.headers as any },
    { botToken: token, journal, now: Date.now, maxAgeSec: Number(process.env.INITDATA_MAX_AGE_SEC ?? 3600), allowOrigin: process.env.ALERTS_APP_ORIGIN });
  res.writeHead(r.status, r.headers); res.end(r.body === null ? '' : JSON.stringify(r.body));
}).listen(port, '127.0.0.1', () => console.log(`alerts API on http://127.0.0.1:${port}`));
