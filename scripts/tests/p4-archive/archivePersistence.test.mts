import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as ts from 'typescript';

import {
  ArchiveCleanupError,
  collectArchiveCleanupFailures,
  throwForArchiveCleanupFailures,
} from '../../p4-archive/archiveCleanup.mts';
import * as archivePersistenceExports from '../../p4-archive/archivePersistence.mts';
import {
  ARCHIVE_READBACK_LIMITS,
  ARCHIVE_STAGING_POLICY,
  readBackAndVerifyEncryptedArchive,
  type ArchiveChunkRead,
  type ArchiveReadManifest,
  type ArchiveStagingCleanupEvidence,
  type ReadableEncryptedArchiveTarget,
} from '../../p4-archive/archivePersistence.mts';
import {
  ARCHIVE_PROTOCOL_LIMITS,
  ArchiveProtocolError,
  discardPreparedArchive,
  discardVerifiedArchive,
  prepareEncryptedArchive,
  readPreparedArchiveChunk,
  readPreparedArchiveManifest,
  type PreparedEncryptedArchive,
} from '../../p4-archive/archiveProtocol.mts';
import {
  ARCHIVE_UPLOAD_LIMITS,
  ArchiveTargetError,
  TransientArchiveTargetError,
} from '../../p4-archive/archiveTargets.mts';
import { withBoundedRetry } from '../../p4-archive/archiveUploadCore.mts';

type ArchiveChunkWrite = Readonly<{
  sequence: number;
  idempotencyKey: string;
  ciphertextSha256: string;
  ciphertext: Buffer;
}>;

type ArchiveHealth = Readonly<{
  state: 'uploading' | 'staging' | 'failed';
  archiveId: string;
  generationToken: string;
  workerFence: number;
  healthRevision: number;
  backend: 'turso' | 'neon';
  nextSequence: number;
  totalChunks: number;
  backlogChunks: number;
  retries: number;
  failureCode?: 'timeout' | 'retry_exhausted' | 'target_error' | 'manifest_error';
}>;

type ArchiveStartResult = Readonly<{
  state: 'created' | 'resumed' | 'already-committed';
  generationToken: string;
  workerFence: number;
  nextSequence: number;
  manifestSha256: string;
  expiredStagingCleanup: ArchiveStagingCleanupEvidence;
}>;

type ArchiveUploadReport = Readonly<{
  state: 'staging' | 'already-committed';
  backend: 'turso' | 'neon';
  archiveId: string;
  chunkCount: number;
  nextSequence: number;
  requests: number;
  retries: number;
  expiredStagingCleanup: ArchiveStagingCleanupEvidence;
}>;

type ArchiveControlOptions = Readonly<{
  transactionTimeoutMs: number;
  signal: AbortSignal;
}>;

type ArchiveWriteOptions = ArchiveControlOptions;

interface FakeArchiveWriteTarget {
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
      generationToken: string;
      workerFence: number;
      chunks: readonly ArchiveChunkWrite[];
      nextSequence: number;
    },
    options: ArchiveWriteOptions
  ): Promise<void>;
  writeStagingManifest(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      generationToken: string;
      workerFence: number;
      manifestBytes: Buffer;
      chunkCount: number;
    },
    options: ArchiveWriteOptions
  ): Promise<void>;
  reportArchiveHealth(event: ArchiveHealth, options: ArchiveControlOptions): Promise<void>;
}

type FakeGeneration = {
  archiveId: string;
  generationToken: string;
  workerFence: number;
  healthRevision: number;
  healthEventSha256: string | null;
  healthNextSequence: number | null;
  keyId: string;
  manifestSha256: string;
  chunkCount: number;
  nextSequence: number;
  state: 'staging';
  stagingExpiresAt: string;
  manifestBytes: Buffer | null;
};

type FakeChunk = {
  archiveId: string;
  sequence: number;
  idempotencyKey: string;
  ciphertextSha256: string;
  ciphertext: Buffer;
};

async function loadPrivateTursoAdapterForSqlCountTest() {
  const source = await readFile(
    new URL('../../p4-archive/archivePersistence.mts', import.meta.url),
    'utf8'
  );
  // Export the private class only from an in-memory test compilation. The
  // checked-in persistence module remains free of a writable adapter export.
  const testSource =
    source + '\nexport { _TursoEncryptedArchivePersistenceAdapter as TestTursoAdapter };\n';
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
  const linkedModules = [
    ['./archiveCleanup.mts', new URL('../../p4-archive/archiveCleanup.mts', import.meta.url).href],
    [
      './archiveProtocol.mts',
      new URL('../../p4-archive/archiveProtocol.mts', import.meta.url).href,
    ],
    ['./archiveTargets.mts', new URL('../../p4-archive/archiveTargets.mts', import.meta.url).href],
  ] as const;
  let linkedSource = compiled.outputText;
  for (const [specifier, url] of linkedModules) {
    linkedSource = linkedSource.replaceAll(specifier, url);
  }
  const moduleUrl =
    'data:text/javascript;base64,' + Buffer.from(linkedSource, 'utf8').toString('base64');
  return import(moduleUrl);
}

type CountingSqlResult = Readonly<{
  rows: readonly Readonly<Record<string, unknown>>[];
  rowsAffected: number;
}>;

type CountingSqlTransaction = {
  execute(
    statement: string,
    parameters: readonly unknown[],
    options: unknown
  ): Promise<CountingSqlResult>;
};

class CountingArchiveSqlDriver {
  readonly backend = 'turso' as const;
  readonly dialect = 'sqlite' as const;
  readonly cancellationContract = 'hard-cancel-rollback-before-settle-v1' as const;
  readonly statements: string[] = [];
  transactions = 0;
  affectedRowOperations = 0;
  generation: Record<string, unknown> | null = null;
  expiredStage: { archiveId: string; nextSequence: number } | null;

  constructor(expiredStageChunkCount: number | null) {
    this.expiredStage =
      expiredStageChunkCount === null
        ? null
        : { archiveId: 'expired-stage-before-upload', nextSequence: expiredStageChunkCount };
  }

  async transaction<T>(
    options: unknown,
    run: (transaction: CountingSqlTransaction) => Promise<T>
  ): Promise<T> {
    this.transactions += 1;
    assert.equal(
      (options as { transactionTimeoutMs?: number }).transactionTimeoutMs,
      ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs
    );
    return run({
      execute: (statement, parameters) => this.execute(statement, parameters),
    });
  }

  private async execute(
    statement: string,
    parameters: readonly unknown[]
  ): Promise<CountingSqlResult> {
    const marker = statement.match(/\/\* (p4:[^ ]+) \*\//)?.[1];
    assert.ok(marker, 'every P4 SQL statement has a counting marker');
    this.statements.push(marker);

    switch (marker) {
      case 'p4:select-expired-staging':
        return this.result(
          this.expiredStage
            ? [
                {
                  archive_id: this.expiredStage.archiveId,
                  next_sequence: this.expiredStage.nextSequence,
                },
              ]
            : []
        );
      case 'p4:cleanup-expired-chunks': {
        assert.equal(parameters[0], this.expiredStage?.archiveId);
        const deleted = this.expiredStage?.nextSequence ?? 0;
        this.affectedRowOperations += deleted;
        return this.result([], deleted);
      }
      case 'p4:cleanup-expired-generation':
        assert.equal(parameters[0], this.expiredStage?.archiveId);
        this.expiredStage = null;
        this.affectedRowOperations += 1;
        return this.result([], 1);
      case 'p4:insert-generation':
        this.generation = {
          archive_id: this.stringParameter(parameters, 0),
          generation_token: this.stringParameter(parameters, 1),
          worker_fence: 0,
          key_id: this.stringParameter(parameters, 2),
          manifest_sha256: this.stringParameter(parameters, 3),
          chunk_count: this.integerParameter(parameters, 4),
          next_sequence: 0,
          state: 'staging',
          staging_expires_at: '2099-01-01T00:00:00.000Z',
          manifest_bytes: null,
          health_revision: 0,
          health_event_sha256: null,
          health_next_sequence: null,
        };
        this.affectedRowOperations += 1;
        return this.result([], 1);
      case 'p4:select-generation': {
        const generation = this.generation;
        return this.result(
          generation && generation.archive_id === parameters[0] ? [generation] : []
        );
      }
      case 'p4:advance-worker-fence': {
        const generation = this.currentGeneration();
        generation.worker_fence = this.integerParameter(parameters, 0);
        generation.health_revision = 0;
        generation.health_event_sha256 = null;
        this.affectedRowOperations += 1;
        return this.result([], 1);
      }
      case 'p4:select-write-chunks':
        return this.result([]);
      case 'p4:insert-chunks': {
        const inserted = parameters.length / 5;
        assert.equal(Number.isInteger(inserted), true);
        this.affectedRowOperations += inserted;
        return this.result([], inserted);
      }
      case 'p4:update-checkpoint': {
        const generation = this.currentGeneration();
        generation.next_sequence = this.integerParameter(parameters, 0);
        this.affectedRowOperations += 1;
        return this.result([], 1);
      }
      case 'p4:update-manifest': {
        const generation = this.currentGeneration();
        generation.manifest_bytes = Buffer.from(parameters[0] as Uint8Array);
        this.affectedRowOperations += 1;
        return this.result([], 1);
      }
      case 'p4:update-health': {
        const generation = this.currentGeneration();
        generation.health_state = parameters[0];
        generation.health_next_sequence = parameters[1];
        generation.health_revision = parameters[6];
        generation.health_event_sha256 = parameters[7];
        this.affectedRowOperations += 1;
        return this.result([], 1);
      }
      default:
        throw new Error('Unexpected SQL statement marker: ' + marker);
    }
  }

  private currentGeneration(): Record<string, unknown> {
    const generation = this.generation;
    assert.ok(generation);
    return generation;
  }

  private stringParameter(parameters: readonly unknown[], index: number): string {
    const value = parameters[index];
    assert.equal(typeof value, 'string');
    return value as string;
  }

  private integerParameter(parameters: readonly unknown[], index: number): number {
    const value = parameters[index];
    assert.equal(typeof value, 'number');
    return value as number;
  }

  private result(
    rows: readonly Readonly<Record<string, unknown>>[] = [],
    rowsAffected = 0
  ): CountingSqlResult {
    return { rows, rowsAffected };
  }
}

class HeldTransactionArchiveSqlDriver extends CountingArchiveSqlDriver {
  private releasePendingTransaction!: () => void;
  transactionStarted = 0;
  private readonly pending = new Promise<void>((resolve) => {
    this.releasePendingTransaction = resolve;
  });

  release(): void {
    this.releasePendingTransaction();
  }

  override async transaction<T>(
    options: unknown,
    run: (transaction: CountingSqlTransaction) => Promise<T>
  ): Promise<T> {
    this.transactionStarted += 1;
    await this.pending;
    return super.transaction(options, run);
  }
}

async function executeMaximumPrivateSqlUpload(expiredStageChunkCount: number | null) {
  const privateModule = (await loadPrivateTursoAdapterForSqlCountTest()) as {
    TestTursoAdapter: new (driver: unknown) => FakeArchiveWriteTarget;
  };
  const chunkCount = ARCHIVE_PROTOCOL_LIMITS.maxChunks;
  const archiveId = expiredStageChunkCount === null ? 'sql-count-max' : 'sql-count-max-cleanup';
  const keyId = 'archive-key-v1';
  const ciphertext = Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.tagBytes + 1, 7);
  const ciphertextSha256 = createHash('sha256').update(ciphertext).digest('hex');
  const nonce = Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.nonceBytes, 1).toString('base64');
  const manifestBytes = Buffer.from(
    JSON.stringify({
      format: 'insight-encrypted-archive',
      version: 1,
      archiveId,
      keyId,
      chunkBytes: ARCHIVE_PROTOCOL_LIMITS.chunkBytes,
      blocks: Array.from({ length: chunkCount }, (_unused, sequence) => ({
        sequence,
        compressedBytes: 1,
        ciphertextBytes: ciphertext.byteLength,
        nonce,
        sha256: ciphertextSha256,
      })),
      sealedManifest: {
        nonce,
        ciphertext: Buffer.from([1]).toString('base64'),
        tag: Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.tagBytes, 2).toString('base64'),
      },
    })
  );
  const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
  const driver = new CountingArchiveSqlDriver(expiredStageChunkCount);
  const target = new privateModule.TestTursoAdapter(driver);
  const options: ArchiveControlOptions = {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  };
  const generationInput = { archiveId, keyId, manifestSha256, chunkCount };
  const start = await target.beginArchive(generationInput, options);
  let healthRevision = 0;

  for (
    let batchStart = 0;
    batchStart < chunkCount;
    batchStart += ARCHIVE_UPLOAD_LIMITS.batchChunks
  ) {
    const chunks = Array.from(
      { length: Math.min(ARCHIVE_UPLOAD_LIMITS.batchChunks, chunkCount - batchStart) },
      (_unused, index) => {
        const sequence = batchStart + index;
        return {
          sequence,
          idempotencyKey: archiveId + ':' + sequence,
          ciphertextSha256,
          ciphertext,
        };
      }
    );
    const nextSequence = batchStart + chunks.length;
    await target.writeChunkBatch(
      {
        ...generationInput,
        generationToken: start.generationToken,
        workerFence: start.workerFence,
        chunks,
        nextSequence,
      },
      options
    );
    await target.reportArchiveHealth(
      {
        state: 'uploading',
        archiveId,
        generationToken: start.generationToken,
        workerFence: start.workerFence,
        healthRevision: ++healthRevision,
        backend: 'turso',
        nextSequence,
        totalChunks: chunkCount,
        backlogChunks: chunkCount - nextSequence,
        retries: 0,
      },
      options
    );
  }

  await target.writeStagingManifest(
    {
      ...generationInput,
      generationToken: start.generationToken,
      workerFence: start.workerFence,
      manifestBytes,
    },
    options
  );
  await target.reportArchiveHealth(
    {
      state: 'staging',
      archiveId,
      generationToken: start.generationToken,
      workerFence: start.workerFence,
      healthRevision: ++healthRevision,
      backend: 'turso',
      nextSequence: chunkCount,
      totalChunks: chunkCount,
      backlogChunks: 0,
      retries: 0,
    },
    options
  );
  return { driver, start, healthRevision };
}

class FakeArchiveReadTarget implements ReadableEncryptedArchiveTarget {
  readonly backend: 'turso' | 'neon';

  constructor(
    backend: 'turso' | 'neon',
    private readonly generations: Map<string, FakeGeneration>,
    private readonly chunks: Map<string, FakeChunk>
  ) {
    this.backend = backend;
  }

  async readArchiveManifest(
    archiveId: string,
    _options: ArchiveControlOptions
  ): Promise<ArchiveReadManifest> {
    const generation = this.generations.get(archiveId);
    if (!generation?.manifestBytes) throw new ArchiveTargetError('Missing fake manifest');
    return {
      ...generation,
      manifestBytes: Buffer.from(generation.manifestBytes),
    };
  }

  async readChunkBatch(
    input: { archiveId: string; manifestSha256: string; fromSequence: number; limit: number },
    _options: ArchiveControlOptions
  ): Promise<readonly ArchiveChunkRead[]> {
    const generation = this.generations.get(input.archiveId);
    if (!generation || generation.manifestSha256 !== input.manifestSha256) {
      throw new ArchiveTargetError('Fake read target metadata conflict');
    }
    return [...this.chunks.values()]
      .filter(
        (chunk) =>
          chunk.archiveId === input.archiveId &&
          chunk.sequence >= input.fromSequence &&
          chunk.sequence < input.fromSequence + input.limit
      )
      .sort((left, right) => left.sequence - right.sequence)
      .slice(0, input.limit)
      .map((chunk) => ({
        ...chunk,
        ciphertext: Buffer.from(chunk.ciphertext),
      }));
  }
}

class InMemoryFakeArchiveWriteTarget implements FakeArchiveWriteTarget {
  readonly backend: 'turso' | 'neon';
  readonly generations = new Map<string, FakeGeneration>();
  readonly chunks = new Map<string, FakeChunk>();
  readonly health: ArchiveHealth[] = [];
  readonly latestHealth = new Map<string, ArchiveHealth>();
  readonly transactionTimeouts: number[] = [];
  transientChunkFailures = 0;
  ambiguousChunkResponses = 0;
  insertedChunkRows = 0;
  chunkBatchCalls = 0;
  maxBatchChunks = 0;
  maxBatchBytes = 0;
  activeWrites = 0;
  maxActiveWrites = 0;
  private readonly applicationNow: () => number;
  private readonly databaseNow: () => number;

  constructor(
    backend: 'turso' | 'neon',
    clocks: { applicationNow?: () => number; databaseNow?: () => number } = {}
  ) {
    this.backend = backend;
    this.applicationNow = clocks.applicationNow ?? Date.now;
    this.databaseNow = clocks.databaseNow ?? Date.now;
  }

  asReadOnly(): ReadableEncryptedArchiveTarget {
    return new FakeArchiveReadTarget(this.backend, this.generations, this.chunks);
  }

  async beginArchive(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      chunkCount: number;
    },
    options: ArchiveControlOptions
  ): Promise<ArchiveStartResult> {
    this.checkOptions(options);
    const cleanup = {
      generationRowsDeleted: 0,
      chunkRowsDeleted: 0,
    };
    const expired = [...this.generations.entries()].filter(
      ([, generation]) => Date.parse(generation.stagingExpiresAt) <= this.databaseNow()
    );
    if (expired.length > ARCHIVE_STAGING_POLICY.maxGenerationsPerTarget) {
      throw new ArchiveTargetError('Fake target exceeded its staging generation cap');
    }
    const [expiredEntry] = expired;
    if (expiredEntry) {
      const [expiredArchiveId, generation] = expiredEntry;
      const expiredChunkKeys = [...this.chunks.entries()]
        .filter(([, chunk]) => chunk.archiveId === expiredArchiveId)
        .map(([key]) => key);
      if (expiredChunkKeys.length !== generation.nextSequence) {
        throw new ArchiveTargetError('Fake cleanup count does not match the staging checkpoint');
      }
      if (expiredChunkKeys.length > ARCHIVE_PROTOCOL_LIMITS.maxChunks) {
        throw new ArchiveTargetError('Fake cleanup exceeded the archive chunk bound');
      }
      for (const key of expiredChunkKeys) this.chunks.delete(key);
      this.generations.delete(expiredArchiveId);
      this.latestHealth.delete(expiredArchiveId);
      cleanup.generationRowsDeleted = 1;
      cleanup.chunkRowsDeleted = expiredChunkKeys.length;
    }
    const existing = this.generations.get(input.archiveId);
    if (existing) {
      if (Date.parse(existing.stagingExpiresAt) <= this.databaseNow()) {
        throw new ArchiveTargetError('Database clock considers the staging generation expired');
      }
      if (
        existing.keyId !== input.keyId ||
        existing.manifestSha256 !== input.manifestSha256 ||
        existing.chunkCount !== input.chunkCount
      ) {
        throw new ArchiveTargetError('Archive ID already exists with different immutable metadata');
      }
      if (existing.workerFence >= 2_147_483_646) {
        throw new ArchiveTargetError('Fake archive worker fence reached its maximum');
      }
      existing.workerFence += 1;
      existing.healthRevision = 0;
      existing.healthEventSha256 = null;
      this.latestHealth.delete(input.archiveId);
      return {
        state: 'resumed',
        generationToken: existing.generationToken,
        workerFence: existing.workerFence,
        nextSequence: existing.nextSequence,
        manifestSha256: existing.manifestSha256,
        expiredStagingCleanup: cleanup,
      };
    }
    if (this.generations.size >= ARCHIVE_STAGING_POLICY.maxGenerationsPerTarget) {
      throw new ArchiveTargetError('Only one staging generation is allowed per archive target');
    }
    const generationToken = randomUUID();
    this.generations.set(input.archiveId, {
      ...input,
      generationToken,
      workerFence: 1,
      healthRevision: 0,
      healthEventSha256: null,
      healthNextSequence: null,
      nextSequence: 0,
      state: 'staging',
      stagingExpiresAt: new Date(
        this.databaseNow() + ARCHIVE_STAGING_POLICY.recoveryWindowMs
      ).toISOString(),
      manifestBytes: null,
    });
    return {
      state: 'created',
      generationToken,
      workerFence: 1,
      nextSequence: 0,
      manifestSha256: input.manifestSha256,
      expiredStagingCleanup: cleanup,
    };
  }

  async writeChunkBatch(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      generationToken: string;
      workerFence: number;
      chunks: readonly ArchiveChunkWrite[];
      nextSequence: number;
    },
    options: ArchiveWriteOptions
  ): Promise<void> {
    this.checkOptions(options);
    this.chunkBatchCalls += 1;
    this.activeWrites += 1;
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
    this.maxBatchChunks = Math.max(this.maxBatchChunks, input.chunks.length);
    this.maxBatchBytes = Math.max(
      this.maxBatchBytes,
      input.chunks.reduce((sum, chunk) => sum + chunk.ciphertext.byteLength, 0)
    );
    try {
      const generation = this.generations.get(input.archiveId);
      if (
        !generation ||
        generation.keyId !== input.keyId ||
        generation.manifestSha256 !== input.manifestSha256 ||
        generation.generationToken !== input.generationToken ||
        generation.workerFence !== input.workerFence
      ) {
        throw new ArchiveTargetError('Fake batch generation token, fence, or metadata conflict');
      }
      this.assertGenerationWritable(generation);
      if (input.chunks.length === 0 || input.chunks.length > ARCHIVE_UPLOAD_LIMITS.batchChunks) {
        throw new ArchiveTargetError('Fake batch exceeds chunk bound');
      }
      if (this.transientChunkFailures > 0) {
        this.transientChunkFailures -= 1;
        throw new TransientArchiveTargetError();
      }

      const alreadyApplied = input.nextSequence <= generation.nextSequence;
      const firstSequence = input.chunks[0]?.sequence;
      if (!alreadyApplied && firstSequence !== generation.nextSequence) {
        throw new ArchiveTargetError('Fake batch does not start at the persisted checkpoint');
      }
      for (const chunk of input.chunks) {
        if (chunk.idempotencyKey !== input.archiveId + ':' + chunk.sequence) {
          throw new ArchiveTargetError('Fake idempotency key is malformed');
        }
        if (
          createHash('sha256').update(chunk.ciphertext).digest('hex') !== chunk.ciphertextSha256
        ) {
          throw new ArchiveTargetError('Fake chunk hash is invalid');
        }
        const key = chunkKey(input.archiveId, chunk.sequence);
        const prior = this.chunks.get(key);
        if (prior) {
          if (
            prior.idempotencyKey !== chunk.idempotencyKey ||
            prior.ciphertextSha256 !== chunk.ciphertextSha256 ||
            !prior.ciphertext.equals(chunk.ciphertext)
          ) {
            throw new ArchiveTargetError('Archive chunk idempotency conflict');
          }
        } else {
          if (alreadyApplied) throw new ArchiveTargetError('Retry is missing a persisted chunk');
          this.chunks.set(key, {
            archiveId: input.archiveId,
            sequence: chunk.sequence,
            idempotencyKey: chunk.idempotencyKey,
            ciphertextSha256: chunk.ciphertextSha256,
            ciphertext: Buffer.from(chunk.ciphertext),
          });
          this.insertedChunkRows += 1;
        }
      }
      if (!alreadyApplied) {
        if (input.nextSequence !== generation.nextSequence + input.chunks.length) {
          throw new ArchiveTargetError('Fake checkpoint does not match the chunk batch');
        }
        generation.nextSequence = input.nextSequence;
      }
      if (this.ambiguousChunkResponses > 0) {
        this.ambiguousChunkResponses -= 1;
        throw new TransientArchiveTargetError();
      }
    } finally {
      this.activeWrites -= 1;
    }
  }

  async writeStagingManifest(
    input: {
      archiveId: string;
      keyId: string;
      manifestSha256: string;
      generationToken: string;
      workerFence: number;
      manifestBytes: Buffer;
      chunkCount: number;
    },
    options: ArchiveWriteOptions
  ): Promise<void> {
    this.checkOptions(options);
    const generation = this.generations.get(input.archiveId);
    if (
      !generation ||
      generation.generationToken !== input.generationToken ||
      generation.workerFence !== input.workerFence
    ) {
      throw new ArchiveTargetError(
        'Fake staging manifest generation token or worker fence is stale'
      );
    }
    if (
      generation.keyId !== input.keyId ||
      generation.manifestSha256 !== input.manifestSha256 ||
      input.chunkCount !== generation.chunkCount ||
      generation.nextSequence !== generation.chunkCount ||
      createHash('sha256').update(input.manifestBytes).digest('hex') !== input.manifestSha256
    ) {
      throw new ArchiveTargetError('Fake staging manifest is incomplete or invalid');
    }
    this.assertGenerationWritable(generation);
    if (generation.manifestBytes && !generation.manifestBytes.equals(input.manifestBytes)) {
      throw new ArchiveTargetError('Fake staging manifest changed on retry');
    }
    generation.manifestBytes = Buffer.from(input.manifestBytes);
  }

  async reportArchiveHealth(event: ArchiveHealth, options: ArchiveControlOptions): Promise<void> {
    this.checkOptions(options);
    const generation = this.generations.get(event.archiveId);
    if (
      !generation ||
      generation.generationToken !== event.generationToken ||
      generation.workerFence !== event.workerFence
    ) {
      throw new ArchiveTargetError('Fake health update references a stale worker fence');
    }
    this.assertGenerationWritable(generation);
    if (
      event.totalChunks !== generation.chunkCount ||
      event.nextSequence !== generation.nextSequence ||
      (generation.healthNextSequence !== null && event.nextSequence < generation.healthNextSequence)
    ) {
      throw new ArchiveTargetError('Fake health checkpoint is stale or ahead of durable data');
    }
    const eventSha256 = hashArchiveHealthEvent(event);
    if (event.healthRevision === generation.healthRevision) {
      if (generation.healthEventSha256 === eventSha256) return;
      throw new ArchiveTargetError('Fake health revision was reused with different contents');
    }
    if (event.healthRevision < generation.healthRevision) {
      throw new ArchiveTargetError('Fake health revision is stale');
    }
    generation.healthRevision = event.healthRevision;
    generation.healthEventSha256 = eventSha256;
    generation.healthNextSequence = event.nextSequence;
    this.latestHealth.set(event.archiveId, event);
    this.health.push(event);
  }

  private assertGenerationWritable(generation: FakeGeneration): void {
    const expiresAt = Date.parse(generation.stagingExpiresAt);
    if (expiresAt <= this.applicationNow()) {
      throw new ArchiveTargetError('Application clock considers the staging generation expired');
    }
    if (expiresAt <= this.databaseNow()) {
      throw new ArchiveTargetError('Database clock considers the staging generation expired');
    }
  }

  private checkOptions(options: ArchiveControlOptions): void {
    assert.equal(options.transactionTimeoutMs, ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs);
    assert.equal(options.signal.aborted, false);
    this.transactionTimeouts.push(options.transactionTimeoutMs);
  }
}

// Test-only transfer harness. Production archive upload remains fail-closed.
async function uploadArchiveForPersistenceTests(
  target: FakeArchiveWriteTarget,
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
  let generationToken = '';
  let workerFence = 0;
  let healthRevision = 0;
  let expiredStagingCleanup: ArchiveStagingCleanupEvidence = {
    generationRowsDeleted: 0,
    chunkRowsDeleted: 0,
  };
  let begun = false;
  const deadlineAt = startedAt + ARCHIVE_UPLOAD_LIMITS.maxRunMs;
  try {
    if (target.backend !== 'turso' && target.backend !== 'neon') {
      throw new ArchiveTargetError('Archive target backend is not allowlisted');
    }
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
          { transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, signal }
        );
      },
      () => {
        retries += 1;
      },
      { timeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, deadlineAt }
    );
    generationToken = begin.generationToken;
    workerFence = begin.workerFence;
    begun = true;
    expiredStagingCleanup = begin.expiredStagingCleanup;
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
    nextSequence = begin.nextSequence;
    if (begin.state === 'already-committed') {
      return {
        state: 'already-committed',
        backend: target.backend,
        archiveId: archive.archiveId,
        chunkCount: archive.chunkCount,
        nextSequence,
        requests,
        retries,
        expiredStagingCleanup,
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
        const maxBlockBytes = ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes;
        if (
          !descriptor ||
          ciphertext.byteLength !== descriptor.ciphertextBytes ||
          ciphertext.byteLength > maxBlockBytes ||
          batchBytes + ciphertext.byteLength > ARCHIVE_UPLOAD_LIMITS.batchChunks * maxBlockBytes
        ) {
          throw new ArchiveTargetError('Prepared archive block violates the batch byte bound');
        }
        batchBytes += ciphertext.byteLength;
        batch.push({
          sequence: nextSequence,
          idempotencyKey: archive.archiveId + ':' + nextSequence,
          ciphertextSha256: descriptor.sha256,
          ciphertext,
        });
        nextSequence += 1;
      }
      const committedNextSequence = nextSequence;
      nextSequence = batchStart;
      await withBoundedRetry(
        (signal) =>
          target.writeChunkBatch(
            {
              archiveId: archive.archiveId,
              keyId: archive.keyId,
              manifestSha256: archive.manifestSha256,
              generationToken,
              workerFence,
              chunks: batch,
              nextSequence: committedNextSequence,
            },
            { transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, signal }
          ),
        () => {
          retries += 1;
        },
        { deadlineAt }
      );
      nextSequence = committedNextSequence;
      await reportHealth(
        target,
        {
          state: 'uploading',
          archiveId: archive.archiveId,
          generationToken,
          workerFence,
          healthRevision: ++healthRevision,
          backend: target.backend,
          nextSequence,
          totalChunks: archive.chunkCount,
          backlogChunks: archive.chunkCount - nextSequence,
          retries,
        },
        deadlineAt
      );
    }

    await withBoundedRetry(
      (signal) =>
        target.writeStagingManifest(
          {
            archiveId: archive.archiveId,
            keyId: archive.keyId,
            manifestSha256: archive.manifestSha256,
            generationToken,
            workerFence,
            manifestBytes,
            chunkCount: archive.chunkCount,
          },
          { transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs, signal }
        ),
      () => {
        retries += 1;
      },
      { deadlineAt }
    );
    await reportHealth(
      target,
      {
        state: 'staging',
        archiveId: archive.archiveId,
        generationToken,
        workerFence,
        healthRevision: ++healthRevision,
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
      expiredStagingCleanup,
    };
  } catch (error) {
    if (begun) {
      await reportHealth(
        target,
        {
          state: 'failed',
          archiveId: archive.archiveId,
          generationToken,
          workerFence,
          healthRevision: ++healthRevision,
          backend: target.backend,
          nextSequence,
          totalChunks: archive.chunkCount,
          backlogChunks: Math.max(archive.chunkCount - nextSequence, 0),
          retries,
          failureCode: failureCode(error),
        },
        deadlineAt
      ).catch(() => undefined);
    }
    throw error;
  }
}

async function reportHealth(
  target: FakeArchiveWriteTarget,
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

function failureCode(error: unknown): ArchiveHealth['failureCode'] {
  if (error instanceof TransientArchiveTargetError) return 'retry_exhausted';
  if (error instanceof ArchiveProtocolError) return 'manifest_error';
  return 'target_error';
}

function hashArchiveHealthEvent(event: ArchiveHealth): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        event.state,
        event.archiveId,
        event.generationToken,
        event.workerFence,
        event.healthRevision,
        event.backend,
        event.nextSequence,
        event.totalChunks,
        event.backlogChunks,
        event.retries,
        event.failureCode ?? null,
      ])
    )
    .digest('hex');
}

function assertRunWithinLimit(startedAt: number): void {
  if (performance.now() - startedAt >= ARCHIVE_UPLOAD_LIMITS.maxRunMs) {
    throw new ArchiveTargetError('Archive upload exceeded the configured run time limit');
  }
}

function chunkKey(archiveId: string, sequence: number): string {
  return archiveId + ':' + sequence;
}

async function withTemporaryDirectory<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-persistence-test-'));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('injected cleanup failure reports residual paths and preserves the original error', async () => {
  const residualPath = '/private/tmp/insight-p4-plaintext-stage';
  const otherPath = '/private/tmp/insight-p4-encrypted-bundle';
  const cancellation = new Error('archive read-back cancelled');
  const rmFailure = new Error('injected rm permission failure');
  const attempted: string[] = [];
  const failures = await collectArchiveCleanupFailures([residualPath, otherPath], async (path) => {
    attempted.push(path);
    if (path === residualPath) throw rmFailure;
  });
  assert.deepEqual(attempted, [residualPath, otherPath]);
  assert.throws(
    () => throwForArchiveCleanupFailures('Archive read-back', cancellation, failures),
    (error: unknown) => {
      assert.ok(error instanceof ArchiveCleanupError);
      assert.equal(error.operationError, cancellation);
      assert.deepEqual(error.residualPaths, [residualPath]);
      assert.equal(error.cleanupFailures[0]?.error, rmFailure);
      assert.match(error.message, /possible residual data at/);
      return true;
    }
  );
});

test('staging policy allows one recoverable generation and reports expired row cleanup counts', async () => {
  const writer = new InMemoryFakeArchiveWriteTarget('turso');
  const options = {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  };
  const expiredId = 'generation-expired-stage';
  const expiredHash = 'a'.repeat(64);
  const expiredInput = {
    archiveId: expiredId,
    keyId: 'archive-key-v1',
    manifestSha256: expiredHash,
    chunkCount: 1,
  };
  const expiredStart = await writer.beginArchive(expiredInput, options);
  const expiredGenerationToken = expiredStart.generationToken;
  const expired = writer.generations.get(expiredId);
  assert.ok(expired);
  expired.nextSequence = 1;
  expired.stagingExpiresAt = new Date(Date.now() - 1).toISOString();
  const ciphertext = Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.tagBytes + 1, 3);
  writer.chunks.set(chunkKey(expiredId, 0), {
    archiveId: expiredId,
    sequence: 0,
    idempotencyKey: chunkKey(expiredId, 0),
    ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex'),
    ciphertext,
  });

  const reused = await writer.beginArchive(expiredInput, options);
  assert.equal(reused.state, 'created');
  assert.notEqual(reused.generationToken, expiredGenerationToken);
  assert.equal(reused.nextSequence, 0);
  assert.deepEqual(reused.expiredStagingCleanup, {
    generationRowsDeleted: 1,
    chunkRowsDeleted: 1,
  });
  assert.equal(writer.generations.get(expiredId)?.nextSequence, 0);
  assert.equal(writer.generations.get(expiredId)?.manifestBytes, null);
  assert.equal(writer.chunks.has(chunkKey(expiredId, 0)), false);
  await assert.rejects(
    writer.writeChunkBatch(
      {
        ...expiredInput,
        generationToken: expiredGenerationToken,
        workerFence: expiredStart.workerFence,
        chunks: [
          {
            sequence: 0,
            idempotencyKey: chunkKey(expiredId, 0),
            ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex'),
            ciphertext,
          },
        ],
        nextSequence: 1,
      },
      options
    ),
    /generation token/
  );
  await assert.rejects(
    writer.writeStagingManifest(
      {
        ...expiredInput,
        generationToken: expiredGenerationToken,
        workerFence: expiredStart.workerFence,
        manifestBytes: Buffer.from('stale manifest'),
      },
      options
    ),
    /generation token/
  );
  await assert.rejects(
    writer.reportArchiveHealth(
      {
        state: 'uploading',
        archiveId: expiredId,
        generationToken: expiredGenerationToken,
        workerFence: expiredStart.workerFence,
        healthRevision: 1,
        backend: 'turso',
        nextSequence: 0,
        totalChunks: 1,
        backlogChunks: 1,
        retries: 0,
      },
      options
    ),
    /worker fence/
  );
  assert.equal(writer.generations.get(expiredId)?.nextSequence, 0);
  assert.equal(writer.chunks.has(chunkKey(expiredId, 0)), false);
  const restarted = writer.generations.get(expiredId);
  assert.ok(restarted);
  restarted.stagingExpiresAt = new Date(Date.now() - 1).toISOString();
  assert.equal(
    writer.generations.has(expiredId),
    true,
    'expiry ends recovery but does not delete rows before a later beginArchive'
  );

  const replacement = await writer.beginArchive(
    {
      archiveId: 'generation-after-expiry',
      keyId: 'archive-key-v1',
      manifestSha256: 'b'.repeat(64),
      chunkCount: 1,
    },
    options
  );
  assert.deepEqual(replacement.expiredStagingCleanup, {
    generationRowsDeleted: 1,
    chunkRowsDeleted: 0,
  });
  assert.equal(writer.generations.has(expiredId), false);
  assert.equal(writer.chunks.has(chunkKey(expiredId, 0)), false);
  await assert.rejects(
    writer.beginArchive(
      {
        archiveId: 'generation-over-cap',
        keyId: 'archive-key-v1',
        manifestSha256: 'c'.repeat(64),
        chunkCount: 1,
      },
      options
    ),
    /one staging generation/
  );
  assert.equal(ARCHIVE_STAGING_POLICY.maxGenerationsPerTarget, 1);
  assert.equal(ARCHIVE_STAGING_POLICY.recoveryWindowMs, 24 * 60 * 60 * 1_000);
});

test('private SQL adapter executes the 968 and 970 maximum-upload statement bounds', async () => {
  const withoutExpiredStage = await executeMaximumPrivateSqlUpload(null);
  assert.equal(withoutExpiredStage.healthRevision, 161);
  assert.equal(withoutExpiredStage.driver.statements.length, 968);
  assert.equal(withoutExpiredStage.driver.transactions, 323);
  assert.equal(withoutExpiredStage.driver.affectedRowOperations, 2_884);
  assert.equal(
    withoutExpiredStage.driver.statements.filter((marker) => marker === 'p4:insert-chunks').length,
    160
  );
  assert.equal(
    withoutExpiredStage.driver.statements.filter((marker) => marker === 'p4:update-health').length,
    161
  );

  const withExpiredStage = await executeMaximumPrivateSqlUpload(7);
  assert.equal(withExpiredStage.driver.statements.length, 970);
  assert.deepEqual(withExpiredStage.start.expiredStagingCleanup, {
    generationRowsDeleted: 1,
    chunkRowsDeleted: 7,
  });
  assert.equal(withExpiredStage.driver.affectedRowOperations, 2_884 + 7 + 1);
  assert.equal(
    withExpiredStage.driver.statements.filter((marker) => marker === 'p4:cleanup-expired-chunks')
      .length,
    1
  );
  assert.equal(
    withExpiredStage.driver.statements.filter(
      (marker) => marker === 'p4:cleanup-expired-generation'
    ).length,
    1
  );
});

test('private SQL adapter rejects a driver without the hard-cancel acceptance contract', async () => {
  const privateModule = (await loadPrivateTursoAdapterForSqlCountTest()) as {
    TestTursoAdapter: new (driver: unknown) => FakeArchiveWriteTarget;
  };
  const driver = new Proxy(new CountingArchiveSqlDriver(null), {
    get(target, property, receiver) {
      if (property === 'cancellationContract') return undefined;
      return Reflect.get(target, property, receiver);
    },
  });

  assert.throws(
    () => new privateModule.TestTursoAdapter(driver),
    /lacks the accepted hard-cancel and rollback contract/
  );
  assert.equal(driver.transactions, 0);
});

test('an aborted SQL transaction holds the adapter lease until the driver promise settles', async () => {
  const privateModule = (await loadPrivateTursoAdapterForSqlCountTest()) as {
    TestTursoAdapter: new (driver: unknown) => FakeArchiveWriteTarget;
  };
  const driver = new HeldTransactionArchiveSqlDriver(null);
  const target = new privateModule.TestTursoAdapter(driver);
  const input = {
    archiveId: 'generation-held-driver-lease',
    keyId: 'archive-key-v1',
    manifestSha256: 'd'.repeat(64),
    chunkCount: 1,
  };
  const controller = new AbortController();
  const inFlight = target.beginArchive(input, {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: controller.signal,
  });
  assert.equal(driver.transactionStarted, 1);
  controller.abort();

  await assert.rejects(
    target.beginArchive(input, {
      transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
      signal: new AbortController().signal,
    }),
    /allows one database operation at a time/
  );
  assert.equal(driver.transactions, 0);

  driver.release();
  await assert.rejects(inFlight, (error: unknown) => error instanceof TransientArchiveTargetError);
  assert.equal(driver.transactions, 1);

  const afterSettle = await target.beginArchive(input, {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  });
  assert.equal(afterSettle.state, 'created');
  assert.equal(driver.transactions, 2);
});

test('a late same-generation worker cannot replace newer health or checkpoint state', async () => {
  const writer = new InMemoryFakeArchiveWriteTarget('turso');
  const options = {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  };
  const input = {
    archiveId: 'generation-worker-fence',
    keyId: 'archive-key-v1',
    manifestSha256: 'e'.repeat(64),
    chunkCount: 1,
  };
  const oldWorker = await writer.beginArchive(input, options);
  const oldHealth: ArchiveHealth = {
    state: 'uploading',
    archiveId: input.archiveId,
    generationToken: oldWorker.generationToken,
    workerFence: oldWorker.workerFence,
    healthRevision: 1,
    backend: 'turso',
    nextSequence: 0,
    totalChunks: 1,
    backlogChunks: 1,
    retries: 0,
  };
  await writer.reportArchiveHealth(oldHealth, options);
  const ciphertext = Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.tagBytes + 1, 5);
  const chunk = {
    sequence: 0,
    idempotencyKey: chunkKey(input.archiveId, 0),
    ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex'),
    ciphertext,
  };
  await writer.writeChunkBatch(
    {
      ...input,
      generationToken: oldWorker.generationToken,
      workerFence: oldWorker.workerFence,
      chunks: [chunk],
      nextSequence: 1,
    },
    options
  );

  const currentWorker = await writer.beginArchive(input, options);
  assert.equal(currentWorker.workerFence, oldWorker.workerFence + 1);
  const currentHealth: ArchiveHealth = {
    state: 'staging',
    archiveId: input.archiveId,
    generationToken: currentWorker.generationToken,
    workerFence: currentWorker.workerFence,
    healthRevision: 1,
    backend: 'turso',
    nextSequence: 1,
    totalChunks: 1,
    backlogChunks: 0,
    retries: 0,
  };
  await writer.reportArchiveHealth(currentHealth, options);

  await assert.rejects(
    writer.reportArchiveHealth(
      {
        ...oldHealth,
        healthRevision: 2,
      },
      options
    ),
    /stale worker fence/
  );
  await assert.rejects(
    writer.reportArchiveHealth(
      {
        ...currentHealth,
        healthRevision: 2,
        nextSequence: 0,
        backlogChunks: 1,
      },
      options
    ),
    /health checkpoint is stale/
  );
  await assert.rejects(
    writer.reportArchiveHealth(
      {
        ...currentHealth,
        state: 'uploading',
        workerFence: oldWorker.workerFence,
        healthRevision: 2,
        nextSequence: 0,
        backlogChunks: 1,
      },
      options
    ),
    /stale worker fence/
  );
  await assert.rejects(
    writer.writeChunkBatch(
      {
        ...input,
        generationToken: oldWorker.generationToken,
        workerFence: oldWorker.workerFence,
        chunks: [chunk],
        nextSequence: 1,
      },
      options
    ),
    /fence/
  );
  await writer.reportArchiveHealth(currentHealth, options);
  assert.deepEqual(writer.latestHealth.get(input.archiveId), currentHealth);
  assert.equal(writer.health.length, 2);
  assert.equal(writer.generations.get(input.archiveId)?.nextSequence, 1);
});

test('database time rejects an expired chunk and health write while app time lags', async () => {
  let applicationNow = Date.now();
  let databaseNow = applicationNow;
  const writer = new InMemoryFakeArchiveWriteTarget('turso', {
    applicationNow: () => applicationNow,
    databaseNow: () => databaseNow,
  });
  const options = {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  };
  const input = {
    archiveId: 'generation-clock-skew',
    keyId: 'archive-key-v1',
    manifestSha256: 'd'.repeat(64),
    chunkCount: 1,
  };
  const started = await writer.beginArchive(input, options);
  const generation = writer.generations.get(input.archiveId);
  assert.ok(generation);
  const expiresAt = Date.parse(generation.stagingExpiresAt);
  applicationNow = expiresAt - 1;
  databaseNow = expiresAt + 1;
  const ciphertext = Buffer.alloc(ARCHIVE_PROTOCOL_LIMITS.tagBytes + 1, 9);
  const chunk = {
    sequence: 0,
    idempotencyKey: chunkKey(input.archiveId, 0),
    ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex'),
    ciphertext,
  };

  await assert.rejects(
    writer.writeChunkBatch(
      {
        ...input,
        generationToken: started.generationToken,
        workerFence: started.workerFence,
        chunks: [chunk],
        nextSequence: 1,
      },
      options
    ),
    /Database clock considers the staging generation expired/
  );
  assert.equal(generation.nextSequence, 0);
  assert.equal(writer.chunks.size, 0);
  await assert.rejects(
    writer.reportArchiveHealth(
      {
        state: 'uploading',
        archiveId: input.archiveId,
        generationToken: started.generationToken,
        workerFence: started.workerFence,
        healthRevision: 1,
        backend: 'turso',
        nextSequence: 0,
        totalChunks: 1,
        backlogChunks: 1,
        retries: 0,
      },
      options
    ),
    /Database clock considers the staging generation expired/
  );

  const source = await readFile(
    new URL('../../p4-archive/archivePersistence.mts', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /const activeStagingPredicate = forUpdate[\s\S]*currentTimestampExpression\(\)/
  );
  assert.match(source, /: 'clock_timestamp\(\)'/);
  for (const marker of [
    '/* p4:advance-worker-fence */',
    '/* p4:update-checkpoint */',
    '/* p4:update-manifest */',
    '/* p4:update-health */',
  ]) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `missing SQL statement ${marker}`);
    const parameters = source.indexOf('\n        [', start);
    const statement = source.slice(start, parameters);
    assert.match(statement, /staging_expires_at > [\s\S]*currentTimestampExpression\(\)/);
    assert.match(statement, /generation_token/);
    assert.match(statement, /worker_fence/);
  }
  const healthStart = source.indexOf('async reportArchiveHealth(');
  const healthEnd = source.indexOf('\n  async readArchiveManifest(', healthStart);
  const healthMethod = source.slice(healthStart, healthEnd);
  assert.match(healthMethod, /assertGenerationWithinRecoveryWindow\(generation\)/);
  assert.match(healthMethod, /healthNextSequence/);
  assert.match(healthMethod, /generation\.nextSequence/);
});

test('application time rejects an expired health update while database time lags', async () => {
  let applicationNow = Date.now();
  let databaseNow = applicationNow;
  const writer = new InMemoryFakeArchiveWriteTarget('neon', {
    applicationNow: () => applicationNow,
    databaseNow: () => databaseNow,
  });
  const options = {
    transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
    signal: new AbortController().signal,
  };
  const input = {
    archiveId: 'generation-app-expiry-health',
    keyId: 'archive-key-v1',
    manifestSha256: 'f'.repeat(64),
    chunkCount: 1,
  };
  const started = await writer.beginArchive(input, options);
  const generation = writer.generations.get(input.archiveId);
  assert.ok(generation);
  const expiresAt = Date.parse(generation.stagingExpiresAt);
  applicationNow = expiresAt + 1;
  databaseNow = expiresAt - 1;

  await assert.rejects(
    writer.reportArchiveHealth(
      {
        state: 'uploading',
        archiveId: input.archiveId,
        generationToken: started.generationToken,
        workerFence: started.workerFence,
        healthRevision: 1,
        backend: 'neon',
        nextSequence: 0,
        totalChunks: 1,
        backlogChunks: 1,
        retries: 0,
      },
      options
    ),
    /Application clock considers the staging generation expired/
  );
  assert.equal(writer.latestHealth.has(input.archiveId), false);
});

async function createBundle(
  root: string,
  archiveId = 'generation-20261210-archive-adapter',
  randomPayloadBytes = 1_350_000
): Promise<{ archive: PreparedEncryptedArchive; key: Buffer; plaintext: Buffer }> {
  const plaintext = Buffer.concat([
    Buffer.from('private source contents that must never be stored as SQL text\n'.repeat(9_000)),
    randomBytes(randomPayloadBytes),
  ]);
  const key = randomBytes(32);
  const sourcePath = join(root, 'source.bin');
  await writeFile(sourcePath, plaintext, { mode: 0o600 });
  const archive = await prepareEncryptedArchive({
    archiveId,
    keyId: 'archive-key-v1',
    sourceId: 'private-source-identifier',
    key,
    sourcePath,
    outputRoot: join(root, 'bundles'),
    createdAt: '2026-12-10T00:00:00.000Z',
  });
  return { archive, key, plaintext };
}

for (const backend of ['turso', 'neon'] as const) {
  test(
    backend + ' offline fake writer is bounded and idempotent; read-back uses a read-only target',
    async () => {
      await withTemporaryDirectory(async (root) => {
        const writer = new InMemoryFakeArchiveWriteTarget(backend);
        writer.transientChunkFailures = 1;
        writer.ambiguousChunkResponses = 1;
        const { archive, key, plaintext } = await createBundle(root);
        assert.ok(archive.chunkCount > ARCHIVE_UPLOAD_LIMITS.batchChunks);

        const first = await uploadArchiveForPersistenceTests(writer, archive);
        assert.equal(first.state, 'staging');
        assert.equal(first.backend, backend);
        assert.equal(first.nextSequence, archive.chunkCount);
        assert.equal(first.retries, 2);
        assert.equal(writer.insertedChunkRows, archive.chunkCount);
        assert.ok(
          writer.chunkBatchCalls > Math.ceil(archive.chunkCount / ARCHIVE_UPLOAD_LIMITS.batchChunks)
        );
        assert.ok(writer.maxBatchChunks <= ARCHIVE_UPLOAD_LIMITS.batchChunks);
        assert.ok(
          writer.maxBatchBytes <=
            ARCHIVE_UPLOAD_LIMITS.batchChunks *
              (ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes)
        );
        assert.equal(writer.maxActiveWrites, 1);
        assert.ok(
          writer.transactionTimeouts.every(
            (timeout) => timeout === ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs
          )
        );

        const reader = writer.asReadOnly();
        assert.equal('writeChunkBatch' in reader, false);
        assert.equal('beginArchive' in reader, false);
        const verifiedFile = await readBackAndVerifyEncryptedArchive(
          reader,
          archive.archiveId,
          key,
          {
            bundleRoot: join(root, 'readback'),
            verifiedStageRoot: join(root, 'verified'),
          }
        );
        try {
          assert.equal(verifiedFile.archiveId, archive.archiveId);
          assert.equal(verifiedFile.plaintextBytes, plaintext.byteLength);
          assert.deepEqual(await readFile(verifiedFile.path), plaintext);
          assert.deepEqual(await readdir(join(root, 'readback')), []);
          const publicManifest = writer.generations.get(archive.archiveId)?.manifestBytes;
          assert.ok(publicManifest);
          assert.equal(publicManifest.includes(Buffer.from('private-source-identifier')), false);
        } finally {
          await discardVerifiedArchive(verifiedFile);
        }

        const insertedBeforeRetry = writer.insertedChunkRows;
        const second = await uploadArchiveForPersistenceTests(writer, archive);
        assert.equal(second.state, 'staging');
        assert.equal(second.nextSequence, archive.chunkCount);
        assert.equal(writer.insertedChunkRows, insertedBeforeRetry);
        assert.equal(writer.generations.size, 1);
        assert.equal(writer.chunks.size, archive.chunkCount);

        const conflict = await prepareEncryptedArchive({
          archiveId: archive.archiveId,
          keyId: archive.keyId,
          sourceId: 'private-source-identifier',
          key,
          sourcePath: join(root, 'source.bin'),
          outputRoot: join(root, 'bundles'),
          createdAt: '2026-12-10T00:00:01.000Z',
        });
        try {
          assert.notEqual(conflict.manifestSha256, archive.manifestSha256);
          await assert.rejects(
            uploadArchiveForPersistenceTests(writer, conflict),
            ArchiveTargetError
          );
        } finally {
          await discardPreparedArchive(conflict);
        }
        await discardPreparedArchive(archive);
      });
    }
  );
}

test('read-back deadline returns when a target ignores AbortSignal and removes its temporary bundle', async () => {
  await withTemporaryDirectory(async (root) => {
    const bundleRoot = join(root, 'unresponsive-readback');
    const signals: AbortSignal[] = [];
    let manifestReads = 0;
    const target: ReadableEncryptedArchiveTarget = {
      backend: 'turso',
      readArchiveManifest: (_archiveId, options) => {
        manifestReads += 1;
        signals.push(options.signal);
        return new Promise<ArchiveReadManifest>(() => undefined);
      },
      readChunkBatch: (_input, options) => {
        signals.push(options.signal);
        return new Promise<readonly ArchiveChunkRead[]>(() => undefined);
      },
    };
    const startedAt = performance.now();

    await assert.rejects(
      readBackAndVerifyEncryptedArchive(
        target,
        'generation-unresponsive-readback',
        Buffer.alloc(32),
        { bundleRoot, maxOperationMs: 5 }
      ),
      /retry budget was exhausted/
    );

    assert.equal(manifestReads, ARCHIVE_READBACK_LIMITS.maxAttempts);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.ok(performance.now() - startedAt < 3_000);
    assert.deepEqual(await readdir(bundleRoot), []);
  });
});

test('read-back aborts during encrypted block decryption and removes all staging output', async () => {
  await withTemporaryDirectory(async (root) => {
    const writer = new InMemoryFakeArchiveWriteTarget('turso');
    const { archive, key } = await createBundle(
      root,
      'generation-20261210-cancel-readback',
      16 * 1024 * 1024
    );
    await uploadArchiveForPersistenceTests(writer, archive);
    const target = writer.asReadOnly();

    const bundleRoot = join(root, 'cancelled-readback');
    const verifiedStageRoot = join(root, 'cancelled-verified');
    await mkdir(bundleRoot, { mode: 0o700 });
    await mkdir(verifiedStageRoot, { mode: 0o700 });
    const controller = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupPoller = () => undefined;
    const plaintextWriteObserved = new Promise<void>((resolve, reject) => {
      let settled = false;
      const inspectStage = async (): Promise<void> => {
        if (settled) return;
        try {
          for (const directoryName of await readdir(verifiedStageRoot)) {
            if (!directoryName.startsWith('insight-archive-verified-')) continue;
            const info = await stat(join(verifiedStageRoot, directoryName, 'compressed.gz')).catch(
              () => null
            );
            if (settled) return;
            if (info && info.size > 0 && info.size < archive.compressedBytes) {
              settled = true;
              if (deadlineTimer) clearTimeout(deadlineTimer);
              controller.abort();
              resolve();
              return;
            }
          }
        } catch {
          // The stage may be removed between directory enumeration and stat.
        }
        if (!settled) pollTimer = setTimeout(() => void inspectStage(), 1);
      };
      deadlineTimer = setTimeout(() => {
        settled = true;
        if (pollTimer) clearTimeout(pollTimer);
        reject(new Error('Timed out waiting for a partial decrypted block write'));
      }, 10_000);
      pollTimer = setTimeout(() => void inspectStage(), 1);
      cleanupPoller = () => {
        settled = true;
        if (pollTimer) clearTimeout(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
      };
    });
    try {
      const readbackRejected = assert.rejects(
        readBackAndVerifyEncryptedArchive(target, archive.archiveId, key, {
          bundleRoot,
          verifiedStageRoot,
          signal: controller.signal,
        }),
        /cancelled or timed out/
      );
      await Promise.all([plaintextWriteObserved, readbackRejected]);
      assert.equal(controller.signal.aborted, true);
      assert.deepEqual(await readdir(bundleRoot), []);
      assert.deepEqual(await readdir(verifiedStageRoot), []);
    } finally {
      cleanupPoller();
      await discardPreparedArchive(archive);
    }
  });
});

test('read-back rejects tampered ciphertext and leaves no plaintext staging output', async () => {
  await withTemporaryDirectory(async (root) => {
    const writer = new InMemoryFakeArchiveWriteTarget('turso');
    const { archive, key } = await createBundle(root, 'generation-20261210-tamper-check');
    await uploadArchiveForPersistenceTests(writer, archive);
    const firstChunk = writer.chunks.get(chunkKey(archive.archiveId, 0));
    assert.ok(firstChunk);
    firstChunk.ciphertext[0] ^= 0x01;

    const verifiedRoot = join(root, 'verified');
    await assert.rejects(
      readBackAndVerifyEncryptedArchive(writer.asReadOnly(), archive.archiveId, key, {
        bundleRoot: join(root, 'readback'),
        verifiedStageRoot: verifiedRoot,
      }),
      /Archive chunk violates its sequence, hash, or byte bound/
    );
    assert.deepEqual(await readdir(join(root, 'readback')), []);
    assert.deepEqual(await readdir(verifiedRoot), []);
    await discardPreparedArchive(archive);
  });
});

test('read-back rejects rows beyond the manifest chunk count', async () => {
  await withTemporaryDirectory(async (root) => {
    const writer = new InMemoryFakeArchiveWriteTarget('neon');
    const { archive, key } = await createBundle(root, 'generation-20261210-extra-row');
    await uploadArchiveForPersistenceTests(writer, archive);
    const sequence = archive.chunkCount;
    const ciphertext = randomBytes(128);
    writer.chunks.set(chunkKey(archive.archiveId, sequence), {
      archiveId: archive.archiveId,
      sequence,
      idempotencyKey: chunkKey(archive.archiveId, sequence),
      ciphertextSha256: createHash('sha256').update(ciphertext).digest('hex'),
      ciphertext,
    });

    await assert.rejects(
      readBackAndVerifyEncryptedArchive(writer.asReadOnly(), archive.archiveId, key, {
        bundleRoot: join(root, 'readback'),
        verifiedStageRoot: join(root, 'verified'),
      }),
      /chunks beyond its manifest count/
    );
    assert.deepEqual(await readdir(join(root, 'readback')), []);
    assert.deepEqual(await readdir(join(root, 'verified')), []);
    await discardPreparedArchive(archive);
  });
});

test('persistence production module exports no write adapter, SQL driver, or uploader seam', () => {
  assert.deepEqual(Object.keys(archivePersistenceExports).sort(), [
    'ARCHIVE_READBACK_LIMITS',
    'ARCHIVE_STAGING_POLICY',
    'readBackAndVerifyEncryptedArchive',
  ]);
});

test('archive migrations define bounded ciphertext-only schemas without being executed', async () => {
  const turso = (
    await readFile(
      new URL('../../p4-archive/migrations/turso/0001_encrypted_archive.sql', import.meta.url),
      'utf8'
    )
  ).toLowerCase();
  const neon = (
    await readFile(
      new URL('../../p4-archive/migrations/neon/0001_encrypted_archive.sql', import.meta.url),
      'utf8'
    )
  ).toLowerCase();

  for (const schema of [turso, neon]) {
    assert.match(schema, /create table if not exists p4_archive_generations/);
    assert.match(schema, /create table if not exists p4_archive_chunks/);
    assert.match(schema, /manifest_sha256/);
    assert.match(schema, /ciphertext_sha256/);
    assert.match(schema, /idempotency_key/);
    assert.match(schema, /next_sequence/);
    assert.match(schema, /staging_expires_at/);
    assert.match(schema, /generation_token/);
    assert.match(schema, /worker_fence/);
    assert.match(schema, /health_revision/);
    assert.match(schema, /health_event_sha256/);
    assert.match(schema, /p4_archive_single_staging_generation/);
    assert.match(schema, /foreign key/);
    assert.match(schema, /2560/);
    assert.match(schema, /65552/);
    assert.doesNotMatch(schema, /source_id|plaintext_sha256|raw_payload/);
  }
  assert.match(turso, /pragma foreign_keys = on/);
  assert.match(turso, /ciphertext blob/);
  assert.match(neon, /ciphertext bytea/);
  assert.match(turso, /provider-local schema version 0001/);
  assert.match(neon, /provider-local schema version 0001/);

  const worktreeManager = await readFile(new URL('../../worktree.mjs', import.meta.url), 'utf8');
  const categoryStart = worktreeManager.indexOf('function uniqueCategory(path)');
  assert.notEqual(categoryStart, -1);
  const categoryEnd = worktreeManager.indexOf('\nfunction uniqueCategories', categoryStart);
  const categorySource = worktreeManager.slice(categoryStart, categoryEnd);
  assert.match(categorySource, /scripts\/p4-archive\/migrations/);
  assert.match(categorySource, /p4-archive-provider-migrations/);
  assert.equal(ARCHIVE_PROTOCOL_LIMITS.maxChunks, 2_560);
});

test('worktree manager fails closed on an ownerless stale main lock until explicit recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-stale-lock-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(lockDirectory, staleTime, staleTime);

    const result = spawnSync(process.execPath, [managerPath, 'release', 'missing-p4-test-claim'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 1_500,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT', output);
    assert.equal((await stat(lockDirectory)).isDirectory(), true);

    const show = spawnSync(process.execPath, [managerPath, 'lock-recover', 'show', 'repo'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(show.status, 0, show.stderr);
    const state = JSON.parse(show.stdout ?? 'null');
    assert.equal(state.lock.stale, false);
    assert.equal(state.lock.manualStale, true);
    assert.equal(state.lock.metadataMtime, null);
    assert.ok(state.lock.directoryAgeMs > 10 * 60 * 1_000);
    assert.equal(typeof state.lock.directoryMtime, 'string');

    const recovered = spawnSync(
      process.execPath,
      [
        managerPath,
        'lock-recover',
        'apply',
        'repo',
        '--lock-id',
        state.lock.identity,
        '--confirm-quiesced',
      ],
      { cwd: root, encoding: 'utf8', timeout: 5_000 }
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
