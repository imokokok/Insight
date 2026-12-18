import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

import {
  createForwardOnlyOmissionArtifactBytes,
  FORWARD_ONLY_FEED_PROVIDER_IDS,
  FORWARD_ONLY_OMISSION_SOURCE_REVISION,
  FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
  parseForwardOnlyOmissionIdentity,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';
import type { ForwardOnlyFeedProviderId } from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';
import type { OracleFeed } from '@/lib/supabase/queries';

export const FEED_REGISTRY_BINDING_NAME = 'INSIGHT_TIMESERIES';
export const FEED_REGISTRY_KEY = 'active-oracle-feeds';
export const FEED_REGISTRY_FORMAT_VERSION = 1;
export const FEED_REGISTRY_LEGACY_TARGET_SCHEMA_VERSION = 1;
/** Newest target schema emitted by the forward-only publisher. */
export const FEED_REGISTRY_TARGET_SCHEMA_VERSION = 2;
export const FEED_REGISTRY_PAGE_SIZE = 500;
export const FEED_REGISTRY_MAX_ROWS = 10_000;
export const FEED_REGISTRY_DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const FEED_REGISTRY_MAX_ROW_METADATA_BYTES = 32 * 1_024;
export const FEED_REGISTRY_MAX_CANONICAL_BYTES = 16 * 1_024 * 1_024;

type FeedRegistryWorkerBindingResolver = () => unknown | Promise<unknown>;

let feedRegistryWorkerBindingResolver: FeedRegistryWorkerBindingResolver | undefined;

/** Install the Worker-only binding lookup from the Worker entrypoint. */
export function installFeedRegistryWorkerBindingResolver(
  resolver: FeedRegistryWorkerBindingResolver
): void {
  if (typeof resolver !== 'function') {
    throw new TypeError('feed registry Worker binding resolver must be a function');
  }
  feedRegistryWorkerBindingResolver = resolver;
}

/** Resolve the same Worker binding for other D1 consumers. */
export async function resolveFeedRegistryWorkerBinding(): Promise<unknown> {
  return feedRegistryWorkerBindingResolver ? await feedRegistryWorkerBindingResolver() : null;
}

const MAX_METADATA_DEPTH = 32;
const MAX_METADATA_NODES_PER_ROW = 10_000;

const ACTIVE_VERSION_SQL = `SELECT
    state.active_version AS active_version,
    version.format_version AS format_version,
    version.target_schema_version AS target_schema_version,
    version.published_at_ms AS published_at_ms,
    version.row_count AS row_count,
    version.canonical_rows_sha256 AS canonical_rows_sha256,
    version.source_cutoff_utc AS source_cutoff_utc
  FROM feed_registry_state AS state
  INNER JOIN feed_registry_versions AS version
    ON version.registry_key = state.registry_key
   AND version.version = state.active_version
  WHERE state.registry_key = ?
  LIMIT 1`;

const FEED_PAGE_SQL = `SELECT
    row_ordinal,
    provider,
    symbol,
    chain_id,
    address,
    name,
    decimals,
    category,
    is_active,
    source,
    metadata_json
  FROM feed_registry_rows
  WHERE registry_key = ? AND version = ? AND row_ordinal > ?
  ORDER BY row_ordinal ASC
  LIMIT ?`;

const V2_VERSION_SQL = `SELECT
    version, format_version, source_schema_version, target_schema_version,
    canonical_payload_bytes, as_of_utc, published_at_ms, source_cutoff_utc,
    provider_count, row_count, excluded_count, source_snapshot_sha256,
    canonical_rows_sha256
  FROM feed_registry_versions
  WHERE registry_key = ? AND version = ?
  LIMIT 1`;

const V2_MANIFEST_SQL = `SELECT
    manifest_ordinal, provider_id, source_identity, source_revision,
    observed_at_utc, source_cutoff_utc, candidate_count, included_count,
    excluded_count, source_response_sha256
  FROM feed_registry_provider_manifest
  WHERE registry_key = ? AND version = ?
  ORDER BY manifest_ordinal ASC
  LIMIT ?`;

const V2_FEED_PAGE_SQL = `SELECT
    row_ordinal, provider_id, network_id, natural_key, projection_json
  FROM feed_registry_rows
  WHERE registry_key = ? AND version = ? AND row_ordinal >= ?
  ORDER BY row_ordinal ASC
  LIMIT ?`;

const V2_EXCLUDED_PAGE_SQL = `SELECT
    excluded_ordinal, provider_id, network_id, natural_key, reason_code
  FROM feed_registry_excluded_candidates
  WHERE registry_key = ? AND version = ? AND excluded_ordinal >= ?
  ORDER BY excluded_ordinal ASC
  LIMIT ?`;

const activeFeedSchema = z
  .object({
    provider: z.string().trim().min(1).max(128),
    symbol: z.string().trim().min(1).max(256),
    chain_id: z.number().int().min(0).max(2_147_483_647),
    address: z.string().max(1_024),
    name: z.string().max(1_024),
    decimals: z.number().int().min(0).max(255),
    category: z.string().max(128),
    is_active: z.literal(true),
    source: z.string().max(256),
    metadata: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)])
    );
  }
  return value;
}

/**
 * Hash the normalized D1 feed projection. The D1 publisher must compute
 * canonical_rows_sha256 with this exact projection and canonicalization; the
 * source Turso snapshot hash covers additional optional OracleFeed fields and
 * must not be copied into D1 version metadata.
 */
export function canonicalFeedRegistryHash(feeds: readonly OracleFeed[]): string {
  const validated = z.array(activeFeedSchema).max(FEED_REGISTRY_MAX_ROWS).parse(feeds);
  const sorted = [...validated].sort((left, right) => {
    const leftKey = `${left.provider}\u0000${left.symbol}\u0000${left.chain_id}`;
    const rightKey = `${right.provider}\u0000${right.symbol}\u0000${right.chain_id}`;
    return leftKey.localeCompare(rightKey);
  });
  const payload = JSON.stringify(canonicalize({ feeds: sorted }));
  const bytes = new TextEncoder().encode(payload);
  if (bytes.byteLength > FEED_REGISTRY_MAX_CANONICAL_BYTES) {
    throw new FeedRegistryUnavailableError('canonical registry exceeds the supported byte budget');
  }
  return bytesToHex(sha256(bytes));
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>;
}

export interface D1SessionLike {
  prepare(sql: string): D1PreparedStatementLike;
  batch?<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[]
  ): Promise<Array<{ results: T[]; success: boolean }>>;
}

export interface D1FeedRegistryDatabaseLike {
  withSession(bookmark?: string): D1SessionLike;
}

export interface ActiveFeedRegistrySnapshot {
  feeds: OracleFeed[];
  /** Provider inclusion and omission status, present for forward-only snapshots. */
  providerStatuses?: FeedRegistryProviderStatus[];
  version: string;
  versionHash: string;
  publishedAtMs: number;
  freshnessDeadlineMs: number;
  sourceCutoffUtc: string;
  targetSchemaVersion: number;
}

export interface FeedRegistryProviderStatus {
  providerId: ForwardOnlyFeedProviderId;
  state: 'included' | 'omitted';
  reasonCode?: string;
}

export interface ReadActiveFeedRegistryOptions {
  nowMs?: number;
  maxAgeMs?: number;
  pageSize?: number;
  maxRows?: number;
}

export class FeedRegistryUnavailableError extends Error {
  readonly code = 'D1_FEED_REGISTRY_UNAVAILABLE';

  constructor(reason: string, cause?: unknown) {
    super(`D1 feed registry unavailable: ${reason}`, { cause });
    this.name = 'FeedRegistryUnavailableError';
  }
}

interface ActiveVersionRow extends Record<string, unknown> {
  active_version: unknown;
  format_version: unknown;
  target_schema_version: unknown;
  published_at_ms: unknown;
  row_count: unknown;
  canonical_rows_sha256: unknown;
  source_cutoff_utc: unknown;
}

interface FeedRow extends Record<string, unknown> {
  row_ordinal: unknown;
  provider: unknown;
  symbol: unknown;
  chain_id: unknown;
  address: unknown;
  name: unknown;
  decimals: unknown;
  category: unknown;
  is_active: unknown;
  source: unknown;
  metadata_json: unknown;
}

function fail(reason: string): never {
  throw new FeedRegistryUnavailableError(reason);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseMetadata(value: unknown): Record<string, unknown> | null {
  if (value === null) return null;
  if (typeof value !== 'string') return fail('metadata_json is not text or null');
  if (value.length > FEED_REGISTRY_MAX_ROW_METADATA_BYTES) {
    return fail('metadata_json exceeds the per-row byte budget');
  }
  if (new TextEncoder().encode(value).byteLength > FEED_REGISTRY_MAX_ROW_METADATA_BYTES) {
    return fail('metadata_json exceeds the per-row byte budget');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new FeedRegistryUnavailableError('metadata_json is invalid JSON', error);
  }
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('metadata_json must decode to an object or null');
  }
  const stack: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 0 }];
  let nodeCount = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_METADATA_DEPTH) return fail('metadata_json nesting is too deep');
    if (typeof current.value === 'number' && !Number.isFinite(current.value)) {
      return fail('metadata_json contains a non-finite number');
    }
    if (!current.value || typeof current.value !== 'object') continue;
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    nodeCount += children.length;
    if (nodeCount > MAX_METADATA_NODES_PER_ROW) {
      return fail('metadata_json contains too many values');
    }
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
  return parsed as Record<string, unknown>;
}

function parseFeedRow(row: FeedRow): { ordinal: number; feed: OracleFeed } {
  if (!isSafeInteger(row.row_ordinal) || row.row_ordinal < 0) return fail('row_ordinal is invalid');
  if (
    typeof row.provider !== 'string' ||
    typeof row.symbol !== 'string' ||
    !isSafeInteger(row.chain_id) ||
    typeof row.address !== 'string' ||
    typeof row.name !== 'string' ||
    !isSafeInteger(row.decimals) ||
    typeof row.category !== 'string' ||
    typeof row.source !== 'string'
  ) {
    return fail('feed row has invalid static fields');
  }
  if (
    row.provider.trim() !== row.provider ||
    row.symbol.trim() !== row.symbol ||
    row.provider.length === 0 ||
    row.symbol.length === 0
  ) {
    return fail('provider and symbol must be non-empty canonical strings');
  }
  if (row.is_active !== 1 && row.is_active !== true)
    return fail('inactive feed row in active version');
  const feed: OracleFeed = {
    provider: row.provider,
    symbol: row.symbol,
    chain_id: row.chain_id,
    address: row.address,
    name: row.name,
    decimals: row.decimals,
    category: row.category,
    is_active: true,
    source: row.source,
    metadata: parseMetadata(row.metadata_json),
  };
  return { ordinal: row.row_ordinal, feed };
}

function validateVersionRow(
  row: ActiveVersionRow | null,
  {
    nowMs,
    maxAgeMs,
    maxRows,
  }: Required<Pick<ReadActiveFeedRegistryOptions, 'nowMs' | 'maxAgeMs' | 'maxRows'>>
): {
  version: string;
  publishedAtMs: number;
  rowCount: number;
  hash: string;
  freshnessDeadlineMs: number;
  sourceCutoffUtc: string;
  targetSchemaVersion: number;
} {
  if (!row) return fail('active version pointer is missing or references no version metadata');
  if (
    typeof row.active_version !== 'string' ||
    row.active_version.length === 0 ||
    row.active_version.length > 128
  ) {
    return fail('active version is invalid');
  }
  if (row.format_version !== FEED_REGISTRY_FORMAT_VERSION)
    return fail('unsupported feed row format version');
  if (
    row.target_schema_version !== FEED_REGISTRY_LEGACY_TARGET_SCHEMA_VERSION &&
    row.target_schema_version !== FEED_REGISTRY_TARGET_SCHEMA_VERSION
  )
    return fail('unsupported target schema version');
  if (!isSafeInteger(row.published_at_ms) || row.published_at_ms < 0)
    return fail('publication time is invalid');
  if (!isSafeInteger(row.row_count) || row.row_count < 0 || row.row_count > maxRows) {
    return fail('row count is outside the supported bound');
  }
  if (
    typeof row.canonical_rows_sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.canonical_rows_sha256)
  ) {
    return fail('canonical rows hash is invalid');
  }
  if (
    typeof row.source_cutoff_utc !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.source_cutoff_utc)
  ) {
    return fail('source cutoff is not a UTC timestamp');
  }
  const sourceCutoffMs = Date.parse(row.source_cutoff_utc);
  if (
    !Number.isFinite(sourceCutoffMs) ||
    new Date(sourceCutoffMs).toISOString() !== row.source_cutoff_utc ||
    sourceCutoffMs > row.published_at_ms ||
    sourceCutoffMs > nowMs
  ) {
    return fail('source cutoff is invalid or in the future');
  }
  const ageMs = nowMs - row.published_at_ms;
  if (ageMs < 0 || ageMs > maxAgeMs) return fail('active feed registry is stale or future-dated');
  const sourceAgeMs = nowMs - sourceCutoffMs;
  if (sourceAgeMs < 0 || sourceAgeMs > maxAgeMs) {
    return fail('active feed registry source snapshot is stale or future-dated');
  }
  return {
    version: row.active_version,
    publishedAtMs: row.published_at_ms,
    rowCount: row.row_count,
    hash: row.canonical_rows_sha256,
    freshnessDeadlineMs: Math.min(row.published_at_ms, sourceCutoffMs) + maxAgeMs,
    sourceCutoffUtc: row.source_cutoff_utc,
    targetSchemaVersion: row.target_schema_version,
  };
}

interface V2VersionRow extends Record<string, unknown> {
  version: unknown;
  format_version: unknown;
  source_schema_version: unknown;
  target_schema_version: unknown;
  canonical_payload_bytes: unknown;
  as_of_utc: unknown;
  published_at_ms: unknown;
  source_cutoff_utc: unknown;
  provider_count: unknown;
  row_count: unknown;
  excluded_count: unknown;
  source_snapshot_sha256: unknown;
  canonical_rows_sha256: unknown;
}

interface V2ManifestRow extends Record<string, unknown> {
  manifest_ordinal: unknown;
  provider_id: unknown;
  source_identity: unknown;
  source_revision: unknown;
  observed_at_utc: unknown;
  source_cutoff_utc: unknown;
  candidate_count: unknown;
  included_count: unknown;
  excluded_count: unknown;
  source_response_sha256: unknown;
}

interface V2FeedRow extends Record<string, unknown> {
  row_ordinal: unknown;
  provider_id: unknown;
  network_id: unknown;
  natural_key: unknown;
  projection_json: unknown;
}

interface V2ExcludedRow extends Record<string, unknown> {
  excluded_ordinal: unknown;
  provider_id: unknown;
  network_id: unknown;
  natural_key: unknown;
  reason_code: unknown;
}

interface V2ManifestEntry {
  providerId: (typeof FORWARD_ONLY_FEED_PROVIDER_IDS)[number];
  sourceIdentity: string;
  sourceRevision: string;
  observedAtUtc: string;
  sourceCutoffUtc: string;
  candidateCount: number;
  includedCount: number;
  excludedCount: number;
  sourceResponseSha256: string;
}

interface V2ActiveRow {
  providerId: (typeof FORWARD_ONLY_FEED_PROVIDER_IDS)[number];
  networkId: string;
  naturalKey: string;
  projection: z.infer<typeof activeFeedSchema>;
}

interface V2ExcludedCandidate {
  providerId: (typeof FORWARD_ONLY_FEED_PROVIDER_IDS)[number];
  networkId: string;
  naturalKey: string;
  reasonCode: string;
}

interface V2VersionMetadata {
  asOfUtc: string;
  canonicalPayloadBytes: number;
  excludedCount: number;
  sourceSnapshotSha256: string;
}

const MAX_V2_CANONICAL_BYTES = 16 * 1_024 * 1_024;
const SAFE_V2_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const SAFE_V2_REASON = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UTC_MILLIS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const V2_PROVIDER_SET = new Set<string>(FORWARD_ONLY_FEED_PROVIDER_IDS);

function compareV2Text(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalizeV2(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeV2);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => compareV2Text(left, right))
        .map(([key, child]) => [key, canonicalizeV2(child)])
    );
  }
  if (typeof value === 'number' && Object.is(value, -0)) return 0;
  return value;
}

function canonicalJsonV2(value: unknown): string {
  const encoded = JSON.stringify(canonicalizeV2(value));
  if (typeof encoded !== 'string') return fail('schema-v2 payload is not canonical JSON');
  return encoded;
}

function sha256Hex(value: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(value)));
}

function requireSafeV2Id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_V2_ID.test(value)) {
    return fail(`${label} is invalid`);
  }
  return value;
}

function requireCanonicalUtc(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UTC_MILLIS.test(value)) {
    return fail(`${label} is not a UTC timestamp`);
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    return fail(`${label} is not a canonical UTC instant`);
  }
  return value;
}

function requireV2Count(value: unknown, label: string, maximum: number): number {
  if (!isSafeInteger(value) || value < 0 || value > maximum) {
    return fail(`${label} is outside its supported bound`);
  }
  return value;
}

function readV2VersionMetadata(
  row: V2VersionRow | null,
  active: ReturnType<typeof validateVersionRow>,
  nowMs: number,
  maxAgeMs: number,
  maxRows: number
): V2VersionMetadata {
  if (!row) return fail('schema-v2 version metadata is missing');
  if (
    row.version !== active.version ||
    row.format_version !== FEED_REGISTRY_FORMAT_VERSION ||
    row.source_schema_version !== FORWARD_ONLY_SOURCE_SCHEMA_VERSION ||
    row.target_schema_version !== FEED_REGISTRY_TARGET_SCHEMA_VERSION ||
    row.published_at_ms !== active.publishedAtMs ||
    row.row_count !== active.rowCount ||
    row.canonical_rows_sha256 !== active.hash ||
    row.source_cutoff_utc !== active.sourceCutoffUtc
  ) {
    return fail('schema-v2 version metadata disagrees with the active pointer');
  }
  if (!isSafeInteger(row.published_at_ms) || row.published_at_ms < 0) {
    return fail('schema-v2 publication time is invalid');
  }
  if (row.provider_count !== FORWARD_ONLY_FEED_PROVIDER_IDS.length) {
    return fail('schema-v2 provider count is unsupported');
  }
  const excludedCount = requireV2Count(row.excluded_count, 'excluded_count', 10_000);
  if (!isSafeInteger(row.row_count) || row.row_count < 1 || row.row_count > maxRows) {
    return fail('schema-v2 row count is outside the supported bound');
  }
  const canonicalPayloadBytes = requireV2Count(
    row.canonical_payload_bytes,
    'canonical_payload_bytes',
    MAX_V2_CANONICAL_BYTES
  );
  if (canonicalPayloadBytes < 1) return fail('schema-v2 payload byte count is empty');
  if (
    typeof row.source_snapshot_sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.source_snapshot_sha256)
  ) {
    return fail('schema-v2 source snapshot hash is invalid');
  }
  const asOfUtc = requireCanonicalUtc(row.as_of_utc, 'as_of_utc');
  const asOfMs = Date.parse(asOfUtc);
  const cutoffMs = Date.parse(active.sourceCutoffUtc);
  if (
    asOfMs > active.publishedAtMs ||
    cutoffMs > asOfMs ||
    asOfMs > nowMs ||
    nowMs - asOfMs > maxAgeMs
  ) {
    return fail('schema-v2 source observation time is stale or invalid');
  }
  return {
    asOfUtc,
    canonicalPayloadBytes,
    excludedCount,
    sourceSnapshotSha256: row.source_snapshot_sha256,
  };
}

function parseV2Manifest(
  rows: unknown[],
  asOfUtc: string,
  snapshotSourceCutoffUtc: string
): V2ManifestEntry[] {
  if (rows.length !== FORWARD_ONLY_FEED_PROVIDER_IDS.length) {
    return fail('schema-v2 provider manifest count differs from the required provider set');
  }
  const asOfMs = Date.parse(asOfUtc);
  return rows.map((raw, ordinal) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('schema-v2 provider manifest contains an invalid row');
    }
    const row = raw as V2ManifestRow;
    const providerId = row.provider_id;
    if (
      row.manifest_ordinal !== ordinal ||
      providerId !== FORWARD_ONLY_FEED_PROVIDER_IDS[ordinal]
    ) {
      return fail('schema-v2 provider manifest order or membership is invalid');
    }
    const sourceIdentity = requireSafeV2Id(row.source_identity, 'source_identity');
    const sourceRevision = requireSafeV2Id(row.source_revision, 'source_revision');
    const observedAtUtc = requireCanonicalUtc(row.observed_at_utc, 'observed_at_utc');
    const providerSourceCutoffUtc = requireCanonicalUtc(
      row.source_cutoff_utc,
      'provider source_cutoff_utc'
    );
    const candidateCount = requireV2Count(row.candidate_count, 'candidate_count', 20_000);
    const includedCount = requireV2Count(row.included_count, 'included_count', 10_000);
    const excludedCount = requireV2Count(row.excluded_count, 'provider excluded_count', 10_000);
    if (
      candidateCount !== includedCount + excludedCount ||
      Date.parse(observedAtUtc) > asOfMs ||
      Date.parse(providerSourceCutoffUtc) > Date.parse(observedAtUtc)
    ) {
      return fail('schema-v2 provider source evidence is inconsistent');
    }
    if (
      typeof row.source_response_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(row.source_response_sha256)
    ) {
      return fail('schema-v2 provider response hash is invalid');
    }
    const omission = parseForwardOnlyOmissionIdentity(sourceIdentity);
    if (omission.state === 'invalid') {
      return fail('schema-v2 provider omission identity is invalid');
    }
    if (omission.state === 'omitted') {
      const omissionBytes = createForwardOnlyOmissionArtifactBytes({
        providerId: providerId as V2ManifestEntry['providerId'],
        reasonCode: omission.reasonCode,
        asOfUtc,
        sourceCutoffUtc: snapshotSourceCutoffUtc,
      });
      if (
        sourceRevision !== FORWARD_ONLY_OMISSION_SOURCE_REVISION ||
        observedAtUtc !== asOfUtc ||
        providerSourceCutoffUtc !== snapshotSourceCutoffUtc ||
        candidateCount !== 0 ||
        includedCount !== 0 ||
        excludedCount !== 0 ||
        row.source_response_sha256 !== bytesToHex(sha256(omissionBytes))
      ) {
        return fail('schema-v2 provider omission declaration is inconsistent');
      }
    }
    return {
      providerId: providerId as V2ManifestEntry['providerId'],
      sourceIdentity,
      sourceRevision,
      observedAtUtc,
      sourceCutoffUtc: providerSourceCutoffUtc,
      candidateCount,
      includedCount,
      excludedCount,
      sourceResponseSha256: row.source_response_sha256,
    };
  });
}

function parseV2ActiveRow(row: V2FeedRow, ordinal: number): V2ActiveRow {
  if (row.row_ordinal !== ordinal) return fail('schema-v2 row ordinals are not contiguous');
  const providerId = row.provider_id;
  if (typeof providerId !== 'string' || !V2_PROVIDER_SET.has(providerId)) {
    return fail('schema-v2 row has an unsupported provider');
  }
  const networkId = requireSafeV2Id(row.network_id, 'network_id');
  const naturalKey = requireSafeV2Id(row.natural_key, 'natural_key');
  if (typeof row.projection_json !== 'string' || row.projection_json.length > 262_144) {
    return fail('schema-v2 row projection is invalid or oversized');
  }
  let projectionValue: unknown;
  try {
    projectionValue = JSON.parse(row.projection_json);
  } catch (error) {
    throw new FeedRegistryUnavailableError('schema-v2 row projection is invalid JSON', error);
  }
  let projection: z.infer<typeof activeFeedSchema>;
  try {
    projection = activeFeedSchema.parse(projectionValue);
  } catch (error) {
    throw new FeedRegistryUnavailableError('schema-v2 row projection is invalid', error);
  }
  if (projection.provider !== providerId || canonicalJsonV2(projection) !== row.projection_json) {
    return fail('schema-v2 row projection does not match its canonical identity');
  }
  const metadata = parseMetadata(JSON.stringify(projection.metadata));
  return {
    providerId: providerId as V2ActiveRow['providerId'],
    networkId,
    naturalKey,
    projection: { ...projection, metadata },
  };
}

function parseV2ExcludedRow(row: V2ExcludedRow, ordinal: number): V2ExcludedCandidate {
  if (row.excluded_ordinal !== ordinal) {
    return fail('schema-v2 excluded candidate ordinals are not contiguous');
  }
  const providerId = row.provider_id;
  if (typeof providerId !== 'string' || !V2_PROVIDER_SET.has(providerId)) {
    return fail('schema-v2 excluded candidate has an unsupported provider');
  }
  const networkId = requireSafeV2Id(row.network_id, 'excluded network_id');
  const naturalKey = requireSafeV2Id(row.natural_key, 'excluded natural_key');
  if (typeof row.reason_code !== 'string' || !SAFE_V2_REASON.test(row.reason_code)) {
    return fail('schema-v2 excluded candidate reason code is invalid');
  }
  return {
    providerId: providerId as V2ExcludedCandidate['providerId'],
    networkId,
    naturalKey,
    reasonCode: row.reason_code,
  };
}

function pageStarts(count: number): number[] {
  const pageCount = Math.max(1, Math.ceil(count / FEED_REGISTRY_PAGE_SIZE));
  return Array.from({ length: pageCount }, (_, page) => page * FEED_REGISTRY_PAGE_SIZE);
}

function assertV2BatchResult(
  result: { results: unknown[]; success: boolean } | undefined,
  index: number
): asserts result is { results: unknown[]; success: true } {
  if (!result || result.success !== true || !Array.isArray(result.results)) {
    return fail(`schema-v2 batch result ${index} is invalid`);
  }
}

async function readSchemaV2Snapshot(
  session: D1SessionLike,
  active: ReturnType<typeof validateVersionRow>,
  nowMs: number,
  maxAgeMs: number,
  maxRows: number
): Promise<ActiveFeedRegistrySnapshot> {
  if (typeof session.batch !== 'function') {
    return fail('schema-v2 requires sequential D1 session batch support');
  }
  let versionRow: V2VersionRow | null;
  try {
    versionRow = await session
      .prepare(V2_VERSION_SQL)
      .bind(FEED_REGISTRY_KEY, active.version)
      .first<V2VersionRow>();
  } catch (error) {
    throw new FeedRegistryUnavailableError('schema-v2 metadata query failed', error);
  }
  const version = readV2VersionMetadata(versionRow, active, nowMs, maxAgeMs, maxRows);
  const rowStarts = pageStarts(active.rowCount);
  const excludedStarts = pageStarts(version.excludedCount);
  const statements = [
    session
      .prepare(V2_MANIFEST_SQL)
      .bind(FEED_REGISTRY_KEY, active.version, FORWARD_ONLY_FEED_PROVIDER_IDS.length + 1),
    ...rowStarts.map((start) => {
      const remaining = active.rowCount - start;
      return session
        .prepare(V2_FEED_PAGE_SQL)
        .bind(
          FEED_REGISTRY_KEY,
          active.version,
          start,
          Math.min(FEED_REGISTRY_PAGE_SIZE, remaining + 1)
        );
    }),
    ...excludedStarts.map((start) => {
      const remaining = version.excludedCount - start;
      return session
        .prepare(V2_EXCLUDED_PAGE_SQL)
        .bind(
          FEED_REGISTRY_KEY,
          active.version,
          start,
          Math.min(FEED_REGISTRY_PAGE_SIZE, remaining + 1)
        );
    }),
  ];
  if (statements.length > 50) return fail('schema-v2 read exceeds D1 batch statement limit');

  let results: Array<{ results: unknown[]; success: boolean }>;
  try {
    results = await session.batch<Record<string, unknown>>(statements);
  } catch (error) {
    throw new FeedRegistryUnavailableError('schema-v2 consistent read batch failed', error);
  }
  if (!Array.isArray(results) || results.length !== statements.length) {
    return fail('schema-v2 read batch is incomplete');
  }
  results.forEach(assertV2BatchResult);

  let resultIndex = 0;
  const manifest = parseV2Manifest(
    results[resultIndex++].results,
    version.asOfUtc,
    active.sourceCutoffUtc
  );
  const rawRows: V2FeedRow[] = [];
  for (const start of rowStarts) {
    const page = results[resultIndex++].results;
    const expected = Math.min(FEED_REGISTRY_PAGE_SIZE, active.rowCount - start);
    if (page.length < expected || page.length > expected + 1) {
      return fail('schema-v2 row page count is inconsistent');
    }
    if (start + FEED_REGISTRY_PAGE_SIZE < active.rowCount && page.length !== expected) {
      return fail('schema-v2 non-final row page is incomplete');
    }
    if (page.length > expected && start + expected !== active.rowCount) {
      return fail('schema-v2 row page contains an unexpected extra row');
    }
    rawRows.push(...(page.slice(0, expected) as V2FeedRow[]));
  }
  if (rawRows.length !== active.rowCount) return fail('schema-v2 row count differs from metadata');
  const activeRows = rawRows.map((row, ordinal) => parseV2ActiveRow(row, ordinal));

  const rawExcluded: V2ExcludedRow[] = [];
  for (const start of excludedStarts) {
    const page = results[resultIndex++].results;
    const expected = Math.min(FEED_REGISTRY_PAGE_SIZE, version.excludedCount - start);
    if (page.length < expected || page.length > expected + 1) {
      return fail('schema-v2 excluded page count is inconsistent');
    }
    if (start + FEED_REGISTRY_PAGE_SIZE < version.excludedCount && page.length !== expected) {
      return fail('schema-v2 non-final excluded page is incomplete');
    }
    if (page.length > expected && start + expected !== version.excludedCount) {
      return fail('schema-v2 excluded page contains an unexpected extra row');
    }
    rawExcluded.push(...(page.slice(0, expected) as V2ExcludedRow[]));
  }
  if (rawExcluded.length !== version.excludedCount) {
    return fail('schema-v2 excluded count differs from metadata');
  }
  const excludedCandidates = rawExcluded.map((row, ordinal) => parseV2ExcludedRow(row, ordinal));

  const seenKeys = new Set<string>();
  const includedByProvider = new Map<string, number>();
  const excludedByProvider = new Map<string, number>();
  let previousActive: V2ActiveRow | undefined;
  for (const row of activeRows) {
    const key = JSON.stringify([row.providerId, row.networkId, row.naturalKey]);
    if (seenKeys.has(key)) return fail('schema-v2 source identity is duplicated');
    seenKeys.add(key);
    if (
      previousActive &&
      (compareV2Text(previousActive.providerId, row.providerId) ||
        compareV2Text(previousActive.networkId, row.networkId) ||
        compareV2Text(previousActive.naturalKey, row.naturalKey)) > 0
    ) {
      return fail('schema-v2 active rows are not in canonical identity order');
    }
    previousActive = row;
    includedByProvider.set(row.providerId, (includedByProvider.get(row.providerId) ?? 0) + 1);
  }
  let previousExcluded: V2ExcludedCandidate | undefined;
  for (const candidate of excludedCandidates) {
    const key = JSON.stringify([candidate.providerId, candidate.networkId, candidate.naturalKey]);
    if (seenKeys.has(key)) return fail('schema-v2 active or excluded identity is duplicated');
    seenKeys.add(key);
    if (
      previousExcluded &&
      (compareV2Text(previousExcluded.providerId, candidate.providerId) ||
        compareV2Text(previousExcluded.networkId, candidate.networkId) ||
        compareV2Text(previousExcluded.naturalKey, candidate.naturalKey)) > 0
    ) {
      return fail('schema-v2 excluded rows are not in canonical identity order');
    }
    previousExcluded = candidate;
    excludedByProvider.set(
      candidate.providerId,
      (excludedByProvider.get(candidate.providerId) ?? 0) + 1
    );
  }
  for (const entry of manifest) {
    if (
      entry.includedCount !== (includedByProvider.get(entry.providerId) ?? 0) ||
      entry.excludedCount !== (excludedByProvider.get(entry.providerId) ?? 0)
    ) {
      return fail('schema-v2 provider manifest counts differ from stored rows');
    }
  }

  const earliestCutoffMs = Math.min(...manifest.map((entry) => Date.parse(entry.sourceCutoffUtc)));
  if (new Date(earliestCutoffMs).toISOString() !== active.sourceCutoffUtc) {
    return fail('schema-v2 source cutoff is not the conservative provider cutoff');
  }
  const canonicalRowsJson = canonicalJsonV2({ activeRows });
  const canonicalRowsBytes = new TextEncoder().encode(canonicalRowsJson).byteLength;
  if (canonicalRowsBytes > FEED_REGISTRY_MAX_CANONICAL_BYTES) {
    return fail('schema-v2 canonical rows exceed the supported byte budget');
  }
  if (sha256Hex(canonicalRowsJson) !== active.hash) {
    return fail('schema-v2 canonical target hash mismatch');
  }
  const sourcePayload = {
    schemaVersion: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
    asOfUtc: version.asOfUtc,
    sourceCutoffUtc: active.sourceCutoffUtc,
    providerManifest: manifest,
    activeRows,
    excludedCandidates,
  };
  const sourceJson = canonicalJsonV2(sourcePayload);
  if (new TextEncoder().encode(sourceJson).byteLength !== version.canonicalPayloadBytes) {
    return fail('schema-v2 canonical source payload byte count mismatch');
  }
  if (sha256Hex(sourceJson) !== version.sourceSnapshotSha256) {
    return fail('schema-v2 canonical source snapshot hash mismatch');
  }

  const feeds = activeRows.map((row) => row.projection as OracleFeed);
  return {
    feeds,
    providerStatuses: manifest.map((entry) => {
      const omission = parseForwardOnlyOmissionIdentity(entry.sourceIdentity);
      if (omission.state === 'omitted') {
        return {
          providerId: entry.providerId,
          state: 'omitted' as const,
          reasonCode: omission.reasonCode,
        };
      }
      return { providerId: entry.providerId, state: 'included' as const };
    }),
    version: active.version,
    versionHash: active.hash,
    publishedAtMs: active.publishedAtMs,
    freshnessDeadlineMs: active.freshnessDeadlineMs,
    sourceCutoffUtc: active.sourceCutoffUtc,
    targetSchemaVersion: FEED_REGISTRY_TARGET_SCHEMA_VERSION,
  };
}

/**
 * Read one immutable, version-pinned D1 registry snapshot. The active pointer
 * and version metadata are read together, then rows are fetched by ordinal on
 * one sequentially-consistent D1 session. No partial page set is returned.
 */
export async function readActiveFeedRegistry(
  database: D1FeedRegistryDatabaseLike,
  options: ReadActiveFeedRegistryOptions = {}
): Promise<ActiveFeedRegistrySnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? FEED_REGISTRY_DEFAULT_MAX_AGE_MS;
  const pageSize = options.pageSize ?? FEED_REGISTRY_PAGE_SIZE;
  const maxRows = options.maxRows ?? FEED_REGISTRY_MAX_ROWS;
  if (!isSafeInteger(nowMs) || nowMs < 0) return fail('clock value is invalid');
  if (!isSafeInteger(maxAgeMs) || maxAgeMs < 300_000 || maxAgeMs > 7 * 86_400_000) {
    return fail('freshness bound is invalid');
  }
  if (!isSafeInteger(pageSize) || pageSize < 1 || pageSize > FEED_REGISTRY_PAGE_SIZE) {
    return fail('page size is outside the supported bound');
  }
  if (!isSafeInteger(maxRows) || maxRows < 0 || maxRows > FEED_REGISTRY_MAX_ROWS) {
    return fail('maximum row count is outside the supported bound');
  }

  let session: D1SessionLike;
  let activeVersion: ActiveVersionRow | null;
  try {
    session = database.withSession('first-primary');
    activeVersion = await session
      .prepare(ACTIVE_VERSION_SQL)
      .bind(FEED_REGISTRY_KEY)
      .first<ActiveVersionRow>();
  } catch (error) {
    throw new FeedRegistryUnavailableError('active registry metadata query failed', error);
  }
  const metadata = validateVersionRow(activeVersion, { nowMs, maxAgeMs, maxRows });
  if (metadata.targetSchemaVersion === FEED_REGISTRY_TARGET_SCHEMA_VERSION) {
    return readSchemaV2Snapshot(session, metadata, nowMs, maxAgeMs, maxRows);
  }

  const feeds: OracleFeed[] = [];
  const naturalKeys = new Set<string>();
  let lastOrdinal = -1;
  let canonicalRowsBytes = 0;
  while (true) {
    const remaining = metadata.rowCount - feeds.length;
    // Ask for one sentinel row on the final page so an incorrect row_count
    // cannot hide extra rows when the authoritative count is a page multiple.
    const limit = remaining === 0 ? 1 : remaining <= pageSize ? remaining + 1 : pageSize;
    let result: { results: FeedRow[]; success: boolean };
    try {
      result = await session
        .prepare(FEED_PAGE_SQL)
        .bind(FEED_REGISTRY_KEY, metadata.version, lastOrdinal, limit)
        .all<FeedRow>();
    } catch (error) {
      throw new FeedRegistryUnavailableError('feed page query failed', error);
    }
    if (!result || result.success !== true || !Array.isArray(result.results)) {
      return fail('feed page query failed or returned an invalid result');
    }
    if (result.results.length > limit) return fail('feed page exceeded its requested bound');
    if (remaining === 0) {
      if (result.results.length > 0) return fail('feed page set exceeds row_count');
      break;
    }
    if (result.results.length === 0) return fail('feed page set ended before row_count');
    if (result.results.length > remaining) return fail('feed page set exceeds row_count');
    for (const rawRow of result.results as unknown[]) {
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
        return fail('feed page contains an invalid row');
      }
      const row = rawRow as FeedRow;
      const parsed = parseFeedRow(row);
      if (parsed.ordinal !== lastOrdinal + 1)
        return fail('row ordinals are not contiguous from zero');
      const key = `${parsed.feed.provider}\u0000${parsed.feed.symbol}\u0000${parsed.feed.chain_id}`;
      if (naturalKeys.has(key)) return fail('duplicate provider/symbol/chain natural key');
      naturalKeys.add(key);
      const canonicalRow = JSON.stringify(canonicalize(parsed.feed));
      canonicalRowsBytes += new TextEncoder().encode(canonicalRow).byteLength + 1;
      if (canonicalRowsBytes > FEED_REGISTRY_MAX_CANONICAL_BYTES) {
        return fail('canonical registry exceeds the supported byte budget');
      }
      feeds.push(parsed.feed);
      lastOrdinal = parsed.ordinal;
      if (feeds.length > metadata.rowCount || feeds.length > maxRows)
        return fail('feed page set exceeds row_count');
    }
    if (feeds.length === metadata.rowCount) break;
  }

  if (feeds.length !== metadata.rowCount)
    return fail('feed row count does not match version metadata');
  let versionHash: string;
  try {
    versionHash = canonicalFeedRegistryHash(feeds);
  } catch (error) {
    throw new FeedRegistryUnavailableError('feed rows do not match the canonical format', error);
  }
  if (versionHash !== metadata.hash) return fail('canonical feed rows hash mismatch');
  return {
    feeds,
    version: metadata.version,
    versionHash: metadata.hash,
    publishedAtMs: metadata.publishedAtMs,
    freshnessDeadlineMs: metadata.freshnessDeadlineMs,
    sourceCutoffUtc: metadata.sourceCutoffUtc,
    targetSchemaVersion: metadata.targetSchemaVersion,
  };
}

/**
 * Return null only while the D1 binding has not been installed. Once the
 * binding exists, all query/data failures throw so callers never fall back to
 * another source after a configured D1 registry becomes unhealthy.
 */
export async function readActiveFeedRegistryFromWorkerIfBound(): Promise<ActiveFeedRegistrySnapshot | null> {
  if (!feedRegistryWorkerBindingResolver) return null;

  let binding: unknown;
  try {
    binding = await feedRegistryWorkerBindingResolver();
  } catch (error) {
    throw new FeedRegistryUnavailableError('Worker runtime bindings failed to load', error);
  }
  if (binding === undefined || binding === null) return null;
  if (
    !binding ||
    typeof binding !== 'object' ||
    typeof (binding as { withSession?: unknown }).withSession !== 'function'
  ) {
    return fail(`Worker D1 binding ${FEED_REGISTRY_BINDING_NAME} is invalid`);
  }
  return readActiveFeedRegistry(binding as D1FeedRegistryDatabaseLike);
}

/** Resolve the planned Worker binding; absent binding is unavailable. */
export async function readActiveFeedRegistryFromWorker(): Promise<ActiveFeedRegistrySnapshot> {
  const snapshot = await readActiveFeedRegistryFromWorkerIfBound();
  if (!snapshot) return fail(`Worker D1 binding ${FEED_REGISTRY_BINDING_NAME} is unavailable`);
  return snapshot;
}
