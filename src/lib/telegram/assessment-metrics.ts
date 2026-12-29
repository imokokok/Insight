import { TelegramAssessmentEvidenceContractSchema } from './evidence-contract';

import type { MarketScenario } from './market-config';

/**
 * Per-market runtime and cost metrics (resource section of the data plan).
 *
 * Records request count, RPC calls, read/write bytes, elapsed time, retries,
 * failure reasons and reference-price reuse without adding any new scanning,
 * fanout, or database writes. Bounded so a hostile or degraded upstream cannot
 * inflate the signed assessment.
 */
export const ASSESSMENT_METRICS_SCHEMA = 'insight.telegram-assessment-metrics.v1';
const MAX_RECORDS = 64;
const MAX_FAILURE_REASONS = 8;
const MAX_REASON_LENGTH = 160;
const MAX_BYTES_PER_REQUEST = 65_536;

export type MetricRequestKind =
  | 'rpc'
  | 'http_api'
  | 'signed_attestation'
  | 'cache_reuse'
  | 'internal';

export type MetricRecord = {
  kind: MetricRequestKind;
  readBytes: number;
  writeBytes: number;
  retries: number;
  ok: boolean;
  reason: string | null;
  reusedReferencePrice: boolean;
};

export type AssessmentMetricsSnapshot = {
  schema: typeof ASSESSMENT_METRICS_SCHEMA;
  version: 1;
  scenario: MarketScenario;
  marketConfigId: string | null;
  requestCount: number;
  rpcCallCount: number;
  readBytes: number;
  writeBytes: number;
  durationMs: number;
  retryCount: number;
  failureReasons: string[];
  reusedReferencePrices: number;
  bounded: boolean;
};

function boundedBytes(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.round(value), MAX_BYTES_PER_REQUEST);
}

function boundedCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.round(value), 32);
}

function safeReason(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_REASON_LENGTH);
  return cleaned || null;
}

export class AssessmentMetricsRecorder {
  private readonly records: MetricRecord[] = [];
  private readonly startedAtMs: number;
  private truncated = false;

  constructor(
    private readonly args: {
      scenario: MarketScenario;
      marketConfigId: string | null;
      startedAtMs?: number;
    }
  ) {
    this.startedAtMs = args.startedAtMs ?? Date.now();
  }

  recordRequest(record: MetricRecord): void {
    if (this.records.length >= MAX_RECORDS) {
      this.truncated = true;
      return;
    }
    this.records.push({
      kind: record.kind,
      readBytes: boundedBytes(record.readBytes),
      writeBytes: boundedBytes(record.writeBytes),
      retries: boundedCount(record.retries),
      ok: record.ok,
      reason: safeReason(record.reason),
      reusedReferencePrice: record.reusedReferencePrice === true,
    });
  }

  /** Observe the already-produced evidence contract; no additional upstream reads. */
  observeEvidenceContract(evidenceContract: unknown): void {
    const parsed = TelegramAssessmentEvidenceContractSchema.safeParse(evidenceContract);
    if (!parsed.success) return;
    for (const row of parsed.data.observations) {
      // V2 contracts carry no source descriptor or raw payload, so they cannot
      // contribute byte or transport accounting.
      if (!('rawEvidence' in row) || !('source' in row)) continue;
      const payload = row.rawEvidence.payload;
      const bytes = payload === null ? 128 : new TextEncoder().encode(payload).byteLength;
      this.recordRequest({
        kind:
          row.source.sourceType === 'evm_rpc' || row.source.sourceType === 'solana_rpc'
            ? 'rpc'
            : row.source.sourceType === 'signed_attestation'
              ? 'signed_attestation'
              : 'http_api',
        readBytes: bytes,
        writeBytes: 0,
        retries: 0,
        ok: row.status !== 'UNAVAILABLE' && row.status !== 'STALE',
        reason: row.status === 'UNAVAILABLE' || row.status === 'STALE' ? row.status : null,
        reusedReferencePrice:
          (row.kind === 'oracle_assessment' ||
            row.kind === 'venue_market' ||
            row.kind === 'onchain_quote') &&
          (row.status === 'VERIFIED' || row.status === 'SOURCE_REPORTED'),
      });
    }
  }

  snapshot(nowMs: number = Date.now()): AssessmentMetricsSnapshot {
    const failureReasons = [
      ...new Set(
        this.records
          .filter((row) => !row.ok && row.reason !== null)
          .map((row) => row.reason as string)
      ),
    ].slice(0, MAX_FAILURE_REASONS);
    return {
      schema: ASSESSMENT_METRICS_SCHEMA,
      version: 1,
      scenario: this.args.scenario,
      marketConfigId: this.args.marketConfigId,
      requestCount: this.records.length,
      rpcCallCount: this.records.filter((row) => row.kind === 'rpc').length,
      readBytes: this.records.reduce((sum, row) => sum + row.readBytes, 0),
      writeBytes: this.records.reduce((sum, row) => sum + row.writeBytes, 0),
      durationMs: Math.max(0, Math.round(nowMs - this.startedAtMs)),
      retryCount: this.records.reduce((sum, row) => sum + row.retries, 0),
      failureReasons,
      reusedReferencePrices: this.records.filter((row) => row.reusedReferencePrice).length,
      bounded: this.truncated,
    };
  }
}
