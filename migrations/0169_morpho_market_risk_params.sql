-- Forward-only. Readers see only the publication selected by the active pointer.
CREATE TABLE protocol_risk_publications (
  publication_id TEXT PRIMARY KEY,
  observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
  expected_assets INTEGER NOT NULL CHECK (expected_assets > 0),
  expected_markets INTEGER NOT NULL CHECK (expected_markets >= 0)
);
CREATE TABLE protocol_risk_active (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  publication_id TEXT NOT NULL REFERENCES protocol_risk_publications(publication_id),
  observed_at_ms INTEGER NOT NULL
);
CREATE TABLE protocol_risk_assets (
  publication_id TEXT NOT NULL REFERENCES protocol_risk_publications(publication_id),
  protocol_id TEXT NOT NULL,
  asset_symbol TEXT NOT NULL,
  liquidation_threshold REAL NOT NULL,
  max_ltv REAL NOT NULL,
  collateral_factor REAL NOT NULL,
  exchange_rate REAL NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('on-chain', 'fallback', 'unsupported')),
  PRIMARY KEY (publication_id, protocol_id, asset_symbol)
);
CREATE TABLE morpho_market_risk_params (
  publication_id TEXT NOT NULL REFERENCES protocol_risk_publications(publication_id),
  chain_id INTEGER NOT NULL CHECK (chain_id > 0),
  morpho_address TEXT NOT NULL CHECK (length(morpho_address) = 42 AND substr(morpho_address, 1, 2) = '0x' AND substr(morpho_address, 3) NOT GLOB '*[^0-9a-f]*'),
  market_id TEXT NOT NULL CHECK (length(market_id) = 66 AND substr(market_id, 1, 2) = '0x' AND substr(market_id, 3) NOT GLOB '*[^0-9a-f]*'),
  collateral_token TEXT NOT NULL CHECK (length(collateral_token) = 42 AND substr(collateral_token, 1, 2) = '0x' AND substr(collateral_token, 3) NOT GLOB '*[^0-9a-f]*'),
  loan_token TEXT NOT NULL CHECK (length(loan_token) = 42 AND substr(loan_token, 1, 2) = '0x' AND substr(loan_token, 3) NOT GLOB '*[^0-9a-f]*'),
  oracle_address TEXT NOT NULL CHECK (length(oracle_address) = 42 AND substr(oracle_address, 1, 2) = '0x' AND substr(oracle_address, 3) NOT GLOB '*[^0-9a-f]*'),
  irm_address TEXT NOT NULL CHECK (length(irm_address) = 42 AND substr(irm_address, 1, 2) = '0x' AND substr(irm_address, 3) NOT GLOB '*[^0-9a-f]*'),
  lltv_wad TEXT NOT NULL CHECK (length(lltv_wad) BETWEEN 1 AND 78 AND lltv_wad NOT GLOB '*[^0-9]*'),
  collateral_symbol TEXT NOT NULL CHECK (length(collateral_symbol) BETWEEN 1 AND 64),
  PRIMARY KEY (publication_id, chain_id, morpho_address, market_id)
);
CREATE INDEX morpho_market_risk_collateral_idx
  ON morpho_market_risk_params (publication_id, chain_id, morpho_address, collateral_token);
