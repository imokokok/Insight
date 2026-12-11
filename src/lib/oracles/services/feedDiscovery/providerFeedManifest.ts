import { createHash } from 'node:crypto';

import type { OracleFeedInsert } from '@/lib/supabase/queries';

import type { ProviderSeedCollection } from '../feedSyncService';

export const REVIEWED_SUPPORTED_MANIFEST_SCOPE = 'reviewed_supported_manifest' as const;

export type ProviderManifestStatus = 'reviewed_subset' | 'upstream_complete' | 'unverified';

export interface ProviderFeedManifestEntry {
  provider: string;
  chainId: number;
  /** Canonical uppercase oracle feed symbol, matching OracleFeedInsert.symbol. */
  identity: string;
  status: ProviderManifestStatus;
  evidenceVersion: string;
  evidenceSource: string;
}

export interface ProviderFeedManifestReviewProvenance {
  reviewedBy: string;
  reviewedAt: string;
  reviewReference: string;
}

export type ProviderFeedManifestSnapshot =
  | { kind: 'cosmos-block'; height: number; hash: string }
  | { kind: 'evm-block'; height: number; hash: string }
  | { kind: 'stellar-ledger'; height: number; hash: string };

export interface ProviderFeedManifestUpstreamProof {
  kind:
    | 'band-v3-current-feeds-and-all-prices'
    | 'flare-get-supported-feed-ids'
    | 'reflector-sep40-assets';
  snapshot: ProviderFeedManifestSnapshot;
  expectedIdentities: string[];
  observedIdentities: string[];
}

export interface ProviderFeedManifestSource {
  provider: string;
  chainId: number;
  status: ProviderManifestStatus;
  evidenceVersion: string;
  evidenceSource: string;
  upstreamProof?: ProviderFeedManifestUpstreamProof;
}

export interface ReviewedSupportedProviderFeedManifestInput {
  reviewProvenance: ProviderFeedManifestReviewProvenance;
  entries: ProviderFeedManifestEntry[];
  sources: ProviderFeedManifestSource[];
}

export interface ReviewedSupportedProviderFeedManifest extends ReviewedSupportedProviderFeedManifestInput {
  scope: typeof REVIEWED_SUPPORTED_MANIFEST_SCOPE;
  version: 1;
  canonicalCount: number;
  canonicalSha256: string;
}

export type ReviewedSupportedManifestBuildResult =
  | {
      complete: true;
      manifest: ReviewedSupportedProviderFeedManifest;
      /** Exact UTF-8 JSON payload covered by canonicalSha256. */
      canonicalJson: string;
    }
  | { complete: false; errors: string[] };

export interface ReviewedProviderFeedCollectionSummary {
  provider: string;
  chainId: number;
  mode: 'discover' | 'seed';
  discovered: number;
  validated: number;
  liveVerified: number | null;
}

export type ReviewedSupportedProviderFeedCollectionResult =
  | {
      complete: true;
      feeds: OracleFeedInsert[];
      providers: ReviewedProviderFeedCollectionSummary[];
      manifest: ReviewedSupportedProviderFeedManifest;
      canonicalManifestJson: string;
      errors: [];
    }
  | {
      complete: false;
      feeds: [];
      providers: ReviewedProviderFeedCollectionSummary[];
      errors: string[];
    };

export interface ReviewedProviderFeedCollectionRuntimeOptions {
  reviewedManifest: unknown;
  providerPlan: readonly { provider: string; mode: 'discover' | 'seed' }[];
  collectSeedFeeds: (provider: string) => Promise<ProviderSeedCollection>;
  discoverFeeds: (provider: string) => Promise<ReviewedProviderDiscoveryResult>;
  verifyDiscoveredFeeds: (
    provider: string,
    feeds: readonly OracleFeedInsert[]
  ) => Promise<ReviewedProviderFeedVerificationResult>;
  canonicalizeProviderFeeds: (
    provider: string,
    feeds: readonly OracleFeedInsert[],
    discovered: number
  ) =>
    | { complete: true; feeds: OracleFeedInsert[]; errors: [] }
    | { complete: false; errors: string[] };
  normalizeProviderFeed: (feed: OracleFeedInsert, index: number) => OracleFeedInsert;
  compareFeeds: (left: OracleFeedInsert, right: OracleFeedInsert) => number;
  feedIdentity: (feed: OracleFeedInsert) => string;
}

export interface ReviewedProviderDiscoveryResult {
  provider: string;
  discovered: number;
  feeds: OracleFeedInsert[];
  errors: string[];
  sourceCompleteness?: {
    candidateCount: number;
    acceptedCount: number;
    rejectedCount: number;
  };
  upstreamSnapshotEvidence?: ProviderFeedManifestObservedSourceEvidence[];
}

export interface ProviderFeedManifestObservedSourceEvidence {
  provider: string;
  chainId: number;
  proof: ProviderFeedManifestUpstreamProof;
}

export interface ReviewedProviderFeedVerificationResult {
  verified: OracleFeedInsert[];
  failedCount: number;
}

const COMPLETE_PROVIDER_PROOFS = {
  band: { kind: 'band-v3-current-feeds-and-all-prices', snapshotKind: 'cosmos-block' },
  flare: { kind: 'flare-get-supported-feed-ids', snapshotKind: 'evm-block' },
  reflector: { kind: 'reflector-sep40-assets', snapshotKind: 'stellar-ledger' },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function nonEmptyCanonicalString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: readonly string[]): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(record).every((key) => allowed.has(key));
}

function isCanonicalIdentityList(values: unknown): values is string[] {
  return (
    Array.isArray(values) &&
    values.every((value) => nonEmptyCanonicalString(value) && value === value.toUpperCase()) &&
    new Set(values).size === values.length
  );
}

function isProviderFeedManifestSnapshotKind(
  value: unknown
): value is ProviderFeedManifestSnapshot['kind'] {
  return value === 'cosmos-block' || value === 'evm-block' || value === 'stellar-ledger';
}

function sourceKey(provider: string, chainId: number): string {
  return JSON.stringify([provider, chainId]);
}

function entryKey(provider: string, chainId: number, identity: string): string {
  return JSON.stringify([provider, chainId, identity]);
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return rightSet.size === right.length && left.every((value) => rightSet.has(value));
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Manifest contains a non-finite number');
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!isRecord(value)) throw new Error('Manifest contains a non-JSON value');
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareText)
      .map((key) => [key, canonicalizeJson(value[key])])
  );
}

function isManifestStatus(value: unknown): value is ProviderManifestStatus {
  return value === 'reviewed_subset' || value === 'upstream_complete' || value === 'unverified';
}

function normalizeReviewProvenance(
  value: unknown,
  errors: string[]
): ProviderFeedManifestReviewProvenance | undefined {
  if (!isRecord(value)) {
    errors.push('Manifest review provenance is required');
    return undefined;
  }
  if (!hasOnlyKeys(value, ['reviewedBy', 'reviewedAt', 'reviewReference'])) {
    errors.push('Manifest review provenance contains unsupported fields');
  }
  for (const field of ['reviewedBy', 'reviewedAt', 'reviewReference'] as const) {
    if (!nonEmptyCanonicalString(value[field])) {
      errors.push(`Manifest review provenance ${field} must be a non-empty canonical string`);
    }
  }
  if (
    typeof value.reviewedAt === 'string' &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value.reviewedAt
    ) ||
      !Number.isFinite(Date.parse(value.reviewedAt)))
  ) {
    errors.push('Manifest review provenance reviewedAt must be an ISO timestamp with timezone');
  }
  if (
    !nonEmptyCanonicalString(value.reviewedBy) ||
    !nonEmptyCanonicalString(value.reviewedAt) ||
    !nonEmptyCanonicalString(value.reviewReference)
  ) {
    return undefined;
  }
  return {
    reviewedBy: value.reviewedBy,
    reviewedAt: value.reviewedAt,
    reviewReference: value.reviewReference,
  };
}

function normalizeManifestEntry(
  value: unknown,
  index: number,
  errors: string[]
): ProviderFeedManifestEntry | undefined {
  if (!isRecord(value)) {
    errors.push(`Manifest entries[${index}] must be an object`);
    return undefined;
  }
  if (
    !hasOnlyKeys(value, [
      'provider',
      'chainId',
      'identity',
      'status',
      'evidenceVersion',
      'evidenceSource',
    ])
  ) {
    errors.push(`Manifest entries[${index}] contains unsupported fields`);
  }
  const { provider, chainId, identity, status, evidenceVersion, evidenceSource } = value;
  if (!nonEmptyCanonicalString(provider) || provider !== provider.toLowerCase()) {
    errors.push(`Manifest entries[${index}].provider must be lowercase and non-empty`);
  }
  if (!Number.isSafeInteger(chainId) || (chainId as number) < 0) {
    errors.push(`Manifest entries[${index}].chainId must be a non-negative safe integer`);
  }
  if (!nonEmptyCanonicalString(identity) || identity !== identity.toUpperCase()) {
    errors.push(`Manifest entries[${index}].identity must be a canonical uppercase string`);
  }
  if (!isManifestStatus(status)) errors.push(`Manifest entries[${index}].status is invalid`);
  if (!nonEmptyCanonicalString(evidenceVersion)) {
    errors.push(`Manifest entries[${index}].evidenceVersion is required`);
  }
  if (!nonEmptyCanonicalString(evidenceSource)) {
    errors.push(`Manifest entries[${index}].evidenceSource is required`);
  }
  if (
    !nonEmptyCanonicalString(provider) ||
    !Number.isSafeInteger(chainId) ||
    (chainId as number) < 0 ||
    !nonEmptyCanonicalString(identity) ||
    !isManifestStatus(status) ||
    !nonEmptyCanonicalString(evidenceVersion) ||
    !nonEmptyCanonicalString(evidenceSource)
  ) {
    return undefined;
  }
  return {
    provider,
    chainId: chainId as number,
    identity,
    status,
    evidenceVersion,
    evidenceSource,
  };
}

function normalizeUpstreamProof(
  provider: string,
  proofValue: unknown,
  groupEntries: readonly ProviderFeedManifestEntry[],
  errors: string[]
): ProviderFeedManifestUpstreamProof | undefined {
  const expectedProof = COMPLETE_PROVIDER_PROOFS[provider as keyof typeof COMPLETE_PROVIDER_PROOFS];
  if (!expectedProof) errors.push(`${provider} cannot be marked upstream_complete`);
  if (!isRecord(proofValue)) {
    errors.push(`${provider} upstream_complete status requires fixed-snapshot set evidence`);
    return undefined;
  }
  if (!hasOnlyKeys(proofValue, ['kind', 'snapshot', 'expectedIdentities', 'observedIdentities'])) {
    errors.push(`${provider} upstream proof contains unsupported fields`);
  }

  const { kind, snapshot, expectedIdentities, observedIdentities } = proofValue;
  if (expectedProof && kind !== expectedProof.kind) {
    errors.push(`${provider} upstream proof kind is invalid`);
  }
  const normalizedSnapshot = normalizeProviderSnapshot(provider, snapshot, expectedProof, errors);
  const expectedSet = normalizeProofIdentitySet(provider, 'expected', expectedIdentities, errors);
  const observedSet = normalizeProofIdentitySet(provider, 'observed', observedIdentities, errors);
  if (!expectedSet || !observedSet || !normalizedSnapshot || kind !== expectedProof?.kind) {
    return undefined;
  }

  const manifestIdentities = groupEntries.map((entry) => entry.identity);
  if (!sameStringSet(expectedSet, observedSet)) {
    errors.push(`${provider} upstream proof expected and observed identity sets differ`);
  }
  if (!sameStringSet(expectedSet, manifestIdentities)) {
    errors.push(`${provider} upstream proof identity set does not match manifest rows`);
  }
  return {
    kind: kind as ProviderFeedManifestUpstreamProof['kind'],
    snapshot: normalizedSnapshot,
    expectedIdentities: [...expectedSet].sort(compareText),
    observedIdentities: [...observedSet].sort(compareText),
  };
}

function normalizeProviderSnapshot(
  provider: string,
  value: unknown,
  expectedProof:
    | (typeof COMPLETE_PROVIDER_PROOFS)[keyof typeof COMPLETE_PROVIDER_PROOFS]
    | undefined,
  errors: string[]
): ProviderFeedManifestSnapshot | undefined {
  if (!isRecord(value)) {
    errors.push(`${provider} upstream proof requires a fixed snapshot`);
    return undefined;
  }
  if (!hasOnlyKeys(value, ['kind', 'height', 'hash'])) {
    errors.push(`${provider} upstream snapshot contains unsupported fields`);
  }
  const validKind = isProviderFeedManifestSnapshotKind(value.kind);
  if (!validKind || (expectedProof && value.kind !== expectedProof.snapshotKind)) {
    errors.push(`${provider} upstream proof snapshot kind is invalid`);
  }
  if (!Number.isSafeInteger(value.height) || (value.height as number) < 0) {
    errors.push(`${provider} upstream proof requires a fixed block or ledger height`);
  }
  if (!nonEmptyCanonicalString(value.hash)) {
    errors.push(`${provider} upstream proof requires a fixed block or ledger hash`);
  }
  if (
    !isProviderFeedManifestSnapshotKind(value.kind) ||
    !Number.isSafeInteger(value.height) ||
    !nonEmptyCanonicalString(value.hash)
  ) {
    return undefined;
  }
  return { kind: value.kind, height: value.height as number, hash: value.hash };
}

function normalizeProofIdentitySet(
  provider: string,
  label: 'expected' | 'observed',
  value: unknown,
  errors: string[]
): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${provider} upstream proof requires a non-empty ${label} identity set`);
    return undefined;
  }
  if (!isCanonicalIdentityList(value)) {
    errors.push(`${provider} upstream ${label} identity set is not canonical and unique`);
    return undefined;
  }
  return value;
}

function normalizeManifestSource(
  value: unknown,
  index: number,
  entriesBySource: ReadonlyMap<string, readonly ProviderFeedManifestEntry[]>,
  sourceKeys: Set<string>,
  errors: string[]
): ProviderFeedManifestSource | undefined {
  if (!isRecord(value)) {
    errors.push(`Manifest sources[${index}] must be an object`);
    return undefined;
  }
  if (
    !hasOnlyKeys(value, [
      'provider',
      'chainId',
      'status',
      'evidenceVersion',
      'evidenceSource',
      'upstreamProof',
    ])
  ) {
    errors.push(`Manifest sources[${index}] contains unsupported fields`);
  }
  const { provider, chainId, status, evidenceVersion, evidenceSource, upstreamProof } = value;
  if (!nonEmptyCanonicalString(provider) || provider !== provider.toLowerCase()) {
    errors.push(`Manifest sources[${index}].provider must be lowercase and non-empty`);
  }
  if (!Number.isSafeInteger(chainId) || (chainId as number) < 0) {
    errors.push(`Manifest sources[${index}].chainId must be a non-negative safe integer`);
  }
  if (!isManifestStatus(status)) errors.push(`Manifest sources[${index}].status is invalid`);
  if (!nonEmptyCanonicalString(evidenceVersion)) {
    errors.push(`Manifest sources[${index}].evidenceVersion is required`);
  }
  if (!nonEmptyCanonicalString(evidenceSource)) {
    errors.push(`Manifest sources[${index}].evidenceSource is required`);
  }
  if (
    !nonEmptyCanonicalString(provider) ||
    !Number.isSafeInteger(chainId) ||
    (chainId as number) < 0 ||
    !isManifestStatus(status) ||
    !nonEmptyCanonicalString(evidenceVersion) ||
    !nonEmptyCanonicalString(evidenceSource)
  ) {
    return undefined;
  }

  const key = sourceKey(provider, chainId as number);
  if (sourceKeys.has(key)) errors.push(`Manifest contains duplicate source ${key}`);
  sourceKeys.add(key);
  const groupEntries = entriesBySource.get(key) ?? [];
  if (groupEntries.length === 0) errors.push(`Manifest source ${key} has no feed identities`);
  if (groupEntries.some((entry) => entry.status !== status)) {
    errors.push(`Manifest source ${key} status does not match every entry`);
  }

  let normalizedProof: ProviderFeedManifestUpstreamProof | undefined;
  if (status === 'upstream_complete') {
    normalizedProof = normalizeUpstreamProof(provider, upstreamProof, groupEntries, errors);
  } else if (upstreamProof !== undefined) {
    errors.push(`${provider} non-complete source must not claim upstream proof`);
  }
  return {
    provider,
    chainId: chainId as number,
    status,
    evidenceVersion,
    evidenceSource,
    ...(normalizedProof ? { upstreamProof: normalizedProof } : {}),
  };
}

function normalizeAndValidateInput(input: unknown): {
  payload?: Omit<ReviewedSupportedProviderFeedManifest, 'canonicalCount' | 'canonicalSha256'>;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isRecord(input)) return { errors: ['Manifest input must be an object'] };
  if (!hasOnlyKeys(input, ['reviewProvenance', 'entries', 'sources'])) {
    errors.push('Manifest input contains unsupported fields');
  }
  const reviewProvenance = normalizeReviewProvenance(input.reviewProvenance, errors);
  const { entries, sources } = input;
  if (!Array.isArray(entries) || entries.length === 0) {
    errors.push('Manifest entries must be a non-empty array');
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    errors.push('Manifest sources must be a non-empty array');
  }

  const normalizedEntries: ProviderFeedManifestEntry[] = [];
  const entriesBySource = new Map<string, ProviderFeedManifestEntry[]>();
  const entryKeys = new Set<string>();
  if (Array.isArray(entries)) {
    entries.forEach((candidate, index) => {
      const entry = normalizeManifestEntry(candidate, index, errors);
      if (!entry) return;
      const key = entryKey(entry.provider, entry.chainId, entry.identity);
      if (entryKeys.has(key)) errors.push(`Manifest contains duplicate identity ${key}`);
      entryKeys.add(key);
      const groupKey = sourceKey(entry.provider, entry.chainId);
      const group = entriesBySource.get(groupKey) ?? [];
      group.push(entry);
      entriesBySource.set(groupKey, group);
      normalizedEntries.push(entry);
    });
  }

  const normalizedSources: ProviderFeedManifestSource[] = [];
  const sourceKeys = new Set<string>();
  if (Array.isArray(sources)) {
    sources.forEach((candidate, index) => {
      const source = normalizeManifestSource(candidate, index, entriesBySource, sourceKeys, errors);
      if (source) normalizedSources.push(source);
    });
  }
  for (const key of entriesBySource.keys()) {
    if (!sourceKeys.has(key)) errors.push(`Manifest entries have no source record for ${key}`);
  }
  if (errors.length > 0 || !reviewProvenance) return { errors };

  normalizedEntries.sort(
    (left, right) =>
      compareText(left.provider, right.provider) ||
      left.chainId - right.chainId ||
      compareText(left.identity, right.identity)
  );
  normalizedSources.sort(
    (left, right) => compareText(left.provider, right.provider) || left.chainId - right.chainId
  );

  return {
    payload: {
      scope: REVIEWED_SUPPORTED_MANIFEST_SCOPE,
      version: 1,
      reviewProvenance,
      entries: normalizedEntries,
      sources: normalizedSources,
    },
    errors: [],
  };
}

function createManifest(
  payload: Omit<ReviewedSupportedProviderFeedManifest, 'canonicalCount' | 'canonicalSha256'>
): ReviewedSupportedManifestBuildResult {
  const canonicalJson = JSON.stringify(canonicalizeJson(payload));
  const manifest: ReviewedSupportedProviderFeedManifest = {
    ...payload,
    canonicalCount: payload.entries.length,
    canonicalSha256: createHash('sha256').update(canonicalJson, 'utf8').digest('hex'),
  };
  return { complete: true, manifest, canonicalJson };
}

/** Build a deterministic finite supported-set manifest from explicit review input. */
export function buildReviewedSupportedManifest(
  input: unknown
): ReviewedSupportedManifestBuildResult {
  const normalized = normalizeAndValidateInput(input);
  if (!normalized.payload) return { complete: false, errors: normalized.errors };
  return createManifest(normalized.payload);
}

/** Validate an existing manifest and recompute its canonical count and SHA-256. */
export function verifyReviewedSupportedManifest(
  manifest: unknown
): ReviewedSupportedManifestBuildResult {
  if (!isRecord(manifest)) return { complete: false, errors: ['Manifest must be an object'] };
  if (
    !hasOnlyKeys(manifest, [
      'scope',
      'version',
      'reviewProvenance',
      'entries',
      'sources',
      'canonicalCount',
      'canonicalSha256',
    ])
  ) {
    return { complete: false, errors: ['Manifest contains unsupported fields'] };
  }
  if (manifest.scope !== REVIEWED_SUPPORTED_MANIFEST_SCOPE || manifest.version !== 1) {
    return { complete: false, errors: ['Manifest scope or version is unsupported'] };
  }
  const canonicalCount = manifest.canonicalCount;
  const canonicalSha256 = manifest.canonicalSha256;
  const built = buildReviewedSupportedManifest({
    reviewProvenance: manifest.reviewProvenance,
    entries: manifest.entries,
    sources: manifest.sources,
  });
  if (!built.complete) return built;
  const errors: string[] = [];
  if (canonicalCount !== built.manifest.canonicalCount) {
    errors.push('Manifest canonicalCount does not match its entries');
  }
  if (canonicalSha256 !== built.manifest.canonicalSha256) {
    errors.push('Manifest canonicalSha256 does not match its canonical payload');
  }
  return errors.length > 0 ? { complete: false, errors } : built;
}

type CanonicalReviewedDiscovery =
  | {
      complete: true;
      discovered: number;
      feeds: OracleFeedInsert[];
      upstreamSnapshotEvidence?: ProviderFeedManifestObservedSourceEvidence[];
      errors: [];
    }
  | { complete: false; errors: string[] };

function canonicalizeReviewedDiscovery(
  provider: string,
  discovery: Awaited<ReturnType<ReviewedProviderFeedCollectionRuntimeOptions['discoverFeeds']>>,
  canonicalize: ReviewedProviderFeedCollectionRuntimeOptions['canonicalizeProviderFeeds']
): CanonicalReviewedDiscovery {
  if (!discovery || discovery.provider !== provider || !Array.isArray(discovery.feeds)) {
    return { complete: false, errors: [`${provider} discovery returned an invalid result`] };
  }
  if (
    discovery.upstreamSnapshotEvidence !== undefined &&
    !Array.isArray(discovery.upstreamSnapshotEvidence)
  ) {
    return {
      complete: false,
      errors: [`${provider} upstream snapshot evidence is invalid`],
    };
  }
  if (!Array.isArray(discovery.errors)) {
    return { complete: false, errors: [`${provider} discovery errors are invalid`] };
  }
  if (discovery.errors.some((error) => typeof error !== 'string')) {
    return { complete: false, errors: [`${provider} discovery errors contain a non-string item`] };
  }
  if (discovery.errors.length > 0) return { complete: false, errors: discovery.errors };
  if (
    !Number.isSafeInteger(discovery.discovered) ||
    discovery.discovered !== discovery.feeds.length
  ) {
    return {
      complete: false,
      errors: [`${provider} discovery count does not match returned rows`],
    };
  }
  const completeness = discovery.sourceCompleteness;
  if (
    completeness &&
    (!Number.isSafeInteger(completeness.candidateCount) ||
      completeness.candidateCount < 0 ||
      !Number.isSafeInteger(completeness.acceptedCount) ||
      completeness.acceptedCount !== discovery.feeds.length ||
      !Number.isSafeInteger(completeness.rejectedCount) ||
      completeness.rejectedCount < 0 ||
      completeness.candidateCount !== completeness.acceptedCount + completeness.rejectedCount)
  ) {
    return { complete: false, errors: [`${provider} source candidate accounting is invalid`] };
  }
  const canonical = canonicalize(provider, discovery.feeds, discovery.discovered);
  return canonical.complete
    ? {
        complete: true,
        discovered: discovery.discovered,
        feeds: canonical.feeds,
        upstreamSnapshotEvidence: discovery.upstreamSnapshotEvidence,
        errors: [],
      }
    : { complete: false, errors: canonical.errors };
}

type VerifiedReviewedRows =
  | { complete: true; feeds: OracleFeedInsert[]; errors: [] }
  | { complete: false; errors: string[] };

async function verifyReviewedRows(
  provider: string,
  selectedFeeds: readonly OracleFeedInsert[],
  verify: ReviewedProviderFeedCollectionRuntimeOptions['verifyDiscoveredFeeds'],
  canonicalize: ReviewedProviderFeedCollectionRuntimeOptions['canonicalizeProviderFeeds'],
  getIdentity: ReviewedProviderFeedCollectionRuntimeOptions['feedIdentity']
): Promise<VerifiedReviewedRows> {
  let result: Awaited<ReturnType<typeof verify>>;
  try {
    result = await verify(provider, selectedFeeds);
  } catch (error) {
    return {
      complete: false,
      errors: [
        `${provider} live verification failed: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (
    !result ||
    !Array.isArray(result.verified) ||
    !Number.isSafeInteger(result.failedCount) ||
    result.failedCount !== 0
  ) {
    return {
      complete: false,
      errors: [`${provider} live verification did not validate every reviewed identity`],
    };
  }
  const canonical = canonicalize(provider, result.verified, result.verified.length);
  if (!canonical.complete) return { complete: false, errors: canonical.errors };
  const expected = new Set(selectedFeeds.map(getIdentity));
  const observed = new Set(canonical.feeds.map(getIdentity));
  if (
    expected.size !== observed.size ||
    [...expected].some((identity) => !observed.has(identity))
  ) {
    return {
      complete: false,
      errors: [`${provider} live verification omitted or changed a reviewed identity`],
    };
  }
  return { complete: true, feeds: canonical.feeds, errors: [] };
}

function sameUpstreamProof(
  expected: ProviderFeedManifestUpstreamProof | undefined,
  observed: ProviderFeedManifestUpstreamProof | undefined
): boolean {
  if (!expected || !observed) return false;
  return (
    expected.kind === observed.kind &&
    expected.snapshot.kind === observed.snapshot.kind &&
    expected.snapshot.height === observed.snapshot.height &&
    expected.snapshot.hash === observed.snapshot.hash &&
    sameStringSet(expected.expectedIdentities, observed.expectedIdentities) &&
    sameStringSet(expected.observedIdentities, observed.observedIdentities)
  );
}

/**
 * Collect and live-validate the finite feed set selected by a reviewed
 * manifest. Reviewed subsets do not claim upstream catalogue completeness;
 * unverified entries fail closed, while upstream-complete groups must match
 * their full manifest identity set. Seed rows are captured in memory only.
 */
export async function collectReviewedSupportedProviderFeedCollectionWithAdapters(
  options: ReviewedProviderFeedCollectionRuntimeOptions
): Promise<ReviewedSupportedProviderFeedCollectionResult> {
  const providers: ReviewedProviderFeedCollectionSummary[] = [];
  const feeds: OracleFeedInsert[] = [];
  const errors: string[] = [];
  const verifiedManifest = verifyReviewedSupportedManifest(options.reviewedManifest);
  if (!verifiedManifest.complete) {
    return { complete: false, feeds: [], providers, errors: verifiedManifest.errors };
  }

  const manifest = verifiedManifest.manifest;
  const unverifiedSources = manifest.sources.filter((source) => source.status === 'unverified');
  if (unverifiedSources.length > 0) {
    return {
      complete: false,
      feeds: [],
      providers,
      errors: unverifiedSources.map(
        ({ provider, chainId }) =>
          `${provider} chain ${chainId} is unverified and cannot enter the supported collection`
      ),
    };
  }

  const planByProvider = new Map(options.providerPlan.map((step) => [step.provider, step]));
  for (const source of manifest.sources) {
    if (!planByProvider.has(source.provider)) {
      errors.push(`${source.provider} is not in the supported provider collection plan`);
    }
  }
  if (errors.length > 0) return { complete: false, feeds: [], providers, errors };

  const sourceGroups = manifest.sources;
  const entriesForSource = (provider: string, chainId: number) =>
    manifest.entries.filter((entry) => entry.provider === provider && entry.chainId === chainId);
  const collectSeed = options.collectSeedFeeds;
  const discover = options.discoverFeeds;
  const verify = options.verifyDiscoveredFeeds;
  const twapProviders = new Set(['twap', 'twap-token']);
  const processedTwapSeed = { value: false };

  const fail = (): ReviewedSupportedProviderFeedCollectionResult => ({
    complete: false,
    feeds: [],
    providers,
    errors: errors.length > 0 ? errors : ['Reviewed provider collection was incomplete'],
  });

  const selectManifestRows = (
    source: (typeof sourceGroups)[number],
    canonicalSourceFeeds: readonly OracleFeedInsert[],
    upstreamSnapshotEvidence?: readonly ProviderFeedManifestObservedSourceEvidence[]
  ): OracleFeedInsert[] => {
    const expectedEntries = entriesForSource(source.provider, source.chainId);
    const expectedIdentities = new Set(expectedEntries.map((entry) => entry.identity));
    const chainFeeds = canonicalSourceFeeds.filter((feed) => feed.chain_id === source.chainId);
    const selected = chainFeeds.filter((feed) => expectedIdentities.has(feed.symbol.toUpperCase()));
    const selectedIdentities = selected.map((feed) => feed.symbol.toUpperCase());
    const selectedSet = new Set(selectedIdentities);
    for (const identity of expectedIdentities) {
      if (!selectedSet.has(identity)) {
        errors.push(
          `${source.provider} chain ${source.chainId} omitted reviewed identity ${identity}`
        );
      }
    }
    if (source.status === 'upstream_complete') {
      const observedIdentities = chainFeeds.map((feed) => feed.symbol.toUpperCase());
      if (
        observedIdentities.length !== expectedIdentities.size ||
        observedIdentities.some((identity) => !expectedIdentities.has(identity))
      ) {
        errors.push(
          `${source.provider} chain ${source.chainId} rows do not match its upstream-complete identity set`
        );
      }
      const sourceEvidence = upstreamSnapshotEvidence?.find(
        (item) => item.provider === source.provider && item.chainId === source.chainId
      );
      if (!sameUpstreamProof(source.upstreamProof, sourceEvidence?.proof)) {
        errors.push(
          `${source.provider} chain ${source.chainId} did not return the reviewed fixed-snapshot evidence`
        );
      }
    }
    return selected;
  };

  const canonicalSeed = (
    seed: ProviderSeedCollection,
    provider: string
  ): OracleFeedInsert[] | null => {
    if (
      !seed ||
      seed.provider !== provider ||
      !seed.complete ||
      !Array.isArray(seed.errors) ||
      seed.errors.length > 0 ||
      !Array.isArray(seed.feeds) ||
      !Number.isSafeInteger(seed.discovered) ||
      seed.discovered !== seed.feeds.length
    ) {
      if (Array.isArray(seed?.errors)) errors.push(...seed.errors);
      if (!seed?.complete || seed?.discovered !== seed?.feeds?.length) {
        errors.push(`${provider} seed capture was incomplete`);
      }
      return null;
    }
    const allowedSeedProviders = provider === 'twap' ? twapProviders : new Set([provider]);
    if (
      seed.feeds.some(
        (feed) =>
          !feed || typeof feed.provider !== 'string' || !allowedSeedProviders.has(feed.provider)
      )
    ) {
      errors.push(`${provider} seed capture returned an unexpected provider row`);
      return null;
    }
    const rows = seed.feeds.filter((feed) => allowedSeedProviders.has(feed.provider));
    const normalizedByProvider: OracleFeedInsert[] = [];
    for (const selectedProvider of allowedSeedProviders) {
      const providerRows = rows.filter((feed) => feed.provider === selectedProvider);
      if (providerRows.length === 0) continue;
      const canonical = options.canonicalizeProviderFeeds(
        selectedProvider,
        providerRows,
        providerRows.length
      );
      if (!canonical.complete) errors.push(...canonical.errors);
      else normalizedByProvider.push(...canonical.feeds);
    }
    return errors.length > 0 ? null : normalizedByProvider;
  };

  for (const step of options.providerPlan) {
    const providerGroups = sourceGroups.filter((source) => source.provider === step.provider);
    if (step.mode === 'seed') {
      if (step.provider === 'twap' || step.provider === 'twap-token') {
        if (processedTwapSeed.value) continue;
        processedTwapSeed.value = true;
        const twapGroups = sourceGroups.filter((source) => twapProviders.has(source.provider));
        if (twapGroups.length === 0) continue;
        let seed: ProviderSeedCollection;
        try {
          seed = await collectSeed('twap');
        } catch (error) {
          errors.push(
            `twap seed capture failed: ${error instanceof Error ? error.message : String(error)}`
          );
          return fail();
        }
        const seedFeeds = canonicalSeed(seed, 'twap');
        if (!seedFeeds) return fail();
        for (const source of twapGroups) {
          const providerRows = seedFeeds.filter((feed) => feed.provider === source.provider);
          const selectedRows = selectManifestRows(source, providerRows);
          if (errors.length > 0) return fail();
          feeds.push(...selectedRows);
          providers.push({
            provider: source.provider,
            chainId: source.chainId,
            mode: 'seed',
            discovered: providerRows.length,
            validated: selectedRows.length,
            liveVerified: null,
          });
        }
        continue;
      }

      if (providerGroups.length === 0) continue;
      let seed: ProviderSeedCollection;
      try {
        seed = await collectSeed(step.provider);
      } catch (error) {
        errors.push(
          `${step.provider} seed capture failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return fail();
      }
      const seedFeeds = canonicalSeed(seed, step.provider);
      if (!seedFeeds) return fail();
      for (const source of providerGroups) {
        const providerRows = seedFeeds.filter(
          (feed) => feed.provider === source.provider && feed.chain_id === source.chainId
        );
        const selectedRows = selectManifestRows(source, providerRows);
        if (errors.length > 0) return fail();
        feeds.push(...selectedRows);
        providers.push({
          provider: source.provider,
          chainId: source.chainId,
          mode: 'seed',
          discovered: providerRows.length,
          validated: selectedRows.length,
          liveVerified:
            source.provider === 'pyth' || source.provider === 'stork' || source.provider === 'supra'
              ? selectedRows.length
              : null,
        });
      }
      continue;
    }

    if (providerGroups.length === 0) continue;
    let rawDiscovery: Awaited<ReturnType<typeof options.discoverFeeds>>;
    try {
      rawDiscovery = await discover(step.provider);
    } catch (error) {
      errors.push(
        `${step.provider} discovery failed: ${error instanceof Error ? error.message : String(error)}`
      );
      return fail();
    }
    const canonicalDiscovery = canonicalizeReviewedDiscovery(
      step.provider,
      rawDiscovery,
      options.canonicalizeProviderFeeds
    );
    if (!canonicalDiscovery.complete) {
      errors.push(...canonicalDiscovery.errors);
      return fail();
    }

    const selectedBySource = providerGroups.map((source) => ({
      source,
      rows: selectManifestRows(
        source,
        canonicalDiscovery.feeds,
        canonicalDiscovery.upstreamSnapshotEvidence
      ),
    }));
    if (errors.length > 0) return fail();
    const selectedFeeds = selectedBySource.flatMap(({ rows }) => rows);
    const verified = await verifyReviewedRows(
      step.provider,
      selectedFeeds,
      verify,
      options.canonicalizeProviderFeeds,
      options.feedIdentity
    );
    if (!verified.complete) {
      errors.push(...verified.errors);
      return fail();
    }
    feeds.push(...verified.feeds);
    for (const { source, rows } of selectedBySource) {
      providers.push({
        provider: source.provider,
        chainId: source.chainId,
        mode: 'discover',
        discovered: canonicalDiscovery.feeds.filter((feed) => feed.chain_id === source.chainId)
          .length,
        validated: rows.length,
        liveVerified: rows.length,
      });
    }
  }

  let normalizedFinalFeeds: OracleFeedInsert[];
  try {
    normalizedFinalFeeds = feeds.map(options.normalizeProviderFeed);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return fail();
  }
  const finalIdentities = new Set<string>();
  for (const feed of normalizedFinalFeeds) {
    const identity = options.feedIdentity(feed);
    if (finalIdentities.has(identity)) {
      errors.push(`Provider collection contains duplicate identity ${identity}`);
    }
    finalIdentities.add(identity);
  }
  if (normalizedFinalFeeds.length !== manifest.canonicalCount) {
    errors.push('Provider collection row count does not match reviewed manifest count');
  }
  if (errors.length > 0) {
    return fail();
  }
  normalizedFinalFeeds.sort(options.compareFeeds);
  return {
    complete: true,
    feeds: normalizedFinalFeeds,
    providers,
    manifest,
    canonicalManifestJson: verifiedManifest.canonicalJson,
    errors: [],
  };
}
