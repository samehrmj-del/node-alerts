import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import type { Candle, Tf } from '../core/types.js';
import { UPSERT_CANDLE_SQL, RANGE_SQL, LAST_TS_SQL } from '../core/sql.js';
import type { CandleStore } from '../core/store.js';
export type DB = Database.Database;
export function openDb(dbPath: string): DB {
  const full = path.isAbsolute(dbPath) ? dbPath : path.join(ROOT, dbPath);
  if (full !== ':memory:') mkdirSync(path.dirname(full), { recursive: true });
  const db = new Database(full);
  db.pragma('journal_mode = WAL');
  db.exec(readFileSync(path.join(ROOT, 'sql/schema.sql'), 'utf8'));
  return db;
}
export function upsertCandles(db: DB, asset: string, tf: Tf, rows: Candle[]): number {
  const st = db.prepare(UPSERT_CANDLE_SQL);
  const tx = db.transaction((rs: Candle[]) => { for (const r of rs) st.run(asset, tf, r.ts, r.o, r.h, r.l, r.c, r.v); });
  tx(rows); return rows.length;
}
export function getCandles(db: DB, asset: string, tf: Tf, from = 0, to = Number.MAX_SAFE_INTEGER): Candle[] {
  return db.prepare(RANGE_SQL).all(asset, tf, from, to) as Candle[];
}
export function setMeta(db: DB, m: { asset: string; tf: Tf; source: string; unit: string; built_from?: string; note?: string }): void {
  db.prepare(`INSERT INTO series_meta(asset,tf,source,unit,built_from,note,updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(asset,tf) DO UPDATE SET source=excluded.source,unit=excluded.unit,built_from=excluded.built_from,note=excluded.note,updated_at=excluded.updated_at`)
    .run(m.asset, m.tf, m.source, m.unit, m.built_from ?? null, m.note ?? null, Date.now());
}
/** better-sqlite3 adapter for the runtime-agnostic collector. */
export function sqliteStore(db: DB): CandleStore {
  return {
    async lastTs(asset, tf) { return (db.prepare(LAST_TS_SQL).get(asset, tf) as any)?.m ?? null; },
    async range(asset, tf, from, to) { return getCandles(db, asset, tf, from, to); },
    async upsert(asset, tf, rows) { upsertCandles(db, asset, tf, rows); },
  };
}
