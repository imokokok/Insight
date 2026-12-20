-- Forward-only observations and cadence. Existing price records remain unchanged.
ALTER TABLE price_records ADD COLUMN feed_key TEXT;
ALTER TABLE price_records ADD COLUMN observed_at_ms INTEGER CHECK (observed_at_ms >= 0);
ALTER TABLE price_records ADD COLUMN data_age_seconds INTEGER CHECK (data_age_seconds >= 0);
ALTER TABLE price_records ADD COLUMN registry_version TEXT;

CREATE UNIQUE INDEX price_records_feed_observation_idx
  ON price_records(feed_key, observed_at_ms);
CREATE INDEX price_records_feed_age_idx
  ON price_records(feed_key, observed_at_ms DESC, data_age_seconds)
  WHERE feed_key IS NOT NULL AND data_age_seconds IS NOT NULL;

CREATE TABLE feed_cadence_baselines (
  provider_id TEXT NOT NULL,
  network_id TEXT NOT NULL,
  natural_key TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  p90_seconds INTEGER CHECK (p90_seconds >= 0),
  sample_count INTEGER NOT NULL CHECK (sample_count BETWEEN 0 AND 10000),
  window_start_ms INTEGER NOT NULL CHECK (window_start_ms >= 0),
  calculated_at_ms INTEGER NOT NULL CHECK (calculated_at_ms >= window_start_ms),
  PRIMARY KEY (provider_id, network_id, natural_key)
);
