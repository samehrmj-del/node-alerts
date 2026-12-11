-- Multi-user bot state (DECISIONS.md A21–A25). SQLite. Times: UTC epoch ms. user_id = Telegram user id (string).
-- Every table that holds a user id is listed in USER_TABLES (src/node/app-db.ts) so /delete can remove all of it (A23).
CREATE TABLE IF NOT EXISTS subscribers (
  user_id        TEXT PRIMARY KEY,
  status         TEXT NOT NULL CHECK (status IN ('pending','active','stopped','blocked')),
  settings       TEXT NOT NULL,              -- JSON UserSettings (on/off switches only; thresholds are locked, A22)
  accepted_at    INTEGER,                    -- explicit «accept» press (A24)
  policy_version TEXT,                       -- privacy/terms version accepted
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
-- Closed-beta access (A21): allowlisted user ids and single-use invite codes.
CREATE TABLE IF NOT EXISTS allowlist (
  user_id    TEXT PRIMARY KEY,
  added_at   INTEGER NOT NULL,
  source     TEXT NOT NULL                   -- 'admin' | 'code'
);
CREATE TABLE IF NOT EXISTS invite_codes (
  code       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  used_by    TEXT,                           -- user id that redeemed it (deleted with that user's data)
  used_at    INTEGER,
  revoked_at INTEGER
);
-- Persistent Telegram send queue (A22). Idempotent per (alert_key, user_id).
CREATE TABLE IF NOT EXISTS send_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_key   TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'alert', -- 'alert' | 'reply'
  priority    INTEGER NOT NULL DEFAULT 1,    -- 0 = reply to the user, 1 = alert
  text        TEXT NOT NULL,
  buttons     TEXT,                          -- JSON inline keyboard (replies only)
  event_at    INTEGER NOT NULL,              -- when the information became true (alert: candle close); age limit uses it
  created_at  INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','dropped_stale','failed','blocked')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL,              -- not before (backoff / retry_after)
  sent_at     INTEGER,
  last_error  TEXT,                          -- HTTP status + Telegram error code only, never the text
  UNIQUE (alert_key, user_id)
);
CREATE INDEX IF NOT EXISTS idx_queue_due ON send_queue(status, next_at, priority, id);
CREATE INDEX IF NOT EXISTS idx_queue_user ON send_queue(user_id, sent_at);
-- One row per send attempt outcome (metrics, A22). No message text.
CREATE TABLE IF NOT EXISTS send_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id   INTEGER NOT NULL,
  user_id    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  at         INTEGER NOT NULL,
  outcome    TEXT NOT NULL,                  -- sent | retry_429 | retry_error | failed | blocked | dropped_stale
  http       INTEGER,
  latency_ms INTEGER                         -- event_at → sent
);
CREATE INDEX IF NOT EXISTS idx_send_log_at ON send_log(at);
-- Short-lived confirmations (/delete) — A23.
CREATE TABLE IF NOT EXISTS pending_actions (
  user_id    TEXT NOT NULL,
  action     TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, action)
);
-- Which logged alert events were already fanned out (cursor; no user data).
CREATE TABLE IF NOT EXISTS fanout_done (
  alert_key TEXT PRIMARY KEY,
  at        INTEGER NOT NULL,
  recipients INTEGER NOT NULL
);
-- Global switches (A26–A29): owner kill switch, stale-data outage state, monitoring cooldowns. No user ids.
CREATE TABLE IF NOT EXISTS flags (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Owner monitoring lane (A29): separate from user fan-out; only ever sent to the owner chat. No user ids.
CREATE TABLE IF NOT EXISTS monitor_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class      TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  next_at    INTEGER NOT NULL,
  sent_at    INTEGER
);
CREATE TABLE IF NOT EXISTS monitor_state (
  class        TEXT PRIMARY KEY,
  last_emit_at INTEGER NOT NULL,
  suppressed   INTEGER NOT NULL DEFAULT 0,
  last_detail  TEXT
);
