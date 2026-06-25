-- ============================================================
-- F&O Arbitrage Dashboard -- Multi-user, Multi-broker schema
-- ============================================================

-- One row per app user (this is YOUR app's login, separate from
-- their broker login).
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (user, broker) pair -- a user can connect multiple
-- brokers, and we keep a live token per broker per user.
-- access_token / refresh_token / extra are stored ENCRYPTED (see
-- middleware/crypto.js) -- never store broker secrets in plain text.
CREATE TABLE IF NOT EXISTS broker_connections (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  broker          TEXT NOT NULL CHECK (broker IN ('fyers', 'zerodha', 'angelone')),
  client_id       TEXT,              -- e.g. Fyers app_id / Zerodha api_key / Angel client code
  access_token    TEXT,              -- encrypted
  refresh_token   TEXT,              -- encrypted (if broker supports it)
  feed_token      TEXT,              -- encrypted (Angel One uses a separate feed_token)
  extra           JSONB,             -- any broker-specific extra fields, encrypted as a blob
  token_expires_at TIMESTAMPTZ,
  connected_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, broker)
);

-- Per-user settings (mirrors what used to be global STATE in the
-- single-user version).
CREATE TABLE IF NOT EXISTS user_settings (
  user_id              INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  risk_free_rate        NUMERIC NOT NULL DEFAULT 7.0,
  min_profit_threshold  NUMERIC NOT NULL DEFAULT 500,
  cost_pct              NUMERIC NOT NULL DEFAULT 0.15,
  refresh_interval_secs INTEGER NOT NULL DEFAULT 20,
  active_broker         TEXT,        -- which connected broker to use for quotes right now
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cache of the latest computed spreads per user, so /api/spreads can
-- respond instantly instead of recomputing on every request. Refreshed
-- by each user's own background refresh loop.
CREATE TABLE IF NOT EXISTS spread_cache (
  user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  spreads      JSONB NOT NULL DEFAULT '[]',
  last_refresh TIMESTAMPTZ,
  last_error   TEXT
);

CREATE INDEX IF NOT EXISTS idx_broker_connections_user ON broker_connections(user_id);
