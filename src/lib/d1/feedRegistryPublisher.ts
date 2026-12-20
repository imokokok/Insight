import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

import type { OracleFeed } from '@/lib/supabase/queries';

const REGISTRY_KEY = 'active-oracle-feeds';
const FORMAT_VERSION = 1;
const TARGET_SCHEMA_VERSION = 1;
const MAX_ROWS = 10_000;
const MAX_PAGE_SIZE = 500;
const INSERT_BATCH_SIZE = 50;
const MAX_SOURCE_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_METADATA_BYTES = 32 * 1_024;
const MAX_CANONICAL_BYTES = 16 * 1_024 * 1_024;

const feedSchema = z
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

const registryInputSchema = z
  .object({
    sourceCutoffUtc: z.string(),
    publishedAtMs: z.number().int().nonnegative().safe(),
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

const VERSION_SQL = `SELECT
    version,
    format_version,
    target_schema_version,
    published_at_ms,
    row_count,
    canonical_rows_sha256,
    source_cutoff_utc
  FROM feed_registry_versions
  WHERE registry_key = ? AND version = ?
  LIMIT 1`;

const VERSION_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_versions (
    registry_key, version, format_version, target_schema_version,
    published_at_ms, row_count, canonical_rows_sha256, source_cutoff_utc
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

const ROW_INSERT_SQL = `INSERT OR IGNORE INTO feed_registry_rows (
    registry_key, version, row_ordinal, provider, symbol, chain_id,
    address, name, decimals, category, is_active, source, metadata_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ROWS_SQL = `SELECT
    row_ordinal, provider, symbol, chain_id, address, name, decimals,
    category, is_active, source, metadata_json
  FROM feed_registry_rows
  WHERE registry_key = ? AND version = ? AND row_ordinal >= ?
  ORDER BY row_ordinal ASC
  LIMIT ?`;

const PUBLISH_POINTER_SQL = `UPDATE feed_registry_state
  SET active_version = ?
  WHERE registry_key = ? AND active_version = ?`;

const INSERT_POINTER_IF_EMPTY_SQL = `INSERT INTO feed_registry_state (registry_key, active_version)
  SELECT ?, ?
  WHERE NOT EXISTS (
    SELECT 1 FROM feed_registry_state WHERE registry_key = ?
  )`;

type FeedProjection = z.infer<typeof feedSchema>;

interface D1Result<T> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}

export interface D1PublisherStatement {
  bind(...values: unknown[]): D1PublisherStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<never>>;
}

export interface D1PublisherDatabase {
  prepare(sql: string): D1PublisherStatement;
  batch<T = Record<string, unknown>>(statements: D1PublisherStatement[]): Promise<D1Result<T>[]>;
  withSession(bookmark?: string): {
    prepare(sql: string): D1PublisherStatement;
  };
}

export interface FeedRegistryPublishInput {
  feeds: readonly OracleFeed[];
  sourceCutoffUtc: string;
  publishedAtMs: number;
  nowMs?: number;
  maxSourceAgeMs?: number;
}

export interface FeedRegistryPublishReceipt {
  version: string;
  rowCount: number;
  canonicalRowsSha256: string;
  sourceCutoffUtc: string;
  publishedAtMs: number;
  activated: boolean;
}

export class FeedRegistryPublishError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`D1 feed registry publish failed: ${message}`, options);
    this.name = 'FeedRegistryPublishError';
  }
}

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

function naturalKey(feed: Pick<FeedProjection, 'provider' | 'symbol' | 'chain_id'>): string {
  return `${feed.provider}\u0000${feed.symbol}\u0000${feed.chain_id}`;
}

function assertJsonMetadata(value: Record<string, unknown>, rowIndex: number): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > 32) {
      throw new FeedRegistryPublishError(`feed metadata at row ${rowIndex} is nested too deeply`);
    }
    if (
      current.value === null ||
      typeof current.value === 'string' ||
      typeof current.value === 'boolean'
    ) {
      continue;
    }
    if (typeof current.value === 'number' && !Number.isFinite(current.value)) {
      throw new FeedRegistryPublishError(
        `feed metadata at row ${rowIndex} contains a non-finite number`
      );
    }
    if (typeof current.value === 'number') continue;
    if (typeof current.value !== 'object') {
      throw new FeedRegistryPublishError(`feed metadata at row ${rowIndex} is not JSON-compatible`);
    }
    if (
      !Array.isArray(current.value) &&
      Object.getPrototypeOf(current.value) !== Object.prototype &&
      Object.getPrototypeOf(current.value) !== null
    ) {
      throw new FeedRegistryPublishError(
        `feed metadata at row ${rowIndex} contains a non-plain object`
      );
    }
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>);
    nodes += children.length;
    if (nodes > 10_000) {
      throw new FeedRegistryPublishError(
        `feed metadata at row ${rowIndex} contains too many values`
      );
    }
    for (const child of children) stack.push({ value: child, depth: current.depth + 1 });
  }
}

function normalizeFeeds(feeds: readonly OracleFeed[]): FeedProjection[] {
  const projection = feeds.map((feed) => ({
    provider: feed.provider,
    symbol: feed.symbol,
    chain_id: feed.chain_id,
    address: feed.address,
    name: feed.name,
    decimals: feed.decimals,
    category: feed.category,
    is_active: feed.is_active,
    source: feed.source,
    metadata: feed.metadata,
  }));
  const parsed = z.array(feedSchema).max(MAX_ROWS).parse(projection);
  const keys = new Set<string>();
  for (const [index, feed] of parsed.entries()) {
    const key = naturalKey(feed);
    if (keys.has(key))
      throw new FeedRegistryPublishError('duplicate provider/symbol/chain natural key');
    keys.add(key);
    if (feed.metadata !== null) {
      assertJsonMetadata(feed.metadata, index);
      const json = JSON.stringify(canonicalize(feed.metadata));
      if (new TextEncoder().encode(json).byteLength > MAX_METADATA_BYTES) {
        throw new FeedRegistryPublishError('feed metadata exceeds the supported byte budget');
      }
    }
  }
  return [...parsed].sort((left, right) => naturalKey(left).localeCompare(naturalKey(right)));
}

/**
 * Hash the exact normalized D1 reader projection. This intentionally excludes
 * optional OracleFeed fields such as id and lifecycle timestamps. A source
 * Turso hash must never be copied into the D1 version record.
 */
export function canonicalFeedRegistryProjectionHash(feeds: readonly OracleFeed[]): string {
  const normalized = normalizeFeeds(feeds);
  const payload = JSON.stringify(canonicalize({ feeds: normalized }));
  const bytes = new TextEncoder().encode(payload);
  if (bytes.byteLength > MAX_CANONICAL_BYTES) {
    throw new FeedRegistryPublishError('canonical registry exceeds the supported byte budget');
  }
  return bytesToHex(sha256(bytes));
}

function validateSourceCutoff(
  sourceCutoffUtc: string,
  publishedAtMs: number,
  nowMs: number,
  maxSourceAgeMs: number
): void {
  const sourceCutoffMs = Date.parse(sourceCutoffUtc);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(sourceCutoffUtc) ||
    !Number.isFinite(sourceCutoffMs) ||
    new Date(sourceCutoffMs).toISOString() !== sourceCutoffUtc ||
    sourceCutoffMs > publishedAtMs ||
    sourceCutoffMs > nowMs
  ) {
    throw new FeedRegistryPublishError(
      'source cutoff must be a canonical UTC timestamp no later than publication'
    );
  }
  if (publishedAtMs > nowMs)
    throw new FeedRegistryPublishError('publication time is in the future');
  if (nowMs - sourceCutoffMs > maxSourceAgeMs) {
    throw new FeedRegistryPublishError(
      'source snapshot is stale and cannot be published as current'
    );
  }
}

function assertResult<T>(result: D1Result<T> | null, label: string): asserts result is D1Result<T> {
  if (!result || result.success === false)
    throw new FeedRegistryPublishError(`${label} returned an unsuccessful D1 result`);
}

function assertChanges(result: D1Result<never>, label: string): void {
  assertResult(result, label);
  if (result.meta?.changes !== 1)
    throw new FeedRegistryPublishError(`${label} lost a compare-and-swap race`);
}

function versionId(publishedAtMs: number, hash: string): string {
  return `v${FORMAT_VERSION}-${publishedAtMs}-${hash}`;
}

function sameVersionMetadata(
  existing: Record<string, unknown>,
  expected: {
    version: string;
    publishedAtMs: number;
    rowCount: number;
    hash: string;
    sourceCutoffUtc: string;
  }
): boolean {
  return (
    existing.version === expected.version &&
    existing.format_version === FORMAT_VERSION &&
    existing.target_schema_version === TARGET_SCHEMA_VERSION &&
    existing.published_at_ms === expected.publishedAtMs &&
    existing.row_count === expected.rowCount &&
    existing.canonical_rows_sha256 === expected.hash &&
    existing.source_cutoff_utc === expected.sourceCutoffUtc
  );
}

/**
 * Publish one immutable D1 registry version. Version and row inserts are
 * idempotent, then the stored rows are read back and rehashed. Only after that
 * verification succeeds does a compare-and-swap update the active pointer.
 * A failed or partial import can leave an unreachable immutable version, but
 * it cannot replace the currently active version.
 */
export async function publishFeedRegistrySnapshot(
  database: D1PublisherDatabase,
  input: FeedRegistryPublishInput
): Promise<FeedRegistryPublishReceipt> {
  const nowMs = input.nowMs ?? Date.now();
  const maxSourceAgeMs = input.maxSourceAgeMs ?? MAX_SOURCE_AGE_MS;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new FeedRegistryPublishError('clock value is invalid');
  if (
    !Number.isSafeInteger(maxSourceAgeMs) ||
    maxSourceAgeMs < 300_000 ||
    maxSourceAgeMs > MAX_SOURCE_AGE_MS
  ) {
    throw new FeedRegistryPublishError('source freshness bound is invalid');
  }

  const parsedInput = registryInputSchema.parse({
    sourceCutoffUtc: input.sourceCutoffUtc,
    publishedAtMs: input.publishedAtMs,
  });
  validateSourceCutoff(
    parsedInput.sourceCutoffUtc,
    parsedInput.publishedAtMs,
    nowMs,
    maxSourceAgeMs
  );
  const feeds = normalizeFeeds(input.feeds);
  const hash = canonicalFeedRegistryProjectionHash(feeds);
  const version = versionId(parsedInput.publishedAtMs, hash);
  const session = database.withSession('first-primary');

  let current: {
    active_version: string;
    source_cutoff_utc: string;
    published_at_ms: number;
  } | null;
  try {
    current = await session.prepare(ACTIVE_VERSION_SQL).bind(REGISTRY_KEY).first();
  } catch (error) {
    throw new FeedRegistryPublishError('could not read current active pointer', { cause: error });
  }
  if (current) {
    const currentCutoffMs = Date.parse(current.source_cutoff_utc);
    if (
      !Number.isFinite(currentCutoffMs) ||
      currentCutoffMs > Date.parse(parsedInput.sourceCutoffUtc) ||
      current.published_at_ms > parsedInput.publishedAtMs
    ) {
      throw new FeedRegistryPublishError('snapshot is older than the currently active version');
    }
  }

  const expected = {
    version,
    publishedAtMs: parsedInput.publishedAtMs,
    rowCount: feeds.length,
    hash,
    sourceCutoffUtc: parsedInput.sourceCutoffUtc,
  };

  try {
    const versionInsert = await database
      .prepare(VERSION_INSERT_SQL)
      .bind(
        REGISTRY_KEY,
        version,
        FORMAT_VERSION,
        TARGET_SCHEMA_VERSION,
        parsedInput.publishedAtMs,
        feeds.length,
        hash,
        parsedInput.sourceCutoffUtc
      )
      .run();
    assertResult(versionInsert, 'version insert');

    for (let start = 0; start < feeds.length; start += INSERT_BATCH_SIZE) {
      const statements = feeds
        .slice(start, start + INSERT_BATCH_SIZE)
        .map((feed, offset) =>
          database
            .prepare(ROW_INSERT_SQL)
            .bind(
              REGISTRY_KEY,
              version,
              start + offset,
              feed.provider,
              feed.symbol,
              feed.chain_id,
              feed.address,
              feed.name,
              feed.decimals,
              feed.category,
              1,
              feed.source,
              feed.metadata === null ? null : JSON.stringify(canonicalize(feed.metadata))
            )
        );
      const results = await database.batch(statements);
      if (
        results.length !== statements.length ||
        results.some((result) => !result || result.success === false)
      ) {
        throw new FeedRegistryPublishError(`row batch at ordinal ${start} was not fully accepted`);
      }
    }

    const storedVersion = await session.prepare(VERSION_SQL).bind(REGISTRY_KEY, version).first();
    if (!storedVersion || !sameVersionMetadata(storedVersion, expected)) {
      throw new FeedRegistryPublishError(
        'immutable version metadata differs from the requested snapshot'
      );
    }

    const storedFeeds: OracleFeed[] = [];
    for (
      let start = 0;
      start < feeds.length || (feeds.length === 0 && start === 0);
      start += MAX_PAGE_SIZE
    ) {
      const result = await session
        .prepare(ROWS_SQL)
        .bind(REGISTRY_KEY, version, start, MAX_PAGE_SIZE)
        .all<Record<string, unknown>>();
      assertResult(result, 'row readback');
      const rows = result.results ?? [];
      if (rows.some((row, index) => row.row_ordinal !== start + index)) {
        throw new FeedRegistryPublishError('stored row ordinals are missing or non-contiguous');
      }
      for (const row of rows) {
        if (
          typeof row.provider !== 'string' ||
          typeof row.symbol !== 'string' ||
          typeof row.chain_id !== 'number' ||
          typeof row.address !== 'string' ||
          typeof row.name !== 'string' ||
          typeof row.decimals !== 'number' ||
          typeof row.category !== 'string' ||
          (row.is_active !== 1 && row.is_active !== true) ||
          typeof row.source !== 'string'
        ) {
          throw new FeedRegistryPublishError('stored row has an invalid projected field');
        }
        let metadata: Record<string, unknown> | null = null;
        if (row.metadata_json !== null) {
          if (typeof row.metadata_json !== 'string') {
            throw new FeedRegistryPublishError('stored metadata_json is not text');
          }
          try {
            const value: unknown = JSON.parse(row.metadata_json);
            if (value === null) metadata = null;
            else if (typeof value === 'object' && !Array.isArray(value)) {
              metadata = value as Record<string, unknown>;
            } else {
              throw new Error('metadata is not an object or null');
            }
          } catch (error) {
            throw new FeedRegistryPublishError('stored metadata_json is invalid', { cause: error });
          }
        }
        storedFeeds.push({
          provider: row.provider,
          symbol: row.symbol,
          chain_id: row.chain_id,
          address: row.address,
          name: row.name,
          decimals: row.decimals,
          category: row.category,
          is_active: true,
          source: row.source,
          metadata,
        });
      }
      if (feeds.length === 0 || rows.length < MAX_PAGE_SIZE) break;
    }
    if (
      storedFeeds.length !== feeds.length ||
      canonicalFeedRegistryProjectionHash(storedFeeds) !== hash
    ) {
      throw new FeedRegistryPublishError('stored rows do not match the canonical snapshot hash');
    }
  } catch (error) {
    if (error instanceof FeedRegistryPublishError) throw error;
    throw new FeedRegistryPublishError('version or row verification failed', { cause: error });
  }

  let activated = false;
  if (!current || current.active_version !== version) {
    let activation: D1Result<never>;
    try {
      activation = current
        ? await database
            .prepare(PUBLISH_POINTER_SQL)
            .bind(version, REGISTRY_KEY, current.active_version)
            .run()
        : await database
            .prepare(INSERT_POINTER_IF_EMPTY_SQL)
            .bind(REGISTRY_KEY, version, REGISTRY_KEY)
            .run();
    } catch (error) {
      throw new FeedRegistryPublishError(
        'active pointer activation failed; prior pointer remains authoritative',
        {
          cause: error,
        }
      );
    }
    assertChanges(activation, 'active pointer activation');
    activated = true;
  }

  return {
    version,
    rowCount: feeds.length,
    canonicalRowsSha256: hash,
    sourceCutoffUtc: parsedInput.sourceCutoffUtc,
    publishedAtMs: parsedInput.publishedAtMs,
    activated,
  };
}
