// `npm run journal -- "/trade BTCUSDT long 92000 93100 0.01 1.85 91400 دلیل"` — the same command handler the bot will use, against data/journal.sqlite.
// `/nodes [BTC|PAXG]` reads the alert runner's 15m store (read-only).
import path from 'node:path';
import { loadConfig, ROOT } from '../src/node/config.js';
import { SqliteJournal } from '../src/node/journal-db.js';
import { handleCommand } from '../src/alert/commands.js';
import { storeNodesProvider } from '../src/node/nodes-snapshot.js';
const cfg: any = loadConfig(), dir = process.env.ALERTS_DIR ?? path.join(ROOT, 'data', 'alerts');
const j = new SqliteJournal(process.env.JOURNAL_DB ?? path.join(ROOT, 'data', 'journal.sqlite'));
console.log(await handleCommand(process.argv.slice(2).join(' ') || '/help', { userId: process.env.ALERTS_OWNER_ID ?? 'owner', now: Date.now(), journal: j,
  nodes: storeNodesProvider(dir, cfg), assets: cfg.alerts.assets, disclaimer: cfg.alerts.disclaimer }));
j.close();
