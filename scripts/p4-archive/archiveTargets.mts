import { createHash, createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import {
  ARCHIVE_PROTOCOL_LIMITS,
  ArchiveProtocolError,
  readPreparedArchiveChunk,
  readPreparedArchiveManifest,
  type PreparedEncryptedArchive,
} from './archiveProtocol.mts';

export const ARCHIVE_UPLOAD_LIMITS = Object.freeze({
  batchChunks: 16,
  transactionTimeoutMs: 10_000,
  maxAttempts: 4,
  retryDelaysMs: Object.freeze([50, 150, 400]),
  maxRunMs: 15 * 60_000,
});

export const API_USAGE_AUDIT_LIMITS = Object.freeze({
  retentionDays: 90,
  maxEventBytes: 1_024,
  enqueueTimeoutMs: 1_000,
  healthReportTimeoutMs: 200,
  batchEvents: 25,
  batchBytes: 32 * 1_024,
  leaseMs: 60_000,
  transactionTimeoutMs: 10_000,
  releaseTimeoutMs: 100,
  maxAttempts: 4,
  retryDelaysMs: Object.freeze([50, 150, 400]),
  snapshotTimeoutMs: 200,
  reportReserveMs: 500,
  maxBatchesPerRun: 40,
  maxRunMs: 60_000,
});

const AUDIT_EVENT_KEYS = [
  'occurredAt',
  'apiKeyHash',
  'endpointTemplate',
  'method',
  'statusCode',
  'latencyMs',
  'eventId',
] as const;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const EVENT_ID_PATTERN = /^[a-f0-9]{64}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const auditRouteTemplateBrand: unique symbol = Symbol('ApiUsageAuditRouteTemplate');
const registeredAuditRouteTemplates = new Set<string>();

export type ArchiveChunkWrite = Readonly<{
  sequence: number;
  idempotencyKey: string;
  ciphertextSha256: string;
  ciphertext: Buffer;
}>;

export type ArchiveBatchWriteOptions = Readonly<{
  transactionTimeoutMs: typeof ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  signal: AbortSignal;
}>;

export type ArchiveStartResult = Readonly<{
  state: 'created' | 'resumed' | 'already-committed';
  nextSequence: number;
  manifestSha256: string;
}>;

export type ArchiveHealth = Readonly<{
  state: 'uploading' | 'staging' | 'failed';
  archiveId: string;
  backend: 'turso' | 'neon';
  nextSequence: number;
  totalChunks: number;
  backlogChunks: number;
  retries: number;
  failureCode?: 'timeout' | 'retry_exhausted' | 'target_error' | 'manifest_error';
}>;

export type ArchiveControlOptions = Readonly<{
  transactionTimeoutMs: typeof ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  signal: AbortSignal;
}>;

/**
 * Driver-neutral contract. Implementations must make each chunk batch and its
 * nextSequence checkpoint atomic, reject archiveId/hash conflicts, use
 * idempotencyKey for each chunk, and honor the abort signal/transaction limit.
 * This package intentionally contains no SQL, credentials, or provider client.
 */
export interface EncryptedArchiveTarget {
  readonly backend: 'turso' | 'neon';
  beginArchive(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      chunkCount: number;
    },
    options: ArchiveControlOptions
  ): Promise<ArchiveStartResult>;
  writeChunkBatch(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      chunks: readonly ArchiveChunkWrite[];
      nextSequence: number;
    },
    options: ArchiveBatchWriteOptions
  ): Promise<void>;
  writeStagingManifest(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      manifestBytes: Buffer;
      chunkCount: number;
    },
    options: ArchiveBatchWriteOptions
  ): Promise<void>;
  reportArchiveHealth(event: ArchiveHealth, options: ArchiveControlOptions): Promise<void>;
}

/** Turso holds complete encrypted Supabase/Neon generations. */
export interface TursoEncryptedArchiveAdapter extends EncryptedArchiveTarget {
  readonly backend: 'turso';
}

/** Neon holds complete encrypted Turso generations. */
export interface NeonEncryptedArchiveAdapter extends EncryptedArchiveTarget {
  readonly backend: 'neon';
}

export class TransientArchiveTargetError extends Error {
  readonly retryable = true;

  constructor() {
    super('Transient archive target failure');
    this.name = 'TransientArchiveTargetError';
  }
}

export class ArchiveTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveTargetError';
  }
}

export type ArchiveUploadReport = Readonly<{
  state: 'staging' | 'already-committed';
  backend: 'turso' | 'neon';
  archiveId: string;
  chunkCount: number;
  nextSequence: number;
  requests: number;
  retries: number;
}>;

/**
 * Uploads immutable ciphertext records in serial bounded transactions. A
 * retry reuses the same archive ID, sequence, ciphertext hash, and manifest
 * hash. The function stores only a staging manifest; read-back, isolated
 * restore, and the final commit/pointer swap remain a separate release gate.
 */
export async function uploadEncryptedArchive(
  target: EncryptedArchiveTarget,
  archive: PreparedEncryptedArchive
): Promise<ArchiveUploadReport> {
  const startedAt = performance.now();
  const manifestBytes = await readPreparedArchiveManifest(archive);
  if (createHash('sha256').update(manifestBytes).digest('hex') !== archive.manifestSha256) {
    throw new ArchiveTargetError('Prepared archive manifest hash changed');
  }
  let requests = 0;
  let retries = 0;
  let nextSequence = 0;
  let begun = false;
  const deadlineAt = startedAt + ARCHIVE_UPLOAD_LIMITS.maxRunMs;

  try {
    if (target.backend !== 'turso' && target.backend !== 'neon') {
      throw new ArchiveTargetError('Archive target backend is not allowlisted');
    }
    begun = true;
    const begin = await withBoundedRetry(
      (signal) => {
        requests += 1;
        return target.beginArchive(
          {
            archiveId: archive.archiveId,
            keyId: archive.keyId,
            manifestSha256: archive.manifestSha256,
            chunkCount: archive.chunkCount,
          },
          {
            transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
            signal,
          }
        );
      },
      () => {
        retries += 1;
      },
      { timeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, deadlineAt }
    );
    if (!['created', 'resumed', 'already-committed'].includes(begin.state)) {
      throw new ArchiveTargetError('Archive target returned an invalid generation state');
    }
    if (begin.manifestSha256 !== archive.manifestSha256) {
      throw new ArchiveTargetError('Archive ID already exists with a different manifest hash');
    }
    if (
      !Number.isSafeInteger(begin.nextSequence) ||
      begin.nextSequence < 0 ||
      begin.nextSequence > archive.chunkCount
    ) {
      throw new ArchiveTargetError('Archive target returned an invalid checkpoint');
    }
    if (begin.state === 'created' && begin.nextSequence !== 0) {
      throw new ArchiveTargetError('New archive generation must start with an empty checkpoint');
    }
    nextSequence = begin.nextSequence;

    if (begin.state === 'already-committed') {
      if (nextSequence !== archive.chunkCount) {
        throw new ArchiveTargetError('Committed archive has an incomplete checkpoint');
      }
      return {
        state: 'already-committed',
        backend: target.backend,
        archiveId: archive.archiveId,
        chunkCount: archive.chunkCount,
        nextSequence,
        requests,
        retries,
      };
    }

    while (nextSequence < archive.chunkCount) {
      assertRunWithinLimit(startedAt);
      const batch: ArchiveChunkWrite[] = [];
      let batchBytes = 0;
      const batchStart = nextSequence;
      while (
        nextSequence < archive.chunkCount &&
        batch.length < ARCHIVE_UPLOAD_LIMITS.batchChunks
      ) {
        const descriptor = archive.blocks[nextSequence];
        const ciphertext = await readPreparedArchiveChunk(archive, nextSequence);
        const maximumBlockBytes =
          ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes;
        if (
          !descriptor ||
          ciphertext.byteLength !== descriptor.ciphertextBytes ||
          ciphertext.byteLength > maximumBlockBytes ||
          batchBytes + ciphertext.byteLength > ARCHIVE_UPLOAD_LIMITS.batchChunks * maximumBlockBytes
        ) {
          throw new ArchiveTargetError('Prepared archive block violates the batch byte bound');
        }
        batchBytes += ciphertext.byteLength;
        batch.push(
          Object.freeze({
            sequence: nextSequence,
            idempotencyKey: `${archive.archiveId}:${nextSequence}`,
            ciphertextSha256: descriptor.sha256,
            ciphertext,
          })
        );
        nextSequence += 1;
      }
      const committedNextSequence = nextSequence;
      nextSequence = batchStart;
      await withBoundedRetry(
        (signal) => {
          requests += 1;
          return target
            .writeChunkBatch(
              {
                archiveId: archive.archiveId,
                keyId: archive.keyId,
                manifestSha256: archive.manifestSha256,
                chunks: Object.freeze(batch),
                nextSequence: committedNextSequence,
              },
              { transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, signal }
            )
            .then(() => {
              if (signal.aborted) throw new Error('target deadline exceeded');
            });
        },
        () => {
          retries += 1;
        },
        { deadlineAt }
      );
      nextSequence = committedNextSequence;
      await reportArchiveHealth(
        target,
        {
          state: 'uploading',
          archiveId: archive.archiveId,
          backend: target.backend,
          nextSequence,
          totalChunks: archive.chunkCount,
          backlogChunks: archive.chunkCount - nextSequence,
          retries,
        },
        deadlineAt
      );
    }

    assertRunWithinLimit(startedAt);
    await withBoundedRetry(
      (signal) => {
        requests += 1;
        return target
          .writeStagingManifest(
            {
              archiveId: archive.archiveId,
              keyId: archive.keyId,
              manifestSha256: archive.manifestSha256,
              manifestBytes,
              chunkCount: archive.chunkCount,
            },
            { transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, signal }
          )
          .then(() => {
            if (signal.aborted) throw new Error('target deadline exceeded');
          });
      },
      () => {
        retries += 1;
      },
      { deadlineAt }
    );
    await reportArchiveHealth(
      target,
      {
        state: 'staging',
        archiveId: archive.archiveId,
        backend: target.backend,
        nextSequence,
        totalChunks: archive.chunkCount,
        backlogChunks: 0,
        retries,
      },
      deadlineAt
    );
    return {
      state: 'staging',
      backend: target.backend,
      archiveId: archive.archiveId,
      chunkCount: archive.chunkCount,
      nextSequence,
      requests,
      retries,
    };
  } catch (error) {
    if (begun) {
      await reportArchiveHealth(target, {
        state: 'failed',
        archiveId: archive.archiveId,
        backend: target.backend,
        nextSequence,
        totalChunks: archive.chunkCount,
        backlogChunks: Math.max(archive.chunkCount - nextSequence, 0),
        retries,
        failureCode: failureCode(error),
      }).catch(() => undefined);
    }
    throw error;
  }
}

export type ApiUsageAuditEvent = Readonly<{
  occurredAt: string;
  apiKeyHash: string;
  endpointTemplate: string;
  method: string;
  statusCode: number;
  latencyMs: number;
  eventId: string;
}>;

export type NewApiUsageAuditEvent = Readonly<{
  requestId: string;
  rawApiKey: string;
  pseudonymizationKey: Uint8Array;
  occurredAt: string;
  endpointTemplate: ApiUsageAuditRouteTemplate;
  method: string;
  statusCode: number;
  latencyMs: number;
}>;

/**
 * Opaque handle declared once from a router's route definition. Never create
 * one from a request URL or a matched path containing parameter values.
 */
export type ApiUsageAuditRouteTemplate = Readonly<{
  template: string;
  readonly [auditRouteTemplateBrand]: true;
}>;

export function declareApiUsageAuditRouteTemplate(template: string): ApiUsageAuditRouteTemplate {
  if (!isEndpointTemplate(template)) {
    throw new ArchiveTargetError('API audit route declaration is malformed');
  }
  registeredAuditRouteTemplates.add(template);
  return Object.freeze({ template, [auditRouteTemplateBrand]: true as const });
}

/**
 * Create the seven-field individual-request evidence record. Neither the raw
 * API key nor request ID is returned or persisted; only a stable API-key pseudonym
 * and a one-way request event ID leave this function.
 */
export function createApiUsageAuditEvent(input: NewApiUsageAuditEvent): ApiUsageAuditEvent {
  if (
    typeof input.rawApiKey !== 'string' ||
    input.rawApiKey.length < 1 ||
    input.rawApiKey.length > 8_192 ||
    !(input.pseudonymizationKey instanceof Uint8Array) ||
    input.pseudonymizationKey.byteLength < 32 ||
    typeof input.requestId !== 'string' ||
    !REQUEST_ID_PATTERN.test(input.requestId) ||
    !isDeclaredAuditRouteTemplate(input.endpointTemplate)
  ) {
    throw new ArchiveTargetError('API audit identity input is malformed');
  }
  const apiKeyHash = createApiKeyPseudonym(input.pseudonymizationKey, input.rawApiKey);
  const eventId = createHash('sha256')
    .update(
      // codeql[js/insufficient-password-hash] This hashes an already-keyed pseudonym with request metadata for idempotency, not a password.
      JSON.stringify([
        'insight-api-usage-v1',
        apiKeyHash,
        input.requestId,
        input.occurredAt,
        input.endpointTemplate.template,
        input.method,
        input.statusCode,
        input.latencyMs,
      ]),
      'utf8'
    )
    .digest('hex');
  return validateApiUsageAuditEvent({
    occurredAt: input.occurredAt,
    apiKeyHash,
    endpointTemplate: input.endpointTemplate.template,
    method: input.method,
    statusCode: input.statusCode,
    latencyMs: input.latencyMs,
    eventId,
  });
}

export function validateApiUsageAuditEvent(value: unknown): ApiUsageAuditEvent {
  if (!isRecord(value) || !hasExactKeys(value, [...AUDIT_EVENT_KEYS])) {
    throw new ArchiveTargetError('API audit event must contain exactly the seven approved fields');
  }
  if (
    typeof value.occurredAt !== 'string' ||
    !isCanonicalIsoTimestamp(value.occurredAt) ||
    typeof value.apiKeyHash !== 'string' ||
    !HASH_PATTERN.test(value.apiKeyHash) ||
    typeof value.endpointTemplate !== 'string' ||
    !registeredAuditRouteTemplates.has(value.endpointTemplate) ||
    !isEndpointTemplate(value.endpointTemplate) ||
    typeof value.method !== 'string' ||
    !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(value.method) ||
    !Number.isSafeInteger(value.statusCode) ||
    Number(value.statusCode) < 100 ||
    Number(value.statusCode) > 599 ||
    !Number.isSafeInteger(value.latencyMs) ||
    Number(value.latencyMs) < 0 ||
    Number(value.latencyMs) > 60 * 60 * 1_000 ||
    typeof value.eventId !== 'string' ||
    !EVENT_ID_PATTERN.test(value.eventId)
  ) {
    throw new ArchiveTargetError('API audit event contains an invalid value');
  }
  return Object.freeze({
    occurredAt: value.occurredAt,
    apiKeyHash: value.apiKeyHash,
    endpointTemplate: value.endpointTemplate,
    method: value.method,
    statusCode: Number(value.statusCode),
    latencyMs: Number(value.latencyMs),
    eventId: value.eventId,
  });
}

export type AuditQueueSnapshot = Readonly<{
  backlogEvents: number;
  oldestEventAgeMs: number | null;
  droppedEvents: number;
}>;

export type LeasedAuditBatch = Readonly<{
  leaseId: string;
  events: readonly ApiUsageAuditEvent[];
  snapshot: AuditQueueSnapshot;
}>;

export type AuditPipelineHealth = Readonly<{
  state: 'idle' | 'flushed' | 'limited' | 'degraded';
  backlogEvents: number | null;
  oldestEventAgeMs: number | null;
  droppedEvents: number | null;
  acknowledgedEvents: number;
  retriedBatches: number;
  failedBatches: number;
  failureCode?:
    | 'event_validation'
    | 'batch_bound'
    | 'neon_write'
    | 'queue_ack'
    | 'queue_read'
    | 'queue_full';
}>;

export interface DurableApiUsageAuditQueue {
  /** The concrete DO must enforce its persisted event/byte cap and return `full` visibly. */
  enqueue(
    event: ApiUsageAuditEvent,
    options: { timeoutMs: typeof API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs; signal: AbortSignal }
  ): Promise<{
    state: 'queued' | 'duplicate' | 'full';
    snapshot: AuditQueueSnapshot;
  }>;
  leaseNextBatch(input: {
    requestId: string;
    maxEvents: typeof API_USAGE_AUDIT_LIMITS.batchEvents;
    maxBytes: typeof API_USAGE_AUDIT_LIMITS.batchBytes;
    leaseMs: typeof API_USAGE_AUDIT_LIMITS.leaseMs;
    timeoutMs: typeof API_USAGE_AUDIT_LIMITS.transactionTimeoutMs;
    signal: AbortSignal;
  }): Promise<LeasedAuditBatch | null>;
  acknowledge(leaseId: string, eventIds: readonly string[], signal: AbortSignal): Promise<void>;
  release(leaseId: string, signal: AbortSignal): Promise<void>;
  snapshot(signal: AbortSignal): Promise<AuditQueueSnapshot>;
  reportHealth(event: AuditPipelineHealth, signal: AbortSignal): Promise<void>;
}

export interface NeonApiUsageAuditAdapter {
  readonly backend: 'neon';
  /** Must use eventId as a unique idempotency key and retain no more than 90 days. */
  insertIdempotentBatch(
    events: readonly ApiUsageAuditEvent[],
    options: {
      transactionTimeoutMs: typeof API_USAGE_AUDIT_LIMITS.transactionTimeoutMs;
      retentionDays: typeof API_USAGE_AUDIT_LIMITS.retentionDays;
      signal: AbortSignal;
    }
  ): Promise<{ inserted: number; duplicates: number }>;
}

export type AuditFlushReport = Readonly<{
  state: AuditPipelineHealth['state'];
  acknowledgedEvents: number;
  retriedBatches: number;
  failedBatches: number;
  backlogEvents: number | null;
  oldestEventAgeMs: number | null;
  droppedEvents: number | null;
  failureCode?: AuditPipelineHealth['failureCode'];
}>;

/**
 * Serial, bounded DO-queue to Neon flush. Events stay leased in the queue until
 * Neon confirms the idempotent event IDs. On any failed write/ack the lease is
 * released and the event remains available for retry; health omits event data.
 */
export async function flushApiUsageAuditToNeon(
  queue: DurableApiUsageAuditQueue,
  neon: NeonApiUsageAuditAdapter,
  runtime: {
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
    maxRunMs?: number;
  } = {}
): Promise<AuditFlushReport> {
  const now = runtime.now ?? (() => performance.now());
  const sleep = runtime.sleep ?? defaultSleep;
  const startedAt = now();
  const maxRunMs =
    runtime.maxRunMs === undefined
      ? API_USAGE_AUDIT_LIMITS.maxRunMs
      : Math.min(runtime.maxRunMs, API_USAGE_AUDIT_LIMITS.maxRunMs);
  if (!Number.isFinite(maxRunMs) || maxRunMs < 1) {
    throw new ArchiveTargetError('Audit flush run limit must be a positive finite duration');
  }
  const deadlineAt = startedAt + maxRunMs;
  const reportReserveMs = Math.min(API_USAGE_AUDIT_LIMITS.reportReserveMs, Math.ceil(maxRunMs / 4));
  const workDeadlineAt = deadlineAt - reportReserveMs;
  let acknowledgedEvents = 0;
  let retriedBatches = 0;
  let failedBatches = 0;
  let batchesProcessed = 0;
  let failureCode: AuditPipelineHealth['failureCode'];
  let state: AuditPipelineHealth['state'] = 'idle';

  for (let batchIndex = 0; batchIndex < API_USAGE_AUDIT_LIMITS.maxBatchesPerRun; batchIndex += 1) {
    if (now() >= workDeadlineAt) {
      state = 'limited';
      break;
    }
    let lease: LeasedAuditBatch | null;
    try {
      const leaseRequestId = randomUUID();
      lease = await withBoundedRetry(
        (signal) =>
          queue.leaseNextBatch({
            requestId: leaseRequestId,
            maxEvents: API_USAGE_AUDIT_LIMITS.batchEvents,
            maxBytes: API_USAGE_AUDIT_LIMITS.batchBytes,
            leaseMs: API_USAGE_AUDIT_LIMITS.leaseMs,
            timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
            signal,
          }),
        () => {
          retriedBatches += 1;
        },
        {
          maxAttempts: API_USAGE_AUDIT_LIMITS.maxAttempts,
          retryDelaysMs: API_USAGE_AUDIT_LIMITS.retryDelaysMs,
          timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
          sleep,
          deadlineAt: workDeadlineAt,
          now,
        }
      );
    } catch {
      failedBatches += 1;
      failureCode = 'queue_read';
      state = 'degraded';
      break;
    }
    if (!lease) {
      state = acknowledgedEvents > 0 ? 'flushed' : 'idle';
      break;
    }

    let validated: ApiUsageAuditEvent[];
    try {
      if (lease.events.length < 1 || lease.events.length > API_USAGE_AUDIT_LIMITS.batchEvents) {
        throw new ArchiveTargetError('Leased batch exceeds event count');
      }
      validated = lease.events.map(validateApiUsageAuditEvent);
      const payloadBytes = validated.reduce(
        (total, event) => total + Buffer.byteLength(JSON.stringify(event), 'utf8'),
        0
      );
      if (
        validated.some(
          (event) =>
            Buffer.byteLength(JSON.stringify(event), 'utf8') > API_USAGE_AUDIT_LIMITS.maxEventBytes
        ) ||
        payloadBytes > API_USAGE_AUDIT_LIMITS.batchBytes
      ) {
        throw new ArchiveTargetError('Leased batch exceeds the configured byte bound');
      }
    } catch {
      await releaseAuditLease(queue, lease.leaseId, deadlineAt, now).catch(() => undefined);
      failedBatches += 1;
      failureCode = 'batch_bound';
      state = 'degraded';
      break;
    }

    try {
      await withBoundedRetry(
        (signal) =>
          neon.insertIdempotentBatch(validated, {
            transactionTimeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
            retentionDays: API_USAGE_AUDIT_LIMITS.retentionDays,
            signal,
          }),
        () => {
          retriedBatches += 1;
        },
        {
          maxAttempts: API_USAGE_AUDIT_LIMITS.maxAttempts,
          retryDelaysMs: API_USAGE_AUDIT_LIMITS.retryDelaysMs,
          timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
          sleep,
          deadlineAt: workDeadlineAt,
          now,
        }
      );
    } catch {
      await releaseAuditLease(queue, lease.leaseId, deadlineAt, now).catch(() => undefined);
      failedBatches += 1;
      failureCode = 'neon_write';
      state = 'degraded';
      break;
    }

    try {
      await withBoundedRetry(
        (signal) =>
          queue.acknowledge(
            lease.leaseId,
            validated.map((event) => event.eventId),
            signal
          ),
        () => {
          retriedBatches += 1;
        },
        {
          maxAttempts: API_USAGE_AUDIT_LIMITS.maxAttempts,
          retryDelaysMs: API_USAGE_AUDIT_LIMITS.retryDelaysMs,
          timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
          sleep,
          deadlineAt: workDeadlineAt,
          now,
        }
      );
    } catch {
      await releaseAuditLease(queue, lease.leaseId, deadlineAt, now).catch(() => undefined);
      failedBatches += 1;
      failureCode = 'queue_ack';
      state = 'degraded';
      break;
    }
    acknowledgedEvents += validated.length;
    batchesProcessed += 1;
    state = 'flushed';
  }

  const snapshot = await withBoundedRetry(
    (signal) => queue.snapshot(signal),
    () => undefined,
    {
      maxAttempts: 1,
      timeoutMs: Math.min(
        API_USAGE_AUDIT_LIMITS.snapshotTimeoutMs,
        Math.max(1, Math.floor(reportReserveMs / 2))
      ),
      deadlineAt,
      now,
    }
  ).catch(() => null);
  if (
    batchesProcessed >= API_USAGE_AUDIT_LIMITS.maxBatchesPerRun &&
    snapshot?.backlogEvents !== 0 &&
    state === 'flushed'
  ) {
    state = 'limited';
  }
  const health: AuditPipelineHealth = Object.freeze({
    state,
    backlogEvents: snapshot ? boundedNonnegative(snapshot.backlogEvents) : null,
    oldestEventAgeMs:
      snapshot?.oldestEventAgeMs === null || !snapshot
        ? null
        : boundedNonnegative(snapshot.oldestEventAgeMs),
    droppedEvents: snapshot ? boundedNonnegative(snapshot.droppedEvents) : null,
    acknowledgedEvents,
    retriedBatches,
    failedBatches,
    ...(failureCode ? { failureCode } : {}),
  });
  await reportAuditHealth(queue, health, {
    timeoutMs: Math.min(
      API_USAGE_AUDIT_LIMITS.healthReportTimeoutMs,
      Math.max(1, Math.floor(reportReserveMs / 2))
    ),
    deadlineAt,
    now,
  }).catch(() => undefined);
  return Object.freeze({ ...health });
}

/** Enqueue one request event without falling back to an hourly aggregate. */
export async function enqueueApiUsageAuditEvent(
  queue: DurableApiUsageAuditQueue,
  event: ApiUsageAuditEvent
): Promise<Awaited<ReturnType<DurableApiUsageAuditQueue['enqueue']>>> {
  const validEvent = validateApiUsageAuditEvent(event);
  const now = () => performance.now();
  const deadlineAt = now() + API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs;
  const result = await withBoundedRetry(
    (signal) =>
      queue.enqueue(validEvent, {
        timeoutMs: API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs,
        signal,
      }),
    () => undefined,
    {
      maxAttempts: 1,
      timeoutMs: API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs,
      deadlineAt,
      now,
    }
  );
  if (result.state === 'full') {
    await reportAuditHealth(
      queue,
      {
        state: 'degraded',
        backlogEvents: boundedNonnegative(result.snapshot.backlogEvents),
        oldestEventAgeMs:
          result.snapshot.oldestEventAgeMs === null
            ? null
            : boundedNonnegative(result.snapshot.oldestEventAgeMs),
        droppedEvents: boundedNonnegative(result.snapshot.droppedEvents),
        acknowledgedEvents: 0,
        retriedBatches: 0,
        failedBatches: 1,
        failureCode: 'queue_full',
      },
      { timeoutMs: API_USAGE_AUDIT_LIMITS.healthReportTimeoutMs, deadlineAt, now }
    ).catch(() => undefined);
  }
  return result;
}

async function releaseAuditLease(
  queue: DurableApiUsageAuditQueue,
  leaseId: string,
  deadlineAt: number,
  now: () => number
): Promise<void> {
  await withBoundedRetry(
    (signal) => queue.release(leaseId, signal),
    () => undefined,
    {
      maxAttempts: 1,
      timeoutMs: API_USAGE_AUDIT_LIMITS.releaseTimeoutMs,
      deadlineAt,
      now,
    }
  );
}

async function reportAuditHealth(
  queue: DurableApiUsageAuditQueue,
  event: AuditPipelineHealth,
  options: { timeoutMs: number; deadlineAt: number; now: () => number }
): Promise<void> {
  await withBoundedRetry(
    (signal) => queue.reportHealth(event, signal),
    () => undefined,
    {
      maxAttempts: 1,
      timeoutMs: options.timeoutMs,
      deadlineAt: options.deadlineAt,
      now: options.now,
    }
  );
}

async function withBoundedRetry<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  onRetry: () => void,
  options: {
    maxAttempts?: number;
    retryDelaysMs?: readonly number[];
    timeoutMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
    deadlineAt?: number;
    now?: () => number;
  } = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? ARCHIVE_UPLOAD_LIMITS.maxAttempts;
  const retryDelaysMs = options.retryDelaysMs ?? ARCHIVE_UPLOAD_LIMITS.retryDelaysMs;
  const timeoutMs = options.timeoutMs ?? ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => performance.now());
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingMs =
      options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
    if (remainingMs <= 0) {
      lastError = timeoutError();
      break;
    }
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(timeoutMs, remainingMs))));
    try {
      return await withAbortDeadline(operation(signal), signal);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === maxAttempts) break;
      onRetry();
      const delayMs = retryDelaysMs[attempt - 1] ?? retryDelaysMs.at(-1) ?? 0;
      const afterFailureMs =
        options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
      if (afterFailureMs <= 0) break;
      await sleep(Math.min(delayMs, Math.max(0, afterFailureMs)));
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new ArchiveTargetError('Bounded target operation failed');
}

async function reportArchiveHealth(
  target: EncryptedArchiveTarget,
  event: ArchiveHealth,
  deadlineAt?: number
): Promise<void> {
  await withBoundedRetry(
    (signal) =>
      target.reportArchiveHealth(event, {
        transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
        signal,
      }),
    () => undefined,
    {
      maxAttempts: 1,
      timeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
      ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    }
  );
}

async function withAbortDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw timeoutError();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(timeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function timeoutError(): Error {
  const error = new Error('Bounded operation exceeded its deadline');
  error.name = 'TimeoutError';
  return error;
}

function createApiKeyPseudonym(secretKey: Uint8Array, apiKey: string): string {
  // API keys are machine credentials; this keyed HMAC is a stable pseudonym,
  // not a password verifier. The independent secret key is absent from events.

  // codeql[js/insufficient-password-hash] API keys are machine credentials; this is keyed pseudonymization, not password storage.
  return createHmac('sha256', secretKey).update(apiKey, 'utf8').digest('hex');
}

function isEndpointTemplate(value: string): boolean {
  if (
    value.length < 1 ||
    value.length > 160 ||
    !value.startsWith('/') ||
    value.includes('//') ||
    /[?#%\\\u0000-\u0020\u007f]/.test(value)
  ) {
    return false;
  }
  if (value === '/') return true;
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => segment.length === 0)) return false;
  return segments.every((segment) => {
    if (
      /^\[[A-Za-z][A-Za-z0-9]*\]$/.test(segment) ||
      /^\[\.\.\.[A-Za-z][A-Za-z0-9]*\]$/.test(segment)
    ) {
      return true;
    }
    if (/^:[A-Za-z][A-Za-z0-9]*$/.test(segment)) return true;
    if (!/^[A-Za-z0-9._~-]+$/.test(segment)) return false;
    if (
      /^\d+$/.test(segment) ||
      /^[a-f0-9]{8}-[a-f0-9-]{27,}$/i.test(segment) ||
      /^[a-f0-9]{32,}$/i.test(segment)
    ) {
      return false;
    }
    return true;
  });
}

function isDeclaredAuditRouteTemplate(value: unknown): value is ApiUsageAuditRouteTemplate {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<PropertyKey, unknown>)[auditRouteTemplateBrand] === true &&
    typeof (value as { template?: unknown }).template === 'string' &&
    registeredAuditRouteTemplates.has((value as { template: string }).template)
  );
}

function isCanonicalIsoTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    new Date(value).toISOString() === value
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

function boundedNonnegative(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof TransientArchiveTargetError) return true;
  if (!isRecord(error)) return false;
  return error.retryable === true || error.name === 'TimeoutError' || error.name === 'AbortError';
}

function failureCode(error: unknown): ArchiveHealth['failureCode'] {
  if (isRecord(error) && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return 'timeout';
  if (error instanceof TransientArchiveTargetError) return 'retry_exhausted';
  if (error instanceof ArchiveProtocolError) return 'manifest_error';
  return 'target_error';
}

function assertRunWithinLimit(startedAt: number): void {
  if (performance.now() - startedAt >= ARCHIVE_UPLOAD_LIMITS.maxRunMs) {
    throw new ArchiveTargetError('Archive upload exceeded the configured run time limit');
  }
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
