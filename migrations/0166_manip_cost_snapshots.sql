-- Forward-only storage for newly collected pool-cost evidence. No historical backfill.
CREATE TABLE manip_cost_pool_snapshots (
  snapshot_ts TEXT NOT NULL,
  pool_key TEXT NOT NULL,
  chain TEXT NOT NULL,
  pool_addr TEXT NOT NULL,
  dex TEXT NOT NULL,
  fee_tier TEXT,
  block_number INTEGER,
  mid_price REAL,
  tvl_usd REAL,
  eth_usd_mid REAL,
  pool_state_json TEXT CHECK (pool_state_json IS NULL OR json_valid(pool_state_json)),
  cost_curve_json TEXT CHECK (cost_curve_json IS NULL OR json_valid(cost_curve_json)),
  is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
  error_message TEXT,
  collector_version TEXT NOT NULL,
  PRIMARY KEY (snapshot_ts, pool_key)
);
CREATE INDEX manip_cost_pool_latest_idx
  ON manip_cost_pool_snapshots(pool_key, snapshot_ts DESC)
  WHERE is_success = 1;
