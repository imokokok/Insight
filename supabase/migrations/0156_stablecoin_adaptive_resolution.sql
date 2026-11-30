-- Move the fiat stablecoins (DAI/USDC/USDT) to adaptive resolution at 5bps,
-- mirroring the Turso-side policy change. Stablecoins rarely move meaningfully,
-- so retaining every 15-minute sample is write amplification; adaptive keeps an
-- hourly baseline and records only meaningful price, deviation, freshness,
-- confidence, or state changes.

UPDATE public.price_snapshot_persistence_policies
SET resolution = 'adaptive',
    price_change_bps = 5,
    deviation_change_bps = 5,
    data_age_change_seconds = 300,
    confidence_change = 0.0500,
    updated_at = now()
WHERE policy_key IN ('DAI', 'USDC', 'USDT');
