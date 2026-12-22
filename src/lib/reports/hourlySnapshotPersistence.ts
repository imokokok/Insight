import {
  resolveHourlySnapshotsD1Database,
  upsertHourlySnapshotsToD1,
} from '@/lib/d1/hourlySnapshotsRepository';
import { oracleSourceMetadataSchema } from '@/lib/reports/types';
import { retryIdempotentSupabaseWrite } from '@/lib/supabase/idempotentWrite';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import {
  readTursoPriceProjectionMode,
  upsertTursoHourlySnapshots,
} from '@/lib/turso/ops/hourlyPriceProjectionRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import { createLogger } from '@/lib/utils/logger';

import { isHourlySnapshotsD1Storage } from './loadHourlySnapshots';

import type { HourlySnapshotInput } from './types';

const logger = createLogger('HourlySnapshotPersistence');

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
  if (isHourlySnapshotsD1Storage()) {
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

  // Egress retirement (2026-11): under TURSO_PRICE_PROJECTION_MODE=turso the
  // hourly evidence lands in the Turso ops data plane (JS port of the
  // upsert_hourly_price_snapshots RPC, same dedupe + failure→success rules).
  if (readTursoPriceProjectionMode() === 'turso') {
    const client = getTursoOpsClient();
    await ensureTursoOpsSchema(client);
    return upsertTursoHourlySnapshots(
      client,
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

  const supabase = createServiceRoleClient();
  const rows = inputs.map((input) => ({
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
  }));

  const written = await retryIdempotentSupabaseWrite(async () => {
    // A given feed/hour is sampled four times.  The database function only
    // writes the first result, unless it needs to replace a failure with a
    // later success.  That keeps the hourly evidence useful without turning
    // three ordinary repeat samples into table and index churn.
    const { data, error } = await supabase.rpc('upsert_hourly_price_snapshots', {
      p_rows: rows,
    });

    if (error) {
      logger.error('Failed to persist hourly snapshots', error);
      // Supabase PostgrestError is not a standard Error instance; normalize it
      // so the retry layer can identify its HTTP status and callers receive a
      // readable message instead of [object Object].
      throw new Error(
        typeof error.message === 'string' ? error.message : 'Failed to persist hourly snapshots'
      );
    }

    return typeof data === 'number' && Number.isFinite(data) ? data : 0;
  }, 'upsert hourly price snapshots');

  return written;
}
