-- Forward-only reputation storage. Empty until the reviewed writer is enabled.
CREATE TABLE reputation_d1_history (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  symbol TEXT NOT NULL,
  price REAL,
  consensus_price REAL,
  deviation_pct REAL,
  latency_ms REAL,
  confidence REAL,
  data_age_seconds REAL,
  is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
  error_message TEXT,
  failure_mode TEXT NOT NULL,
  signal_vector TEXT CHECK (signal_vector IS NULL OR json_valid(signal_vector)),
  consensus_context TEXT CHECK (consensus_context IS NULL OR json_valid(consensus_context)),
  snapshot_time TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  UNIQUE (snapshot_time, provider, symbol)
);
CREATE INDEX reputation_d1_history_provider_time
  ON reputation_d1_history (provider, snapshot_time DESC, id DESC);
CREATE INDEX reputation_d1_history_retention
  ON reputation_d1_history (snapshot_time, id);

CREATE TABLE reputation_d1_scores (
  provider TEXT PRIMARY KEY NOT NULL,
  overall_score REAL NOT NULL,
  accuracy_score REAL NOT NULL,
  uptime_percentage REAL NOT NULL,
  avg_latency_ms REAL NOT NULL,
  avg_deviation_pct REAL NOT NULL,
  reliability_score REAL NOT NULL,
  freshness_score REAL NOT NULL,
  total_queries INTEGER NOT NULL CHECK (total_queries >= 0),
  failed_queries INTEGER NOT NULL CHECK (failed_queries BETWEEN 0 AND total_queries),
  supported_symbols_count INTEGER NOT NULL CHECK (supported_symbols_count >= 0),
  supported_chains_count INTEGER NOT NULL CHECK (supported_chains_count >= 0),
  last_calculated_at TEXT NOT NULL
);

CREATE INDEX reputation_d1_scores_rank
  ON reputation_d1_scores (overall_score DESC, provider);
