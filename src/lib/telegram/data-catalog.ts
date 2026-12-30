import { TelegramAssessmentEvidenceContractSchema } from './evidence-contract.ts';

import type { TelegramAssessmentEvidenceStatus } from './evidence-contract';

/**
 * Data catalog (phase 1 of the Insight data architecture and evaluation plan).
 *
 * The catalog records what data was obtained, where it came from, its upstream
 * lineage, and when it was observed. It is intentionally descriptive: it never
 * promotes a relayed or derived channel into an independent source, and it never
 * changes a verdict. Evidence coverage and risk conclusions are reported
 * separately by threeDimensionalResult.
 */
export type DataRole = 'protocol_state' | 'market_reference_price' | 'asset_relationship';
export type DataAvailabilityStatus = 'AVAILABLE' | 'MISSING' | 'STALE';
export type DataApplicability =
  | 'protocol_authoritative'
  | 'reference_only'
  | 'quote_only'
  | 'unknown';

export const UNKNOWN_UPSTREAM = 'UNKNOWN';
/**
 * Independence is counted at the upstream-group level only. Distinct operator
 * entities and distinct upstream groups are not the same thing, and neither
 * proves economic independence (several operators may relay the same exchange
 * or publisher set). Never read the group count as a claim of independent
 * market information.
 */
export const INDEPENDENCE_BASIS = 'upstream_group_only' as const;

/** Format a verified on-chain source into the one canonical upstream group. */
export function onchainUpstreamGroup(
  chainScope: string | null,
  contractAddress: string | null
): string | null {
  if (!chainScope || !contractAddress) return null;
  return `onchain:${chainScope}:${contractAddress.toLowerCase()}`;
}
export const DATA_CATALOG_SCHEMA = 'insight.telegram-data-catalog.v1';
const MAX_CATALOG_ENTRIES = 32;

type UpstreamLineage = {
  upstreamSource: string;
  upstreamGroup: string;
  /** True when the channel is derived from another provider's price or feed. */
  derived: boolean;
  applicability: DataApplicability;
};

/**
 * Provider families. Several channels of one upstream (for example a
 * Chainlink aggregator feed and a Chainlink data-feed push) share one family,
 * so they are never counted as independent sources. A family that is not
 * listed stays UNKNOWN and cannot be counted as independent at all.
 */
const PROVIDER_FAMILIES: ReadonlyArray<{
  match: RegExp;
  family: string;
  applicability: DataApplicability;
}> = [
  // Insight's own consensus layer is derived from registered feeds: it is a
  // derived channel, not an independent price source.
  { match: /^insight-oracle/, family: 'insight-consensus', applicability: 'reference_only' },
  { match: /^oracle-consensus/, family: 'insight-consensus', applicability: 'reference_only' },
  { match: /^chainlink/, family: 'chainlink', applicability: 'reference_only' },
  { match: /^redstone/, family: 'redstone', applicability: 'reference_only' },
  { match: /^coingecko/, family: 'coingecko', applicability: 'reference_only' },
  { match: /^coinbase/, family: 'coinbase', applicability: 'reference_only' },
  { match: /^supra/, family: 'supra', applicability: 'reference_only' },
  { match: /^pyth/, family: 'pyth', applicability: 'reference_only' },
  { match: /^aerodrome/, family: 'aerodrome', applicability: 'quote_only' },
  { match: /^uniswap/, family: 'uniswap', applicability: 'quote_only' },
  { match: /^hyperliquid/, family: 'hyperliquid', applicability: 'protocol_authoritative' },
  { match: /^aster/, family: 'aster', applicability: 'protocol_authoritative' },
  { match: /^kamino/, family: 'kamino-lend', applicability: 'protocol_authoritative' },
  { match: /^spark/, family: 'spark-lend', applicability: 'protocol_authoritative' },
  { match: /^morpho/, family: 'morpho', applicability: 'protocol_authoritative' },
  { match: /^jupiter/, family: 'jupiter', applicability: 'protocol_authoritative' },
  { match: /^aave-v3-base/, family: 'aave-v3-base', applicability: 'protocol_authoritative' },
  {
    match: /^aave-v3-ethereum/,
    family: 'aave-v3-ethereum',
    applicability: 'protocol_authoritative',
  },
];

export type DataCatalogEntry = {
  role: DataRole;
  provider: string;
  upstreamSource: string;
  upstreamGroup: string;
  assetId: string | null;
  assetIds: string[];
  marketId: string | null;
  chainScope: string | null;
  quoteUnit: string | null;
  sourceTime: string | null;
  retrievedTime: string;
  applicability: DataApplicability;
  evidenceStatus: TelegramAssessmentEvidenceStatus;
  availability: DataAvailabilityStatus;
  countableAsIndependent: boolean;
};

export type DataCatalogSummary = {
  schema: typeof DATA_CATALOG_SCHEMA;
  version: 1;
  entries: DataCatalogEntry[];
  availability: {
    total: number;
    available: number;
    missing: number;
    stale: number;
  };
  independentSources: {
    groupCount: number;
    groups: string[];
    unknownProviderCount: number;
    duplicateChannelCount: number;
    basis: typeof INDEPENDENCE_BASIS;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function normalizeProvider(provider: string): string {
  return provider.toLowerCase().replace(/[-_\s]+/g, '-');
}

/**
 * Resolve the upstream lineage of one observation.
 *
 * Chain reads are scoped by chain plus contract so that Base and Ethereum
 * deployments of the same protocol stay independent sources, and never
 * substitute for each other.
 */
export type ProviderFamilyResolution = {
  /** Registered upstream family, or null when the provider family is unknown. */
  family: string | null;
  applicability: DataApplicability;
  /** True when the channel relays or derives another provider's price. */
  derived: boolean;
};

/**
 * Resolve the registered upstream family of a provider channel.
 *
 * An unregistered family stays unknown and can never be counted as an
 * independent source; a relayed channel of one upstream is reported as
 * derived, never as a second source.
 */
export function resolveProviderFamily(provider: string): ProviderFamilyResolution {
  const family = PROVIDER_FAMILIES.find((entry) => entry.match.test(normalizeProvider(provider)));
  if (!family) return { family: null, applicability: 'unknown', derived: false };
  return {
    family: family.family,
    applicability: family.applicability,
    derived: family.family === 'insight-consensus',
  };
}

function resolveUpstream(
  provider: string,
  context: { chainScope: string | null; contractAddress: string | null }
): UpstreamLineage {
  const normalized = normalizeProvider(provider);
  if (normalized === 'on-chain') {
    const group = onchainUpstreamGroup(context.chainScope, context.contractAddress);
    if (!group || !context.chainScope || !context.contractAddress)
      return {
        upstreamSource: UNKNOWN_UPSTREAM,
        upstreamGroup: UNKNOWN_UPSTREAM,
        derived: false,
        applicability: 'unknown',
      };
    return {
      upstreamSource: `on-chain:${context.chainScope}:${context.contractAddress.toLowerCase()}`,
      upstreamGroup: group,
      derived: false,
      applicability: 'protocol_authoritative',
    };
  }
  if (normalized === 'evm-protocol-contracts') {
    if (!context.chainScope)
      return {
        upstreamSource: UNKNOWN_UPSTREAM,
        upstreamGroup: UNKNOWN_UPSTREAM,
        derived: false,
        applicability: 'unknown',
      };
    return {
      upstreamSource: `on-chain:${context.chainScope}:protocol-contracts`,
      upstreamGroup: `onchain:${context.chainScope}:protocol-contracts`,
      derived: false,
      applicability: 'protocol_authoritative',
    };
  }
  const family = resolveProviderFamily(provider);
  if (!family.family)
    return {
      upstreamSource: UNKNOWN_UPSTREAM,
      upstreamGroup: UNKNOWN_UPSTREAM,
      derived: false,
      applicability: 'unknown',
    };
  return {
    upstreamSource: family.family,
    upstreamGroup: `provider:${family.family}`,
    derived: family.derived,
    applicability: family.applicability,
  };
}

function roleForKind(kind: string): DataRole {
  if (kind === 'protocol_parameters') return 'protocol_state';
  if (kind === 'account_state') return 'protocol_state';
  if (kind === 'oracle_assessment' || kind === 'venue_market' || kind === 'onchain_quote')
    return 'market_reference_price';
  return 'asset_relationship';
}

function quoteUnitFor(entry: {
  role: DataRole;
  marketId: string | null;
  assetIds: string[];
  method: string | null;
}): string | null {
  if (entry.role === 'protocol_state') return 'protocol_params';
  if (entry.role === 'asset_relationship') return 'unit_and_precision';
  const text = `${entry.marketId ?? ''} ${entry.assetIds.join(' ')} ${entry.method ?? ''}`;
  if (/\/USD\b|USD\/|usd_per_asset|USD/i.test(text)) return 'USD';
  return null;
}

function chainScopeFor(chain: unknown, marketId: string | null): string | null {
  if (isRecord(chain) && typeof chain.chainId === 'number' && Number.isFinite(chain.chainId))
    return `eip155:${chain.chainId}`;
  const match = marketId?.match(/^(eip155:\d+)/);
  return match ? match[1] : null;
}

function availabilityFor(status: TelegramAssessmentEvidenceStatus): DataAvailabilityStatus {
  if (status === 'UNAVAILABLE' || status === 'UNMAPPED') return 'MISSING';
  if (status === 'STALE') return 'STALE';
  return 'AVAILABLE';
}

/**
 * Decide whether an oracle-assessment observation actually carried a price.
 *
 * An oracle assessment row is a signed statement about one price leg. When the
 * consensus read had no participant at all, the row exists and is signed, but
 * it carries NO price: reporting it as AVAILABLE would claim a reference price
 * the evaluation never obtained. The payload is inspected conservatively — an
 * unreadable or differently shaped payload keeps the row's own status.
 */
function oracleAssessmentCarriedPrice(observation: Record<string, unknown>): boolean {
  const kind = String(observation.kind ?? '');
  if (kind !== 'oracle_assessment') return true;
  const rawEvidence = isRecord(observation.rawEvidence) ? observation.rawEvidence : {};
  const raw = rawEvidence.payload;
  if (typeof raw !== 'string' || raw.length === 0) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  const row = parsed as Record<string, unknown>;
  if (typeof row.participantCount !== 'number') return true;
  return row.participantCount > 0;
}

/** Build one bounded catalog entry from a single evidence observation. */
export function toDataCatalogEntry(observation: Record<string, unknown>): DataCatalogEntry {
  const status = observation.status as TelegramAssessmentEvidenceStatus;
  const source = isRecord(observation.source) ? observation.source : {};
  const provider = String(observation.provider ?? 'unknown');
  const assetIds = Array.isArray(source.assetIds)
    ? source.assetIds.filter((item): item is string => typeof item === 'string')
    : [];
  const marketId = typeof source.marketId === 'string' ? source.marketId : null;
  const role = roleForKind(String(observation.kind ?? 'unknown'));
  const method = typeof source.method === 'string' ? source.method : null;
  const chainScope = chainScopeFor(observation.chain, marketId);
  const contractAddress =
    typeof source.contractAddress === 'string' ? source.contractAddress.toLowerCase() : null;
  const upstream = resolveUpstream(provider, { chainScope, contractAddress });
  const applicability =
    role === 'protocol_state' && upstream.applicability !== 'unknown'
      ? 'protocol_authoritative'
      : upstream.applicability;
  const availability = availabilityFor(status);
  // An oracle row without a consensus participant carries no price, so the
  // catalog must not count it as available data even when the row itself is
  // verified and signed.
  const effectiveAvailability = oracleAssessmentCarriedPrice(observation)
    ? availability
    : 'MISSING';
  return {
    role,
    provider,
    upstreamSource: upstream.upstreamSource,
    upstreamGroup: upstream.upstreamGroup,
    assetId: assetIds[0] ?? null,
    assetIds,
    marketId,
    chainScope,
    quoteUnit: quoteUnitFor({ role, marketId, assetIds, method }),
    sourceTime: validDate(observation.observedAt),
    retrievedTime: validDate(observation.retrievedAt) ?? new Date().toISOString(),
    applicability,
    evidenceStatus: status,
    availability: effectiveAvailability,
    countableAsIndependent:
      upstream.upstreamGroup !== UNKNOWN_UPSTREAM &&
      !upstream.derived &&
      effectiveAvailability === 'AVAILABLE',
  };
}

/** Build a bounded, request-bound data catalog from the signed evidence contract. */
export function buildDataCatalog(evidenceContract: unknown): DataCatalogSummary | null {
  const parsed = TelegramAssessmentEvidenceContractSchema.safeParse(evidenceContract);
  if (!parsed.success) return null;
  const observations = parsed.data.observations;
  const entries = observations
    .slice(0, MAX_CATALOG_ENTRIES)
    .map((row) => toDataCatalogEntry(row as unknown as Record<string, unknown>));

  const availability = {
    total: entries.length,
    available: entries.filter((row) => row.availability === 'AVAILABLE').length,
    missing: entries.filter((row) => row.availability === 'MISSING').length,
    stale: entries.filter((row) => row.availability === 'STALE').length,
  };
  const independent = entries.filter((row) => row.countableAsIndependent);
  const groups = [...new Set(independent.map((row) => row.upstreamGroup))].sort();
  const unknownProviderCount = entries.filter(
    (row) => row.upstreamSource === UNKNOWN_UPSTREAM
  ).length;
  // Channel count minus distinct upstream groups: relayed or derived channels of
  // the same upstream are never counted as independent sources.
  const duplicateChannelCount = Math.max(0, independent.length - groups.length);
  return {
    schema: DATA_CATALOG_SCHEMA,
    version: 1,
    entries,
    availability,
    independentSources: {
      groupCount: groups.length,
      groups,
      unknownProviderCount,
      duplicateChannelCount,
      basis: INDEPENDENCE_BASIS,
    },
  };
}
