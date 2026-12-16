/* eslint-disable no-console */
/**
 * Settlement-evidence collector entry for the dedicated Neon-only schedule
 * in settlement-evidence-neon.yml, every 30 minutes.
 *
 * Watches public Polymarket crypto price contracts, collects independent
 * Kraken 1-minute candles for windows that just settled, and builds + signs
 * evidence packs for resolved markets. Delivery policy is enforced in the
 * library: raw Kraken candles stay internal; only derived analytics are
 * persisted into the delivered pack.
 *
 * Settlement reads and writes go to Neon only. Oracle-consensus observations
 * stay explicitly unavailable until a forward-only Neon source is wired; this
 * collector never reads Turso or backfills old rows.
 *
 * Run locally:
 *   npx tsx --env-file=.env.local scripts/collect-settlement-evidence.ts
 *
 * Requires: NEON_SETTLEMENT_DATABASE_URL + NEON_SETTLEMENT_READ_ENABLED=true.
 * Optional: ATTESTATION_SIGNER_PRIVATE_KEY (packs stay unsigned without it),
 *           POLYMARKET_GAMMA_BASE_URL (defaults to the public API).
 */
import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { collectSettlementEvidence } from '@/lib/settlementEvidence/collector';
import type { SettlementWriteMetric } from '@/lib/settlementEvidence/repository';

async function main(): Promise<void> {
  const startedAt = Date.now();
  console.log('[collect-settlement-evidence] starting…');

  const attester = await getAttesterAccount();
  if (!attester) {
    console.log(
      '[collect-settlement-evidence] no attester key configured — evidence packs will be persisted WITHOUT a signature'
    );
  }

  const writeMetrics: SettlementWriteMetric[] = [];
  let result: Awaited<ReturnType<typeof collectSettlementEvidence>>;
  try {
    result = await collectSettlementEvidence({
      gammaBaseUrl: process.env.POLYMARKET_GAMMA_BASE_URL?.trim() || undefined,
      attester,
      onWriteMetrics: (metric) => writeMetrics.push(metric),
    });
  } finally {
    const writeMetricGroups = new Map<
      string,
      {
        writer: SettlementWriteMetric['writer'];
        backend: SettlementWriteMetric['backend'];
        fallback: boolean;
        fallbackReason: SettlementWriteMetric['fallbackReason'];
        batches: number;
        requestedRows: number;
        elapsedMs: number;
        failedBatches: number;
      }
    >();
    for (const metric of writeMetrics) {
      const key = [
        metric.writer,
        metric.backend,
        metric.fallback ? 'fallback' : 'primary',
        metric.fallbackReason ?? 'none',
      ].join(':');
      const current = writeMetricGroups.get(key) ?? {
        writer: metric.writer,
        backend: metric.backend,
        fallback: metric.fallback,
        fallbackReason: metric.fallbackReason,
        batches: 0,
        requestedRows: 0,
        elapsedMs: 0,
        failedBatches: 0,
      };
      current.batches += 1;
      current.requestedRows += metric.requestedRows;
      current.elapsedMs += metric.elapsedMs;
      if (!metric.success) current.failedBatches += 1;
      writeMetricGroups.set(key, current);
    }
    console.log(
      '[collect-settlement-evidence] writerMetrics=' +
        JSON.stringify([...writeMetricGroups.values()])
    );
  }

  console.log(
    `[collect-settlement-evidence] watchUpserted=${result.watchUpserted} ` +
      `candleMarkets=${result.candleMarkets} candlesUpserted=${result.candlesUpserted} ` +
      `packsBuilt=${result.packsBuilt} packsSigned=${result.packsSigned} ` +
      `grades=${JSON.stringify(result.grades)}`
  );
  console.log(
    `[collect-settlement-evidence] done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
  );
}

const HARD_DEADLINE_MS = Number(process.env.SETTLEMENT_EVIDENCE_DEADLINE_MS) || 5 * 60 * 1000;
const deadlineTimer = setTimeout(() => {
  console.error(
    `[collect-settlement-evidence] hard deadline (${HARD_DEADLINE_MS}ms) exceeded — forcing exit`
  );
  process.exit(1);
}, HARD_DEADLINE_MS);
deadlineTimer.unref?.();

main()
  .then(() => {
    clearTimeout(deadlineTimer);
    const graceTimer = setTimeout(() => process.exit(0), 2000);
    graceTimer.unref?.();
  })
  .catch((error) => {
    clearTimeout(deadlineTimer);
    console.error('[collect-settlement-evidence] unhandled error:', error);
    process.exit(1);
  });
