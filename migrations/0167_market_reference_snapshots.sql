-- Candidate number only. Reconcile the linked D1 migration ledger and reserve
-- the next global number before integration. Forward-only; no historical copy.
CREATE TABLE market_reference_snapshots (
  snapshot_ts TEXT NOT NULL,
  symbol TEXT NOT NULL,
  quote TEXT NOT NULL,
  exchange TEXT NOT NULL,
  ref_price REAL,
  volume REAL,
  bid REAL,
  ask REAL,
  bid_ask_spread_pct REAL,
  data_age_seconds REAL,
  source_observed_at TEXT,
  rights_scope TEXT NOT NULL,
  rights_reference TEXT,
  delivery_policy TEXT NOT NULL,
  is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
  error_message TEXT,
  collector_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (snapshot_ts, symbol, quote, exchange)
);
CREATE INDEX market_reference_latest_idx
  ON market_reference_snapshots(symbol, snapshot_ts DESC)
  WHERE is_success = 1 AND rights_scope = 'vendor-licensed';
