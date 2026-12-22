-- Forward-only hourly price snapshot evidence for D1. No historical copy from
-- Turso or Supabase: the D1 table starts empty and is populated by new writes.
CREATE TABLE IF NOT EXISTS hourly_price_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  symbol TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  price REAL NOT NULL,
  consensus_price REAL,
  deviation_pct REAL,
  latency_ms INTEGER,
  data_age_seconds INTEGER,
  confidence REAL,
  is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
  error_message TEXT,
  source_metadata TEXT,
  snapshot_hour TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CONSTRAINT hourly_price_snapshots_unique
    UNIQUE (provider, symbol, chain_id, snapshot_hour)
);

CREATE INDEX IF NOT EXISTS hourly_price_snapshots_symbol_hour_idx
  ON hourly_price_snapshots (symbol, snapshot_hour DESC);
CREATE INDEX IF NOT EXISTS hourly_price_snapshots_hour_idx
  ON hourly_price_snapshots (snapshot_hour DESC);
CREATE INDEX IF NOT EXISTS hourly_price_snapshots_hour_id_idx
  ON hourly_price_snapshots (snapshot_hour ASC, id ASC);
