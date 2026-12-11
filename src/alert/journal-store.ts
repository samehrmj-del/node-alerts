/** Journal storage interface (D1-compatible schema in sql/journal.sql) + in-memory implementation for tests. */
import type { JournalTrade } from './journal.js';
export interface JournalStore {
  add(t: JournalTrade): number | Promise<number>;
  list(userId: string, limit?: number): JournalTrade[] | Promise<JournalTrade[]>;   // newest first
  all(userId: string): JournalTrade[] | Promise<JournalTrade[]>;
  remove?(userId: string, id: number): boolean | Promise<boolean>;
  removeAll?(userId: string): number | Promise<number>;
}
export class MemoryJournal implements JournalStore {
  private rows: JournalTrade[] = []; private seq = 0;
  add(t: JournalTrade) { const id = ++this.seq; this.rows.push({ ...t, id }); return id; }
  all(u: string) { return this.rows.filter((r) => r.userId === u); }
  list(u: string, limit = 10) { return this.all(u).sort((a, b) => b.closedAt - a.closedAt || b.id! - a.id!).slice(0, limit); }
  removeAll(u: string) { const n = this.rows.length; this.rows = this.rows.filter((r) => r.userId !== u); return n - this.rows.length; }
  remove(u: string, id: number) { const n = this.rows.length; this.rows = this.rows.filter((r) => !(r.userId === u && r.id === id)); return this.rows.length < n; }
}
