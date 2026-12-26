-- Cross-isolate persistence for critical fail-closed feed read rejections.
-- Only identity_mismatch and block_mismatch are persisted; global 10-minute dedupe
-- is enforced inside a single conditional INSERT so failed checks never write rows.
-- One covering index bounds write amplification (1 table row + 1 index row per insert)
-- and serves both the dedupe lookup and bounded retention deletes.
CREATE TABLE feed_read_critical_events (
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  reason TEXT NOT NULL CHECK (reason IN ('identity_mismatch', 'block_mismatch')),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  feed_symbol TEXT CHECK (feed_symbol IS NULL OR length(feed_symbol) <= 64),
  feed_address TEXT CHECK (feed_address IS NULL OR length(feed_address) <= 80)
);

CREATE INDEX feed_read_critical_events_window
  ON feed_read_critical_events (provider, reason, created_at_ms);
