import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  HOURLY_SNAPSHOTS_MAX_BATCH,
  upsertHourlySnapshotsToD1,
  type HourlySnapshotUpsertRow,
} from '@/lib/d1/hourlySnapshotsRepository';
import type { Database } from '@/lib/d1/insightTimeseriesD1';
import { PYTH_HYPEREVM_CHAIN_ID } from '@/lib/oracles/constants/pythHyperEvm';
import { PYTH_SOLANA_CHAIN_ID } from '@/lib/oracles/constants/pythSolana';

type Observation = Omit<FeedPriceObservation, 'registryVersion'>;

/**
 * Map a verified Pyth feed observation into the forward-only hourly snapshot
 * table. The exact feed alias is preserved as the symbol so a reference-rate
 * feed can never be merged into an asset's USD price.
 */
export function toHourlySnapshotUpsertRow(
  observation: Observation
): HourlySnapshotUpsertRow | null {
  const price = Number(observation.priceE8) / 1e8;
  if (!Number.isFinite(price) || price <= 0) return null;

  let chainId: number;
  if (observation.networkId === 'solana:mainnet-beta') {
    chainId = PYTH_SOLANA_CHAIN_ID;
  } else if (observation.networkId === `hyperevm:${PYTH_HYPEREVM_CHAIN_ID}`) {
    chainId = PYTH_HYPEREVM_CHAIN_ID;
  } else {
    return null;
  }

  const hourStartMs = Math.floor(observation.observedAtMs / 3_600_000) * 3_600_000;
  return {
    snapshot_hour: new Date(hourStartMs).toISOString(),
    provider: observation.providerId,
    symbol: observation.symbol,
    chain_id: chainId,
    price,
    consensus_price: null,
    deviation_pct: null,
    latency_ms: null,
    data_age_seconds: Math.max(
      0,
      Math.floor((observation.observedAtMs - observation.sourceTimestampMs) / 1000)
    ),
    confidence: observation.confidenceE4 == null ? null : Number(observation.confidenceE4) / 1e4,
    is_success: true,
    error_message: null,
    source_metadata: null,
  };
}

/** Write one bounded batch of verified Pyth observations to D1 hourly snapshots. */
export async function writeHourlySnapshotsFromObservations(
  db: Database,
  observations: readonly Observation[]
): Promise<number> {
  const rows = observations
    .map(toHourlySnapshotUpsertRow)
    .filter((row): row is HourlySnapshotUpsertRow => row !== null);
  let written = 0;
  for (let offset = 0; offset < rows.length; offset += HOURLY_SNAPSHOTS_MAX_BATCH) {
    written += await upsertHourlySnapshotsToD1(
      db,
      rows.slice(offset, offset + HOURLY_SNAPSHOTS_MAX_BATCH)
    );
  }
  return written;
}
