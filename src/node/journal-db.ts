/** SQLite (better-sqlite3) journal store — NODE-ONLY. Same SQL runs on D1. */
import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import type { JournalStore } from '../alert/journal-store.js';
import type { JournalTrade } from '../alert/journal.js';

const row2t = (r: any): JournalTrade => ({ id: r.id, userId: r.user_id, symbol: r.symbol, side: r.side, entry: r.entry, exit: r.exit, size: r.size, fees: r.fees,
  sl: r.sl, reason: r.reason, openedAt: r.opened_at, closedAt: r.closed_at });
export class SqliteJournal implements JournalStore {
  readonly db: Database.Database;
  constructor(file: string, private clock: () => number = Date.now) {
    const full = file === ':memory:' || path.isAbsolute(file) ? file : path.join(ROOT, file);
    if (full !== ':memory:') mkdirSync(path.dirname(full), { recursive: true });
    this.db = new Database(full);
    this.db.exec(readFileSync(path.join(ROOT, 'sql/journal.sql'), 'utf8'));
  }
  add(t: JournalTrade): number {
    const r = this.db.prepare(`INSERT INTO journal_trades(user_id,symbol,side,entry,exit,size,fees,sl,reason,opened_at,closed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(t.userId, t.symbol, t.side, t.entry, t.exit, t.size, t.fees, t.sl, t.reason, t.openedAt, t.closedAt, this.clock());
    return Number(r.lastInsertRowid);
  }
  list(u: string, limit = 10) { return this.db.prepare(`SELECT * FROM journal_trades WHERE user_id=? ORDER BY closed_at DESC, id DESC LIMIT ?`).all(u, limit).map(row2t); }
  all(u: string) { return this.db.prepare(`SELECT * FROM journal_trades WHERE user_id=? ORDER BY closed_at, id`).all(u).map(row2t); }
  remove(u: string, id: number) { return this.db.prepare(`DELETE FROM journal_trades WHERE user_id=? AND id=?`).run(u, id).changes > 0; }
  close() { this.db.close(); }
}
