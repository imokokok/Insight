import {
  resolveHourlySnapshotsD1Database,
  upsertHourlySnapshotsToD1,
} from '@/lib/d1/hourlySnapshotsRepository';
import { oracleSourceMetadataSchema } from '@/lib/reports/types';


import type { HourlySnapshotInput } from './types';

export type { HourlySnapshotInput } from './types';

/**
 * Persist hourly price snapshots to the configured storage backend.
 *
 * This is shared infrastructure: the snapshot collection pipeline writes
 * through it, and oracle health / anomaly analysis read the same rows back.
 * It deliberately has no daily-report dependency.
 */
export async function upsertHourlySnapshots(inputs: HourlySnapshotInput[]): Promise<number> {
  if (inputs.length === 0) return 0;

  // Forward-only D1 storage: hourly evidence lands in the timeseries D1
  // database, without touching Turso or Supabase.
  {
    const db = await resolveHourlySnapshotsD1Database();
    return upsertHourlySnapshotsToD1(
      db,
      inputs.map((input) => ({
        snapshot_hour: input.snapshotHour.toISOString(),
        provider: input.provider,
        symbol: input.symbol,
        chain_id: input.chainId ?? 0,
        price: input.price,
        consensus_price: input.consensusPrice ?? null,
        deviation_pct: input.deviationPct ?? null,
        latency_ms: input.latencyMs ?? null,
        data_age_seconds: input.dataAgeSeconds ?? null,
        confidence: input.confidence ?? null,
        is_success: input.isSuccess,
        error_message: input.errorMessage ?? null,
        source_metadata:
          input.sourceMetadata == null
            ? null
            : JSON.stringify(oracleSourceMetadataSchema.parse(input.sourceMetadata)),
      }))
    );
  }

  // Forward-only contract: without a D1 binding the write fails closed. The
  // legacy Turso/Supabase persistence branches were retired with the legacy
  // feed architecture (2026-12-23); no fallback store exists.
  throw new Error(
    'HOURLY_SNAPSHOTS_D1_UNAVAILABLE: hourly snapshot persistence requires the D1 timeseries binding'
  );
}
