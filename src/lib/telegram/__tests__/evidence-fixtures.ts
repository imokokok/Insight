import { keccak256, toBytes } from 'viem';

/**
 * Deterministic fixtures for the data-catalog and three-dimensional-result
 * units. The contracts are hand-built instead of produced by the assessment
 * pipeline so a unit test can describe exactly one data condition (missing,
 * stale, same-upstream duplicate, wrong chain) without simulating a full
 * market read.
 */
export type FixtureObservation = {
  kind:
    | 'protocol_parameters'
    | 'oracle_assessment'
    | 'venue_market'
    | 'onchain_quote'
    | 'account_state';
  provider: string;
  status?: 'VERIFIED' | 'SOURCE_REPORTED' | 'UNAVAILABLE' | 'STALE' | 'UNMAPPED' | 'CONFLICT';
  observedAt?: string | null;
  sourceType?: 'http_api' | 'evm_rpc' | 'solana_rpc' | 'signed_attestation' | 'unknown';
  contractAddress?: string | null;
  method?: string | null;
  marketId?: string | null;
  assetIds?: string[];
  chainId?: number | null;
  requiredForAllow?: boolean;
  payload?: string | null;
  freshnessSeconds?: number | null;
  maxAgeSeconds?: number | null;
  verification?: {
    method?:
      | 'none'
      | 'chain_state_replay'
      | 'api_payload_replay'
      | 'independent_benchmark'
      | 'provider_attestation';
    status?: 'not_attempted' | 'passed' | 'failed';
    reference?: string | null;
    independent?: boolean;
  };
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

export const FIXTURE_RETRIEVED_AT = '2026-12-29T00:00:00.000Z';
export const FIXTURE_OBSERVED_AT = '2026-12-29T00:00:00.000Z';

export function makeObservation(overrides: FixtureObservation): Record<string, unknown> {
  const payload = overrides.payload ?? '{"fixture":true}';
  return {
    kind: overrides.kind,
    provider: overrides.provider,
    status: overrides.status ?? 'VERIFIED',
    retrievedAt: FIXTURE_RETRIEVED_AT,
    observedAt: overrides.observedAt === undefined ? FIXTURE_OBSERVED_AT : overrides.observedAt,
    freshnessSeconds: overrides.freshnessSeconds === undefined ? 1 : overrides.freshnessSeconds,
    chain:
      overrides.chainId === null || overrides.chainId === undefined
        ? null
        : { chainId: overrides.chainId, blockNumber: null, blockHash: null, readWindow: null },
    attestation: null,
    source: {
      sourceType: overrides.sourceType ?? 'evm_rpc',
      sourceId: overrides.provider,
      endpoint: null,
      contractAddress: overrides.contractAddress ?? null,
      method: overrides.method ?? null,
      schemaVersion: 'fixture-v1',
      marketId: overrides.marketId ?? null,
      assetIds: overrides.assetIds ?? [],
    },
    rawEvidence: {
      locator: null,
      payload,
      digestAlgorithm: 'keccak256',
      digest: keccak256(toBytes(payload)),
    },
    maxAgeSeconds: overrides.maxAgeSeconds === undefined ? 900 : overrides.maxAgeSeconds,
    verification: {
      method: overrides.verification?.method ?? 'none',
      status: overrides.verification?.status ?? 'not_attempted',
      reference: overrides.verification?.reference ?? null,
      independent: overrides.verification?.independent ?? false,
    },
    requiredForAllow: overrides.requiredForAllow ?? false,
  };
}

export function makeV3Contract(
  observations: Array<Record<string, unknown>>,
  request: Record<string, unknown> = { scenario: 'base_lending', input: {} },
  inputSources: Array<{ path: string; kind: string }> = [
    { path: '/input/protocolId', kind: 'reviewed_configuration' },
  ]
): Record<string, unknown> {
  return {
    schema: 'insight.telegram-assessment-evidence.v3',
    version: 3,
    requestHash: keccak256(toBytes(stableStringify(request))),
    request,
    evaluatedAt: FIXTURE_RETRIEVED_AT,
    inputSources,
    observations,
    accountState: 'not_read',
    transactionAuthority: 'none',
  };
}
