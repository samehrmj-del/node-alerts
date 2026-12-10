/** SQL shared by Node (better-sqlite3) and Cloudflare D1 — both are SQLite. */
export const UPSERT_CANDLE_SQL = `INSERT INTO candles(asset,tf,ts,o,h,l,c,v) VALUES (?,?,?,?,?,?,?,?)
  ON CONFLICT(asset,tf,ts) DO UPDATE SET o=excluded.o,h=excluded.h,l=excluded.l,c=excluded.c,v=excluded.v`;
export const LAST_TS_SQL = 'SELECT MAX(ts) AS m FROM candles WHERE asset=? AND tf=?';
export const RANGE_SQL = 'SELECT ts,o,h,l,c,v FROM candles WHERE asset=? AND tf=? AND ts>=? AND ts<=? ORDER BY ts';
