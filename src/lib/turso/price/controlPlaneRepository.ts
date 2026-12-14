import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

import type { OracleFeed } from '@/lib/supabase/queries';

import type { Client, InStatement, InValue, Transaction } from '@libsql/client';

const REGISTRY_KEY = 'active-oracle-feeds';
const MAX_ERROR_LENGTH = 2_000;
const MAX_FEED_REGISTRY_ROWS = 10_000;
const MAX_LEGACY_REGISTRY_BYTES = 16 * 1024 * 1024;
// Configured bounds, not measured provider limits: 16 MiB matches the legacy snapshot cap;
// 4 MiB matches the bounded write batch used by the reputation repository (2026-12-09).
const MAX_FEED_REGISTRY_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_FEED_REGISTRY_BATCH_BYTES = 4 * 1024 * 1024;
const FEED_REGISTRY_BATCH_SIZE = 500;
const UTF8_ENCODER = new TextEncoder();
const feedSchema = z
  .object({
    id: z.string().optional(),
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
    consecutive_failures: z.number().int().min(0).optional(),
    last_success_at: z.string().datetime({ offset: true }).nullable().optional(),
    last_failure_at: z.string().datetime({ offset: true }).nullable().optional(),
    deactivated_reason: z.string().nullable().optional(),
    deactivated_at: z.string().datetime({ offset: true }).nullable().optional(),
    absent_discovery_runs: z.number().int().min(0).optional(),
    last_discovery_at: z.string().datetime({ offset: true }).nullable().optional(),
    created_at: z.string().datetime({ offset: true }).optional(),
    updated_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
const feedRegistrySchema = z.object({ feeds: z.array(feedSchema).max(10_000) }).strict();

export type TursoIngestTriggerSource = 'github_actions' | 'manual';

export interface TursoIngestLease {
  state: 'acquired' | 'busy' | 'completed';
  slotMs: number;
  leaseId: string | null;
  leaseExpiresAtMs: number | null;
}

export interface TursoFeedRegistrySnapshot {
  feeds: OracleFeed[];
  versionHash: string;
  publishedAtMs: number;
}

export interface TursoFeedRegistryPublicationToken {
  generation: number;
}

export interface TursoIngestStatus {
  latestCapturedSlotMs: number | null;
  activeLeaseCount: number;
}

function asInteger(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${label}`);
  return parsed;
}

function asText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid ${label}`);
  return value;
}

function assertSlotMs(slotMs: number): void {
  if (!Number.isSafeInteger(slotMs) || slotMs < 0)
    throw new Error('Invalid Turso ingest slot timestamp');
}

function assertTimestamp(nowMs: number): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0)
    throw new Error('Invalid Turso control-plane timestamp');
}

function assertLeaseDuration(leaseDurationMs: number): void {
  if (
    !Number.isSafeInteger(leaseDurationMs) ||
    leaseDurationMs < 1_000 ||
    leaseDurationMs > 60 * 60 * 1_000
  ) {
    throw new Error('Invalid Turso ingest lease duration');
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

export function canonicalRegistry(feeds: readonly OracleFeed[]): {
  payload: string;
  versionHash: string;
} {
  // An empty registry is a valid authoritative state during a controlled
  // deactivation. Mirroring it prevents stale providers from being revived by
  // a Supabase fallback while the control plane is impaired.
  const sorted = normalizeRegistryFeeds(feeds);
  const payload = JSON.stringify(canonicalize({ feeds: sorted }));
  assertFeedRegistryPayloadSize(payload);
  return { payload, versionHash: bytesToHex(sha256(UTF8_ENCODER.encode(payload))) };
}

function assertFeedRegistryPayloadSize(payload: string): void {
  if (UTF8_ENCODER.encode(payload).byteLength > MAX_FEED_REGISTRY_PAYLOAD_BYTES) {
    throw new Error('Turso feed registry exceeds the 16 MiB payload limit');
  }
}

/** Validate, normalize optional database columns, reject duplicates, and sort deterministically. */
function normalizeRegistryFeeds(feeds: readonly OracleFeed[]): OracleFeed[] {
  const validated = z.array(feedSchema).max(MAX_FEED_REGISTRY_ROWS).parse(feeds);
  const keys = new Set<string>();
  const normalized = validated.map((feed) => {
    const key = `${feed.provider}\u0000${feed.symbol}\u0000${feed.chain_id}`;
    if (keys.has(key)) throw new Error('Turso feed registry contains a duplicate feed key');
    keys.add(key);
    return {
      ...feed,
      consecutive_failures: feed.consecutive_failures ?? 0,
      last_success_at: feed.last_success_at ?? null,
      last_failure_at: feed.last_failure_at ?? null,
      deactivated_reason: feed.deactivated_reason ?? null,
      deactivated_at: feed.deactivated_at ?? null,
      absent_discovery_runs: feed.absent_discovery_runs ?? 0,
      last_discovery_at: feed.last_discovery_at ?? null,
    };
  });
  return normalized.sort((left, right) =>
    registryFeedKey(left).localeCompare(registryFeedKey(right))
  );
}

function registryFeedKey(feed: OracleFeed): string {
  return `${feed.provider}\u0000${feed.symbol}\u0000${feed.chain_id}`;
}

/** Reproduce the pre-v11 JSON snapshot hash when validating a legacy backfill. */
function legacyRegistryHash(feeds: readonly OracleFeed[]): string {
  const validated = z.array(feedSchema).max(MAX_FEED_REGISTRY_ROWS).parse(feeds);
  const sorted = [...validated].sort((left, right) =>
    registryFeedKey(left).localeCompare(registryFeedKey(right))
  );
  const payload = JSON.stringify(canonicalize({ feeds: sorted }));
  assertFeedRegistryPayloadSize(payload);
  return bytesToHex(sha256(UTF8_ENCODER.encode(payload)));
}

function registryFeedValues(feed: OracleFeed): InValue[] {
  const metadata = feed.metadata === null ? null : JSON.stringify(feed.metadata);
  if (metadata !== null && typeof metadata !== 'string') {
    throw new Error('Turso feed registry metadata is not JSON serializable');
  }
  return [
    feed.provider,
    feed.symbol,
    feed.chain_id,
    feed.id ?? null,
    feed.address,
    feed.name,
    feed.decimals,
    feed.category,
    feed.is_active ? 1 : 0,
    feed.source,
    metadata,
    feed.consecutive_failures ?? 0,
    feed.last_success_at ?? null,
    feed.last_failure_at ?? null,
    feed.deactivated_reason ?? null,
    feed.deactivated_at ?? null,
    feed.absent_discovery_runs ?? 0,
    feed.last_discovery_at ?? null,
    feed.created_at ?? null,
    feed.updated_at ?? null,
  ];
}

const INSERT_REGISTRY_FEED_SQL = `INSERT INTO feed_registry(
  provider,symbol,chain_id,feed_id,address,name,decimals,category,is_active,source,
  metadata_json,consecutive_failures,last_success_at,last_failure_at,deactivated_reason,
  deactivated_at,absent_discovery_runs,last_discovery_at,created_at,updated_at
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

function registryStatementPayloadBytes(args: InValue[]): number {
  const serializedArgs = JSON.stringify(args);
  if (typeof serializedArgs !== 'string') {
    throw new Error('Turso feed registry statement is not JSON serializable');
  }
  return (
    UTF8_ENCODER.encode(INSERT_REGISTRY_FEED_SQL).byteLength +
    UTF8_ENCODER.encode(serializedArgs).byteLength
  );
}

async function insertRegistryFeeds(
  transaction: Transaction,
  feeds: readonly OracleFeed[]
): Promise<void> {
  let statements: InStatement[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (statements.length === 0) return;
    await transaction.batch(statements);
    statements = [];
    batchBytes = 0;
  };

  for (const feed of feeds) {
    const args = registryFeedValues(feed);
    const statementBytes = registryStatementPayloadBytes(args);
    if (statementBytes > MAX_FEED_REGISTRY_BATCH_BYTES) {
      throw new Error('Turso feed registry statement exceeds the 4 MiB batch payload limit');
    }
    if (
      statements.length >= FEED_REGISTRY_BATCH_SIZE ||
      batchBytes + statementBytes > MAX_FEED_REGISTRY_BATCH_BYTES
    ) {
      await flush();
    }
    statements.push({ sql: INSERT_REGISTRY_FEED_SQL, args });
    batchBytes += statementBytes;
  }
  await flush();
}

function nullableText(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`Invalid ${label}`);
  return value;
}

function parseRegistryFeed(row: Record<string, unknown>): OracleFeed {
  const metadataText = nullableText(row.metadata_json, 'feed registry metadata');
  let metadata: Record<string, unknown> | null = null;
  if (metadataText !== null) {
    const parsed: unknown = JSON.parse(metadataText);
    metadata = z.record(z.string(), z.unknown()).parse(parsed);
  }
  const feedId = nullableText(row.feed_id, 'feed registry id');
  const createdAt = nullableText(row.created_at, 'feed registry created_at');
  const updatedAt = nullableText(row.updated_at, 'feed registry updated_at');
  return feedSchema.parse({
    ...(feedId === null ? {} : { id: feedId }),
    provider: nullableText(row.provider, 'feed registry provider'),
    symbol: nullableText(row.symbol, 'feed registry symbol'),
    chain_id: asInteger(row.chain_id, 'feed registry chain id'),
    address: nullableText(row.address, 'feed registry address'),
    name: nullableText(row.name, 'feed registry name'),
    decimals: asInteger(row.decimals, 'feed registry decimals'),
    category: nullableText(row.category, 'feed registry category'),
    is_active: Number(row.is_active) === 1,
    source: nullableText(row.source, 'feed registry source'),
    metadata,
    consecutive_failures: asInteger(row.consecutive_failures, 'feed registry failure count'),
    last_success_at: nullableText(row.last_success_at, 'feed registry last success'),
    last_failure_at: nullableText(row.last_failure_at, 'feed registry last failure'),
    deactivated_reason: nullableText(row.deactivated_reason, 'feed registry deactivation reason'),
    deactivated_at: nullableText(row.deactivated_at, 'feed registry deactivation time'),
    absent_discovery_runs: asInteger(row.absent_discovery_runs, 'feed registry discovery count'),
    last_discovery_at: nullableText(row.last_discovery_at, 'feed registry discovery time'),
    ...(createdAt === null ? {} : { created_at: createdAt }),
    ...(updatedAt === null ? {} : { updated_at: updatedAt }),
  });
}

function nullableRegistryState(row: Record<string, unknown> | undefined): {
  versionHash: string;
  feedCount: number;
  publishedAtMs: number;
} | null {
  if (!row) return null;
  return {
    versionHash: asText(row.version_hash, 'feed registry version hash'),
    feedCount: asInteger(row.feed_count, 'feed registry feed count'),
    publishedAtMs: asInteger(row.published_at_ms, 'feed registry publication time'),
  };
}

function rowLease(
  slotMs: number,
  row: Record<string, unknown> | undefined,
  leaseId: string
): TursoIngestLease {
  if (!row) throw new Error('Turso ingest lease was not created');
  const completedAt = row.completed_at_ms;
  if (completedAt !== null && completedAt !== undefined) {
    return { state: 'completed', slotMs, leaseId: null, leaseExpiresAtMs: null };
  }
  const storedLeaseId = asText(row.lease_id, 'ingest lease id');
  const leaseExpiresAtMs = asInteger(row.lease_expires_at_ms, 'ingest lease expiry');
  if (storedLeaseId === leaseId) {
    return { state: 'acquired', slotMs, leaseId, leaseExpiresAtMs };
  }
  return { state: 'busy', slotMs, leaseId: null, leaseExpiresAtMs };
}

async function rollbackQuietly(transaction: Transaction | undefined): Promise<void> {
  if (!transaction) return;
  try {
    await transaction.rollback();
  } catch {
    // Preserve the original error; a closed transaction is already safe.
  }
}

/**
 * Acquire the only active collector lease for a 15-minute slot. A completed
 * raw slot is treated as completed even when it predates the lease table, so
 * this can be introduced without replaying historical slots.
 */
export async function acquireTursoPriceIngestLease(
  client: Client,
  slotMs: number,
  triggerSource: TursoIngestTriggerSource,
  leaseDurationMs: number,
  nowMs: number = Date.now()
): Promise<TursoIngestLease> {
  assertSlotMs(slotMs);
  assertLeaseDuration(leaseDurationMs);
  assertTimestamp(nowMs);
  const leaseId = crypto.randomUUID();
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('write');
    const rawSlot = await transaction.execute({
      sql: 'SELECT slot_ms FROM snapshot_slots WHERE slot_ms=?',
      args: [slotMs],
    });
    if (rawSlot.rows.length > 0) {
      await transaction.execute({
        sql: `INSERT INTO snapshot_ingest_leases(
          slot_ms,lease_id,lease_expires_at_ms,trigger_source,completed_at_ms,last_error,created_at_ms,updated_at_ms
        ) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(slot_ms) DO UPDATE SET
          completed_at_ms=coalesce(snapshot_ingest_leases.completed_at_ms, excluded.completed_at_ms),
          updated_at_ms=excluded.updated_at_ms`,
        args: [slotMs, leaseId, nowMs, triggerSource, nowMs, null, nowMs, nowMs],
      });
      await transaction.commit();
      return { state: 'completed', slotMs, leaseId: null, leaseExpiresAtMs: null };
    }

    await transaction.execute({
      sql: `INSERT OR IGNORE INTO snapshot_ingest_leases(
        slot_ms,lease_id,lease_expires_at_ms,trigger_source,created_at_ms,updated_at_ms
      ) VALUES(?,?,?,?,?,?)`,
      args: [slotMs, leaseId, nowMs + leaseDurationMs, triggerSource, nowMs, nowMs],
    });
    await transaction.execute({
      sql: `UPDATE snapshot_ingest_leases
        SET lease_id=?,lease_expires_at_ms=?,trigger_source=?,last_error=NULL,updated_at_ms=?
        WHERE slot_ms=? AND completed_at_ms IS NULL AND lease_expires_at_ms<=?`,
      args: [leaseId, nowMs + leaseDurationMs, triggerSource, nowMs, slotMs, nowMs],
    });
    const leaseResult = await transaction.execute({
      sql: `SELECT lease_id,lease_expires_at_ms,completed_at_ms
        FROM snapshot_ingest_leases WHERE slot_ms=?`,
      args: [slotMs],
    });
    const lease = rowLease(
      slotMs,
      leaseResult.rows[0] as Record<string, unknown> | undefined,
      leaseId
    );
    await transaction.commit();
    return lease;
  } catch (error) {
    await rollbackQuietly(transaction);
    throw error;
  }
}

export async function completeTursoPriceIngestLease(
  client: Client,
  slotMs: number,
  leaseId: string,
  nowMs: number = Date.now()
): Promise<void> {
  assertSlotMs(slotMs);
  assertTimestamp(nowMs);
  if (!leaseId) throw new Error('Missing Turso ingest lease id');
  const result = await client.execute({
    sql: `UPDATE snapshot_ingest_leases
      SET completed_at_ms=coalesce(completed_at_ms, ?),last_error=NULL,updated_at_ms=?
      WHERE slot_ms=? AND lease_id=?`,
    args: [nowMs, nowMs, slotMs, leaseId],
  });
  if (result.rowsAffected !== 1) throw new Error('Cannot complete an unowned Turso ingest lease');
}

/** Release an owned lease immediately after a failed pre-capture attempt. */
export async function failTursoPriceIngestLease(
  client: Client,
  slotMs: number,
  leaseId: string,
  error: unknown,
  nowMs: number = Date.now()
): Promise<void> {
  assertSlotMs(slotMs);
  assertTimestamp(nowMs);
  if (!leaseId) return;
  const message = (error instanceof Error ? error.message : String(error)).slice(
    0,
    MAX_ERROR_LENGTH
  );
  await client.execute({
    sql: `UPDATE snapshot_ingest_leases
      SET lease_expires_at_ms=?,last_error=?,updated_at_ms=?
      WHERE slot_ms=? AND lease_id=? AND completed_at_ms IS NULL`,
    args: [nowMs, message, nowMs, slotMs, leaseId],
  });
}

async function advanceFeedRegistryGeneration(
  transaction: Transaction
): Promise<TursoFeedRegistryPublicationToken> {
  await transaction.execute({
    sql: `INSERT INTO feed_registry_publish_fences(registry_key,generation) VALUES(?,1)
      ON CONFLICT(registry_key) DO UPDATE SET
        generation=feed_registry_publish_fences.generation+1`,
    args: [REGISTRY_KEY],
  });
  const result = await transaction.execute({
    sql: 'SELECT generation FROM feed_registry_publish_fences WHERE registry_key=?',
    args: [REGISTRY_KEY],
  });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  const generation = asInteger(row?.generation, 'feed registry publication generation');
  if (generation < 1) throw new Error('Invalid feed registry publication generation');
  return { generation };
}

/**
 * Reserve a publication generation before reading the authoritative source.
 * Every later reservation fences earlier in-flight reads, across instances.
 */
export async function reserveTursoFeedRegistryPublication(
  client: Client
): Promise<TursoFeedRegistryPublicationToken> {
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('write');
    const token = await advanceFeedRegistryGeneration(transaction);
    await transaction.commit();
    return token;
  } catch (error) {
    await rollbackQuietly(transaction);
    throw error;
  }
}

/**
 * Publish a complete active-feed registry only for the latest reserved source
 * read. Rows and the state pointer change in one transaction, so readers never
 * see a partially replaced registry. An unchanged registry updates only its
 * publication timestamp after verifying row count and content hash.
 */
export async function publishTursoFeedRegistry(
  client: Client,
  feeds: readonly OracleFeed[],
  token: TursoFeedRegistryPublicationToken,
  nowMs: number = Date.now()
): Promise<TursoFeedRegistrySnapshot> {
  if (!Number.isSafeInteger(token?.generation) || token.generation < 1) {
    throw new Error('Invalid feed registry publication token');
  }
  assertTimestamp(nowMs);
  const normalizedFeeds = normalizeRegistryFeeds(feeds);
  const { versionHash } = canonicalRegistry(normalizedFeeds);
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('write');
    const fenceResult = await transaction.execute({
      sql: 'SELECT generation FROM feed_registry_publish_fences WHERE registry_key=?',
      args: [REGISTRY_KEY],
    });
    const fenceRow = fenceResult.rows[0] as Record<string, unknown> | undefined;
    if (
      !fenceRow ||
      asInteger(fenceRow.generation, 'feed registry publication generation') !== token.generation
    ) {
      throw new Error('Turso feed registry publish was superseded');
    }

    const current = await transaction.execute({
      sql: 'SELECT version_hash,feed_count,published_at_ms FROM feed_registry_state WHERE registry_key=?',
      args: [REGISTRY_KEY],
    });
    const previous = nullableRegistryState(current.rows[0] as Record<string, unknown> | undefined);
    if (previous && previous.publishedAtMs > nowMs) {
      throw new Error('Turso feed registry publish was superseded');
    }

    if (previous?.versionHash === versionHash && previous.feedCount === normalizedFeeds.length) {
      const storedRows = await transaction.execute({
        sql: `SELECT provider,symbol,chain_id,feed_id,address,name,decimals,category,is_active,source,
            metadata_json,consecutive_failures,last_success_at,last_failure_at,deactivated_reason,
            deactivated_at,absent_discovery_runs,last_discovery_at,created_at,updated_at
          FROM feed_registry WHERE is_active=1
          ORDER BY provider,symbol,chain_id LIMIT ?`,
        args: [MAX_FEED_REGISTRY_ROWS + 1],
      });
      if (storedRows.rows.length > MAX_FEED_REGISTRY_ROWS) {
        throw new Error('Turso feed registry exceeds the maximum row count');
      }
      const storedFeeds = storedRows.rows.map((row) =>
        parseRegistryFeed(row as Record<string, unknown>)
      );
      if (
        storedFeeds.length === normalizedFeeds.length &&
        canonicalRegistry(storedFeeds).versionHash === versionHash
      ) {
        const updated = await transaction.execute({
          sql: `UPDATE feed_registry_state SET published_at_ms=?
            WHERE registry_key=? AND published_at_ms<=?`,
          args: [nowMs, REGISTRY_KEY, nowMs],
        });
        if (updated.rowsAffected !== 1) {
          throw new Error('Turso feed registry publish was superseded');
        }
        await transaction.commit();
        return { feeds: normalizedFeeds, versionHash, publishedAtMs: nowMs };
      }
    }

    await transaction.execute('DELETE FROM feed_registry');
    await insertRegistryFeeds(transaction, normalizedFeeds);
    const state = await transaction.execute({
      sql: `INSERT INTO feed_registry_state(registry_key,version_hash,feed_count,published_at_ms)
        VALUES(?,?,?,?)
        ON CONFLICT(registry_key) DO UPDATE SET
          version_hash=excluded.version_hash,
          feed_count=excluded.feed_count,
          published_at_ms=excluded.published_at_ms
        WHERE excluded.published_at_ms>=feed_registry_state.published_at_ms`,
      args: [REGISTRY_KEY, versionHash, normalizedFeeds.length, nowMs],
    });
    if (state.rowsAffected !== 1) throw new Error('Turso feed registry publish was superseded');
    await transaction.commit();
    return { feeds: normalizedFeeds, versionHash, publishedAtMs: nowMs };
  } catch (error) {
    await rollbackQuietly(transaction);
    throw error;
  }
}

/**
 * Return the last complete registry; callers enforce freshness. When the v11
 * pointer is absent, verify and read the legacy snapshot without writing it
 * back so a schema-only upgrade cannot make the registry disappear.
 */
export async function readTursoFeedRegistry(
  client: Client
): Promise<TursoFeedRegistrySnapshot | null> {
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('read');
    const stateResult = await transaction.execute({
      sql: 'SELECT version_hash,feed_count,published_at_ms FROM feed_registry_state WHERE registry_key=?',
      args: [REGISTRY_KEY],
    });
    const state = nullableRegistryState(stateResult.rows[0] as Record<string, unknown> | undefined);
    if (!state) {
      const legacyResult = await transaction.execute({
        sql: `SELECT version_hash,canonical_payload,feed_count,published_at_ms
          FROM feed_registry_snapshots WHERE registry_key=?`,
        args: [REGISTRY_KEY],
      });
      const legacy = legacyResult.rows[0] as Record<string, unknown> | undefined;
      if (!legacy) {
        await transaction.commit();
        return null;
      }

      const legacyPayload = asText(legacy.canonical_payload, 'legacy feed registry payload');
      if (new TextEncoder().encode(legacyPayload).byteLength > MAX_LEGACY_REGISTRY_BYTES) {
        throw new Error('Legacy Turso feed registry exceeds the maximum read payload size');
      }
      const parsed = feedRegistrySchema.parse(JSON.parse(legacyPayload));
      const feedCount = asInteger(legacy.feed_count, 'legacy feed registry count');
      const expectedLegacyHash = asText(legacy.version_hash, 'legacy feed registry hash');
      if (parsed.feeds.length !== feedCount) {
        throw new Error('Legacy Turso feed registry count does not match its payload');
      }
      if (legacyRegistryHash(parsed.feeds) !== expectedLegacyHash) {
        throw new Error('Legacy Turso feed registry payload does not match its hash');
      }
      const publishedAtMs = asInteger(
        legacy.published_at_ms,
        'legacy feed registry publication time'
      );
      await transaction.commit();
      return { feeds: parsed.feeds, versionHash: expectedLegacyHash, publishedAtMs };
    }

    const result = await transaction.execute({
      sql: `SELECT provider,symbol,chain_id,feed_id,address,name,decimals,category,is_active,source,
          metadata_json,consecutive_failures,last_success_at,last_failure_at,deactivated_reason,
          deactivated_at,absent_discovery_runs,last_discovery_at,created_at,updated_at
        FROM feed_registry WHERE is_active=1
        ORDER BY provider,symbol,chain_id LIMIT ?`,
      args: [MAX_FEED_REGISTRY_ROWS + 1],
    });
    if (result.rows.length > MAX_FEED_REGISTRY_ROWS) {
      throw new Error('Turso feed registry exceeds the maximum row count');
    }
    const feeds = result.rows.map((row) => parseRegistryFeed(row as Record<string, unknown>));
    if (feeds.length !== state.feedCount) {
      throw new Error('Turso feed registry row count does not match its state');
    }
    const actualVersionHash = canonicalRegistry(feeds).versionHash;
    if (actualVersionHash !== state.versionHash) {
      throw new Error('Turso feed registry content does not match its state hash');
    }
    await transaction.commit();
    return { feeds, versionHash: state.versionHash, publishedAtMs: state.publishedAtMs };
  } catch (error) {
    await rollbackQuietly(transaction);
    throw error;
  }
}

export interface TursoFeedRegistryBackfillResult {
  status: 'migrated' | 'already_migrated' | 'missing_legacy_snapshot';
  feedCount: number;
  versionHash: string | null;
  publishedAtMs: number | null;
}

/**
 * Explicit, idempotent v10 JSON snapshot backfill. This helper is never called
 * from request-time schema initialization: staging must verify the result
 * before any production cutover. The legacy snapshot remains untouched as a
 * read-only rollback source.
 */
export async function backfillTursoFeedRegistryFromSnapshot(
  client: Client
): Promise<TursoFeedRegistryBackfillResult> {
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('write');
    const existingState = await transaction.execute({
      sql: 'SELECT version_hash,feed_count,published_at_ms FROM feed_registry_state WHERE registry_key=?',
      args: [REGISTRY_KEY],
    });
    const existing = nullableRegistryState(
      existingState.rows[0] as Record<string, unknown> | undefined
    );
    if (existing) {
      const normalizedResult = await transaction.execute({
        sql: `SELECT provider,symbol,chain_id,feed_id,address,name,decimals,category,is_active,source,
            metadata_json,consecutive_failures,last_success_at,last_failure_at,deactivated_reason,
            deactivated_at,absent_discovery_runs,last_discovery_at,created_at,updated_at
          FROM feed_registry WHERE is_active=1
          ORDER BY provider,symbol,chain_id LIMIT ?`,
        args: [MAX_FEED_REGISTRY_ROWS + 1],
      });
      if (normalizedResult.rows.length > MAX_FEED_REGISTRY_ROWS) {
        throw new Error('Turso feed registry exceeds the maximum row count');
      }
      const normalizedFeeds = normalizedResult.rows.map((row) =>
        parseRegistryFeed(row as Record<string, unknown>)
      );
      if (normalizedFeeds.length !== existing.feedCount) {
        throw new Error('Turso feed registry row count does not match its state');
      }
      if (canonicalRegistry(normalizedFeeds).versionHash !== existing.versionHash) {
        throw new Error('Turso feed registry content does not match its state hash');
      }
      await transaction.commit();
      return {
        status: 'already_migrated',
        feedCount: existing.feedCount,
        versionHash: existing.versionHash,
        publishedAtMs: existing.publishedAtMs,
      };
    }

    const legacyResult = await transaction.execute({
      sql: `SELECT version_hash,canonical_payload,feed_count,published_at_ms
        FROM feed_registry_snapshots WHERE registry_key=?`,
      args: [REGISTRY_KEY],
    });
    const legacy = legacyResult.rows[0] as Record<string, unknown> | undefined;
    if (!legacy) {
      await transaction.commit();
      return {
        status: 'missing_legacy_snapshot',
        feedCount: 0,
        versionHash: null,
        publishedAtMs: null,
      };
    }

    const legacyPayload = asText(legacy.canonical_payload, 'legacy feed registry payload');
    if (new TextEncoder().encode(legacyPayload).byteLength > MAX_LEGACY_REGISTRY_BYTES) {
      throw new Error('Legacy Turso feed registry exceeds the maximum backfill payload size');
    }
    const parsed = feedRegistrySchema.parse(JSON.parse(legacyPayload));
    const feedCount = asInteger(legacy.feed_count, 'legacy feed registry count');
    const expectedLegacyHash = asText(legacy.version_hash, 'legacy feed registry hash');
    if (parsed.feeds.length !== feedCount) {
      throw new Error('Legacy Turso feed registry count does not match its payload');
    }
    if (legacyRegistryHash(parsed.feeds) !== expectedLegacyHash) {
      throw new Error('Legacy Turso feed registry payload does not match its hash');
    }
    const normalizedFeeds = normalizeRegistryFeeds(parsed.feeds);
    const { versionHash } = canonicalRegistry(normalizedFeeds);
    const publishedAtMs = asInteger(
      legacy.published_at_ms,
      'legacy feed registry publication time'
    );

    // A backfill supersedes any source read that started before it. A new
    // source read reserved after this transaction will receive the next value.
    await advanceFeedRegistryGeneration(transaction);
    await transaction.execute('DELETE FROM feed_registry');
    await insertRegistryFeeds(transaction, normalizedFeeds);
    await transaction.execute({
      sql: `INSERT INTO feed_registry_state(registry_key,version_hash,feed_count,published_at_ms)
        VALUES(?,?,?,?)`,
      args: [REGISTRY_KEY, versionHash, normalizedFeeds.length, publishedAtMs],
    });
    await transaction.commit();
    return {
      status: 'migrated',
      feedCount: normalizedFeeds.length,
      versionHash,
      publishedAtMs,
    };
  } catch (error) {
    await rollbackQuietly(transaction);
    throw error;
  }
}

/** Small operational read used by readiness checks; it never touches Supabase. */
export async function getTursoPriceIngestStatus(
  client: Client,
  nowMs: number = Date.now()
): Promise<TursoIngestStatus> {
  assertTimestamp(nowMs);
  const [latest, active] = await Promise.all([
    client.execute('SELECT max(slot_ms) AS slot_ms FROM snapshot_slots'),
    client.execute({
      sql: `SELECT count(*) AS count FROM snapshot_ingest_leases
        WHERE completed_at_ms IS NULL AND lease_expires_at_ms>?`,
      args: [nowMs],
    }),
  ]);
  const rawSlot = latest.rows[0]?.slot_ms;
  return {
    latestCapturedSlotMs:
      rawSlot === null || rawSlot === undefined ? null : asInteger(rawSlot, 'latest Turso slot'),
    activeLeaseCount: asInteger(active.rows[0]?.count, 'active Turso ingest lease count'),
  };
}
