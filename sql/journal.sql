-- Personal trade journal (DECISIONS.md A1). Cloudflare D1 / SQLite compatible. Times: UTC epoch ms. Money: quote currency (USDT).
CREATE TABLE IF NOT EXISTS journal_trades (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT    NOT NULL,              -- Telegram user id (string)
  symbol     TEXT    NOT NULL,              -- e.g. BTCUSDT
  side       TEXT    NOT NULL CHECK (side IN ('long','short')),
  entry      REAL    NOT NULL,
  exit       REAL    NOT NULL,
  size       REAL    NOT NULL CHECK (size > 0),   -- base units
  fees       REAL    NOT NULL DEFAULT 0,          -- total fees, both sides, quote currency
  sl         REAL,                                -- user's own initial stop (for R); NULL → R not computed
  reason     TEXT    NOT NULL DEFAULT '',
  opened_at  INTEGER NOT NULL,
  closed_at  INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journal_user_closed ON journal_trades(user_id, closed_at);
