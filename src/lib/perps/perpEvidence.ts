import { keccak256, toBytes } from 'viem';

/** Statuses mirror the evidence v3 contract's observation status vocabulary. */
export type PerpEvidenceStatus =
  | 'VERIFIED'
  | 'SOURCE_REPORTED'
  | 'UNAVAILABLE'
  | 'STALE'
  | 'UNMAPPED'
  | 'CONFLICT';

export type PerpEvidenceDecision = 'ALLOW' | 'CAUTION' | 'BLOCK';

export type PerpEvidenceSourceType =
  | 'http_api'
  | 'evm_rpc'
  | 'solana_rpc'
  | 'signed_attestation'
  | 'unknown';

export type PerpEvidenceVerificationMethod =
  | 'none'
  | 'chain_state_replay'
  | 'api_payload_replay'
  | 'independent_benchmark'
  | 'provider_attestation';

export type PerpEvidenceVerificationStatus = 'not_attempted' | 'passed' | 'failed';

/**
 * Shape accepted by `TelegramAssessmentSourceEvidenceInputSchema`. Keeping this
 * local avoids importing the Telegram layer into the adapter layer while still
 * producing descriptors that can be passed through unchanged.
 */
export interface PerpSourceEvidenceInput {
  kind: 'venue_market' | 'oracle_assessment';
  provider: string;
  retrievedAt: string;
  observedAt: string | null;
  source: {
    sourceType: PerpEvidenceSourceType;
    sourceId: string;
    endpoint: string | null;
    contractAddress: string | null;
    method: string | null;
    schemaVersion: string | null;
    marketId: string | null;
    assetIds: string[];
  };
  rawPayload: string | null;
  payloadLocator: string | null;
  payloadDigest: string | null;
  maxAgeSeconds: number | null;
  verification: {
    method: PerpEvidenceVerificationMethod;
    status: PerpEvidenceVerificationStatus;
    reference: string | null;
    independent: boolean;
  };
}

export interface PerpObservationInput {
  kind: 'venue_market' | 'oracle_assessment';
  provider: string;
  marketId: string;
  assetIds: string[];
  endpoint: string;
  sourceType?: PerpEvidenceSourceType;
  contractAddress?: string;
  method: string;
  schemaVersion: string;
  observedAt: string | null;
  retrievedAt: string;
  /** Bounded raw response or raw-response summary, never a fabricated value. */
  rawPayload: string;
  payloadLocator?: string | null;
  maxAgeSeconds: number | null;
}

export interface PerpBenchmarkObservation extends PerpObservationInput {
  price: number;
}

export interface PerpBenchmarkExpectation {
  provider: string;
  marketId: string;
  assetIds: string[];
  /** Providers that share the evaluated venue's upstream path and are not independent. */
  forbiddenProviders: string[];
  forbiddenMarketIds: string[];
  maxAgeSeconds: number;
  maxDeviationBps: number;
  referenceLabel: string;
  session?: { status: 'open' | 'closed' | 'unknown'; label: string } | null;
}

export interface PerpEvidenceAssessment {
  status: PerpEvidenceStatus;
  decision: PerpEvidenceDecision;
  allowEligible: boolean;
  reasons: string[];
  freshnessSeconds: number | null;
  benchmark: {
    provider: string;
    marketId: string;
    price: number;
    observedAt: string;
    deviationBps: number;
    independent: boolean;
  } | null;
  sourceEvidence: PerpSourceEvidenceInput[];
}

export const EVIDENCE_MAX_INLINE_BYTES = 8_192;

export function digestPayload(payload: string): string {
  return keccak256(toBytes(payload));
}

export function assertInlinePayload(payload: string): void {
  if (new TextEncoder().encode(payload).byteLength > EVIDENCE_MAX_INLINE_BYTES) {
    throw new Error('PERP_EVIDENCE_PAYLOAD_TOO_LARGE');
  }
}

export async function readJsonWithEvidence(
  url: URL | string,
  fetcher: typeof fetch,
  maxBytes = 1_000_000,
  errorCode = 'PERP_HTTP_ERROR',
  retrievedAtMs = Date.now()
): Promise<{
  data: unknown;
  rawPayload: string;
  digest: string;
  retrievedAt: string;
  bytes: number;
}> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error(errorCode);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('PERP_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const rawPayload = Buffer.concat(chunks).toString('utf8');
  assertInlinePayload(rawPayload);
  return {
    data: JSON.parse(rawPayload) as unknown,
    rawPayload,
    digest: digestPayload(rawPayload),
    retrievedAt: new Date(retrievedAtMs).toISOString(),
    bytes,
  };
}

function ageSeconds(observedAt: string | null, retrievedAt: string, nowMs: number): number | null {
  if (observedAt === null) return null;
  const observed = Date.parse(observedAt);
  const retrieved = Date.parse(retrievedAt);
  const age = (nowMs - observed) / 1_000;
  if (!Number.isFinite(observed) || !Number.isFinite(retrieved) || !Number.isFinite(age))
    return null;
  return age;
}

function sourceEvidence(
  observation: PerpObservationInput,
  verification: PerpSourceEvidenceInput['verification']
): PerpSourceEvidenceInput {
  assertInlinePayload(observation.rawPayload);
  return {
    kind: observation.kind,
    provider: observation.provider,
    retrievedAt: observation.retrievedAt,
    observedAt: observation.observedAt,
    source: {
      sourceType: observation.sourceType ?? 'http_api',
      sourceId: observation.provider,
      endpoint: observation.endpoint,
      contractAddress: observation.contractAddress ?? null,
      method: observation.method,
      schemaVersion: observation.schemaVersion,
      marketId: observation.marketId,
      assetIds: [...observation.assetIds],
    },
    rawPayload: observation.rawPayload,
    payloadLocator: observation.payloadLocator ?? observation.endpoint,
    payloadDigest: digestPayload(observation.rawPayload),
    maxAgeSeconds: observation.maxAgeSeconds,
    verification,
  };
}

/**
 * Turn a venue observation plus an independent benchmark into an evidence-v3
 * compatible descriptor set. Missing, stale, circular or conflicting
 * benchmarks can never produce an ALLOW decision.
 */
export function assessPerpEvidence(args: {
  venue: PerpObservationInput;
  venuePrice: number;
  benchmark: PerpBenchmarkObservation | null;
  expectedBenchmark: PerpBenchmarkExpectation;
  nowMs: number;
}): PerpEvidenceAssessment {
  const { venue, venuePrice, benchmark, expectedBenchmark, nowMs } = args;
  const reasons: string[] = [];
  const state: { status: PerpEvidenceStatus; decision: PerpEvidenceDecision } = {
    status: 'VERIFIED',
    decision: 'ALLOW',
  };

  const downgrade = (
    nextStatus: PerpEvidenceStatus,
    nextDecision: PerpEvidenceDecision,
    reason: string
  ) => {
    reasons.push(reason);
    if (nextStatus === 'CONFLICT' || nextStatus === 'UNMAPPED') {
      state.status = nextStatus;
      state.decision = 'BLOCK';
    } else if (state.status !== 'CONFLICT' && state.status !== 'UNMAPPED') {
      state.status = nextStatus;
      if (nextDecision === 'BLOCK') state.decision = 'BLOCK';
      else if (state.decision !== 'BLOCK') state.decision = nextDecision;
    }
  };

  const venueAge = ageSeconds(venue.observedAt, venue.retrievedAt, nowMs);
  if (venueAge === null) {
    downgrade('UNAVAILABLE', 'CAUTION', 'venue observation time unavailable');
  } else if (venueAge < -30) {
    downgrade('UNAVAILABLE', 'CAUTION', 'venue observation time is in the future');
  } else if (venue.maxAgeSeconds !== null && venueAge > venue.maxAgeSeconds) {
    downgrade(
      'STALE',
      'CAUTION',
      `venue observation age ${venueAge}s exceeds ${venue.maxAgeSeconds}s`
    );
  }
  if (!Number.isFinite(venuePrice) || venuePrice <= 0) {
    downgrade('UNAVAILABLE', 'CAUTION', 'venue reference price unavailable');
  }

  const session = expectedBenchmark.session;
  if (session && session.status !== 'open') {
    downgrade(
      'UNAVAILABLE',
      'CAUTION',
      `${session.label} session is ${session.status}; independent reference not usable`
    );
  }

  let deviationBps: number | null = null;
  let benchmarkPassed = false;
  if (benchmark === null) {
    downgrade('UNAVAILABLE', 'CAUTION', 'independent benchmark unavailable');
  } else {
    const identityMatches =
      benchmark.provider === expectedBenchmark.provider &&
      benchmark.marketId === expectedBenchmark.marketId &&
      JSON.stringify(benchmark.assetIds) === JSON.stringify(expectedBenchmark.assetIds);
    if (!identityMatches) {
      downgrade('UNMAPPED', 'BLOCK', 'benchmark identity does not match the configured reference');
    } else if (
      expectedBenchmark.forbiddenProviders.includes(benchmark.provider) ||
      benchmark.provider === venue.provider ||
      expectedBenchmark.forbiddenMarketIds.includes(benchmark.marketId) ||
      benchmark.marketId === venue.marketId
    ) {
      downgrade('UNMAPPED', 'BLOCK', 'benchmark shares the venue upstream path');
    } else {
      const benchmarkAge = ageSeconds(benchmark.observedAt, benchmark.retrievedAt, nowMs);
      if (benchmarkAge === null) {
        downgrade('UNAVAILABLE', 'CAUTION', 'benchmark observation time unavailable');
      } else if (benchmarkAge < -30) {
        downgrade('UNAVAILABLE', 'CAUTION', 'benchmark observation time is in the future');
      } else if (benchmarkAge > expectedBenchmark.maxAgeSeconds) {
        downgrade(
          'STALE',
          'CAUTION',
          `benchmark age ${benchmarkAge}s exceeds ${expectedBenchmark.maxAgeSeconds}s`
        );
      } else if (!Number.isFinite(benchmark.price) || benchmark.price <= 0) {
        downgrade('UNAVAILABLE', 'CAUTION', 'benchmark price unavailable');
      } else {
        deviationBps = (Math.abs(venuePrice - benchmark.price) / benchmark.price) * 10_000;
        if (!Number.isFinite(deviationBps)) {
          downgrade('UNAVAILABLE', 'CAUTION', 'benchmark deviation not computable');
        } else if (deviationBps > expectedBenchmark.maxDeviationBps) {
          downgrade(
            'CONFLICT',
            'BLOCK',
            `benchmark deviation ${deviationBps.toFixed(1)}bps exceeds ${expectedBenchmark.maxDeviationBps}bps`
          );
        } else {
          benchmarkPassed = true;
        }
      }
    }
  }

  const independent = benchmark !== null && benchmark.provider !== venue.provider;
  const venueVerification: PerpSourceEvidenceInput['verification'] = {
    method: 'api_payload_replay',
    status:
      state.status === 'CONFLICT'
        ? 'failed'
        : state.status === 'VERIFIED'
          ? 'passed'
          : 'not_attempted',
    reference: benchmarkPassed ? expectedBenchmark.referenceLabel : null,
    independent,
  };
  const benchmarkVerification: PerpSourceEvidenceInput['verification'] = {
    method: benchmark?.sourceType === 'evm_rpc' ? 'chain_state_replay' : 'api_payload_replay',
    status: benchmarkPassed ? 'passed' : 'failed',
    reference: benchmarkPassed
      ? expectedBenchmark.referenceLabel
      : `unavailable:${reasons[reasons.length - 1] ?? 'benchmark-not-verified'}`,
    independent: true,
  };

  return {
    status: state.status,
    decision: state.decision,
    allowEligible: state.status === 'VERIFIED' && state.decision === 'ALLOW',
    reasons,
    freshnessSeconds: venueAge,
    benchmark:
      benchmark !== null && deviationBps !== null
        ? {
            provider: benchmark.provider,
            marketId: benchmark.marketId,
            price: benchmark.price,
            observedAt: benchmark.observedAt ?? benchmark.retrievedAt,
            deviationBps,
            independent,
          }
        : null,
    sourceEvidence: [
      sourceEvidence(venue, venueVerification),
      ...(benchmark !== null ? [sourceEvidence(benchmark, benchmarkVerification)] : []),
    ],
  };
}
