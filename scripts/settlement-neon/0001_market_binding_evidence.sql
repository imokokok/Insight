-- Forward-only. Legacy rows deliberately retain NULL evidence.
ALTER TABLE settlement_market_watch
  ADD COLUMN IF NOT EXISTS rule_text TEXT,
  ADD COLUMN IF NOT EXISTS outcomes_json TEXT;
