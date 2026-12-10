-- Cloudflare D1 (SQLite) schema; identical locally (better-sqlite3). Plain SQL: also loads on Postgres if REAL→DOUBLE PRECISION, INTEGER ts→BIGINT.
-- All times are UTC epoch milliseconds (candle OPEN time). Prices: USD for *USDT/XAUUSD, TOMAN for *IRT.
CREATE TABLE IF NOT EXISTS candles (
  asset TEXT    NOT NULL,          -- e.g. BTCUSDT, XAUUSD, PAXGUSDT, BTCIRT, USDTIRT, XAUTIRT
  tf    TEXT    NOT NULL,          -- 15m | 1h | 4h
  ts    INTEGER  NOT NULL,          -- open time, UTC epoch ms
  o     REAL NOT NULL,
  h     REAL NOT NULL,
  l     REAL NOT NULL,
  c     REAL NOT NULL,
  v     REAL NOT NULL,
  PRIMARY KEY (asset, tf, ts)
);

-- Where each (asset, tf) series comes from and in which unit/how it was built.
CREATE TABLE IF NOT EXISTS series_meta (
  asset      TEXT NOT NULL,
  tf         TEXT NOT NULL,
  source     TEXT NOT NULL,        -- binance | nobitex | dukascopy | aggregate
  unit       TEXT NOT NULL,        -- USD | TOMAN
  built_from TEXT,                 -- for aggregated series: source tf
  note       TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (asset, tf)
);

-- Source gaps confirmed unfillable (source has no data), so they are not refetched forever.
CREATE TABLE IF NOT EXISTS gap_log (
  asset      TEXT   NOT NULL,
  tf         TEXT   NOT NULL,
  gap_start  INTEGER NOT NULL,      -- first missing candle open ts
  gap_end    INTEGER NOT NULL,      -- last missing candle open ts
  missing    INTEGER NOT NULL,
  kind       TEXT   NOT NULL,      -- expected_market_closed | source_missing
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (asset, tf, gap_start)
);

-- Resumable backfill bookkeeping (e.g. Dukascopy day files already fetched).
CREATE TABLE IF NOT EXISTS fetch_log (
  asset      TEXT   NOT NULL,
  unit_key   TEXT   NOT NULL,      -- e.g. '2025-03-14' for a day file
  status     TEXT   NOT NULL,      -- ok | empty
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (asset, unit_key)
);
