import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import * as ts from 'typescript';

import {
  API_USAGE_AUDIT_LIMITS,
  ArchiveTargetError,
  TransientArchiveTargetError,
  createApiUsageAuditEvent,
  declareApiUsageAuditRouteTemplate,
  enqueueApiUsageAuditEvent,
  flushApiUsageAuditToNeon,
  uploadEncryptedArchive,
  validateApiUsageAuditEvent,
  type ApiUsageAuditEvent,
  type AuditPipelineHealth,
  type AuditQueueSnapshot,
  type DurableApiUsageAuditQueue,
  type LeasedAuditBatch,
  type NeonApiUsageAuditAdapter,
} from '../../p4-archive/archiveTargets.mts';
import * as archiveUploadCoreExports from '../../p4-archive/archiveUploadCore.mts';
import { withBoundedRetry } from '../../p4-archive/archiveUploadCore.mts';

const NOW = '2026-12-10T00:00:00.000Z';
const POSITION_ROUTE = declareApiUsageAuditRouteTemplate('/api/positions/[positionId]');

async function loadAuditCoordinatorForOfflineBehaviorTests() {
  // Compile an in-memory test copy with only the capacity gate changed; the
  // checked-in public gate is separately asserted to remain closed.
  const source = await readFile(
    new URL('../../p4-archive/archiveTargets.mts', import.meta.url),
    'utf8'
  );
  const closedGate =
    'function trustedApiAuditCapacityEvidenceAvailable(): boolean {\n  return false;\n}';
  assert.equal(source.split(closedGate).length - 1, 1);
  const testSource = source.replace(closedGate, closedGate.replace('return false', 'return true'));
  const compiled = ts.transpileModule(testSource, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });
  assert.equal(
    (compiled.diagnostics ?? []).some(
      (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error
    ),
    false
  );
  const uploadCoreUrl = new URL('../../p4-archive/archiveUploadCore.mts', import.meta.url).href;
  const linkedSource = compiled.outputText.replaceAll('./archiveUploadCore.mts', uploadCoreUrl);
  const moduleUrl =
    'data:text/javascript;base64,' + Buffer.from(linkedSource, 'utf8').toString('base64');
  return import(moduleUrl);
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
  ackResponsesLostAfterCommit = 0;
  ackAttempts = 0;
  now = 0;
  readonly leaseSignals: AbortSignal[] = [];
  private readonly leases = new Map<string, { eventIds: readonly string[]; expiresAt: number }>();
  private readonly acknowledgedByLease = new Map<string, readonly string[]>();

  constructor(events: ApiUsageAuditEvent[]) {
    this.events = [...events];
  }

  async enqueue(
    input: ApiUsageAuditEvent,
    options: { timeoutMs: 1_000; signal: AbortSignal }
  ): Promise<{ state: 'queued' | 'duplicate' | 'full'; snapshot: AuditQueueSnapshot }> {
    assert.equal(options.timeoutMs, API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs);
    assert.equal(options.signal.aborted, false);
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
    requestId: string;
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
    for (const [leaseId, lease] of this.leases) {
      if (lease.expiresAt <= this.now) this.leases.delete(leaseId);
    }
    const leasedEventIds = new Set([...this.leases.values()].flatMap((lease) => lease.eventIds));
    const events = this.events
      .filter((event) => !leasedEventIds.has(event.eventId))
      .slice(0, input.maxEvents);
    if (events.length === 0) return null;
    this.batchSizes.push(events.length);
    const leaseId = `lease-${this.leaseSignals.length}`;
    this.leases.set(leaseId, {
      eventIds: events.map((event) => event.eventId),
      expiresAt: this.now + input.leaseMs,
    });
    return {
      leaseId,
      events,
      snapshot: {
        backlogEvents: this.events.length,
        oldestEventAgeMs: 1_000,
        droppedEvents: this.droppedEvents,
      },
    };
  }

  async acknowledge(
    leaseId: string,
    eventIds: readonly string[],
    signal: AbortSignal
  ): Promise<void> {
    this.ackAttempts += 1;
    assert.equal(signal.aborted, false);
    const committedEventIds = this.acknowledgedByLease.get(leaseId);
    if (committedEventIds) {
      assert.deepEqual(eventIds, committedEventIds);
      return;
    }
    const lease = this.leases.get(leaseId);
    if (
      !lease ||
      lease.expiresAt <= this.now ||
      eventIds.some((eventId) => !lease.eventIds.includes(eventId))
    ) {
      this.leases.delete(leaseId);
      throw new ArchiveTargetError('Fake acknowledgement references an expired or unknown lease');
    }
    if (this.ackFailures > 0) {
      this.ackFailures -= 1;
      throw new TransientArchiveTargetError();
    }
    this.acknowledged.push(...eventIds);
    this.acknowledgedByLease.set(leaseId, [...eventIds]);
    const ids = new Set(eventIds);
    this.events = this.events.filter((event) => !ids.has(event.eventId));
    this.leases.delete(leaseId);
    this.released.push(`acked:${leaseId}`);
    if (this.ackResponsesLostAfterCommit > 0) {
      this.ackResponsesLostAfterCommit -= 1;
      throw new TransientArchiveTargetError();
    }
  }

  async release(leaseId: string): Promise<void> {
    this.leases.delete(leaseId);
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
  partialInsertOnce = false;
  readonly results: Array<{ inserted: number; duplicates: number }> = [];
  private readonly persistedEvents = new Map<string, ApiUsageAuditEvent>();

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
      const committedEvents =
        this.partialInsertOnce && events.length > 1 ? events.slice(0, 1) : events;
      this.partialInsertOnce = false;
      let inserted = 0;
      let duplicates = 0;
      for (const event of committedEvents) {
        if (this.persistedEvents.has(event.eventId)) {
          duplicates += 1;
        } else {
          this.persistedEvents.set(event.eventId, event);
          inserted += 1;
        }
      }
      const result = { inserted, duplicates };
      this.results.push(result);
      return result;
    } finally {
      this.active -= 1;
    }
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

test('public archive upload fails closed before inspecting caller arguments', async () => {
  let bundleReads = 0;
  let targetReads = 0;
  let targetCalls = 0;
  const unreadableArchive = new Proxy(
    {},
    {
      get() {
        bundleReads += 1;
        throw new Error(
          'prepared bundle must not be inspected before trusted capacity is available'
        );
      },
    }
  );
  const target = new Proxy(
    {},
    {
      get() {
        targetReads += 1;
        return () => {
          targetCalls += 1;
        };
      },
    }
  );
  const forgedEvidence = {
    kind: 'measured',
    sourceRecordId: 'capacity-record:caller-invented',
    sampledAtUtc: new Date().toISOString(),
    budget: { source: 'caller-invented provider read' },
  };

  for (const evidence of [undefined, forgedEvidence, forgedEvidence]) {
    await assert.rejects(
      uploadEncryptedArchive(target, unreadableArchive, evidence),
      (error: unknown) =>
        error instanceof ArchiveTargetError && error.message.includes('P4_CAPACITY_UNAVAILABLE')
    );
  }
  assert.equal(bundleReads, 0);
  assert.equal(targetReads, 0);
  assert.equal(targetCalls, 0);
});

test('production retry core does not export a raw archive uploader', () => {
  assert.equal(
    'uploadEncryptedArchiveAfterCapacityVerification' in archiveUploadCoreExports,
    false
  );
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

test('public API audit writers fail closed before inspecting caller-supplied adapters', async () => {
  const unreadable = <T extends object>(target: T, label: string): T =>
    new Proxy(target, {
      get() {
        throw new Error(`${label} must not be inspected before trusted capacity is available`);
      },
      set() {
        throw new Error(`${label} must not be mutated before trusted capacity is available`);
      },
    });
  const capacityUnavailable = (error: unknown) =>
    error instanceof ArchiveTargetError && error.message.includes('P4_CAPACITY_UNAVAILABLE');

  await assert.rejects(
    flushApiUsageAuditToNeon(
      unreadable(new FakeAuditQueue([event(0)]), 'queue'),
      unreadable(new FakeNeonAudit(), 'Neon adapter'),
      unreadable({}, 'runtime')
    ),
    capacityUnavailable
  );
  await assert.rejects(
    enqueueApiUsageAuditEvent(
      unreadable(new FakeAuditQueue([]), 'queue'),
      unreadable(event(1), 'event')
    ),
    capacityUnavailable
  );
});

test('flush coordinator does not ack a partial Neon insert and replays through idempotent rows', async () => {
  const coordinator = await loadAuditCoordinatorForOfflineBehaviorTests();
  const route = coordinator.declareApiUsageAuditRouteTemplate('/api/positions/[positionId]');
  const events = [0, 1].map((index) =>
    coordinator.createApiUsageAuditEvent({
      requestId: `partial-insert-${index}`,
      rawApiKey: `partial-key-${index}`,
      pseudonymizationKey: Buffer.alloc(32, 4),
      occurredAt: NOW,
      endpointTemplate: route,
      method: 'GET',
      statusCode: 200,
      latencyMs: 10,
    })
  );
  const queue = new FakeAuditQueue(events);
  const neon = new FakeNeonAudit();
  neon.partialInsertOnce = true;
  const runtime = { now: () => 0, sleep: async () => undefined };

  const partial = await coordinator.flushApiUsageAuditToNeon(queue, neon, runtime);
  assert.equal(partial.failureCode, 'neon_write');
  assert.equal(partial.acknowledgedEvents, 0);
  assert.deepEqual(queue.acknowledged, []);
  assert.equal(queue.events.length, events.length);
  assert.deepEqual(neon.results[0], { inserted: 1, duplicates: 0 });

  const replayed = await coordinator.flushApiUsageAuditToNeon(queue, neon, runtime);
  assert.equal(replayed.state, 'flushed');
  assert.equal(replayed.acknowledgedEvents, events.length);
  assert.deepEqual(neon.results[1], { inserted: 1, duplicates: 1 });
  assert.deepEqual(
    queue.acknowledged,
    events.map((auditEvent) => auditEvent.eventId)
  );
  assert.equal(queue.events.length, 0);
});

test('flush coordinator retries an ack whose delete committed before its response was lost', async () => {
  const coordinator = await loadAuditCoordinatorForOfflineBehaviorTests();
  const route = coordinator.declareApiUsageAuditRouteTemplate('/api/positions/[positionId]');
  const events = [0, 1].map((index) =>
    coordinator.createApiUsageAuditEvent({
      requestId: `lost-ack-${index}`,
      rawApiKey: `lost-ack-key-${index}`,
      pseudonymizationKey: Buffer.alloc(32, 5),
      occurredAt: NOW,
      endpointTemplate: route,
      method: 'POST',
      statusCode: 201,
      latencyMs: 12,
    })
  );
  const queue = new FakeAuditQueue(events);
  queue.ackResponsesLostAfterCommit = 1;
  const neon = new FakeNeonAudit();

  const report = await coordinator.flushApiUsageAuditToNeon(queue, neon, {
    now: () => 0,
    sleep: async () => undefined,
  });
  assert.equal(report.state, 'flushed');
  assert.equal(report.acknowledgedEvents, events.length);
  assert.equal(queue.ackAttempts, 2);
  assert.deepEqual(
    queue.acknowledged,
    events.map((auditEvent) => auditEvent.eventId)
  );
  assert.equal(queue.events.length, 0);
  assert.deepEqual(neon.results, [{ inserted: events.length, duplicates: 0 }]);
});

test('offline queue fake keeps queue-full visible and bounds ack retries by its deadline', async () => {
  const fullQueue = new FakeAuditQueue([]);
  fullQueue.maxEvents = 0;
  const full = await fullQueue.enqueue(event(20), {
    timeoutMs: API_USAGE_AUDIT_LIMITS.enqueueTimeoutMs,
    signal: new AbortController().signal,
  });
  assert.equal(full.state, 'full');
  assert.equal(full.snapshot.backlogEvents, 0);
  assert.equal(full.snapshot.droppedEvents, 1);

  const leaseRequest = (requestId: string) => ({
    requestId,
    maxEvents: API_USAGE_AUDIT_LIMITS.batchEvents,
    maxBytes: API_USAGE_AUDIT_LIMITS.batchBytes,
    leaseMs: API_USAGE_AUDIT_LIMITS.leaseMs,
    timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  });
  const leaseQueue = new FakeAuditQueue([event(21)]);
  const firstLease = await leaseQueue.leaseNextBatch(leaseRequest('lease-first'));
  assert.ok(firstLease);
  assert.equal(await leaseQueue.leaseNextBatch(leaseRequest('lease-before-expiry')), null);
  leaseQueue.now = API_USAGE_AUDIT_LIMITS.leaseMs;
  await assert.rejects(
    leaseQueue.acknowledge(
      firstLease.leaseId,
      firstLease.events.map((leasedEvent) => leasedEvent.eventId),
      new AbortController().signal
    ),
    /expired or unknown lease/
  );
  const reclaimedLease = await leaseQueue.leaseNextBatch(leaseRequest('lease-after-expiry'));
  assert.ok(reclaimedLease);
  assert.notEqual(reclaimedLease.leaseId, firstLease.leaseId);
  assert.deepEqual(
    reclaimedLease.events.map((leasedEvent) => leasedEvent.eventId),
    firstLease.events.map((leasedEvent) => leasedEvent.eventId)
  );

  const acknowledgedEvent = event(22);
  const queue = new FakeAuditQueue([acknowledgedEvent]);
  queue.ackFailures = 1;
  const ackLease = await queue.leaseNextBatch(leaseRequest('lease-ack-retry'));
  assert.ok(ackLease);
  let ackRetries = 0;
  await withBoundedRetry(
    (signal) =>
      queue.acknowledge(
        ackLease.leaseId,
        ackLease.events.map((leasedEvent) => leasedEvent.eventId),
        signal
      ),
    () => {
      ackRetries += 1;
    },
    {
      maxAttempts: API_USAGE_AUDIT_LIMITS.maxAttempts,
      retryDelaysMs: API_USAGE_AUDIT_LIMITS.retryDelaysMs,
      timeoutMs: API_USAGE_AUDIT_LIMITS.transactionTimeoutMs,
      sleep: async () => undefined,
    }
  );
  assert.equal(ackRetries, 1);
  assert.deepEqual(queue.acknowledged, [acknowledgedEvent.eventId]);
  assert.equal(queue.events.length, 0);

  let fakeNow = 0;
  let attempts = 0;
  let deadlineRetries = 0;
  await assert.rejects(
    withBoundedRetry(
      (_signal) => {
        attempts += 1;
        throw new TransientArchiveTargetError();
      },
      () => {
        deadlineRetries += 1;
      },
      {
        maxAttempts: API_USAGE_AUDIT_LIMITS.maxAttempts,
        retryDelaysMs: API_USAGE_AUDIT_LIMITS.retryDelaysMs,
        timeoutMs: 120,
        deadlineAt: 120,
        now: () => fakeNow,
        sleep: async (milliseconds) => {
          fakeNow += milliseconds;
        },
      }
    ),
    (error: unknown) => error instanceof Error && error.name === 'TimeoutError'
  );
  assert.equal(attempts, 2);
  assert.equal(deadlineRetries, 1);
});
