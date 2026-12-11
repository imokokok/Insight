import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  API_USAGE_AUDIT_LIMITS,
  ARCHIVE_UPLOAD_LIMITS,
  ArchiveTargetError,
  TransientArchiveTargetError,
  createApiUsageAuditEvent,
  declareApiUsageAuditRouteTemplate,
  enqueueApiUsageAuditEvent,
  flushApiUsageAuditToNeon,
  uploadEncryptedArchive,
  validateApiUsageAuditEvent,
  type ApiUsageAuditEvent,
  type ArchiveHealth,
  type ArchiveStartResult,
  type AuditPipelineHealth,
  type AuditQueueSnapshot,
  type DurableApiUsageAuditQueue,
  type EncryptedArchiveTarget,
  type LeasedAuditBatch,
  type NeonApiUsageAuditAdapter,
} from '../../p4-archive/archiveTargets.mts';
import {
  openPreparedEncryptedArchive,
  prepareEncryptedArchive,
} from '../../p4-archive/archiveProtocol.mts';

const NOW = '2026-12-10T00:00:00.000Z';
const POSITION_ROUTE = declareApiUsageAuditRouteTemplate('/api/positions/[positionId]');

class FakeArchiveTarget implements EncryptedArchiveTarget {
  readonly backend: 'turso' | 'neon';
  readonly chunks = new Map<number, string>();
  readonly health: ArchiveHealth[] = [];
  manifestHash = '';
  checkpoint = 0;
  manifestStored = false;
  beginState: ArchiveStartResult['state'] = 'created';
  wrongManifestHash = false;
  failNextWrites = 0;
  maxBatchChunksSeen = 0;
  maxBatchBytesSeen = 0;
  activeWrites = 0;
  maxActiveWrites = 0;
  transactionTimeouts: number[] = [];

  constructor(backend: 'turso' | 'neon', existingCheckpoint = 0) {
    this.backend = backend;
    this.checkpoint = existingCheckpoint;
    this.beginState = existingCheckpoint > 0 ? 'resumed' : 'created';
  }

  async beginArchive(input: { manifestSha256: string }): Promise<ArchiveStartResult> {
    this.manifestHash = input.manifestSha256;
    return {
      state: this.beginState,
      nextSequence: this.checkpoint,
      manifestSha256: this.wrongManifestHash ? 'f'.repeat(64) : input.manifestSha256,
    };
  }

  async writeChunkBatch(
    input: {
      archiveId: string;
      chunks: readonly {
        sequence: number;
        idempotencyKey: string;
        ciphertextSha256: string;
        ciphertext: Buffer;
      }[];
      nextSequence: number;
    },
    options: { transactionTimeoutMs: number; signal: AbortSignal }
  ): Promise<void> {
    this.activeWrites += 1;
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
    this.maxBatchChunksSeen = Math.max(this.maxBatchChunksSeen, input.chunks.length);
    this.maxBatchBytesSeen = Math.max(
      this.maxBatchBytesSeen,
      input.chunks.reduce((sum, chunk) => sum + chunk.ciphertext.byteLength, 0)
    );
    this.transactionTimeouts.push(options.transactionTimeoutMs);
    try {
      assert.equal(options.signal.aborted, false);
      if (this.failNextWrites > 0) {
        this.failNextWrites -= 1;
        throw new TransientArchiveTargetError();
      }
      for (const chunk of input.chunks) {
        assert.equal(chunk.idempotencyKey, `${input.archiveId}:${chunk.sequence}`);
        const prior = this.chunks.get(chunk.sequence);
        if (prior && prior !== chunk.ciphertextSha256)
          throw new ArchiveTargetError('idempotency conflict');
        this.chunks.set(chunk.sequence, chunk.ciphertextSha256);
      }
      this.checkpoint = input.nextSequence;
    } finally {
      this.activeWrites -= 1;
    }
  }

  async writeStagingManifest(input: { manifestSha256: string; chunkCount: number }): Promise<void> {
    assert.equal(input.manifestSha256, this.manifestHash);
    assert.equal(input.chunkCount, this.checkpoint);
    this.manifestStored = true;
  }

  async reportArchiveHealth(event: ArchiveHealth): Promise<void> {
    this.health.push(event);
  }
}

class FakeAuditQueue implements DurableApiUsageAuditQueue {
  events: ApiUsageAuditEvent[];
  readonly acknowledged: string[] = [];
  readonly released: string[] = [];
  readonly health: AuditPipelineHealth[] = [];
  readonly batchSizes: number[] = [];
  droppedEvents = 0;
  maxEvents = Number.POSITIVE_INFINITY;
  ackFailures = 0;
  readonly leaseSignals: AbortSignal[] = [];

  constructor(events: ApiUsageAuditEvent[]) {
    this.events = [...events];
  }

  async enqueue(
    input: ApiUsageAuditEvent
  ): Promise<{ state: 'queued' | 'duplicate' | 'full'; snapshot: AuditQueueSnapshot }> {
    const valid = validateApiUsageAuditEvent(input);
    let state: 'queued' | 'duplicate' | 'full';
    if (this.events.some((existing) => existing.eventId === valid.eventId)) {
      state = 'duplicate';
    } else if (this.events.length >= this.maxEvents) {
      this.droppedEvents += 1;
      state = 'full';
    } else {
      this.events.push(valid);
      state = 'queued';
    }
    return {
      state,
      snapshot: {
        backlogEvents: this.events.length,
        oldestEventAgeMs: this.events.length ? 1_000 : null,
        droppedEvents: this.droppedEvents,
      },
    };
  }

  async leaseNextBatch(input: {
    maxEvents: number;
    maxBytes: number;
    leaseMs: number;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<LeasedAuditBatch | null> {
    this.leaseSignals.push(input.signal);
    assert.equal(input.maxEvents, API_USAGE_AUDIT_LIMITS.batchEvents);
    assert.equal(input.maxBytes, API_USAGE_AUDIT_LIMITS.batchBytes);
    assert.equal(input.leaseMs, API_USAGE_AUDIT_LIMITS.leaseMs);
    assert.equal(input.timeoutMs, API_USAGE_AUDIT_LIMITS.transactionTimeoutMs);
    if (this.events.length === 0) return null;
    const events = this.events.slice(0, input.maxEvents);
    this.batchSizes.push(events.length);
    return {
      leaseId: `lease-${this.leaseSignals.length}`,
      events,
      snapshot: {
        backlogEvents: this.events.length,
        oldestEventAgeMs: 1_000,
        droppedEvents: this.droppedEvents,
      },
    };
  }

  async acknowledge(leaseId: string, eventIds: readonly string[]): Promise<void> {
    if (this.ackFailures > 0) {
      this.ackFailures -= 1;
      throw new TransientArchiveTargetError();
    }
    this.acknowledged.push(...eventIds);
    const ids = new Set(eventIds);
    this.events = this.events.filter((event) => !ids.has(event.eventId));
    this.released.push(`acked:${leaseId}`);
  }

  async release(leaseId: string): Promise<void> {
    this.released.push(leaseId);
  }

  async snapshot(_signal: AbortSignal): Promise<AuditQueueSnapshot> {
    return {
      backlogEvents: this.events.length,
      oldestEventAgeMs: this.events.length ? 1_000 : null,
      droppedEvents: this.droppedEvents,
    };
  }

  async reportHealth(event: AuditPipelineHealth, _signal: AbortSignal): Promise<void> {
    this.health.push(event);
  }
}

class FakeNeonAudit implements NeonApiUsageAuditAdapter {
  readonly backend = 'neon' as const;
  readonly batches: ApiUsageAuditEvent[][] = [];
  readonly retentionDays: number[] = [];
  active = 0;
  maxActive = 0;
  failuresRemaining = 0;
  failAlways = false;

  async insertIdempotentBatch(
    events: readonly ApiUsageAuditEvent[],
    options: { transactionTimeoutMs: number; retentionDays: number; signal: AbortSignal }
  ): Promise<{ inserted: number; duplicates: number }> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.retentionDays.push(options.retentionDays);
    try {
      assert.equal(options.transactionTimeoutMs, API_USAGE_AUDIT_LIMITS.transactionTimeoutMs);
      assert.equal(options.signal.aborted, false);
      if (this.failAlways || this.failuresRemaining > 0) {
        if (this.failuresRemaining > 0) this.failuresRemaining -= 1;
        throw new TransientArchiveTargetError();
      }
      this.batches.push([...events]);
      return { inserted: events.length, duplicates: 0 };
    } finally {
      this.active -= 1;
    }
  }
}

async function withTemporaryDirectory<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-target-test-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function event(index: number): ApiUsageAuditEvent {
  return createApiUsageAuditEvent({
    requestId: `request-${index}`,
    rawApiKey: `api-key-value-${index}`,
    pseudonymizationKey: Buffer.alloc(32, 3),
    occurredAt: NOW,
    endpointTemplate: POSITION_ROUTE,
    method: 'GET',
    statusCode: 200,
    latencyMs: 42,
  });
}

test('archive uploader resumes from checkpoint, retries idempotently, and stays inside batch limits', async () => {
  await withTemporaryDirectory(async (root) => {
    const sourcePath = join(root, 'source.bin');
    await writeFile(sourcePath, randomBytes(2 * 1024 * 1024));
    const archiveKey = randomBytes(32);
    const archive = await prepareEncryptedArchive({
      archiveId: 'generation-20261210-0002',
      keyId: 'archive-key-v1',
      sourceId: 'supabase:account',
      key: archiveKey,
      sourcePath,
      outputRoot: join(root, 'bundles'),
      createdAt: NOW,
    });
    assert.ok(archive.chunkCount > ARCHIVE_UPLOAD_LIMITS.batchChunks);
    const target = new FakeArchiveTarget('turso', 1);
    target.chunks.set(0, archive.blocks[0].sha256);
    target.failNextWrites = 1;

    await assert.rejects(openPreparedEncryptedArchive(archive.bundleDirectory, randomBytes(32)));
    const authenticatedReopened = await openPreparedEncryptedArchive(
      archive.bundleDirectory,
      archiveKey
    );
    const report = await uploadEncryptedArchive(target, authenticatedReopened);

    assert.equal(report.state, 'staging');
    assert.equal(report.backend, 'turso');
    assert.equal(report.nextSequence, archive.chunkCount);
    assert.equal(report.retries, 1);
    assert.equal(target.maxBatchChunksSeen, ARCHIVE_UPLOAD_LIMITS.batchChunks);
    assert.ok(target.maxBatchBytesSeen <= ARCHIVE_UPLOAD_LIMITS.batchChunks * (64 * 1024 + 16));
    assert.equal(target.maxActiveWrites, 1);
    assert.ok(
      target.transactionTimeouts.every(
        (value) => value === ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs
      )
    );
    assert.equal(target.chunks.size, archive.chunkCount - 1 + 1);
    assert.equal(target.manifestStored, true);
    assert.equal(target.health.at(-1)?.state, 'staging');
  });
});

test('the same staging protocol accepts a Neon archive adapter without adding a provider client', async () => {
  await withTemporaryDirectory(async (root) => {
    const sourcePath = join(root, 'source.bin');
    await writeFile(sourcePath, 'local-only source');
    const archive = await prepareEncryptedArchive({
      archiveId: 'generation-20261210-0003',
      keyId: 'archive-key-v1',
      sourceId: 'turso:insight',
      key: randomBytes(32),
      sourcePath,
      outputRoot: join(root, 'bundles'),
      createdAt: NOW,
    });
    const target = new FakeArchiveTarget('neon');
    const report = await uploadEncryptedArchive(target, archive);
    assert.equal(report.backend, 'neon');
    assert.equal(report.state, 'staging');
    assert.equal(target.manifestStored, true);
  });
});

test('rejects archive ID reuse with a different manifest and reports the checkpoint backlog', async () => {
  await withTemporaryDirectory(async (root) => {
    const sourcePath = join(root, 'source.bin');
    await writeFile(sourcePath, 'source');
    const archive = await prepareEncryptedArchive({
      archiveId: 'generation-20261210-0004',
      keyId: 'archive-key-v1',
      sourceId: 'source',
      key: randomBytes(32),
      sourcePath,
      outputRoot: join(root, 'bundles'),
      createdAt: NOW,
    });
    const target = new FakeArchiveTarget('turso');
    target.wrongManifestHash = true;
    await assert.rejects(uploadEncryptedArchive(target, archive), /different manifest hash/);
    assert.equal(target.health.at(-1)?.state, 'failed');
    assert.equal(target.health.at(-1)?.failureCode, 'target_error');
    assert.equal(target.health.at(-1)?.backlogChunks, archive.chunkCount);
  });
});

test('audit event keeps exactly seven approved fields and derives stable pseudonymous identifiers', () => {
  const first = event(9);
  const repeated = event(9);
  const sameRequestWithNewPseudonymKey = createApiUsageAuditEvent({
    requestId: 'request-9',
    rawApiKey: 'api-key-value-9',
    pseudonymizationKey: Buffer.alloc(32, 4),
    occurredAt: NOW,
    endpointTemplate: POSITION_ROUTE,
    method: 'GET',
    statusCode: 200,
    latencyMs: 42,
  });
  assert.deepEqual(Object.keys(first).sort(), [
    'apiKeyHash',
    'endpointTemplate',
    'eventId',
    'latencyMs',
    'method',
    'occurredAt',
    'statusCode',
  ]);
  assert.equal(first.apiKeyHash, repeated.apiKeyHash);
  assert.equal(first.eventId, repeated.eventId);
  assert.notEqual(first.apiKeyHash, sameRequestWithNewPseudonymKey.apiKeyHash);
  assert.equal(first.eventId, sameRequestWithNewPseudonymKey.eventId);
  assert.equal(JSON.stringify(first).includes('api-key-value-9'), false);
  assert.equal(JSON.stringify(first).includes('request-9'), false);
  assert.throws(
    () => validateApiUsageAuditEvent({ ...first, ipAddress: '203.0.113.1' }),
    /exactly the seven/
  );
  assert.throws(
    () => validateApiUsageAuditEvent({ ...first, endpointTemplate: '/api/item/123' }),
    /invalid value/
  );
  assert.throws(
    () => validateApiUsageAuditEvent({ ...first, endpointTemplate: '/api/item?token=private' }),
    /invalid value/
  );
  assert.throws(
    () => validateApiUsageAuditEvent({ ...first, endpointTemplate: '/api/users/alice' }),
    /invalid value/
  );
  assert.throws(
    () =>
      createApiUsageAuditEvent({
        requestId: 'request-raw-path',
        rawApiKey: 'secret',
        pseudonymizationKey: Buffer.alloc(32, 3),
        occurredAt: NOW,
        endpointTemplate: '/api/users/alice' as never,
        method: 'GET',
        statusCode: 200,
        latencyMs: 1,
      }),
    /identity input is malformed/
  );
});

test('Neon audit flush is bounded, serial, retried, idempotent, and retains the hourly evidence path', async () => {
  const queue = new FakeAuditQueue(Array.from({ length: 30 }, (_, index) => event(index)));
  const neon = new FakeNeonAudit();
  neon.failuresRemaining = 1;
  const report = await flushApiUsageAuditToNeon(queue, neon, { sleep: async () => undefined });

  assert.equal(report.state, 'flushed');
  assert.equal(report.acknowledgedEvents, 30);
  assert.equal(report.backlogEvents, 0);
  assert.equal(report.retriedBatches, 1);
  assert.deepEqual(queue.batchSizes, [25, 5]);
  assert.equal(neon.maxActive, 1);
  assert.equal(
    neon.retentionDays.every((days) => days === 90),
    true
  );
  assert.equal(neon.batches.flat().length, 30);
  assert.equal(queue.acknowledged.length, 30);
  assert.equal(queue.health.at(-1)?.state, 'flushed');
});

test('audit sink failure never acknowledges or drops request evidence and raises backlog health', async () => {
  const queue = new FakeAuditQueue(Array.from({ length: 3 }, (_, index) => event(index)));
  queue.droppedEvents = 2;
  const neon = new FakeNeonAudit();
  neon.failAlways = true;
  const report = await flushApiUsageAuditToNeon(queue, neon, { sleep: async () => undefined });

  assert.equal(report.state, 'degraded');
  assert.equal(report.failureCode, 'neon_write');
  assert.equal(report.failedBatches, 1);
  assert.equal(report.acknowledgedEvents, 0);
  assert.equal(report.backlogEvents, 3);
  assert.equal(report.droppedEvents, 2);
  assert.deepEqual(queue.acknowledged, []);
  assert.deepEqual(
    queue.events.map((item) => item.eventId),
    [event(0).eventId, event(1).eventId, event(2).eventId]
  );
  assert.equal(queue.released.length, 1);
  assert.equal(queue.health.at(-1)?.state, 'degraded');
});

test('audit queue acknowledgement retry is safe after Neon has already accepted the idempotent batch', async () => {
  const queue = new FakeAuditQueue([event(1)]);
  queue.ackFailures = 1;
  const neon = new FakeNeonAudit();
  const report = await flushApiUsageAuditToNeon(queue, neon, { sleep: async () => undefined });
  assert.equal(report.state, 'flushed');
  assert.equal(report.retriedBatches, 1);
  assert.equal(neon.batches.length, 1);
  assert.equal(queue.acknowledged.length, 1);
});

test('audit queue applies a 40-batch per-run cap and leaves the remainder visible', async () => {
  const queue = new FakeAuditQueue(Array.from({ length: 1_050 }, (_, index) => event(index)));
  const neon = new FakeNeonAudit();
  const report = await flushApiUsageAuditToNeon(queue, neon, { sleep: async () => undefined });
  assert.equal(report.state, 'limited');
  assert.equal(report.acknowledgedEvents, 1_000);
  assert.equal(report.backlogEvents, 50);
  assert.equal(neon.batches.length, API_USAGE_AUDIT_LIMITS.maxBatchesPerRun);
});

test('bounded audit enqueue reports queue exhaustion instead of silently losing evidence', async () => {
  const queue = new FakeAuditQueue([event(0)]);
  queue.maxEvents = 1;
  const result = await enqueueApiUsageAuditEvent(queue, event(1));
  assert.equal(result.state, 'full');
  assert.equal(result.snapshot.backlogEvents, 1);
  assert.equal(result.snapshot.droppedEvents, 1);
  assert.equal(queue.health.at(-1)?.failureCode, 'queue_full');
  assert.equal(queue.events.length, 1);
});

test('audit enqueue health reporting stays within the original one-second request deadline', async () => {
  const queue = new FakeAuditQueue([event(0)]);
  queue.maxEvents = 1;
  queue.reportHealth = async (_event, signal) =>
    await new Promise<void>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const keepEventLoopAlive = setTimeout(() => undefined, 1_100);
  const startedAt = performance.now();
  try {
    const result = await enqueueApiUsageAuditEvent(queue, event(1));
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.state, 'full');
    assert.ok(elapsedMs < API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs);
  } finally {
    clearTimeout(keepEventLoopAlive);
  }
});

test('audit flush snapshot and health reporting share the remaining run deadline', async () => {
  const queue = new FakeAuditQueue([]);
  const waitForAbort = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  queue.snapshot = async (signal) => await waitForAbort(signal);
  queue.reportHealth = async (_event, signal) => await waitForAbort(signal);
  const keepEventLoopAlive = setTimeout(() => undefined, 1_100);
  const startedAt = performance.now();
  try {
    const report = await flushApiUsageAuditToNeon(queue, new FakeNeonAudit(), {
      maxRunMs: 100,
    });
    const elapsedMs = performance.now() - startedAt;
    assert.equal(report.backlogEvents, null);
    assert.ok(elapsedMs < 150);
  } finally {
    clearTimeout(keepEventLoopAlive);
  }
});
