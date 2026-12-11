// `npm run journal -- "/trade BTCUSDT long 92000 93100 0.01 1.85 91400 دلیل"` — the same command handler the bot will use, against data/journal.sqlite.
import path from 'node:path';
import { ROOT } from '../src/node/config.js';
import { SqliteJournal } from '../src/node/journal-db.js';
import { handleCommand } from '../src/alert/commands.js';
const j = new SqliteJournal(process.env.JOURNAL_DB ?? path.join(ROOT, 'data', 'journal.sqlite'));
console.log(await handleCommand(process.argv.slice(2).join(' ') || '/help', { userId: process.env.ALERTS_OWNER_ID ?? 'owner', now: Date.now(), journal: j }));
j.close();
