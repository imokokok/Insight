/**
 * Database-independent contract for a forward-only provider feed snapshot.
 *
 * This module validates caller-supplied evidence. It does not fetch provider
 * data, read a database, establish upstream completeness, or write a target.
 * A production collector must parse the exact response bytes whose digest is
 * recorded here, derive activeRows from that same parse, and use a trusted
 * clock. This contract cannot establish that correspondence or completeness.
 *
 * Before parsing or materializing projections, callers must cap response bytes,
 * nesting, object key counts, and string lengths. The canonical byte limit is
 * checked after normalization and is not a memory guard. Supply inert data from
 * a trusted parser; do not pass arbitrary caller objects or proxies.
 */

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { SUPRA_PUSH_METHOD } from '@/lib/oracles/constants/reviewedSupraPushFeedCatalog';

// Mirrors the 13-provider runtime discovery list on current main. Band is
// included here because runtime discovery lists it, while the scheduled
// feed-discovery matrix currently omits it. This is a conservative contract set,
// not proof that Band has an approved lifecycle source or scheduled coverage;
// an owner must resolve that mismatch before any completeness claim. This list
// is not wired to runtime discovery and changes require a reviewed policy update.
export const FORWARD_ONLY_FEED_PROVIDER_IDS = Object.freeze([
  'chainlink',
  'pyth',
  'stork',
  'supra',
  'dia',
  'redstone',
  'api3',
  'flare',
  'band',
  'winklink',
  'twap',
  'twap-token',
  'reflector',
] as const);

export type ForwardOnlyFeedProviderId = (typeof FORWARD_ONLY_FEED_PROVIDER_IDS)[number];
export const FORWARD_ONLY_SOURCE_SCHEMA_VERSION = 1 as const;
export const MAX_FORWARD_ONLY_SOURCE_AGE_MS = 24 * 60 * 60 * 1000;

export type CanonicalJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

export interface ForwardOnlyFeedRow {
  /** Stable provider identifier from the required provider set. */
  providerId: ForwardOnlyFeedProviderId;
  /** Provider-native network/deployment scope; never infer from chain_id alone. */
  networkId: string;
  /** Provider-native stable feed key within providerId + networkId. */
  naturalKey: string;
  /** Complete normalized active projection, represented as JSON data only. */
  projection: Readonly<Record<string, unknown>>;
}

export interface ForwardOnlyExcludedCandidate {
  providerId: ForwardOnlyFeedProviderId;
  networkId: string;
  naturalKey: string;
  /** Stable, non-secret reason code; do not place raw provider errors here. */
  reasonCode: string;
}

export interface ForwardOnlyProviderEvidence {
  providerId: ForwardOnlyFeedProviderId;
  state: 'complete' | 'omitted' | 'failed';
  /** Required only when state is omitted; use a stable, non-secret reason code. */
  omissionReason?: string;
  /** Stable source locator; never include an authenticated URL. Required when complete. */
  sourceIdentity?: string;
  /** Source revision or evidence bundle content hash. Required when complete. */
  sourceRevision?: string;
  /** UTC time at which the exact evidence bytes were observed. Required when complete. */
  observedAtUtc?: string;
  /** UTC source-data watermark, not publication time. Required when complete. */
  sourceCutoffUtc?: string;
  /** Candidate count is zero for explicit omissions. */
  candidateCount?: number;
  /** Exact evidence bundle bytes, or a deterministic local omission declaration. */
  responseBytes?: Uint8Array;
}

export interface BuildForwardOnlyFeedSnapshotInput {
  /** Trusted UTC clock value supplied by the eventual caller. */
  asOfUtc: string;
  providers: readonly ForwardOnlyProviderEvidence[];
  activeRows: readonly ForwardOnlyFeedRow[];
  excludedCandidates: readonly ForwardOnlyExcludedCandidate[];
  /** Rejects over-limit row/candidate array lengths before this validator snapshots entries. */
  maxActiveRows: number;
  maxExcludedCandidates: number;
  /** Checks summed response bytes; the collector must enforce a streaming cap before allocation. */
  maxEvidenceBytes: number;
  /** Post-materialization limit on canonical hash-preimage bytes; excludes target-storage envelope/encoding. */
  maxCanonicalPayloadBytes: number;
}

export interface ForwardOnlyProviderManifestEntry {
  providerId: ForwardOnlyFeedProviderId;
  sourceIdentity: string;
  sourceRevision: string;
  observedAtUtc: string;
  sourceCutoffUtc: string;
  candidateCount: number;
  includedCount: number;
  excludedCount: number;
  sourceResponseSha256: string;
}

export interface ForwardOnlyFeedSnapshot {
  schemaVersion: typeof FORWARD_ONLY_SOURCE_SCHEMA_VERSION;
  asOfUtc: string;
  /** Conservative freshness boundary: the oldest provider source cutoff. */
  sourceCutoffUtc: string;
  providerManifest: readonly ForwardOnlyProviderManifestEntry[];
  activeRows: readonly ForwardOnlyFeedRow[];
  excludedCandidates: readonly ForwardOnlyExcludedCandidate[];
  rowCount: number;
  /** Canonical hash-preimage byte count; target storage serialization may be larger. */
  canonicalPayloadBytes: number;
  /** Hash of this source manifest/projection, not a D1 target readback hash. */
  sourceSnapshotSha256: string;
}

/** Complete evidence and projections from one reviewed provider source. */
export interface ForwardOnlyFeedSourceResult {
  providerId: ForwardOnlyFeedProviderId;
  /** Complete provider evidence, including exact response bytes. */
  evidence: ForwardOnlyProviderEvidence;
  activeRows: ForwardOnlyFeedRow[];
  excludedCandidates: ForwardOnlyExcludedCandidate[];
  observations: readonly Omit<FeedPriceObservation, 'registryVersion'>[];
}

export type ForwardOnlyFeedSourceErrorCode =
  | 'invalid-input'
  | 'provider-set-incomplete'
  | 'provider-failed'
  | 'stale-source'
  | 'future-source-time'
  | 'duplicate-natural-key'
  | 'count-mismatch'
  | 'empty-active-projection'
  | 'evidence-budget-exceeded'
  | 'manifest-budget-exceeded'
  | 'unsupported-projection-value'
  | 'cyclic-projection-value'
  | 'input-budget-exceeded'
  | 'projection-too-deep'
  | 'invalid-native-identity';

export class ForwardOnlyFeedSourceContractError extends Error {
  readonly code: ForwardOnlyFeedSourceErrorCode;

  constructor(code: ForwardOnlyFeedSourceErrorCode, message: string) {
    super(message);
    this.name = 'ForwardOnlyFeedSourceContractError';
    this.code = code;
  }
}

const UTC_MILLISECOND_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_SET = new Set<string>(FORWARD_ONLY_FEED_PROVIDER_IDS);
const UTF8_ENCODER = new TextEncoder();
const MAX_PROJECTION_DEPTH = 64;
export const FORWARD_ONLY_OMISSION_SOURCE_REVISION = 'omission-v1';

export type ForwardOnlyOmissionIdentity =
  | { state: 'included' }
  | { state: 'omitted'; reasonCode: string }
  | { state: 'invalid' };

/** Decode the reserved omission identity used by the schema-v1 manifest. */
export function parseForwardOnlyOmissionIdentity(
  sourceIdentity: string
): ForwardOnlyOmissionIdentity {
  if (!sourceIdentity.startsWith('omitted:')) return { state: 'included' };
  const reasonCode = sourceIdentity.slice('omitted:'.length);
  return REASON_CODE_PATTERN.test(reasonCode)
    ? { state: 'omitted', reasonCode }
    : { state: 'invalid' };
}

/**
 * Deterministic bytes for an explicit omission. The legacy D1 column is named
 * source_response_sha256; for omitted providers it stores this local declaration
 * hash, never a hash represented as an upstream response.
 */
export function createForwardOnlyOmissionArtifactBytes(input: {
  providerId: ForwardOnlyFeedProviderId;
  reasonCode: string;
  asOfUtc: string;
  sourceCutoffUtc: string;
}): Uint8Array {
  return UTF8_ENCODER.encode(
    JSON.stringify({
      asOfUtc: input.asOfUtc,
      kind: 'forward-only-provider-omission',
      providerId: input.providerId,
      reasonCode: input.reasonCode,
      schemaVersion: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
      sourceCutoffUtc: input.sourceCutoffUtc,
    })
  );
}

export function createOmittedForwardOnlyProviderEvidence(
  providerId: ForwardOnlyFeedProviderId,
  omissionReason: string
): ForwardOnlyProviderEvidence {
  return { providerId, state: 'omitted', omissionReason };
}

/**
 * Validate and freeze one provider-native source snapshot without touching a
 * database or network. Missing providers, failed probes, stale/future cutoffs,
 * inconsistent counts, duplicate natural keys, invalid JSON data, and budget
 * overruns all fail closed.
 */
export async function buildForwardOnlyFeedSnapshot(
  input: BuildForwardOnlyFeedSnapshotInput
): Promise<ForwardOnlyFeedSnapshot> {
  const rawInput = requireRecord(input, 'snapshot input');
  const asOfUtc = parseUtc(rawInput.asOfUtc, 'asOfUtc');
  const asOfMs = Date.parse(asOfUtc);
  const maxActiveRows = readPositiveSafeInteger(rawInput.maxActiveRows, 'maxActiveRows');
  const maxExcludedCandidates = readNonNegativeSafeInteger(
    rawInput.maxExcludedCandidates,
    'maxExcludedCandidates'
  );
  const maxEvidenceBytes = readPositiveSafeInteger(rawInput.maxEvidenceBytes, 'maxEvidenceBytes');
  const maxCanonicalPayloadBytes = readPositiveSafeInteger(
    rawInput.maxCanonicalPayloadBytes,
    'maxCanonicalPayloadBytes'
  );
  const providers = requireDataArray(
    rawInput.providers,
    'providers',
    FORWARD_ONLY_FEED_PROVIDER_IDS.length
  );
  const activeRows = requireDataArray(rawInput.activeRows, 'activeRows', maxActiveRows);
  const excludedCandidates = requireDataArray(
    rawInput.excludedCandidates,
    'excludedCandidates',
    maxExcludedCandidates
  );

  if (providers.length !== FORWARD_ONLY_FEED_PROVIDER_IDS.length) {
    fail(
      'provider-set-incomplete',
      'every required provider must have exactly one evidence record'
    );
  }

  const observations = new Map<ForwardOnlyFeedProviderId, NormalizedProviderEvidence>();
  const omittedProviders = new Map<ForwardOnlyFeedProviderId, string>();
  const seenProviders = new Set<ForwardOnlyFeedProviderId>();
  let evidenceBytes = 0;

  for (const rawObservation of providers) {
    const observation = requireRecord(rawObservation, 'provider evidence');
    const providerId = parseProviderId(observation.providerId);
    if (seenProviders.has(providerId)) {
      fail('provider-set-incomplete', 'provider evidence contains a duplicate provider');
    }
    seenProviders.add(providerId);
    if (observation.state === 'failed') {
      fail('provider-failed', 'every required provider probe must complete successfully');
    }

    if (observation.state === 'omitted') {
      if (
        typeof observation.omissionReason !== 'string' ||
        !REASON_CODE_PATTERN.test(observation.omissionReason)
      ) {
        fail('invalid-input', 'an omitted provider requires a stable reason code');
      }
      omittedProviders.set(providerId, observation.omissionReason);
      continue;
    }
    if (observation.state !== 'complete') {
      fail('provider-failed', 'provider evidence state is unsupported');
    }

    const sourceIdentity = requireSafeId(observation.sourceIdentity, 'sourceIdentity');
    if (parseForwardOnlyOmissionIdentity(sourceIdentity).state !== 'included') {
      fail('invalid-input', 'a completed provider cannot use the reserved omission identity');
    }
    const sourceRevision = requireSafeId(observation.sourceRevision, 'sourceRevision');
    const observedAtUtc = parseUtc(observation.observedAtUtc, 'observedAtUtc');
    const sourceCutoffUtc = parseUtc(observation.sourceCutoffUtc, 'sourceCutoffUtc');
    const observedAtMs = Date.parse(observedAtUtc);
    const cutoffMs = Date.parse(sourceCutoffUtc);

    if (observedAtMs > asOfMs || cutoffMs > observedAtMs) {
      fail('future-source-time', 'provider observation and cutoff must not be in the future');
    }
    if (asOfMs - cutoffMs > MAX_FORWARD_ONLY_SOURCE_AGE_MS) {
      fail('stale-source', 'provider source cutoff exceeds the 24-hour freshness window');
    }
    assertNonNegativeSafeInteger(observation.candidateCount, 'candidateCount');
    if (
      !(observation.responseBytes instanceof Uint8Array) ||
      observation.responseBytes.byteLength === 0
    ) {
      fail('invalid-input', 'each provider must supply non-empty exact response bytes');
    }

    evidenceBytes += observation.responseBytes.byteLength;
    if (!Number.isSafeInteger(evidenceBytes) || evidenceBytes > maxEvidenceBytes) {
      fail('evidence-budget-exceeded', 'provider response bytes exceed maxEvidenceBytes');
    }

    observations.set(providerId, {
      providerId,
      state: 'complete',
      sourceIdentity,
      sourceRevision,
      observedAtUtc,
      sourceCutoffUtc,
      candidateCount: observation.candidateCount,
      responseBytes: new Uint8Array(observation.responseBytes),
    });
  }

  for (const providerId of FORWARD_ONLY_FEED_PROVIDER_IDS) {
    if (!observations.has(providerId) && !omittedProviders.has(providerId)) {
      fail('provider-set-incomplete', 'a required provider has no source evidence');
    }
  }
  if (observations.size === 0) {
    fail('empty-active-projection', 'at least one provider source must be available');
  }

  const normalizedRows: ForwardOnlyFeedRow[] = [];
  const normalizedExclusions: ForwardOnlyExcludedCandidate[] = [];
  const seenKeys = new Set<string>();
  const includedByProvider = new Map<ForwardOnlyFeedProviderId, number>();
  const excludedByProvider = new Map<ForwardOnlyFeedProviderId, number>();

  for (const rawRow of activeRows) {
    const row = requireRecord(rawRow, 'active row');
    const providerId = parseProviderId(row.providerId);
    const networkId = requireSafeId(row.networkId, 'networkId');
    const naturalKey = requireSafeId(row.naturalKey, 'naturalKey');
    if (!observations.has(providerId)) {
      fail('provider-set-incomplete', 'an active row has no provider evidence');
    }
    if (omittedProviders.has(providerId)) {
      fail('provider-failed', 'an omitted provider cannot have active rows');
    }
    const key = makeNaturalKey(providerId, networkId, naturalKey);
    if (seenKeys.has(key))
      fail('duplicate-natural-key', 'active projection contains a duplicate natural key');
    seenKeys.add(key);

    const projection = normalizeJsonObject(row.projection, 'projection');
    const nativeIdentityIssue = findForwardOnlyNativeIdentityIssue({
      providerId,
      naturalKey,
      projection,
    });
    if (nativeIdentityIssue) fail('invalid-native-identity', nativeIdentityIssue);
    normalizedRows.push({ providerId, naturalKey, projection, networkId });
    includedByProvider.set(providerId, (includedByProvider.get(providerId) ?? 0) + 1);
  }

  for (const rawCandidate of excludedCandidates) {
    const candidate = requireRecord(rawCandidate, 'excluded candidate');
    const providerId = parseProviderId(candidate.providerId);
    const networkId = requireSafeId(candidate.networkId, 'networkId');
    const naturalKey = requireSafeId(candidate.naturalKey, 'naturalKey');
    if (!observations.has(providerId)) {
      fail('provider-set-incomplete', 'an exclusion has no provider evidence');
    }
    if (omittedProviders.has(providerId)) {
      fail('provider-failed', 'an omitted provider cannot have candidate exclusions');
    }
    if (
      typeof candidate.reasonCode !== 'string' ||
      !REASON_CODE_PATTERN.test(candidate.reasonCode)
    ) {
      fail('invalid-input', 'each excluded candidate requires a stable non-secret reason code');
    }
    const key = makeNaturalKey(providerId, networkId, naturalKey);
    if (seenKeys.has(key))
      fail('duplicate-natural-key', 'candidate projection contains a duplicate natural key');
    seenKeys.add(key);

    normalizedExclusions.push({
      providerId,
      networkId,
      naturalKey,
      reasonCode: candidate.reasonCode,
    });
    excludedByProvider.set(providerId, (excludedByProvider.get(providerId) ?? 0) + 1);
  }

  if (normalizedRows.length === 0) {
    fail('empty-active-projection', 'an empty active feed projection is not a successful snapshot');
  }

  let earliestCutoffMs = Number.POSITIVE_INFINITY;
  for (const observation of observations.values()) {
    earliestCutoffMs = Math.min(earliestCutoffMs, Date.parse(observation.sourceCutoffUtc));
  }
  if (!Number.isFinite(earliestCutoffMs)) {
    fail('provider-set-incomplete', 'no completed provider source has a cutoff');
  }
  const sourceCutoffUtc = new Date(earliestCutoffMs).toISOString();
  const manifest: ForwardOnlyProviderManifestEntry[] = [];
  for (const providerId of FORWARD_ONLY_FEED_PROVIDER_IDS) {
    const omissionReason = omittedProviders.get(providerId);
    if (omissionReason) {
      if (
        (includedByProvider.get(providerId) ?? 0) !== 0 ||
        (excludedByProvider.get(providerId) ?? 0) !== 0
      ) {
        fail('count-mismatch', 'omitted provider has projected candidates');
      }
      const responseBytes = createForwardOnlyOmissionArtifactBytes({
        providerId,
        reasonCode: omissionReason,
        asOfUtc,
        sourceCutoffUtc,
      });
      evidenceBytes += responseBytes.byteLength;
      if (!Number.isSafeInteger(evidenceBytes) || evidenceBytes > maxEvidenceBytes) {
        fail('evidence-budget-exceeded', 'provider response bytes exceed maxEvidenceBytes');
      }
      manifest.push({
        providerId,
        sourceIdentity: `omitted:${omissionReason}`,
        sourceRevision: FORWARD_ONLY_OMISSION_SOURCE_REVISION,
        observedAtUtc: asOfUtc,
        sourceCutoffUtc,
        candidateCount: 0,
        includedCount: 0,
        excludedCount: 0,
        sourceResponseSha256: await sha256Hex(responseBytes),
      });
      continue;
    }
    const observation = observations.get(providerId);
    if (!observation) fail('provider-set-incomplete', 'a required provider has no source evidence');
    const includedCount = includedByProvider.get(providerId) ?? 0;
    const excludedCount = excludedByProvider.get(providerId) ?? 0;
    if (includedCount + excludedCount !== observation.candidateCount) {
      fail('count-mismatch', 'provider candidate count differs from included and excluded counts');
    }

    manifest.push({
      providerId,
      sourceIdentity: observation.sourceIdentity,
      sourceRevision: observation.sourceRevision,
      observedAtUtc: observation.observedAtUtc,
      sourceCutoffUtc: observation.sourceCutoffUtc,
      candidateCount: observation.candidateCount,
      includedCount,
      excludedCount,
      sourceResponseSha256: await sha256Hex(observation.responseBytes),
    });
  }

  normalizedRows.sort(compareFeedRows);
  normalizedExclusions.sort(compareExcludedCandidates);
  const hashPayload = {
    schemaVersion: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
    asOfUtc,
    sourceCutoffUtc,
    providerManifest: manifest,
    activeRows: normalizedRows,
    excludedCandidates: normalizedExclusions,
  };
  const canonical = canonicalJson(hashPayload, 'manifest');
  const canonicalBytes = UTF8_ENCODER.encode(canonical);
  if (canonicalBytes.byteLength > maxCanonicalPayloadBytes) {
    fail('manifest-budget-exceeded', 'canonical hash preimage exceeds maxCanonicalPayloadBytes');
  }

  return deepFreeze({
    ...hashPayload,
    rowCount: normalizedRows.length,
    canonicalPayloadBytes: canonicalBytes.byteLength,
    sourceSnapshotSha256: await sha256Hex(canonicalBytes),
  });
}

interface NormalizedProviderEvidence {
  providerId: ForwardOnlyFeedProviderId;
  state: 'complete';
  sourceIdentity: string;
  sourceRevision: string;
  observedAtUtc: string;
  sourceCutoffUtc: string;
  candidateCount: number;
  responseBytes: Uint8Array;
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid-input', `${field} must be a plain data object`);
  }
  let prototype: object | null;
  let keys: PropertyKey[];
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
  } catch {
    fail('invalid-input', `${field} must be readable plain data`);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    fail('invalid-input', `${field} must be a plain data object`);
  }
  if (keys.some((key) => typeof key !== 'string')) {
    fail('invalid-input', `${field} must not contain symbol keys`);
  }
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys as string[]) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail('invalid-input', `${field} must be readable plain data`);
    }
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      fail('invalid-input', `${field} must not contain accessors or non-enumerable values`);
    }
    output[key] = descriptor.value;
  }
  return output;
}

function requireDataArray(value: unknown, field: string, maxLength: number): unknown[] {
  if (!Array.isArray(value)) fail('invalid-input', `${field} must be an array`);
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  } catch {
    fail('invalid-input', `${field} must be readable plain data`);
  }
  const length = lengthDescriptor?.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    fail('invalid-input', `${field} has an invalid length`);
  }
  if (length > maxLength) fail('input-budget-exceeded', `${field} exceeds its declared item limit`);
  let keys: PropertyKey[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    fail('invalid-input', `${field} must be readable plain data`);
  }
  const output = new Array<unknown>(length);
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(0|[1-9][0-9]*)$/.test(key)) {
      fail('invalid-input', `${field} contains a non-index array property`);
    }
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index >= length) {
      fail('invalid-input', `${field} contains an invalid array index`);
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      fail('invalid-input', `${field} must be readable plain data`);
    }
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      fail('invalid-input', `${field} must not contain accessor elements`);
    }
    output[index] = descriptor.value;
  }
  for (let index = 0; index < length; index++) {
    if (!(index in output)) fail('invalid-input', `${field} must not contain sparse entries`);
  }
  return output;
}

function parseProviderId(value: unknown): ForwardOnlyFeedProviderId {
  if (typeof value === 'string' && PROVIDER_SET.has(value))
    return value as ForwardOnlyFeedProviderId;
  fail('invalid-input', 'providerId is not in the versioned provider set');
}

function parseUtc(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UTC_MILLISECOND_PATTERN.test(value)) {
    fail('invalid-input', `${field} must be canonical UTC ISO-8601 with milliseconds`);
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    fail('invalid-input', `${field} is not a valid UTC instant`);
  }
  return value;
}

const EVM_NATIVE_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ACCOUNT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;

function nonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Publish-side native identity gate (architecture §4, §5, §20).
 *
 * Consumer-side verifyRegisteredPriceIdentity is the safety net, not the first
 * line of defense: a row with empty/contradictory native identity must never be
 * written into an active Registry version. Both buildForwardOnlyFeedSnapshot
 * (evidence bundle) and the D1 publisher call this exact validator before write.
 */
type NativeIdentityChecker = (
  address: string,
  naturalKey: string,
  meta: Record<string, unknown>
) => string | null;

const NATIVE_IDENTITY_CHECKERS: Readonly<Record<string, NativeIdentityChecker>> = {
  chainlink: (address, naturalKey) =>
    EVM_NATIVE_ADDRESS_PATTERN.test(address)
      ? naturalKey === address.toLowerCase()
        ? null
        : 'Chainlink EVM naturalKey must equal lowercase proxy address'
      : naturalKey === address && SOLANA_ACCOUNT_PATTERN.test(address)
        ? null
        : 'Chainlink non-EVM address must be a base58 account equal to naturalKey',
  pyth: (_address, naturalKey, meta) => {
    if (!nonBlankString(meta.feedId)) return 'Pyth row lacks metadata.feedId';
    const keyHex = naturalKey.replace(/^0x/i, '').toLowerCase();
    const feedHex = meta.feedId.replace(/^0x/i, '').toLowerCase();
    return /^[0-9a-f]{16,64}$/.test(keyHex) && keyHex === feedHex
      ? null
      : 'Pyth naturalKey and metadata.feedId hex identifiers do not match';
  },
  dia: (address, naturalKey, meta) =>
    nonBlankString(meta.blockchain) && naturalKey === `${meta.blockchain}/${address.toLowerCase()}`
      ? null
      : 'DIA naturalKey must equal <metadata.blockchain>/<lowercase address>',
  band: (address, naturalKey, meta) =>
    meta.signalId === address && naturalKey === address
      ? null
      : 'Band signalId, address and naturalKey must all match',
  flare: (address, naturalKey, meta) =>
    meta.feedId === address && naturalKey === address
      ? null
      : 'Flare feedId, address and naturalKey must all match',
  api3: (address, naturalKey, meta) =>
    EVM_NATIVE_ADDRESS_PATTERN.test(address) &&
    naturalKey === address.toLowerCase() &&
    nonBlankString(meta.dapiName)
      ? null
      : 'API3 row requires hex proxy address, lowercase naturalKey and metadata.dapiName',
  redstone: (address, naturalKey, meta) =>
    EVM_NATIVE_ADDRESS_PATTERN.test(address) &&
    naturalKey === address.toLowerCase() &&
    typeof meta.contractAddress === 'string' &&
    meta.contractAddress.toLowerCase() === address.toLowerCase()
      ? null
      : 'RedStone Push row requires lowercase hex naturalKey matching address and metadata.contractAddress',
  supra: (address, naturalKey, meta) => {
    const pairIndex = meta.pairIndex;
    if (typeof pairIndex !== 'number' || !Number.isSafeInteger(pairIndex) || pairIndex < 0) {
      return 'Supra row requires non-negative integer metadata.pairIndex';
    }
    if (naturalKey === `pair:${pairIndex}` && address === naturalKey) return null;
    if (
      EVM_NATIVE_ADDRESS_PATTERN.test(address) &&
      typeof meta.contractAddress === 'string' &&
      EVM_NATIVE_ADDRESS_PATTERN.test(meta.contractAddress) &&
      meta.contractAddress.toLowerCase() === address.toLowerCase() &&
      meta.method === SUPRA_PUSH_METHOD &&
      naturalKey === `${address.toLowerCase()}:${pairIndex}`
    ) {
      return null;
    }
    return 'Supra row requires naturalKey/address pair:<pairIndex> (DORA) or <lowercase contractAddress>:<pairIndex> with matching EVM contractAddress and metadata.method (on-chain push)';
  },
  reflector: (address, naturalKey, meta) =>
    meta.contractId === address &&
    naturalKey.startsWith(`${address}:`) &&
    naturalKey.length > address.length + 1
      ? null
      : 'Reflector row requires metadata.contractId=address and naturalKey=<contractId>:<symbol>',
  'twap-token': (address, naturalKey, meta) =>
    EVM_NATIVE_ADDRESS_PATTERN.test(address) &&
    naturalKey.toLowerCase() === address.toLowerCase() &&
    nonBlankString(meta.token0) &&
    nonBlankString(meta.token1) &&
    typeof meta.fee === 'number' &&
    Number.isSafeInteger(meta.fee)
      ? null
      : 'twap-token row requires pool address naturalKey and token0/token1/fee pool metadata',
  winklink: (address, naturalKey, meta) =>
    meta.aggregatorAddress === address && naturalKey === address && address.length >= 20
      ? null
      : 'WINkLink aggregatorAddress, address and naturalKey must all match',
};

export function findForwardOnlyNativeIdentityIssue(row: {
  providerId: string;
  naturalKey: string;
  projection: Readonly<Record<string, unknown>>;
}): string | null {
  const { providerId, naturalKey, projection } = row;
  const address = projection.address;
  if (!nonBlankString(address) || address.trim() !== address || address.length > 1_024) {
    return `${providerId} projection.address must be a non-empty trimmed native identifier`;
  }
  const metadata = projection.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return `${providerId} projection.metadata must be an object carrying native identity`;
  }
  const checker = NATIVE_IDENTITY_CHECKERS[providerId];
  if (!checker) return `Provider ${providerId} has no reviewed native identity publish contract`;
  return checker(address, naturalKey, metadata as Record<string, unknown>);
}

function requireSafeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value !== value.trim() || !SAFE_ID_PATTERN.test(value)) {
    fail('invalid-input', `${field} must be a stable, non-secret identifier`);
  }
  return value;
}

function assertPositiveSafeInteger(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail('invalid-input', `${field} must be a positive safe integer`);
  }
}

function assertNonNegativeSafeInteger(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail('invalid-input', `${field} must be a non-negative safe integer`);
  }
}

function readPositiveSafeInteger(value: unknown, field: string): number {
  assertPositiveSafeInteger(value, field);
  return value;
}

function readNonNegativeSafeInteger(value: unknown, field: string): number {
  assertNonNegativeSafeInteger(value, field);
  return value;
}

function normalizeJsonObject(
  value: unknown,
  field: string
): Readonly<Record<string, CanonicalJsonValue>> {
  const normalized = normalizeJsonValue(value, field);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
    fail('unsupported-projection-value', `${field} must be a JSON object`);
  }
  return normalized as Readonly<Record<string, CanonicalJsonValue>>;
}

function normalizeJsonValue(
  value: unknown,
  path: string,
  ancestors = new WeakSet<object>(),
  depth = 0
): CanonicalJsonValue {
  if (depth > MAX_PROJECTION_DEPTH)
    fail('projection-too-deep', `${path} exceeds the projection depth limit`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      fail('unsupported-projection-value', `${path} contains a non-finite number`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value))
      fail('cyclic-projection-value', `${path} contains a circular reference`);
    ancestors.add(value);
    try {
      const output: CanonicalJsonValue[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!(index in value))
          fail('unsupported-projection-value', `${path} contains a sparse array`);
        output.push(normalizeJsonValue(value[index], `${path}[${index}]`, ancestors, depth + 1));
      }
      return output;
    } finally {
      ancestors.delete(value);
    }
  }
  if (!value || typeof value !== 'object') {
    fail('unsupported-projection-value', `${path} contains a non-JSON value`);
  }

  if (ancestors.has(value))
    fail('cyclic-projection-value', `${path} contains a circular reference`);
  ancestors.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      fail('unsupported-projection-value', `${path} contains a non-plain object`);
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) {
      fail('unsupported-projection-value', `${path} contains a symbol key`);
    }
    const output: Record<string, CanonicalJsonValue> = Object.create(null) as Record<
      string,
      CanonicalJsonValue
    >;
    for (const key of (keys as string[]).sort(compareText)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        fail('unsupported-projection-value', `${path} contains a getter or non-enumerable value`);
      }
      output[key] = normalizeJsonValue(descriptor.value, `${path}.${key}`, ancestors, depth + 1);
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}
function canonicalJson(value: unknown, path: string): string {
  const serialized = JSON.stringify(normalizeJsonValue(value, path));
  if (typeof serialized !== 'string')
    fail('unsupported-projection-value', `${path} cannot be serialized`);
  return serialized;
}

function makeNaturalKey(
  providerId: ForwardOnlyFeedProviderId,
  networkId: string,
  naturalKey: string
): string {
  return JSON.stringify([providerId, networkId, naturalKey]);
}

function compareFeedRows(left: ForwardOnlyFeedRow, right: ForwardOnlyFeedRow): number {
  return (
    compareText(left.providerId, right.providerId) ||
    compareText(left.networkId, right.networkId) ||
    compareText(left.naturalKey, right.naturalKey)
  );
}

function compareExcludedCandidates(
  left: ForwardOnlyExcludedCandidate,
  right: ForwardOnlyExcludedCandidate
): number {
  return (
    compareText(left.providerId, right.providerId) ||
    compareText(left.networkId, right.networkId) ||
    compareText(left.naturalKey, right.naturalKey)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) fail('invalid-input', 'Web Crypto SHA-256 is unavailable');
  const buffer = new ArrayBuffer(value.byteLength);
  new Uint8Array(buffer).set(value);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function fail(code: ForwardOnlyFeedSourceErrorCode, message: string): never {
  throw new ForwardOnlyFeedSourceContractError(code, message);
}
