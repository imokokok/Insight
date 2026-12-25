import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

import {
  createForwardOnlyOmissionArtifactBytes,
  findForwardOnlyNativeIdentityIssue,
  FORWARD_ONLY_FEED_PROVIDER_IDS,
  FORWARD_ONLY_OMISSION_SOURCE_REVISION,
  FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
  parseForwardOnlyOmissionIdentity,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';
import type {
  ForwardOnlyFeedProviderId,
  ForwardOnlyFeedSnapshot,
  ForwardOnlyProviderManifestEntry,
  ForwardOnlyFeedRow,
  ForwardOnlyExcludedCandidate,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';

const REGISTRY_KEY = 'active-oracle-feeds';
const FORMAT_VERSION = 1;
const TARGET_SCHEMA_VERSION = 2;
const MAX_ROWS = 10_000;
const MAX_EXCLUDED = 10_000;
const MAX_CANONICAL_BYTES = 16 * 1_024 * 1_024;
const MAX_ROW_BYTES = 256 * 1_024;
// Stay below the Node D1 HTTP adapter's 262,144-byte bound-parameter cap
// (insightTimeseriesD1.ts). At 512 KiB a grown snapshot produced a staging
// payload the adapter rejected before reaching D1.
const MAX_INSERT_JSON_BYTES = 240 * 1_024;
const MAX_PAGE_SIZE = 500;
const MAX_SOURCE_AGE_MS = 24 * 60 * 60 * 1_000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const REASON_CODE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const projectionSchema = z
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

const ACTIVE_VERSION_SQL = `SELECT
    state.active_version AS active_version,
    version.source_cutoff_utc AS source_cutoff_utc,
    version.published_at_ms AS published_at_ms
  FROM feed_registry_state AS state
  INNER JOIN feed_registry_versions AS version
    ON version.registry_key = state.registry_key
   AND version.version = state.active_version
  WHERE state.registry_key = ?
  LIMIT 1`;

const VERSION_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_versions (
    registry_key, version, format_version, source_schema_version,
    target_schema_version, canonical_payload_bytes, as_of_utc, published_at_ms,
    source_cutoff_utc, provider_count, row_count, excluded_count,
    source_snapshot_sha256, canonical_rows_sha256
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const MANIFEST_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_provider_manifest (
    registry_key, version, manifest_ordinal, provider_id, source_identity,
    source_revision, observed_at_utc, source_cutoff_utc, candidate_count,
    included_count, excluded_count, source_response_sha256
  )
  SELECT ?, ?,
    json_extract(value, '$.ordinal'), json_extract(value, '$.providerId'),
    json_extract(value, '$.sourceIdentity'), json_extract(value, '$.sourceRevision'),
    json_extract(value, '$.observedAtUtc'), json_extract(value, '$.sourceCutoffUtc'),
    json_extract(value, '$.candidateCount'), json_extract(value, '$.includedCount'),
    json_extract(value, '$.excludedCount'), json_extract(value, '$.sourceResponseSha256')
  FROM json_each(?)`;

const ROW_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_rows (
    registry_key, version, row_ordinal, provider_id, network_id, natural_key, projection_json
  )
  SELECT ?, ?, json_extract(value, '$.ordinal'), json_extract(value, '$.providerId'),
    json_extract(value, '$.networkId'), json_extract(value, '$.naturalKey'),
    json_extract(value, '$.projectionJson')
  FROM json_each(?)`;

const EXCLUDED_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_excluded_candidates (
    registry_key, version, provider_id, network_id, excluded_ordinal, natural_key, reason_code
  )
  SELECT ?, ?, json_extract(value, '$.providerId'), json_extract(value, '$.networkId'),
    json_extract(value, '$.ordinal'), json_extract(value, '$.naturalKey'),
    json_extract(value, '$.reasonCode')
  FROM json_each(?)`;

const VERSION_READBACK_SQL = `SELECT
    version, format_version, source_schema_version, target_schema_version,
    canonical_payload_bytes, as_of_utc, published_at_ms, source_cutoff_utc,
    provider_count, row_count, excluded_count, source_snapshot_sha256,
    canonical_rows_sha256
  FROM feed_registry_versions WHERE registry_key = ? AND version = ? LIMIT 1`;

const MANIFEST_READBACK_SQL = `SELECT
    manifest_ordinal, provider_id, source_identity, source_revision,
    observed_at_utc, source_cutoff_utc, candidate_count, included_count,
    excluded_count, source_response_sha256
  FROM feed_registry_provider_manifest
  WHERE registry_key = ? AND version = ?
  ORDER BY manifest_ordinal ASC LIMIT ?`;

const ROWS_READBACK_SQL = `SELECT
    row_ordinal, provider_id, network_id, natural_key, projection_json
  FROM feed_registry_rows
  WHERE registry_key = ? AND version = ? AND row_ordinal >= ?
  ORDER BY row_ordinal ASC LIMIT ?`;

const EXCLUDED_READBACK_SQL = `SELECT
    excluded_ordinal, provider_id, network_id, natural_key, reason_code
  FROM feed_registry_excluded_candidates
  WHERE registry_key = ? AND version = ? AND excluded_ordinal >= ?
  ORDER BY excluded_ordinal ASC LIMIT ?`;

const RUN_READ_SQL = `SELECT
    run_id, task_name, scheduled_for_utc, attempt_count, status, started_at_ms,
    finished_at_ms, source_snapshot_sha256, published_version, provider_count,
    row_count, excluded_count, receipt_sha256, error_code
  FROM feed_registry_run_receipts WHERE run_id = ? LIMIT 1`;

const RUN_INSERT_SQL = `INSERT INTO feed_registry_run_receipts (
    run_id, registry_key, task_name, scheduled_for_utc, attempt_count, status,
    started_at_ms
  ) VALUES (?, ?, ?, ?, 1, 'started', ?)`;

const RUN_RETRY_SQL = `UPDATE feed_registry_run_receipts SET
    attempt_count = attempt_count + 1, status = 'started', started_at_ms = ?,
    finished_at_ms = NULL, source_snapshot_sha256 = NULL, published_version = NULL,
    provider_count = NULL, row_count = NULL, excluded_count = NULL,
    receipt_sha256 = NULL, error_code = NULL
  WHERE run_id = ? AND task_name = ? AND scheduled_for_utc = ? AND status = 'failed'`;

const RUN_FAIL_SQL = `UPDATE feed_registry_run_receipts SET
    status = 'failed', finished_at_ms = ?, receipt_sha256 = ?, error_code = ?,
    published_version = NULL, provider_count = NULL, row_count = NULL, excluded_count = NULL
  WHERE run_id = ? AND task_name = ? AND scheduled_for_utc = ? AND status = 'started'`;

const POINTER_INSERT_SQL = `INSERT INTO feed_registry_state (registry_key, active_version)
  SELECT ?, ? WHERE NOT EXISTS (
    SELECT 1 FROM feed_registry_state WHERE registry_key = ?
  )`;

const POINTER_CAS_SQL = `UPDATE feed_registry_state SET active_version = ?
  WHERE registry_key = ? AND active_version = ?`;

const RUN_PUBLISH_SQL = `UPDATE feed_registry_run_receipts SET
    status = 'published', finished_at_ms = ?, source_snapshot_sha256 = ?,
    published_version = ?, provider_count = ?, row_count = ?, excluded_count = ?,
    receipt_sha256 = ?, error_code = NULL
  WHERE run_id = ? AND task_name = ? AND scheduled_for_utc = ? AND status = 'started'
    AND EXISTS (
      SELECT 1 FROM feed_registry_state
      WHERE registry_key = ? AND active_version = ?
    )`;

interface D1Result<T> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}

export interface ForwardOnlyD1Statement {
  bind(...values: unknown[]): ForwardOnlyD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<never>>;
}

export interface ForwardOnlyD1Database {
  prepare(sql: string): ForwardOnlyD1Statement;
  batch<T = Record<string, unknown>>(statements: ForwardOnlyD1Statement[]): Promise<D1Result<T>[]>;
  withSession(bookmark?: string): {
    prepare(sql: string): ForwardOnlyD1Statement;
  };
}

export interface FeedRegistryRunIdentity {
  runId: string;
  taskName: string;
  scheduledForUtc: string;
}

export interface ForwardOnlyPublishInput {
  snapshot: ForwardOnlyFeedSnapshot;
  run: FeedRegistryRunIdentity;
  publishedAtMs: number;
  nowMs?: number;
  maxSourceAgeMs?: number;
}

export interface ForwardOnlyPublishReceipt {
  runId: string;
  version: string;
  providerCount: number;
  rowCount: number;
  excludedCount: number;
  sourceSnapshotSha256: string;
  canonicalRowsSha256: string;
  publishedAtMs: number;
  activated: boolean;
  idempotentReplay: boolean;
}

export class ForwardOnlyFeedRegistryPublishError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(`Forward-only D1 registry publish failed: ${message}`, options);
    this.name = 'ForwardOnlyFeedRegistryPublishError';
    this.code = code;
  }
}

interface NormalizedSnapshot {
  source: ForwardOnlyFeedSnapshot;
  providerManifest: ForwardOnlyProviderManifestEntry[];
  activeRows: ForwardOnlyFeedRow[];
  excludedCandidates: ForwardOnlyExcludedCandidate[];
  sourceCanonicalJson: string;
  sourceCanonicalBytes: number;
  sourceSnapshotSha256: string;
  canonicalRowsSha256: string;
}

function fail(code: string, message: string, cause?: unknown): never {
  throw new ForwardOnlyFeedRegistryPublishError(code, message, { cause });
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseUtc(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UTC_MILLIS.test(value))
    fail('invalid-input', `${field} is not canonical UTC`);
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    fail('invalid-input', `${field} is not a valid UTC instant`);
  }
  return value;
}

function canonicalValue(value: unknown, path: string, ancestors = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('invalid-json', `${path} contains a non-finite number`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) fail('invalid-json', `${path} is circular`);
    ancestors.add(value);
    try {
      return Array.from({ length: value.length }, (_, index) => {
        if (!(index in value)) fail('invalid-json', `${path} contains a sparse array`);
        return canonicalValue(value[index], `${path}[${index}]`, ancestors);
      });
    } finally {
      ancestors.delete(value);
    }
  }
  if (!value || typeof value !== 'object')
    fail('invalid-json', `${path} contains a non-JSON value`);
  if (ancestors.has(value)) fail('invalid-json', `${path} is circular`);
  ancestors.add(value);
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      fail('invalid-json', `${path} contains a non-plain object`);
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string'))
      fail('invalid-json', `${path} has symbol keys`);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of (keys as string[]).sort(compareText)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        fail('invalid-json', `${path}.${key} is not inert JSON data`);
      }
      output[key] = canonicalValue(descriptor.value, `${path}.${key}`, ancestors);
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

function canonicalJson(value: unknown, label: string): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(canonicalValue(value, label));
  } catch (error) {
    if (error instanceof ForwardOnlyFeedRegistryPublishError) throw error;
    fail('invalid-json', `${label} could not be canonicalized`, error);
  }
  if (typeof text !== 'string') fail('invalid-json', `${label} could not be serialized`);
  return text;
}

function sha256Hex(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

function sha256BytesHex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function assertId(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value !== value.trim() || !SAFE_ID.test(value)) {
    fail('invalid-input', `${field} is not a safe stable identifier`);
  }
}

function validateSnapshot(
  snapshot: ForwardOnlyFeedSnapshot,
  nowMs: number,
  maxSourceAgeMs: number,
  publishedAtMs: number
): NormalizedSnapshot {
  if (!snapshot || typeof snapshot !== 'object') fail('invalid-input', 'snapshot is missing');
  if (snapshot.schemaVersion !== FORWARD_ONLY_SOURCE_SCHEMA_VERSION) {
    fail('unsupported-source-schema', 'source schema version is unsupported');
  }
  const asOfUtc = parseUtc(snapshot.asOfUtc, 'asOfUtc');
  const sourceCutoffUtc = parseUtc(snapshot.sourceCutoffUtc, 'sourceCutoffUtc');
  const asOfMs = Date.parse(asOfUtc);
  const cutoffMs = Date.parse(sourceCutoffUtc);
  if (asOfMs > nowMs || cutoffMs > asOfMs || cutoffMs > publishedAtMs) {
    fail(
      'future-source-time',
      'source cutoff or observation time is after publication/current time'
    );
  }
  if (nowMs - cutoffMs > maxSourceAgeMs) fail('stale-source', 'source snapshot is stale');
  if (publishedAtMs > nowMs || publishedAtMs < asOfMs) {
    fail(
      'invalid-publication-time',
      'publication time must follow the source observation and not be future-dated'
    );
  }
  if (
    !Array.isArray(snapshot.providerManifest) ||
    snapshot.providerManifest.length !== FORWARD_ONLY_FEED_PROVIDER_IDS.length
  ) {
    fail('provider-set-incomplete', 'provider manifest is incomplete');
  }
  if (
    !Array.isArray(snapshot.activeRows) ||
    snapshot.activeRows.length < 1 ||
    snapshot.activeRows.length > MAX_ROWS
  ) {
    fail('invalid-row-count', 'active row count is empty or exceeds its bound');
  }
  if (
    !Array.isArray(snapshot.excludedCandidates) ||
    snapshot.excludedCandidates.length > MAX_EXCLUDED
  ) {
    fail('invalid-excluded-count', 'excluded candidate count exceeds its bound');
  }
  if (snapshot.rowCount !== snapshot.activeRows.length)
    fail('count-mismatch', 'rowCount does not match active rows');

  const omittedProviders = new Set<ForwardOnlyFeedProviderId>();
  const providerManifest = snapshot.providerManifest.map((entry, ordinal) => {
    if (!entry || entry.providerId !== FORWARD_ONLY_FEED_PROVIDER_IDS[ordinal]) {
      fail('provider-set-incomplete', 'provider manifest order or membership is invalid');
    }
    assertId(entry.sourceIdentity, 'sourceIdentity');
    assertId(entry.sourceRevision, 'sourceRevision');
    const observedAtUtc = parseUtc(entry.observedAtUtc, 'observedAtUtc');
    const providerCutoffUtc = parseUtc(entry.sourceCutoffUtc, 'provider sourceCutoffUtc');
    for (const field of ['candidateCount', 'includedCount', 'excludedCount'] as const) {
      if (!isSafeInteger(entry[field]) || entry[field] < 0)
        fail('invalid-count', `${field} is invalid`);
    }
    if (entry.candidateCount !== entry.includedCount + entry.excludedCount) {
      fail('count-mismatch', 'provider candidate count is inconsistent');
    }
    if (
      typeof entry.sourceResponseSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.sourceResponseSha256)
    ) {
      fail('invalid-source-hash', 'provider response hash is invalid');
    }
    const omission = parseForwardOnlyOmissionIdentity(entry.sourceIdentity);
    if (omission.state === 'invalid') {
      fail('invalid-input', 'provider omission identity is invalid');
    }
    if (omission.state === 'omitted') {
      const omissionBytes = createForwardOnlyOmissionArtifactBytes({
        providerId: entry.providerId,
        reasonCode: omission.reasonCode,
        asOfUtc,
        sourceCutoffUtc,
      });
      if (
        entry.sourceRevision !== FORWARD_ONLY_OMISSION_SOURCE_REVISION ||
        observedAtUtc !== asOfUtc ||
        providerCutoffUtc !== sourceCutoffUtc ||
        entry.candidateCount !== 0 ||
        entry.includedCount !== 0 ||
        entry.excludedCount !== 0 ||
        entry.sourceResponseSha256 !== sha256BytesHex(omissionBytes)
      ) {
        fail('invalid-omission-evidence', 'provider omission declaration is inconsistent');
      }
      omittedProviders.add(entry.providerId);
    } else if (
      Date.parse(observedAtUtc) > asOfMs ||
      Date.parse(providerCutoffUtc) > Date.parse(observedAtUtc)
    ) {
      fail('future-source-time', 'provider observation or cutoff is invalid');
    }
    return { ...entry };
  });
  const providerIndex = new Map(
    FORWARD_ONLY_FEED_PROVIDER_IDS.map((provider, index) => [provider, index])
  );
  const includedByProvider = new Map<string, number>();
  const excludedByProvider = new Map<string, number>();
  const keys = new Set<string>();
  const activeRows = snapshot.activeRows.map((row) => {
    if (!row || typeof row !== 'object') fail('invalid-row', 'active row is invalid');
    if (!providerIndex.has(row.providerId))
      fail('invalid-row', 'active row has an unsupported provider');
    if (omittedProviders.has(row.providerId)) {
      fail('invalid-row', 'an omitted provider cannot have an active row');
    }
    assertId(row.networkId, 'networkId');
    assertId(row.naturalKey, 'naturalKey');
    const key = JSON.stringify([row.providerId, row.networkId, row.naturalKey]);
    if (keys.has(key)) fail('duplicate-natural-key', 'active row identity is duplicated');
    keys.add(key);
    let projection: z.infer<typeof projectionSchema>;
    try {
      projection = projectionSchema.parse(row.projection);
    } catch (error) {
      fail(
        'invalid-projection',
        'active row projection does not match the application feed contract',
        error
      );
    }
    if (projection.provider !== row.providerId)
      fail('invalid-projection', 'projection provider differs from source identity');
    const nativeIdentityIssue = findForwardOnlyNativeIdentityIssue({
      providerId: row.providerId,
      naturalKey: row.naturalKey,
      projection,
    });
    if (nativeIdentityIssue) fail('invalid-native-identity', nativeIdentityIssue);
    const projectionJson = canonicalJson(projection, 'projection');
    if (new TextEncoder().encode(projectionJson).byteLength > MAX_ROW_BYTES) {
      fail('row-budget-exceeded', 'projection exceeds the per-row storage byte budget');
    }
    includedByProvider.set(row.providerId, (includedByProvider.get(row.providerId) ?? 0) + 1);
    return {
      providerId: row.providerId,
      networkId: row.networkId,
      naturalKey: row.naturalKey,
      projection,
    };
  });
  const excludedCandidates = snapshot.excludedCandidates.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || !providerIndex.has(candidate.providerId)) {
      fail('invalid-exclusion', 'excluded candidate has an unsupported provider');
    }
    if (omittedProviders.has(candidate.providerId)) {
      fail('invalid-exclusion', 'an omitted provider cannot have excluded candidates');
    }
    assertId(candidate.networkId, 'networkId');
    assertId(candidate.naturalKey, 'naturalKey');
    if (typeof candidate.reasonCode !== 'string' || !REASON_CODE.test(candidate.reasonCode)) {
      fail('invalid-exclusion', 'excluded candidate reason code is invalid');
    }
    const key = JSON.stringify([candidate.providerId, candidate.networkId, candidate.naturalKey]);
    if (keys.has(key))
      fail('duplicate-natural-key', 'active or excluded row identity is duplicated');
    keys.add(key);
    excludedByProvider.set(
      candidate.providerId,
      (excludedByProvider.get(candidate.providerId) ?? 0) + 1
    );
    return { ...candidate };
  });
  for (const providerId of FORWARD_ONLY_FEED_PROVIDER_IDS) {
    const entry = providerManifest[providerIndex.get(providerId)!];
    if (
      entry.includedCount !== (includedByProvider.get(providerId) ?? 0) ||
      entry.excludedCount !== (excludedByProvider.get(providerId) ?? 0)
    ) {
      fail('count-mismatch', 'provider manifest counts differ from stored row sets');
    }
  }
  const earliestCutoff = Math.min(
    ...providerManifest.map((entry) => Date.parse(entry.sourceCutoffUtc))
  );
  if (new Date(earliestCutoff).toISOString() !== sourceCutoffUtc) {
    fail('count-mismatch', 'snapshot source cutoff is not the conservative provider cutoff');
  }

  activeRows.sort(compareRows);
  excludedCandidates.sort(compareExcluded);
  const sourcePayload = {
    schemaVersion: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
    asOfUtc,
    sourceCutoffUtc,
    providerManifest,
    activeRows,
    excludedCandidates,
  };
  const sourceCanonicalJson = canonicalJson(sourcePayload, 'source snapshot');
  const sourceCanonicalBytes = new TextEncoder().encode(sourceCanonicalJson).byteLength;
  if (sourceCanonicalBytes > MAX_CANONICAL_BYTES)
    fail('payload-budget-exceeded', 'source payload exceeds the supported byte limit');
  if (snapshot.canonicalPayloadBytes !== sourceCanonicalBytes)
    fail('canonical-size-mismatch', 'source payload byte count differs');
  const sourceSnapshotSha256 = sha256Hex(sourceCanonicalJson);
  if (snapshot.sourceSnapshotSha256 !== sourceSnapshotSha256)
    fail('source-hash-mismatch', 'source snapshot hash differs');
  const canonicalRowsSha256 = sha256Hex(canonicalJson({ activeRows }, 'canonical target rows'));
  return {
    source: snapshot,
    providerManifest,
    activeRows,
    excludedCandidates,
    sourceCanonicalJson,
    sourceCanonicalBytes,
    sourceSnapshotSha256,
    canonicalRowsSha256,
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareRows(left: ForwardOnlyFeedRow, right: ForwardOnlyFeedRow): number {
  return (
    compareText(left.providerId, right.providerId) ||
    compareText(left.networkId, right.networkId) ||
    compareText(left.naturalKey, right.naturalKey)
  );
}

function compareExcluded(
  left: ForwardOnlyExcludedCandidate,
  right: ForwardOnlyExcludedCandidate
): number {
  return (
    compareText(left.providerId, right.providerId) ||
    compareText(left.networkId, right.networkId) ||
    compareText(left.naturalKey, right.naturalKey)
  );
}

function assertD1Result<T>(
  result: D1Result<T> | null,
  label: string
): asserts result is D1Result<T> {
  if (!result || result.success !== true)
    fail('d1-query-failed', `${label} did not return success=true`);
}

function assertOneChange(result: D1Result<never> | null, label: string): void {
  assertD1Result(result, label);
  if (result.meta?.changes !== 1) fail('d1-cas-failed', `${label} did not change exactly one row`);
}

function versionId(publishedAtMs: number, sourceHash: string): string {
  return `v${FORMAT_VERSION}-${publishedAtMs}-${sourceHash}`;
}

function receiptHash(value: Record<string, unknown>): string {
  return sha256Hex(canonicalJson(value, 'run receipt'));
}

function validateRun(run: FeedRegistryRunIdentity): FeedRegistryRunIdentity {
  if (!run || typeof run !== 'object') fail('invalid-run', 'run identity is missing');
  assertId(run.runId, 'runId');
  if (
    typeof run.taskName !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(run.taskName)
  ) {
    fail('invalid-run', 'taskName is invalid');
  }
  const scheduledForUtc = parseUtc(run.scheduledForUtc, 'scheduledForUtc');
  return { runId: run.runId, taskName: run.taskName, scheduledForUtc };
}

async function readRun(
  database: ForwardOnlyD1Database,
  runId: string
): Promise<Record<string, unknown> | null> {
  return database.prepare(RUN_READ_SQL).bind(runId).first<Record<string, unknown>>();
}

export async function beginFeedRegistryRun(
  database: ForwardOnlyD1Database,
  identity: FeedRegistryRunIdentity,
  nowMs = Date.now()
): Promise<void> {
  const run = validateRun(identity);
  if (!isSafeInteger(nowMs) || nowMs < 0) fail('invalid-clock', 'run start clock is invalid');
  const existing = await readRun(database, run.runId);
  if (existing) {
    if (existing.task_name !== run.taskName || existing.scheduled_for_utc !== run.scheduledForUtc) {
      fail('run-id-conflict', 'run id is already bound to a different task schedule');
    }
    if (existing.status === 'published' || existing.status === 'started') return;
    if (existing.status !== 'failed') fail('run-state-invalid', 'run receipt state is invalid');
    const updated = await database
      .prepare(RUN_RETRY_SQL)
      .bind(nowMs, run.runId, run.taskName, run.scheduledForUtc)
      .run();
    assertOneChange(updated, 'failed run retry');
    return;
  }
  const inserted = await database
    .prepare(RUN_INSERT_SQL)
    .bind(run.runId, REGISTRY_KEY, run.taskName, run.scheduledForUtc, nowMs)
    .run();
  assertOneChange(inserted, 'run receipt start');
}

export async function failFeedRegistryRun(
  database: ForwardOnlyD1Database,
  identity: FeedRegistryRunIdentity,
  errorCode: string,
  nowMs = Date.now()
): Promise<void> {
  const run = validateRun(identity);
  if (!isSafeInteger(nowMs) || nowMs < 0) fail('invalid-clock', 'run finish clock is invalid');
  if (typeof errorCode !== 'string' || !REASON_CODE.test(errorCode)) {
    fail('invalid-error-code', 'failure receipt requires a stable non-secret error code');
  }
  await beginFeedRegistryRun(database, run, nowMs);
  const existing = await readRun(database, run.runId);
  if (!existing || existing.status !== 'started' || !isSafeInteger(existing.started_at_ms)) {
    fail('run-state-invalid', 'run cannot be marked failed from its current state');
  }
  const hash = receiptHash({
    registryKey: REGISTRY_KEY,
    runId: run.runId,
    taskName: run.taskName,
    scheduledForUtc: run.scheduledForUtc,
    attemptCount: existing.attempt_count,
    status: 'failed',
    startedAtMs: existing.started_at_ms,
    finishedAtMs: nowMs,
    errorCode,
  });
  const result = await database
    .prepare(RUN_FAIL_SQL)
    .bind(nowMs, hash, errorCode, run.runId, run.taskName, run.scheduledForUtc)
    .run();
  assertOneChange(result, 'failed run receipt');
}

function chunkByBytes<T>(
  items: readonly T[],
  encode: (item: T, index: number) => unknown
): Array<{ items: T[]; json: string }> {
  const chunks: Array<{ items: T[]; json: string }> = [];
  let current: T[] = [];
  for (const item of items) {
    const next = [...current, item];
    const json = JSON.stringify(next.map(encode));
    const bytes = new TextEncoder().encode(json).byteLength;
    if (bytes > MAX_INSERT_JSON_BYTES && current.length > 0) {
      const currentJson = JSON.stringify(current.map(encode));
      chunks.push({ items: current, json: currentJson });
      current = [item];
      const singleJson = JSON.stringify([encode(item, 0)]);
      if (new TextEncoder().encode(singleJson).byteLength > MAX_INSERT_JSON_BYTES) {
        fail('insert-budget-exceeded', 'single row exceeds the D1 insert batch byte limit');
      }
    } else {
      current = next;
    }
  }
  if (current.length > 0)
    chunks.push({ items: current, json: JSON.stringify(current.map(encode)) });
  return chunks;
}

function assertVersionMetadata(
  row: Record<string, unknown> | null,
  normalized: NormalizedSnapshot,
  expected: { version: string; publishedAtMs: number; rowCount: number; excludedCount: number }
): void {
  if (!row) fail('readback-mismatch', 'stored version metadata is missing');
  const source = normalized.source;
  const values: Record<string, unknown> = {
    version: expected.version,
    format_version: FORMAT_VERSION,
    source_schema_version: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
    target_schema_version: TARGET_SCHEMA_VERSION,
    canonical_payload_bytes: normalized.sourceCanonicalBytes,
    as_of_utc: source.asOfUtc,
    published_at_ms: expected.publishedAtMs,
    source_cutoff_utc: source.sourceCutoffUtc,
    provider_count: FORWARD_ONLY_FEED_PROVIDER_IDS.length,
    row_count: expected.rowCount,
    excluded_count: expected.excludedCount,
    source_snapshot_sha256: normalized.sourceSnapshotSha256,
    canonical_rows_sha256: normalized.canonicalRowsSha256,
  };
  for (const [key, value] of Object.entries(values)) {
    if (row[key] !== value) fail('readback-mismatch', `stored version metadata differs at ${key}`);
  }
}

async function verifyStoredSnapshot(
  database: ForwardOnlyD1Database,
  version: string,
  normalized: NormalizedSnapshot,
  expected: { version: string; publishedAtMs: number; rowCount: number; excludedCount: number }
): Promise<void> {
  const rowPageStarts = Array.from(
    { length: Math.ceil(expected.rowCount / MAX_PAGE_SIZE) },
    (_, page) => page * MAX_PAGE_SIZE
  );
  const excludedPageStarts = Array.from(
    { length: Math.ceil(expected.excludedCount / MAX_PAGE_SIZE) },
    (_, page) => page * MAX_PAGE_SIZE
  );
  const statements: ForwardOnlyD1Statement[] = [
    database.prepare(VERSION_READBACK_SQL).bind(REGISTRY_KEY, version),
    database
      .prepare(MANIFEST_READBACK_SQL)
      .bind(REGISTRY_KEY, version, FORWARD_ONLY_FEED_PROVIDER_IDS.length + 1),
    ...rowPageStarts.map((start) =>
      database
        .prepare(ROWS_READBACK_SQL)
        .bind(REGISTRY_KEY, version, start, Math.min(MAX_PAGE_SIZE, expected.rowCount - start))
    ),
    ...excludedPageStarts.map((start) =>
      database
        .prepare(EXCLUDED_READBACK_SQL)
        .bind(REGISTRY_KEY, version, start, Math.min(MAX_PAGE_SIZE, expected.excludedCount - start))
    ),
  ];

  let results: D1Result<Record<string, unknown>>[];
  try {
    results = await database.batch<Record<string, unknown>>(statements);
  } catch (error) {
    fail('readback-failed', 'batched target readback failed', error);
  }
  if (!Array.isArray(results) || results.length !== statements.length) {
    fail('readback-mismatch', 'batched target readback returned an incomplete result set');
  }
  for (const [index, result] of results.entries()) {
    assertD1Result(result, `readback statement ${index}`);
  }

  let resultIndex = 0;
  const versionRows = results[resultIndex++].results;
  if (!Array.isArray(versionRows) || versionRows.length !== 1) {
    fail('readback-mismatch', 'stored version metadata is missing or duplicated');
  }
  assertVersionMetadata(versionRows[0], normalized, expected);

  const manifestRows = results[resultIndex++].results;
  if (
    !Array.isArray(manifestRows) ||
    manifestRows.length !== FORWARD_ONLY_FEED_PROVIDER_IDS.length
  ) {
    fail('readback-mismatch', 'provider manifest count differs');
  }
  const storedManifest = manifestRows.map((row) => ({
    providerId: row.provider_id,
    sourceIdentity: row.source_identity,
    sourceRevision: row.source_revision,
    observedAtUtc: row.observed_at_utc,
    sourceCutoffUtc: row.source_cutoff_utc,
    candidateCount: row.candidate_count,
    includedCount: row.included_count,
    excludedCount: row.excluded_count,
    sourceResponseSha256: row.source_response_sha256,
  }));
  if (
    canonicalJson(storedManifest, 'stored provider manifest') !==
    canonicalJson(normalized.providerManifest, 'expected provider manifest')
  ) {
    fail('readback-mismatch', 'stored provider manifest differs');
  }

  const storedRows: Record<string, unknown>[] = [];
  for (const start of rowPageStarts) {
    const pageRows = results[resultIndex++].results;
    const expectedPageLength = Math.min(MAX_PAGE_SIZE, expected.rowCount - start);
    if (!Array.isArray(pageRows) || pageRows.length !== expectedPageLength) {
      fail('readback-mismatch', 'active row page count differs');
    }
    for (let index = 0; index < pageRows.length; index++) {
      const row = pageRows[index];
      if (row.row_ordinal !== start + index) {
        fail('readback-mismatch', 'active row ordinals are not contiguous');
      }
      storedRows.push(row);
    }
  }
  const activeRows = storedRows.map((row) => {
    if (
      typeof row.provider_id !== 'string' ||
      typeof row.network_id !== 'string' ||
      typeof row.natural_key !== 'string' ||
      typeof row.projection_json !== 'string'
    ) {
      fail('readback-mismatch', 'stored feed row has invalid fields');
    }
    let projection: unknown;
    try {
      projection = JSON.parse(row.projection_json);
    } catch (error) {
      fail('readback-mismatch', 'stored projection is invalid JSON', error);
    }
    const canonicalProjection = canonicalJson(projection, 'stored projection');
    if (canonicalProjection !== row.projection_json) {
      fail('readback-mismatch', 'stored projection is not canonical JSON');
    }
    return {
      providerId: row.provider_id,
      networkId: row.network_id,
      naturalKey: row.natural_key,
      projection,
    };
  });
  if (
    canonicalJson(activeRows, 'stored rows') !==
    canonicalJson(normalized.activeRows, 'expected rows')
  ) {
    fail('readback-mismatch', 'stored active rows differ');
  }

  const storedExcludedRows: Record<string, unknown>[] = [];
  for (const start of excludedPageStarts) {
    const pageRows = results[resultIndex++].results;
    const expectedPageLength = Math.min(MAX_PAGE_SIZE, expected.excludedCount - start);
    if (!Array.isArray(pageRows) || pageRows.length !== expectedPageLength) {
      fail('readback-mismatch', 'excluded candidate page count differs');
    }
    for (let index = 0; index < pageRows.length; index++) {
      const row = pageRows[index];
      if (row.excluded_ordinal !== start + index) {
        fail('readback-mismatch', 'excluded candidate ordinals are not contiguous');
      }
      storedExcludedRows.push(row);
    }
  }
  const excludedCandidates = storedExcludedRows.map((row) => ({
    providerId: row.provider_id,
    networkId: row.network_id,
    naturalKey: row.natural_key,
    reasonCode: row.reason_code,
  }));
  if (
    canonicalJson(excludedCandidates, 'stored exclusions') !==
    canonicalJson(normalized.excludedCandidates, 'expected exclusions')
  ) {
    fail('readback-mismatch', 'stored excluded candidates differ');
  }

  const sourcePayload = {
    schemaVersion: FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
    asOfUtc: normalized.source.asOfUtc,
    sourceCutoffUtc: normalized.source.sourceCutoffUtc,
    providerManifest: storedManifest,
    activeRows,
    excludedCandidates,
  };
  const sourceJson = canonicalJson(sourcePayload, 'readback source payload');
  const sourceBytes = new TextEncoder().encode(sourceJson).byteLength;
  if (
    sourceBytes !== normalized.sourceCanonicalBytes ||
    sha256Hex(sourceJson) !== normalized.sourceSnapshotSha256
  ) {
    fail('readback-mismatch', 'stored source manifest hash or payload size differs');
  }
  const rowsHash = sha256Hex(canonicalJson({ activeRows }, 'readback target rows'));
  if (rowsHash !== normalized.canonicalRowsSha256) {
    fail('readback-mismatch', 'stored target rows hash differs');
  }
}

async function ensureRunStarted(
  database: ForwardOnlyD1Database,
  run: FeedRegistryRunIdentity,
  nowMs: number,
  version: string,
  sourceHash: string
): Promise<ForwardOnlyPublishReceipt | null> {
  const existing = await readRun(database, run.runId);
  if (!existing) {
    await beginFeedRegistryRun(database, run, nowMs);
    return null;
  }
  if (existing.task_name !== run.taskName || existing.scheduled_for_utc !== run.scheduledForUtc) {
    fail('run-id-conflict', 'run id is already bound to a different task schedule');
  }
  if (existing.status === 'published') {
    if (
      existing.published_version !== version ||
      existing.source_snapshot_sha256 !== sourceHash ||
      !isSafeInteger(existing.finished_at_ms) ||
      !isSafeInteger(existing.row_count) ||
      !isSafeInteger(existing.excluded_count)
    ) {
      fail('run-id-conflict', 'published run was replayed with a different snapshot');
    }
    const versionRow = await database
      .prepare(VERSION_READBACK_SQL)
      .bind(REGISTRY_KEY, version)
      .first<Record<string, unknown>>();
    if (!versionRow || versionRow.source_snapshot_sha256 !== sourceHash) {
      fail('run-id-conflict', 'published run version no longer matches its receipt');
    }
    return {
      runId: run.runId,
      version,
      providerCount: FORWARD_ONLY_FEED_PROVIDER_IDS.length,
      rowCount: Number(existing.row_count),
      excludedCount: Number(existing.excluded_count),
      sourceSnapshotSha256: sourceHash,
      canonicalRowsSha256: String(versionRow.canonical_rows_sha256),
      publishedAtMs: Number(versionRow.published_at_ms),
      activated: false,
      idempotentReplay: true,
    };
  }
  if (existing.status === 'started') return null;
  if (existing.status === 'failed') {
    await beginFeedRegistryRun(database, run, nowMs);
    return null;
  }
  fail('run-state-invalid', 'run receipt state is unsupported');
}

export async function publishForwardOnlyFeedRegistrySnapshot(
  database: ForwardOnlyD1Database,
  input: ForwardOnlyPublishInput
): Promise<ForwardOnlyPublishReceipt> {
  const nowMs = input.nowMs ?? Date.now();
  const maxSourceAgeMs = input.maxSourceAgeMs ?? MAX_SOURCE_AGE_MS;
  if (!isSafeInteger(nowMs) || nowMs < 0) fail('invalid-clock', 'clock value is invalid');
  if (!isSafeInteger(input.publishedAtMs) || input.publishedAtMs < 0)
    fail('invalid-publication-time', 'publication time is invalid');
  if (
    !isSafeInteger(maxSourceAgeMs) ||
    maxSourceAgeMs < 300_000 ||
    maxSourceAgeMs > MAX_SOURCE_AGE_MS
  ) {
    fail('invalid-freshness-bound', 'source freshness bound is invalid');
  }
  const run = validateRun(input.run);
  const normalized = validateSnapshot(input.snapshot, nowMs, maxSourceAgeMs, input.publishedAtMs);
  const version = versionId(input.publishedAtMs, normalized.sourceSnapshotSha256);
  const replay = await ensureRunStarted(
    database,
    run,
    nowMs,
    version,
    normalized.sourceSnapshotSha256
  );
  if (replay) return replay;

  const session = database.withSession('first-primary');
  let current: {
    active_version: string;
    source_cutoff_utc: string;
    published_at_ms: number;
  } | null;
  try {
    current = await session.prepare(ACTIVE_VERSION_SQL).bind(REGISTRY_KEY).first();
  } catch (error) {
    await failFeedRegistryRun(database, run, 'active-pointer.read-failed', nowMs);
    fail('active-pointer-read-failed', 'could not read the active registry pointer', error);
  }
  if (current) {
    const currentCutoffMs = Date.parse(current.source_cutoff_utc);
    if (
      !Number.isFinite(currentCutoffMs) ||
      currentCutoffMs > Date.parse(normalized.source.sourceCutoffUtc) ||
      current.published_at_ms > input.publishedAtMs
    ) {
      await failFeedRegistryRun(database, run, 'snapshot.stale', nowMs);
      fail('snapshot-stale', 'snapshot is older than the active registry version');
    }
  }

  const expected = {
    version,
    publishedAtMs: input.publishedAtMs,
    rowCount: normalized.activeRows.length,
    excludedCount: normalized.excludedCandidates.length,
  };
  let activated = false;
  let activationAttempted = false;
  try {
    const stagingStatements: ForwardOnlyD1Statement[] = [
      database
        .prepare(VERSION_INSERT_SQL)
        .bind(
          REGISTRY_KEY,
          version,
          FORMAT_VERSION,
          FORWARD_ONLY_SOURCE_SCHEMA_VERSION,
          TARGET_SCHEMA_VERSION,
          normalized.sourceCanonicalBytes,
          normalized.source.asOfUtc,
          input.publishedAtMs,
          normalized.source.sourceCutoffUtc,
          FORWARD_ONLY_FEED_PROVIDER_IDS.length,
          expected.rowCount,
          expected.excludedCount,
          normalized.sourceSnapshotSha256,
          normalized.canonicalRowsSha256
        ),
    ];

    const manifestChunk = JSON.stringify(
      normalized.providerManifest.map((entry, ordinal) => ({ ordinal, ...entry }))
    );
    stagingStatements.push(
      database.prepare(MANIFEST_INSERT_SQL).bind(REGISTRY_KEY, version, manifestChunk)
    );

    const rowChunks = chunkByBytes(normalized.activeRows, (row) => ({
      providerId: row.providerId,
      networkId: row.networkId,
      naturalKey: row.naturalKey,
      projectionJson: canonicalJson(row.projection, 'projection'),
    }));
    let rowOrdinal = 0;
    for (const chunk of rowChunks) {
      const encoded = JSON.parse(chunk.json) as Array<Record<string, unknown>>;
      const payload = JSON.stringify(encoded.map((item) => ({ ...item, ordinal: rowOrdinal++ })));
      stagingStatements.push(database.prepare(ROW_INSERT_SQL).bind(REGISTRY_KEY, version, payload));
    }

    const excludedChunks = chunkByBytes(normalized.excludedCandidates, (candidate) => ({
      providerId: candidate.providerId,
      networkId: candidate.networkId,
      naturalKey: candidate.naturalKey,
      reasonCode: candidate.reasonCode,
    }));
    let excludedOrdinal = 0;
    for (const chunk of excludedChunks) {
      const encoded = JSON.parse(chunk.json) as Array<Record<string, unknown>>;
      const payload = JSON.stringify(
        encoded.map((item) => ({ ...item, ordinal: excludedOrdinal++ }))
      );
      stagingStatements.push(
        database.prepare(EXCLUDED_INSERT_SQL).bind(REGISTRY_KEY, version, payload)
      );
    }

    const stagingResults = await database.batch<never>(stagingStatements);
    if (!Array.isArray(stagingResults) || stagingResults.length !== stagingStatements.length) {
      fail('staging-failed', 'D1 did not return every staged statement result');
    }
    for (const [index, result] of stagingResults.entries()) {
      assertD1Result(result, `staged statement ${index}`);
    }

    await verifyStoredSnapshot(database, version, normalized, expected);

    const finalizeStatements: ForwardOnlyD1Statement[] = [];
    if (!current) {
      finalizeStatements.push(
        database.prepare(POINTER_INSERT_SQL).bind(REGISTRY_KEY, version, REGISTRY_KEY)
      );
    } else if (current.active_version !== version) {
      finalizeStatements.push(
        database.prepare(POINTER_CAS_SQL).bind(version, REGISTRY_KEY, current.active_version)
      );
    }
    const finishedAtMs = Date.now();
    const receiptSha256 = receiptHash({
      registryKey: REGISTRY_KEY,
      runId: run.runId,
      taskName: run.taskName,
      scheduledForUtc: run.scheduledForUtc,
      status: 'published',
      version,
      sourceSnapshotSha256: normalized.sourceSnapshotSha256,
      providerCount: FORWARD_ONLY_FEED_PROVIDER_IDS.length,
      rowCount: expected.rowCount,
      excludedCount: expected.excludedCount,
      publishedAtMs: input.publishedAtMs,
      finishedAtMs,
    });
    finalizeStatements.push(
      database
        .prepare(RUN_PUBLISH_SQL)
        .bind(
          finishedAtMs,
          normalized.sourceSnapshotSha256,
          version,
          FORWARD_ONLY_FEED_PROVIDER_IDS.length,
          expected.rowCount,
          expected.excludedCount,
          receiptSha256,
          run.runId,
          run.taskName,
          run.scheduledForUtc,
          REGISTRY_KEY,
          version
        )
    );
    activationAttempted = true;
    const results = await database.batch(finalizeStatements);
    if (
      !Array.isArray(results) ||
      results.length !== finalizeStatements.length ||
      results.some((result) => !result || result.success !== true)
    ) {
      fail('activation-failed', 'pointer and run receipt finalization returned an invalid result');
    }
    const pointer = await session
      .prepare(ACTIVE_VERSION_SQL)
      .bind(REGISTRY_KEY)
      .first<Record<string, unknown>>();
    const receipt = await readRun(database, run.runId);
    if (
      !pointer ||
      pointer.active_version !== version ||
      !receipt ||
      receipt.status !== 'published' ||
      receipt.published_version !== version ||
      receipt.source_snapshot_sha256 !== normalized.sourceSnapshotSha256
    ) {
      fail('activation-unverified', 'active pointer or durable run receipt failed readback');
    }
    activated = !current || current.active_version !== version;
    return {
      runId: run.runId,
      version,
      providerCount: FORWARD_ONLY_FEED_PROVIDER_IDS.length,
      rowCount: expected.rowCount,
      excludedCount: expected.excludedCount,
      sourceSnapshotSha256: normalized.sourceSnapshotSha256,
      canonicalRowsSha256: normalized.canonicalRowsSha256,
      publishedAtMs: input.publishedAtMs,
      activated,
      idempotentReplay: false,
    };
  } catch (error) {
    if (!activationAttempted) {
      try {
        await failFeedRegistryRun(database, run, 'publish.failed', Date.now());
      } catch {
        // Preserve the original publication failure; the durable started receipt
        // remains evidence that the outcome needs operational reconciliation.
      }
    }
    if (error instanceof ForwardOnlyFeedRegistryPublishError) throw error;
    fail('publish-failed', 'version or target verification failed', error);
  }
}
