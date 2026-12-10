import type { Candle, Tf } from './types.js';
/** Minimal async storage port. Node: better-sqlite3 adapter; Worker: D1 adapter (same SQL, see sql.ts). */
export interface CandleStore {
  lastTs(asset: string, tf: Tf): Promise<number | null>;
  range(asset: string, tf: Tf, from: number, to: number): Promise<Candle[]>;
  upsert(asset: string, tf: Tf, rows: Candle[]): Promise<void>;
}
/** D1 adapter — compiles without Workers types; `db` is a D1Database binding. */
export function d1Store(db: any): CandleStore {
  return {
    async lastTs(asset, tf) { const r = await db.prepare(LAST).bind(asset, tf).first(); return r?.m ?? null; },
    async range(asset, tf, from, to) { return (await db.prepare(RANGE).bind(asset, tf, from, to).all()).results as Candle[]; },
    async upsert(asset, tf, rows) {
      if (!rows.length) return;
      const st = db.prepare(UPSERT);
      await db.batch(rows.map((r) => st.bind(asset, tf, r.ts, r.o, r.h, r.l, r.c, r.v)));
    },
  };
}
import { UPSERT_CANDLE_SQL as UPSERT, LAST_TS_SQL as LAST, RANGE_SQL as RANGE } from './sql.js';
