/** In-memory SQLite fake of the Cloudflare D1 API (prepare/bind/first/all/run, batch = one transaction, exec) for Worker tests (A33). */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
import type { D1Database, D1PreparedStatement, D1Result } from '../../worker/src/d1.js';

class Stmt implements D1PreparedStatement {
  constructor(private db: Database.Database, private sql: string, private args: unknown[] = []) {
    for (const a of args) if (a === undefined || typeof a === 'boolean') throw new Error(`D1_TYPE_ERROR: unsupported bind value ${String(a)} in: ${sql.slice(0, 60)}`);
  }
  bind(...values: unknown[]) { return new Stmt(this.db, this.sql, values); }
  private st() { return this.db.prepare(this.sql); }
  async first<T = any>(column?: string): Promise<T | null> { const r: any = this.st().get(...this.args as any[]); if (r === undefined) return null; return (column ? r[column] : r) as T; }
  async all<T = any>(): Promise<D1Result<T>> { return { results: this.st().all(...this.args as any[]) as T[], success: true, meta: {} }; }
  async run<T = any>(): Promise<D1Result<T>> { return this.exec() as D1Result<T>; }
  exec(): D1Result { const s = this.st(); if (s.reader) return { results: s.all(...this.args as any[]), success: true, meta: {} };
    const r = s.run(...this.args as any[]); return { results: [], success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; }
}
export class FakeD1 implements D1Database {
  readonly raw: Database.Database; calls = 0;
  constructor(schemaFile = path.join(HERE, '..', '..', 'worker', 'schema.sql')) { this.raw = new Database(':memory:'); this.raw.exec(readFileSync(schemaFile, 'utf8')); }
  prepare(sql: string) { this.calls++; return new Stmt(this.raw, sql); }
  async batch<T = any>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> { return this.raw.transaction(() => stmts.map((s) => (s as Stmt).exec()))() as D1Result<T>[]; }
  async exec(sql: string) { this.raw.exec(sql); return { count: 1 }; }
}
