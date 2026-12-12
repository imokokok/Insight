import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { ArchiveTargetError, defaultSleep, withBoundedRetry } from './archiveUploadCore.mts';

export {
  ARCHIVE_UPLOAD_LIMITS,
  ArchiveTargetError,
  TransientArchiveTargetError,
} from './archiveUploadCore.mts';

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

const API_AUDIT_CAPACITY_UNAVAILABLE =
  '[P4_CAPACITY_UNAVAILABLE] No trusted provider capacity reader or independent evidence verifier is configured; production API audit writes are disabled.';

/**
 * There is currently no trusted provider capacity reader or independent
 * evidence verifier. Keep this gate closed in source; caller-provided data or
 * adapter objects must never be able to enable persistent audit writes.
 */
function trustedApiAuditCapacityEvidenceAvailable(): boolean {
  return false;
}

function requireTrustedApiAuditCapacityEvidence(): void {
  if (!trustedApiAuditCapacityEvidenceAvailable()) {
    throw new ArchiveTargetError(API_AUDIT_CAPACITY_UNAVAILABLE);
  }
}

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

/**
 * Public upload entry point retained for callers, but it deliberately accepts
 * no writer capability or evidence object. Until trusted capacity measurement
 * and independent verification exist, it fails before inspecting arguments.
 */
export async function uploadEncryptedArchive(..._args: readonly unknown[]): Promise<never> {
  throw new ArchiveTargetError(
    '[P4_CAPACITY_UNAVAILABLE] No trusted provider capacity reader or independent evidence verifier is configured; production archive uploads are disabled.'
  );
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
  /** Unique per request; used for deterministic idempotency and never stored. */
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
  /** An identical retry after a committed delete must succeed despite a lost response. */
  acknowledge(leaseId: string, eventIds: readonly string[], signal: AbortSignal): Promise<void>;
  release(leaseId: string, signal: AbortSignal): Promise<void>;
  snapshot(signal: AbortSignal): Promise<AuditQueueSnapshot>;
  reportHealth(event: AuditPipelineHealth, signal: AbortSignal): Promise<void>;
}

export interface NeonApiUsageAuditAdapter {
  readonly backend: 'neon';
  /** Must report exact inserted/duplicate counts, use eventId as a unique key, and retain at most 90 days. */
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
 * Planned serial DO-queue to Neon flush. The capacity gate must pass before
 * this coordinator can inspect adapters or run its bounded lease/write flow.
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
  requireTrustedApiAuditCapacityEvidence();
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
      const insertResult = await withBoundedRetry(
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
      if (
        !Number.isSafeInteger(insertResult.inserted) ||
        insertResult.inserted < 0 ||
        !Number.isSafeInteger(insertResult.duplicates) ||
        insertResult.duplicates < 0 ||
        insertResult.inserted + insertResult.duplicates !== validated.length
      ) {
        throw new ArchiveTargetError('Neon did not confirm every leased audit event');
      }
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

/** Enqueue is disabled until trusted API-audit capacity evidence is available. */
export async function enqueueApiUsageAuditEvent(
  queue: DurableApiUsageAuditQueue,
  event: ApiUsageAuditEvent
): Promise<Awaited<ReturnType<DurableApiUsageAuditQueue['enqueue']>>> {
  requireTrustedApiAuditCapacityEvidence();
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

function createApiKeyPseudonym(secretKey: Uint8Array, apiKey: string): string {
  // Domain-separated HKDF keeps the pseudonym stable without exposing either input.
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(apiKey, 'utf8'),
      secretKey,
      Buffer.from('insight/api-key-pseudonym/v1', 'utf8'),
      32
    )
  ).toString('hex');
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
