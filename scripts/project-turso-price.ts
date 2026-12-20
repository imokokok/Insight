/* eslint-disable no-console */
/**
 * Delivers Turso-captured price slots to the configured hourly projection store.
 *
 * This runs independently from collection so a transient Supabase issue cannot
 * delay or fail a durable Turso capture. The outbox payload is immutable and
 * its destination receipt makes every retry idempotent.
 */
import { readTursoPriceWriteMode } from '@/lib/turso/price/client';
import {
  assertTursoPriceProjectionHealthy,
  runTursoPriceProjection,
} from '@/lib/turso/price/projectionRunner';

function readPositiveInteger(name: string, fallback: number, maximum: number): number {
  const raw = process.env[name] ?? String(fallback);
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  if (readTursoPriceWriteMode() !== 'primary') {
    console.log('[project-turso-price] skipped: Turso primary mode is not enabled');
    return;
  }

  const limit = readPositiveInteger('TURSO_PRICE_PROJECTION_BATCH_SIZE', 16, 32);
  // Normal cadence stops after one partial batch. During recovery, a bounded
  // four-batch drain catches up without unbounded Supabase write pressure.
  const maximumBatches = readPositiveInteger('TURSO_PRICE_PROJECTION_MAX_BATCHES', 4, 8);
  const result = await runTursoPriceProjection(limit, maximumBatches);

  console.log(
    JSON.stringify({
      event: 'turso-price-projection',
      ...result,
    })
  );

  assertTursoPriceProjectionHealthy(result);
}

main().catch((error) => {
  console.error(
    '[project-turso-price] failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exitCode = 1;
});
