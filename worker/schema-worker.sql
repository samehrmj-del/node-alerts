-- Worker-only tables (DECISIONS.md A33/A34). NO user data: runner runs and the market events they computed.
CREATE TABLE IF NOT EXISTS gha_runs (
  run_id          INTEGER PRIMARY KEY,        -- runner run id (start time, ms) — idempotent ingest
  gh_run_id       TEXT,
  gh_run_attempt  INTEGER,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER NOT NULL,
  duration_ms     INTEGER NOT NULL,           -- runner tick
  job_elapsed_ms  INTEGER,                    -- first workflow step → POST
  billed_minutes  INTEGER NOT NULL,           -- ceil(max(duration, job elapsed) / 60 s)
  status          TEXT NOT NULL,              -- ok | skipped_locked | failed
  events          INTEGER NOT NULL,
  errors          INTEGER NOT NULL,
  warnings        INTEGER NOT NULL DEFAULT 0,
  nobitex         TEXT,
  last_ts         TEXT NOT NULL,              -- JSON {asset: last processed 15m candle open}
  new_bars        TEXT,                       -- JSON {asset: n}
  ingested_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gha_runs_finished ON gha_runs(finished_at);
CREATE TABLE IF NOT EXISTS market_events (
  alert_key   TEXT PRIMARY KEY,               -- event key — idempotent ingest
  run_id      INTEGER NOT NULL,
  as_of       INTEGER NOT NULL,               -- candle close (UTC ms)
  status      TEXT NOT NULL,
  message     TEXT,                           -- formatted message incl. Toman line (null ⇒ Worker formats without it)
  event       TEXT NOT NULL,                  -- JSON AlertEvent
  ingested_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_market_events_asof ON market_events(as_of);
