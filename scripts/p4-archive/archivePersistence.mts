import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  ArchiveCleanupError,
  collectArchiveCleanupFailures,
  throwForArchiveCleanupFailures,
} from './archiveCleanup.mts';
import {
  ARCHIVE_PROTOCOL_LIMITS,
  ArchiveProtocolError,
  decryptArchiveToVerifiedStage,
  openPreparedEncryptedArchive,
  type VerifiedArchive,
} from './archiveProtocol.mts';
import {
  ARCHIVE_UPLOAD_LIMITS,
  ArchiveTargetError,
  TransientArchiveTargetError,
} from './archiveTargets.mts';

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const GENERATION_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ARCHIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MANIFEST_KEYS = [
  'format',
  'version',
  'archiveId',
  'keyId',
  'chunkBytes',
  'blocks',
  'sealedManifest',
] as const;
const BLOCK_KEYS = ['sequence', 'compressedBytes', 'ciphertextBytes', 'nonce', 'sha256'] as const;
const SEALED_MANIFEST_KEYS = ['nonce', 'ciphertext', 'tag'] as const;

type ArchiveChunkWrite = Readonly<{
  sequence: number;
  idempotencyKey: string;
  ciphertextSha256: string;
  ciphertext: Buffer;
}>;

type ArchiveBatchWriteOptions = Readonly<{
  transactionTimeoutMs: typeof ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  signal: AbortSignal;
}>;

type ArchiveStartResult = Readonly<{
  state: 'created' | 'resumed' | 'already-committed';
  generationToken: string;
  workerFence: number;
  nextSequence: number;
  manifestSha256: string;
  expiredStagingCleanup: ArchiveStagingCleanupEvidence;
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

type ArchiveControlOptions = Readonly<{
  transactionTimeoutMs: typeof ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  signal: AbortSignal;
}>;

interface EncryptedArchiveWriteTarget {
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
    options: ArchiveBatchWriteOptions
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
    options: ArchiveBatchWriteOptions
  ): Promise<void>;
  reportArchiveHealth(event: ArchiveHealth, options: ArchiveControlOptions): Promise<void>;
}

export const ARCHIVE_READBACK_LIMITS = Object.freeze({
  batchChunks: ARCHIVE_UPLOAD_LIMITS.batchChunks,
  transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
  maxAttempts: ARCHIVE_UPLOAD_LIMITS.maxAttempts,
  retryDelaysMs: ARCHIVE_UPLOAD_LIMITS.retryDelaysMs,
  maxRunMs: ARCHIVE_UPLOAD_LIMITS.maxRunMs,
});

export const ARCHIVE_STAGING_POLICY = Object.freeze({
  maxGenerationsPerTarget: 1,
  recoveryWindowMs: 24 * 60 * 60 * 1_000,
  maxBytesPerGeneration:
    ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes +
    ARCHIVE_PROTOCOL_LIMITS.maxChunks * ARCHIVE_PROTOCOL_LIMITS.tagBytes +
    ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes,
});

export type ArchiveStagingCleanupEvidence = Readonly<{
  generationRowsDeleted: number;
  chunkRowsDeleted: number;
}>;

const NO_STAGING_CLEANUP: ArchiveStagingCleanupEvidence = Object.freeze({
  generationRowsDeleted: 0,
  chunkRowsDeleted: 0,
});

type ArchiveSqlParameter = string | number | bigint | Uint8Array | null;
type ArchiveSqlRow = Readonly<Record<string, unknown>>;
type ArchiveSqlResult = Readonly<{
  rows: readonly ArchiveSqlRow[];
  rowsAffected: number;
}>;
type ArchiveSqlQueryOptions = Readonly<{
  transactionTimeoutMs: typeof ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  signal: AbortSignal;
}>;

const ARCHIVE_SQL_DRIVER_CANCELLATION_CONTRACT = 'hard-cancel-rollback-before-settle-v1';

/**
 * A provider client is wrapped in this narrow boundary by its caller. The
 * wrapper must use a real transaction, serialize it, parameterize every value,
 * enforce the supplied server-side timeout, and hard-cancel active SQL and
 * finish rollback before its transaction promise settles. AbortSignal is only
 * a cooperative request. The versioned cancellationContract may be declared
 * only after provider integration tests prove those semantics. This module
 * never constructs a client, reads credentials, or opens a connection.
 */
interface ArchiveSqlTransaction {
  execute(
    statement: string,
    parameters: readonly ArchiveSqlParameter[],
    options: ArchiveSqlQueryOptions
  ): Promise<ArchiveSqlResult>;
}

interface ArchiveSqlDriver {
  readonly backend: 'turso' | 'neon';
  readonly dialect: 'sqlite' | 'postgres';
  readonly cancellationContract: typeof ARCHIVE_SQL_DRIVER_CANCELLATION_CONTRACT;
  transaction<T>(
    options: ArchiveSqlQueryOptions,
    run: (transaction: ArchiveSqlTransaction) => Promise<T>
  ): Promise<T>;
}

export type ArchiveReadManifest = Readonly<{
  archiveId: string;
  keyId: string;
  manifestSha256: string;
  chunkCount: number;
  nextSequence: number;
  state: 'staging' | 'committed';
  stagingExpiresAt: string | Date | null;
  manifestBytes: Buffer;
}>;

export type ArchiveChunkRead = Readonly<{
  sequence: number;
  idempotencyKey: string;
  ciphertextSha256: string;
  ciphertext: Buffer;
}>;

export interface ReadableEncryptedArchiveTarget {
  readonly backend: 'turso' | 'neon';
  readArchiveManifest(
    archiveId: string,
    options: ArchiveControlOptions
  ): Promise<ArchiveReadManifest>;
  readChunkBatch(
    input: {
      archiveId: string;
      manifestSha256: string;
      fromSequence: number;
      limit: number;
    },
    options: ArchiveControlOptions
  ): Promise<readonly ArchiveChunkRead[]>;
}

export type ArchiveReadbackOptions = Readonly<{
  bundleRoot?: string;
  verifiedStageRoot?: string;
  signal?: AbortSignal;
  /** Test and constrained-caller override; the hard 10-second ceiling still applies. */
  maxOperationMs?: number;
}>;

type GenerationRow = Readonly<{
  archiveId: string;
  generationToken: string;
  workerFence: number;
  keyId: string;
  manifestSha256: string;
  chunkCount: number;
  nextSequence: number;
  state: 'staging' | 'committed';
  stagingExpiresAt: string | Date | null;
  manifestBytes: Buffer | null;
  healthRevision: number;
  healthEventSha256: string | null;
  healthNextSequence: number | null;
}>;

abstract class SqlEncryptedArchiveTarget
  implements EncryptedArchiveWriteTarget, ReadableEncryptedArchiveTarget
{
  readonly backend: 'turso' | 'neon';
  private active = false;

  protected constructor(
    backend: 'turso' | 'neon',
    dialect: 'sqlite' | 'postgres',
    private readonly driver: ArchiveSqlDriver
  ) {
    if (
      !driver ||
      typeof driver.transaction !== 'function' ||
      driver.backend !== backend ||
      driver.dialect !== dialect
    ) {
      throw new ArchiveTargetError('Archive SQL driver does not match its allowlisted backend');
    }
    if (driver.cancellationContract !== ARCHIVE_SQL_DRIVER_CANCELLATION_CONTRACT) {
      throw new ArchiveTargetError(
        'Archive SQL driver lacks the accepted hard-cancel and rollback contract'
      );
    }
    this.backend = backend;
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
    validateGenerationInput(input);
    const requestedGenerationToken = randomUUID();
    return this.inTransaction(options, async (transaction, queryOptions) => {
      const expiredStagingCleanup = await this.cleanupExpiredStaging(transaction, queryOptions);
      const insert = await transaction.execute(
        '/* p4:insert-generation */ INSERT INTO p4_archive_generations ' +
          '(archive_id, generation_token, key_id, manifest_sha256, chunk_count, next_sequence, state, staging_expires_at) ' +
          'VALUES (' +
          this.parameters(1, 5).join(', ') +
          ", 0, 'staging', " +
          this.stagingExpiryExpression() +
          ') ON CONFLICT (archive_id) DO NOTHING',
        [
          input.archiveId,
          requestedGenerationToken,
          input.keyId,
          input.manifestSha256,
          input.chunkCount,
        ],
        queryOptions
      );
      if (![0, 1].includes(insert.rowsAffected)) {
        throw new ArchiveTargetError('Archive target returned an invalid insert count');
      }
      const row = await this.selectGeneration(transaction, input.archiveId, queryOptions, true);
      if (
        row.keyId !== input.keyId ||
        row.manifestSha256 !== input.manifestSha256 ||
        row.chunkCount !== input.chunkCount
      ) {
        throw new ArchiveTargetError('Archive ID already exists with different immutable metadata');
      }
      const workerFence =
        row.state === 'committed'
          ? row.workerFence
          : await this.advanceWorkerFence(transaction, row, queryOptions);
      if (row.state === 'committed') {
        if (row.nextSequence !== row.chunkCount || row.manifestBytes === null) {
          throw new ArchiveTargetError('Committed archive generation is incomplete');
        }
        return {
          state: 'already-committed',
          generationToken: row.generationToken,
          workerFence,
          nextSequence: row.nextSequence,
          manifestSha256: row.manifestSha256,
          expiredStagingCleanup,
        };
      }
      if (row.manifestBytes !== null && row.nextSequence !== row.chunkCount) {
        throw new ArchiveTargetError('Staging manifest exists before the final checkpoint');
      }
      return {
        state: insert.rowsAffected === 1 ? 'created' : 'resumed',
        generationToken: row.generationToken,
        workerFence,
        nextSequence: row.nextSequence,
        manifestSha256: row.manifestSha256,
        expiredStagingCleanup,
      };
    });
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
    options: ArchiveBatchWriteOptions
  ): Promise<void> {
    validateGenerationInput({
      archiveId: input.archiveId,
      keyId: input.keyId,
      manifestSha256: input.manifestSha256,
      chunkCount: ARCHIVE_PROTOCOL_LIMITS.maxChunks,
    });
    validateGenerationToken(input.generationToken);
    validateWorkerFence(input.workerFence);
    if (
      !Array.isArray(input.chunks) ||
      input.chunks.length < 1 ||
      input.chunks.length > ARCHIVE_UPLOAD_LIMITS.batchChunks ||
      !isSafeInteger(input.nextSequence)
    ) {
      throw new ArchiveTargetError('Archive chunk batch violates its count or checkpoint bound');
    }
    const startSequence = input.nextSequence - input.chunks.length;
    if (startSequence < 0) throw new ArchiveTargetError('Archive chunk batch has an invalid range');
    const chunks = input.chunks.map((chunk, index) => {
      const sequence = startSequence + index;
      validateChunkWrite(input.archiveId, chunk, sequence);
      return {
        sequence,
        idempotencyKey: chunk.idempotencyKey,
        ciphertextSha256: chunk.ciphertextSha256,
        ciphertext: Buffer.from(chunk.ciphertext),
      };
    });
    const batchBytes = chunks.reduce((sum, chunk) => sum + chunk.ciphertext.byteLength, 0);
    const maximumBatchBytes =
      ARCHIVE_UPLOAD_LIMITS.batchChunks *
      (ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes);
    if (batchBytes > maximumBatchBytes) {
      throw new ArchiveTargetError('Archive chunk batch exceeds its ciphertext byte bound');
    }

    await this.inTransaction(options, async (transaction, queryOptions) => {
      const generation = await this.selectGeneration(
        transaction,
        input.archiveId,
        queryOptions,
        true
      );
      assertGenerationMatches(
        generation,
        input.keyId,
        input.manifestSha256,
        input.generationToken,
        input.workerFence
      );
      assertGenerationWithinRecoveryWindow(generation);
      if (input.nextSequence > generation.chunkCount) {
        throw new ArchiveTargetError('Archive checkpoint exceeds its declared chunk count');
      }
      const existing = await this.selectChunks(
        transaction,
        input.archiveId,
        chunks.map((chunk) => chunk.sequence),
        queryOptions
      );
      if (generation.nextSequence >= input.nextSequence) {
        if (existing.length !== chunks.length) {
          throw new ArchiveTargetError('Committed archive batch is missing persisted chunks');
        }
        for (const chunk of chunks) {
          assertStoredChunkMatches(existing, input.archiveId, chunk);
        }
        return;
      }
      if (generation.state !== 'staging' || generation.nextSequence !== startSequence) {
        throw new ArchiveTargetError('Archive chunk batch is out of order');
      }
      if (existing.length !== 0) {
        throw new ArchiveTargetError('Archive rows exist beyond the durable checkpoint');
      }

      const inserted = await transaction.execute(
        this.insertChunksSql(chunks.length),
        chunks.flatMap((chunk) => [
          input.archiveId,
          chunk.sequence,
          chunk.idempotencyKey,
          chunk.ciphertextSha256,
          chunk.ciphertext,
        ]),
        queryOptions
      );
      if (inserted.rowsAffected !== chunks.length) {
        throw new ArchiveTargetError('Archive target did not insert the complete chunk batch');
      }
      const checkpoint = await transaction.execute(
        '/* p4:update-checkpoint */ UPDATE p4_archive_generations ' +
          'SET next_sequence = ' +
          this.parameter(1) +
          ', updated_at = CURRENT_TIMESTAMP WHERE archive_id = ' +
          this.parameter(2) +
          ' AND key_id = ' +
          this.parameter(3) +
          ' AND manifest_sha256 = ' +
          this.parameter(4) +
          ' AND next_sequence = ' +
          this.parameter(5) +
          " AND state = 'staging' AND generation_token = " +
          this.parameter(6) +
          ' AND worker_fence = ' +
          this.parameter(7) +
          ' AND staging_expires_at > ' +
          this.currentTimestampExpression(),
        [
          input.nextSequence,
          input.archiveId,
          input.keyId,
          input.manifestSha256,
          startSequence,
          input.generationToken,
          input.workerFence,
        ],
        queryOptions
      );
      if (checkpoint.rowsAffected !== 1) {
        throw new ArchiveTargetError(
          'Archive checkpoint changed or staging expired during its atomic batch write'
        );
      }
    });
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
    options: ArchiveBatchWriteOptions
  ): Promise<void> {
    validateGenerationInput(input);
    validateGenerationToken(input.generationToken);
    validateWorkerFence(input.workerFence);
    const manifestBytes = Buffer.from(input.manifestBytes);
    validatePublicArchiveManifest(manifestBytes, input.archiveId, input.keyId, input.chunkCount);
    if (createHash('sha256').update(manifestBytes).digest('hex') !== input.manifestSha256) {
      throw new ArchiveTargetError('Archive staging manifest hash does not match its bytes');
    }
    await this.inTransaction(options, async (transaction, queryOptions) => {
      const generation = await this.selectGeneration(
        transaction,
        input.archiveId,
        queryOptions,
        true
      );
      assertGenerationMatches(
        generation,
        input.keyId,
        input.manifestSha256,
        input.generationToken,
        input.workerFence
      );
      assertGenerationWithinRecoveryWindow(generation);
      if (
        generation.state !== 'staging' ||
        generation.chunkCount !== input.chunkCount ||
        generation.nextSequence !== input.chunkCount
      ) {
        throw new ArchiveTargetError('Archive manifest cannot precede the final chunk checkpoint');
      }
      if (generation.manifestBytes !== null) {
        if (!generation.manifestBytes.equals(manifestBytes)) {
          throw new ArchiveTargetError('Archive ID already has a different staging manifest');
        }
        return;
      }
      const updated = await transaction.execute(
        '/* p4:update-manifest */ UPDATE p4_archive_generations ' +
          'SET manifest_bytes = ' +
          this.parameter(1) +
          ', updated_at = CURRENT_TIMESTAMP WHERE archive_id = ' +
          this.parameter(2) +
          ' AND key_id = ' +
          this.parameter(3) +
          ' AND manifest_sha256 = ' +
          this.parameter(4) +
          ' AND chunk_count = ' +
          this.parameter(5) +
          ' AND next_sequence = ' +
          this.parameter(6) +
          " AND state = 'staging' AND manifest_bytes IS NULL AND generation_token = " +
          this.parameter(7) +
          ' AND worker_fence = ' +
          this.parameter(8) +
          ' AND staging_expires_at > ' +
          this.currentTimestampExpression(),
        [
          manifestBytes,
          input.archiveId,
          input.keyId,
          input.manifestSha256,
          input.chunkCount,
          input.chunkCount,
          input.generationToken,
          input.workerFence,
        ],
        queryOptions
      );
      if (updated.rowsAffected !== 1) {
        throw new ArchiveTargetError(
          'Archive staging manifest was not stored atomically or staging expired'
        );
      }
    });
  }

  async reportArchiveHealth(event: ArchiveHealth, options: ArchiveControlOptions): Promise<void> {
    validateHealthEvent(event, this.backend);
    await this.inTransaction(options, async (transaction, queryOptions) => {
      const generation = await this.selectGeneration(
        transaction,
        event.archiveId,
        queryOptions,
        true
      );
      assertGenerationWithinRecoveryWindow(generation);
      if (
        generation.generationToken !== event.generationToken ||
        generation.workerFence !== event.workerFence
      ) {
        throw new ArchiveTargetError('Archive health update has a stale worker fence');
      }
      if (
        event.totalChunks !== generation.chunkCount ||
        event.nextSequence !== generation.nextSequence ||
        (generation.healthNextSequence !== null &&
          event.nextSequence < generation.healthNextSequence)
      ) {
        throw new ArchiveTargetError('Archive health checkpoint is stale or ahead of durable data');
      }
      const healthEventSha256 = hashArchiveHealthEvent(event);
      if (event.healthRevision === generation.healthRevision) {
        if (generation.healthEventSha256 === healthEventSha256) return;
        throw new ArchiveTargetError('Archive health revision was reused with different contents');
      }
      if (event.healthRevision < generation.healthRevision) {
        throw new ArchiveTargetError('Archive health revision is stale');
      }
      const updated = await transaction.execute(
        '/* p4:update-health */ UPDATE p4_archive_generations SET ' +
          'health_state = ' +
          this.parameter(1) +
          ', health_next_sequence = ' +
          this.parameter(2) +
          ', health_total_chunks = ' +
          this.parameter(3) +
          ', health_backlog_chunks = ' +
          this.parameter(4) +
          ', health_retries = ' +
          this.parameter(5) +
          ', health_failure_code = ' +
          this.parameter(6) +
          ', health_revision = ' +
          this.parameter(7) +
          ', health_event_sha256 = ' +
          this.parameter(8) +
          ', updated_at = CURRENT_TIMESTAMP WHERE archive_id = ' +
          this.parameter(9) +
          ' AND chunk_count = ' +
          this.parameter(10) +
          ' AND generation_token = ' +
          this.parameter(11) +
          ' AND worker_fence = ' +
          this.parameter(12) +
          ' AND health_revision = ' +
          this.parameter(13) +
          ' AND (health_next_sequence IS NULL OR health_next_sequence <= ' +
          this.parameter(14) +
          ') AND next_sequence = ' +
          this.parameter(15) +
          " AND (state = 'committed' OR staging_expires_at > " +
          this.currentTimestampExpression() +
          ')',
        [
          event.state,
          event.nextSequence,
          event.totalChunks,
          event.backlogChunks,
          event.retries,
          event.failureCode ?? null,
          event.healthRevision,
          healthEventSha256,
          event.archiveId,
          event.totalChunks,
          event.generationToken,
          event.workerFence,
          generation.healthRevision,
          event.nextSequence,
          event.nextSequence,
        ],
        queryOptions
      );
      if (updated.rowsAffected !== 1) {
        throw new ArchiveTargetError(
          'Archive health update lost its worker fence, checkpoint, or deadline CAS'
        );
      }
    });
  }

  async readArchiveManifest(
    archiveId: string,
    options: ArchiveControlOptions
  ): Promise<ArchiveReadManifest> {
    validateArchiveId(archiveId);
    return this.inTransaction(options, async (transaction, queryOptions) => {
      const row = await this.selectGeneration(transaction, archiveId, queryOptions);
      if (row.manifestBytes === null || row.nextSequence !== row.chunkCount) {
        throw new ArchiveTargetError('Archive generation is not complete for read-back');
      }
      return {
        archiveId: row.archiveId,
        keyId: row.keyId,
        manifestSha256: row.manifestSha256,
        chunkCount: row.chunkCount,
        nextSequence: row.nextSequence,
        state: row.state,
        stagingExpiresAt: row.stagingExpiresAt,
        manifestBytes: Buffer.from(row.manifestBytes),
      };
    });
  }

  async readChunkBatch(
    input: {
      archiveId: string;
      manifestSha256: string;
      fromSequence: number;
      limit: number;
    },
    options: ArchiveControlOptions
  ): Promise<readonly ArchiveChunkRead[]> {
    validateArchiveId(input.archiveId);
    if (
      !HASH_PATTERN.test(input.manifestSha256) ||
      !isSafeInteger(input.fromSequence) ||
      input.fromSequence < 0 ||
      !isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > ARCHIVE_READBACK_LIMITS.batchChunks
    ) {
      throw new ArchiveTargetError('Archive read-back page violates its count or cursor bound');
    }
    return this.inTransaction(options, async (transaction, queryOptions) => {
      const rows = await transaction.execute(
        '/* p4:read-chunks */ SELECT c.archive_id, c.sequence, c.idempotency_key, ' +
          'c.ciphertext_sha256, c.ciphertext FROM p4_archive_chunks c ' +
          'JOIN p4_archive_generations g ON g.archive_id = c.archive_id ' +
          'WHERE c.archive_id = ' +
          this.parameter(1) +
          ' AND g.manifest_sha256 = ' +
          this.parameter(2) +
          ' AND g.next_sequence = g.chunk_count AND g.manifest_bytes IS NOT NULL ' +
          "AND (g.state = 'committed' OR g.staging_expires_at > " +
          this.currentTimestampExpression() +
          ') ' +
          'AND c.sequence >= ' +
          this.parameter(3) +
          ' ORDER BY c.sequence ASC LIMIT ' +
          this.parameter(4),
        [input.archiveId, input.manifestSha256, input.fromSequence, input.limit],
        queryOptions
      );
      if (rows.rows.length > input.limit) {
        throw new ArchiveTargetError('Archive target returned an oversized read-back page');
      }
      return rows.rows.map((row, index) =>
        parseChunkRow(row, input.archiveId, input.fromSequence + index)
      );
    });
  }

  private async selectGeneration(
    transaction: ArchiveSqlTransaction,
    archiveId: string,
    options: ArchiveSqlQueryOptions,
    forUpdate = false
  ): Promise<GenerationRow> {
    const activeStagingPredicate = forUpdate
      ? " AND (state = 'committed' OR staging_expires_at > " +
        this.currentTimestampExpression() +
        ')'
      : '';
    const sql =
      '/* p4:select-generation */ SELECT archive_id, generation_token, worker_fence, key_id, manifest_sha256, chunk_count, ' +
      'next_sequence, state, staging_expires_at, manifest_bytes, health_revision, health_event_sha256, ' +
      'health_next_sequence FROM p4_archive_generations WHERE archive_id = ' +
      this.parameter(1) +
      activeStagingPredicate +
      (forUpdate && this.backend === 'neon' ? ' FOR UPDATE' : '');
    const result = await transaction.execute(sql, [archiveId], options);
    if (result.rows.length !== 1) {
      throw new ArchiveTargetError('Archive generation does not exist');
    }
    return parseGenerationRow(result.rows[0]);
  }

  private async advanceWorkerFence(
    transaction: ArchiveSqlTransaction,
    generation: GenerationRow,
    options: ArchiveSqlQueryOptions
  ): Promise<number> {
    if (generation.workerFence >= 2_147_483_646) {
      throw new ArchiveTargetError('Archive worker fence reached its bounded maximum');
    }
    const nextFence = generation.workerFence + 1;
    const updated = await transaction.execute(
      '/* p4:advance-worker-fence */ UPDATE p4_archive_generations SET ' +
        'worker_fence = ' +
        this.parameter(1) +
        ', health_state = NULL, health_total_chunks = NULL, ' +
        'health_backlog_chunks = NULL, health_retries = NULL, health_failure_code = NULL, ' +
        'health_revision = 0, health_event_sha256 = NULL, updated_at = CURRENT_TIMESTAMP ' +
        'WHERE archive_id = ' +
        this.parameter(2) +
        ' AND generation_token = ' +
        this.parameter(3) +
        ' AND worker_fence = ' +
        this.parameter(4) +
        " AND (state = 'committed' OR staging_expires_at > " +
        this.currentTimestampExpression() +
        ')',
      [nextFence, generation.archiveId, generation.generationToken, generation.workerFence],
      options
    );
    if (updated.rowsAffected !== 1) {
      throw new ArchiveTargetError('Archive worker fence could not be advanced atomically');
    }
    return nextFence;
  }

  private async selectChunks(
    transaction: ArchiveSqlTransaction,
    archiveId: string,
    sequences: readonly number[],
    options: ArchiveSqlQueryOptions
  ): Promise<readonly ArchiveSqlRow[]> {
    if (sequences.length === 0) return [];
    const placeholders = this.parameters(2, sequences.length);
    const result = await transaction.execute(
      '/* p4:select-write-chunks */ SELECT archive_id, sequence, idempotency_key, ' +
        'ciphertext_sha256, ciphertext FROM p4_archive_chunks WHERE archive_id = ' +
        this.parameter(1) +
        ' AND sequence IN (' +
        placeholders.join(', ') +
        ')',
      [archiveId, ...sequences],
      options
    );
    if (result.rows.length > sequences.length) {
      throw new ArchiveTargetError('Archive target returned too many persisted chunks');
    }
    return result.rows;
  }

  private async cleanupExpiredStaging(
    transaction: ArchiveSqlTransaction,
    options: ArchiveSqlQueryOptions
  ): Promise<ArchiveStagingCleanupEvidence> {
    const expired = await transaction.execute(
      '/* p4:select-expired-staging */ SELECT archive_id, next_sequence ' +
        "FROM p4_archive_generations WHERE state = 'staging' AND staging_expires_at <= " +
        this.currentTimestampExpression() +
        ' ORDER BY staging_expires_at ASC LIMIT 1',
      [],
      options
    );
    if (expired.rows.length === 0) return NO_STAGING_CLEANUP;
    const archiveId = asString(column(expired.rows[0], 'archive_id'), 'expired archive ID');
    const nextSequence = asInteger(column(expired.rows[0], 'next_sequence'), 'expired checkpoint');
    validateArchiveId(archiveId);
    if (nextSequence < 0 || nextSequence > ARCHIVE_PROTOCOL_LIMITS.maxChunks) {
      throw new ArchiveTargetError('Expired archive checkpoint is outside its cleanup bound');
    }

    const chunks = await transaction.execute(
      '/* p4:cleanup-expired-chunks */ DELETE FROM p4_archive_chunks WHERE archive_id = ' +
        this.parameter(1),
      [archiveId],
      options
    );
    if (chunks.rowsAffected !== nextSequence) {
      throw new ArchiveTargetError(
        'Expired staging cleanup chunk count did not match its checkpoint'
      );
    }
    const generation = await transaction.execute(
      '/* p4:cleanup-expired-generation */ DELETE FROM p4_archive_generations ' +
        'WHERE archive_id = ' +
        this.parameter(1) +
        " AND state = 'staging' AND staging_expires_at <= " +
        this.currentTimestampExpression(),
      [archiveId],
      options
    );
    if (generation.rowsAffected !== 1) {
      throw new ArchiveTargetError('Expired staging generation was not deleted atomically');
    }
    return Object.freeze({
      generationRowsDeleted: generation.rowsAffected,
      chunkRowsDeleted: chunks.rowsAffected,
    });
  }

  private currentTimestampExpression(): string {
    return this.driver.dialect === 'sqlite'
      ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
      : 'clock_timestamp()';
  }

  private stagingExpiryExpression(): string {
    return this.driver.dialect === 'sqlite'
      ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+24 hours')"
      : "(clock_timestamp() + INTERVAL '24 hours')";
  }

  private insertChunksSql(count: number): string {
    const rows = Array.from({ length: count }, (_unused, rowIndex) => {
      const start = rowIndex * 5 + 1;
      return '(' + this.parameters(start, 5).join(', ') + ')';
    });
    return (
      '/* p4:insert-chunks */ INSERT INTO p4_archive_chunks ' +
      '(archive_id, sequence, idempotency_key, ciphertext_sha256, ciphertext) VALUES ' +
      rows.join(', ')
    );
  }

  private async inTransaction<T>(
    options: ArchiveControlOptions,
    run: (transaction: ArchiveSqlTransaction, queryOptions: ArchiveSqlQueryOptions) => Promise<T>
  ): Promise<T> {
    if (
      !options ||
      options.transactionTimeoutMs !== ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs ||
      !options.signal ||
      typeof options.signal.aborted !== 'boolean'
    ) {
      throw new ArchiveTargetError('Archive transaction timeout is outside its approved bound');
    }
    if (options.signal.aborted) {
      throw new ArchiveTargetError('Archive operation was cancelled before it started');
    }
    if (this.active) {
      throw new ArchiveTargetError('Archive adapter allows one database operation at a time');
    }
    // Keep this lease until driver.transaction settles. A caller-side timeout
    // race or AbortSignal alone does not cancel an in-flight database query.
    this.active = true;
    const timeout = AbortSignal.timeout(ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs);
    const signal = AbortSignal.any([options.signal, timeout]);
    const queryOptions: ArchiveSqlQueryOptions = Object.freeze({
      transactionTimeoutMs: ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs,
      signal,
    });
    try {
      const result = await this.driver.transaction(queryOptions, async (transaction) => {
        if (signal.aborted) throw new TransientArchiveTargetError();
        const guarded: ArchiveSqlTransaction = {
          execute: async (statement, parameters, operationOptions) => {
            if (
              operationOptions.signal !== signal ||
              operationOptions.transactionTimeoutMs !==
                ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs ||
              signal.aborted
            ) {
              throw new TransientArchiveTargetError();
            }
            const sqlResult = await transaction.execute(statement, parameters, operationOptions);
            if (
              !sqlResult ||
              !Array.isArray(sqlResult.rows) ||
              sqlResult.rows.length > ARCHIVE_UPLOAD_LIMITS.batchChunks ||
              !isSafeInteger(sqlResult.rowsAffected) ||
              sqlResult.rowsAffected < 0 ||
              sqlResult.rows.some((row) => !isRecord(row))
            ) {
              throw new ArchiveTargetError('Archive SQL driver returned an invalid result shape');
            }
            return sqlResult;
          },
        };
        const value = await run(guarded, queryOptions);
        if (signal.aborted) throw new TransientArchiveTargetError();
        return value;
      });
      if (signal.aborted) throw new TransientArchiveTargetError();
      return result;
    } catch (error) {
      if (error instanceof ArchiveTargetError || error instanceof TransientArchiveTargetError) {
        throw error;
      }
      if (signal.aborted) throw new TransientArchiveTargetError();
      throw new ArchiveTargetError('Archive SQL transaction failed');
    } finally {
      this.active = false;
    }
  }

  private parameter(index: number): string {
    return this.driver.dialect === 'sqlite' ? '?' : '$' + index;
  }

  private parameters(first: number, count: number): string[] {
    return Array.from({ length: count }, (_unused, index) => this.parameter(first + index));
  }
}

/** SQLite/libSQL persistence adapter for encrypted Supabase and Neon bundles. */
class _TursoEncryptedArchivePersistenceAdapter extends SqlEncryptedArchiveTarget {
  constructor(driver: ArchiveSqlDriver) {
    super('turso', 'sqlite', driver);
  }
}

/** PostgreSQL persistence adapter for encrypted Turso bundles. */
class _NeonEncryptedArchivePersistenceAdapter extends SqlEncryptedArchiveTarget {
  constructor(driver: ArchiveSqlDriver) {
    super('neon', 'postgres', driver);
  }
}

// Keep both provider implementations in the strict typecheck without exposing
// or constructing a live write adapter.
void [_TursoEncryptedArchivePersistenceAdapter, _NeonEncryptedArchivePersistenceAdapter];

/**
 * Reads a completed persisted generation in bounded pages and verifies it
 * through the existing authenticated decryptor. The returned file is private
 * local staging output; callers must import only that verified handle and
 * discard it after the separate restore gate.
 */
export async function readBackAndVerifyEncryptedArchive(
  target: ReadableEncryptedArchiveTarget,
  archiveId: string,
  key: Uint8Array,
  options: ArchiveReadbackOptions = {}
): Promise<VerifiedArchive> {
  if (!target || !['turso', 'neon'].includes(target.backend)) {
    throw new ArchiveTargetError('Archive read-back backend is not allowlisted');
  }
  if (options.signal && typeof options.signal.aborted !== 'boolean') {
    throw new ArchiveTargetError('Archive read-back signal is invalid');
  }
  const operationTimeoutMs = options.maxOperationMs ?? ARCHIVE_READBACK_LIMITS.transactionTimeoutMs;
  if (
    !isSafeInteger(operationTimeoutMs) ||
    operationTimeoutMs < 1 ||
    operationTimeoutMs > ARCHIVE_READBACK_LIMITS.transactionTimeoutMs
  ) {
    throw new ArchiveTargetError('Archive read-back operation timeout exceeds its approved bound');
  }
  validateArchiveId(archiveId);
  const startedAt = performance.now();
  const parentSignal = options.signal ?? new AbortController().signal;
  const runSignal = AbortSignal.any([
    parentSignal,
    AbortSignal.timeout(ARCHIVE_READBACK_LIMITS.maxRunMs),
  ]);
  const bundleRoot = await ensurePrivateDirectory(options.bundleRoot ?? tmpdir());
  const verifiedStageRoot = options.verifiedStageRoot
    ? await ensurePrivateDirectory(options.verifiedStageRoot)
    : tmpdir();
  const bundleDirectory = await mkdtemp(join(bundleRoot, 'insight-p4-readback-'));
  let verified: VerifiedArchive | undefined;
  let operationError: Error | undefined;

  try {
    await chmod(bundleDirectory, 0o700);
    const metadata = await retryRead(
      (readSignal) =>
        target.readArchiveManifest(archiveId, {
          transactionTimeoutMs: ARCHIVE_READBACK_LIMITS.transactionTimeoutMs,
          signal: readSignal,
        }),
      runSignal,
      startedAt,
      operationTimeoutMs
    );
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      !Buffer.isBuffer(metadata.manifestBytes) ||
      !isSafeInteger(metadata.nextSequence) ||
      (metadata.state !== 'staging' && metadata.state !== 'committed') ||
      (metadata.stagingExpiresAt !== null &&
        typeof metadata.stagingExpiresAt !== 'string' &&
        !(metadata.stagingExpiresAt instanceof Date))
    ) {
      throw new ArchiveTargetError('Archive read-back metadata has an invalid runtime shape');
    }
    validateGenerationInput({
      archiveId: metadata.archiveId,
      keyId: metadata.keyId,
      manifestSha256: metadata.manifestSha256,
      chunkCount: metadata.chunkCount,
    });
    if (
      (metadata.state === 'staging' &&
        (!isValidTimestamp(metadata.stagingExpiresAt) ||
          timestampMilliseconds(metadata.stagingExpiresAt) <= Date.now())) ||
      (metadata.state === 'committed' && metadata.stagingExpiresAt !== null)
    ) {
      throw new ArchiveTargetError('Archive generation is outside its staging recovery window');
    }
    if (
      metadata.archiveId !== archiveId ||
      metadata.nextSequence !== metadata.chunkCount ||
      metadata.nextSequence < 0 ||
      metadata.nextSequence > ARCHIVE_PROTOCOL_LIMITS.maxChunks
    ) {
      throw new ArchiveTargetError('Archive read-back metadata is incomplete or inconsistent');
    }
    const manifestBytes = Buffer.from(metadata.manifestBytes);
    validatePublicArchiveManifest(
      manifestBytes,
      metadata.archiveId,
      metadata.keyId,
      metadata.chunkCount
    );
    if (createHash('sha256').update(manifestBytes).digest('hex') !== metadata.manifestSha256) {
      throw new ArchiveTargetError('Archive read-back manifest hash mismatch');
    }
    await writeFile(join(bundleDirectory, 'manifest.json'), manifestBytes, {
      flag: 'wx',
      mode: 0o600,
    });

    let fromSequence = 0;
    while (fromSequence < metadata.chunkCount) {
      assertReadbackWithinLimit(startedAt, runSignal);
      const expectedCount = Math.min(
        ARCHIVE_READBACK_LIMITS.batchChunks,
        metadata.chunkCount - fromSequence
      );
      const chunks = await retryRead(
        (readSignal) =>
          target.readChunkBatch(
            {
              archiveId,
              manifestSha256: metadata.manifestSha256,
              fromSequence,
              limit: expectedCount,
            },
            {
              transactionTimeoutMs: ARCHIVE_READBACK_LIMITS.transactionTimeoutMs,
              signal: readSignal,
            }
          ),
        runSignal,
        startedAt,
        operationTimeoutMs
      );
      if (!Array.isArray(chunks) || chunks.length !== expectedCount) {
        throw new ArchiveTargetError('Archive read-back page is missing or has extra chunks');
      }
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = validateReadChunk(chunks[index], archiveId, fromSequence + index);
        await writeFile(join(bundleDirectory, chunkFileName(chunk.sequence)), chunk.ciphertext, {
          flag: 'wx',
          mode: 0o600,
        });
      }
      fromSequence += chunks.length;
    }

    const trailing = await retryRead(
      (readSignal) =>
        target.readChunkBatch(
          {
            archiveId,
            manifestSha256: metadata.manifestSha256,
            fromSequence: metadata.chunkCount,
            limit: 1,
          },
          {
            transactionTimeoutMs: ARCHIVE_READBACK_LIMITS.transactionTimeoutMs,
            signal: readSignal,
          }
        ),
      runSignal,
      startedAt,
      operationTimeoutMs
    );
    if (trailing.length !== 0) {
      throw new ArchiveTargetError('Archive target contains chunks beyond its manifest count');
    }

    const prepared = await openPreparedEncryptedArchive(bundleDirectory, key);
    if (
      prepared.archiveId !== archiveId ||
      prepared.keyId !== metadata.keyId ||
      prepared.manifestSha256 !== metadata.manifestSha256 ||
      prepared.chunkCount !== metadata.chunkCount
    ) {
      throw new ArchiveTargetError('Archive read-back bundle does not match its generation row');
    }
    verified = await decryptArchiveToVerifiedStage(bundleDirectory, key, verifiedStageRoot, {
      signal: runSignal,
    });
    assertReadbackWithinLimit(startedAt, runSignal);
  } catch (error) {
    operationError = normalizeReadbackError(error, runSignal, startedAt);
  }

  const cleanupFailures = [...(await collectArchiveCleanupFailures([bundleDirectory]))];
  if ((operationError || cleanupFailures.length > 0) && verified) {
    cleanupFailures.push(...(await collectArchiveCleanupFailures([join(verified.path, '..')])));
  }
  throwForArchiveCleanupFailures('Archive read-back', operationError, cleanupFailures);
  if (operationError) throw operationError;
  if (!verified) throw new ArchiveTargetError('Archive read-back did not produce a verified file');
  return verified;
}

function normalizeReadbackError(error: unknown, signal: AbortSignal, startedAt: number): Error {
  if (error instanceof ArchiveCleanupError) return error;
  if (signal.aborted || performance.now() - startedAt >= ARCHIVE_READBACK_LIMITS.maxRunMs) {
    return new ArchiveTargetError('Archive read-back was cancelled or timed out', { cause: error });
  }
  if (error instanceof ArchiveTargetError || error instanceof ArchiveProtocolError) return error;
  if (error instanceof TransientArchiveTargetError) {
    return new ArchiveTargetError('Archive read-back retry budget was exhausted', { cause: error });
  }
  return new ArchiveTargetError('Archive read-back verification failed', { cause: error });
}

async function retryRead<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  startedAt: number,
  operationTimeoutMs: number
): Promise<T> {
  for (let attempt = 0; attempt < ARCHIVE_READBACK_LIMITS.maxAttempts; attempt += 1) {
    assertReadbackWithinLimit(startedAt, signal);
    const remainingMs = ARCHIVE_READBACK_LIMITS.maxRunMs - (performance.now() - startedAt);
    const attemptTimeoutMs = Math.min(operationTimeoutMs, remainingMs);
    if (attemptTimeoutMs <= 0) {
      throw new ArchiveTargetError('Archive read-back exceeded its bounded run time');
    }
    try {
      return await withAbortDeadline(operation, signal, attemptTimeoutMs);
    } catch (error) {
      if (signal.aborted) {
        throw new ArchiveTargetError('Archive read-back was cancelled or timed out', {
          cause: error,
        });
      }
      if (!(error instanceof TransientArchiveTargetError)) throw error;
      if (attempt + 1 >= ARCHIVE_READBACK_LIMITS.maxAttempts) throw error;
      const delayMs = ARCHIVE_READBACK_LIMITS.retryDelaysMs[attempt];
      const delayBudgetMs = ARCHIVE_READBACK_LIMITS.maxRunMs - (performance.now() - startedAt);
      if (!delayMs || delayBudgetMs <= 0) {
        throw new ArchiveTargetError('Archive read-back exceeded its bounded run time');
      }
      await sleepOrAbort(Math.min(delayMs, delayBudgetMs), signal);
    }
  }
  throw new ArchiveTargetError('Archive read-back retry budget was exhausted');
}

async function withAbortDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal,
  timeoutMs: number
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(1, Math.ceil(timeoutMs)));
  const signal = AbortSignal.any([parentSignal, deadline.signal]);
  if (signal.aborted) {
    clearTimeout(timer);
    throw new TransientArchiveTargetError();
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new TransientArchiveTargetError());
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([operation(signal), aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function sleepOrAbort(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new ArchiveTargetError('Archive read-back was cancelled or timed out');
  await new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new ArchiveTargetError('Archive read-back was cancelled or timed out'));
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function assertReadbackWithinLimit(startedAt: number, signal: AbortSignal): void {
  if (signal.aborted) throw new ArchiveTargetError('Archive read-back was cancelled or timed out');
  if (performance.now() - startedAt >= ARCHIVE_READBACK_LIMITS.maxRunMs) {
    throw new ArchiveTargetError('Archive read-back exceeded its bounded run time');
  }
}

async function ensurePrivateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new ArchiveTargetError('Archive staging root must be a real directory');
  }
  return path;
}

function validateGenerationInput(input: {
  archiveId: string;
  keyId: string;
  manifestSha256: string;
  chunkCount: number;
}): void {
  validateArchiveId(input.archiveId);
  if (
    typeof input.keyId !== 'string' ||
    !KEY_ID_PATTERN.test(input.keyId) ||
    !HASH_PATTERN.test(input.manifestSha256) ||
    !isSafeInteger(input.chunkCount) ||
    input.chunkCount < 1 ||
    input.chunkCount > ARCHIVE_PROTOCOL_LIMITS.maxChunks
  ) {
    throw new ArchiveTargetError('Archive generation metadata violates its protocol bounds');
  }
}

function validateArchiveId(archiveId: string): void {
  if (typeof archiveId !== 'string' || !ARCHIVE_ID_PATTERN.test(archiveId)) {
    throw new ArchiveTargetError('Archive ID is not a valid immutable generation identifier');
  }
}

function validateGenerationToken(generationToken: unknown): asserts generationToken is string {
  if (typeof generationToken !== 'string' || !GENERATION_TOKEN_PATTERN.test(generationToken)) {
    throw new ArchiveTargetError('Archive generation token is malformed');
  }
}

function validateWorkerFence(workerFence: unknown): asserts workerFence is number {
  if (!isSafeInteger(workerFence) || workerFence < 1 || workerFence > 2_147_483_646) {
    throw new ArchiveTargetError('Archive worker fence is outside its valid range');
  }
}

function validateChunkWrite(
  archiveId: string,
  chunk: ArchiveChunkWrite,
  expectedSequence: number
): void {
  if (
    !chunk ||
    !isSafeInteger(chunk.sequence) ||
    chunk.sequence !== expectedSequence ||
    chunk.idempotencyKey !== archiveId + ':' + expectedSequence ||
    !HASH_PATTERN.test(chunk.ciphertextSha256) ||
    !Buffer.isBuffer(chunk.ciphertext) ||
    chunk.ciphertext.byteLength <= ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
    chunk.ciphertext.byteLength >
      ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
    createHash('sha256').update(chunk.ciphertext).digest('hex') !== chunk.ciphertextSha256
  ) {
    throw new ArchiveTargetError('Archive chunk violates its sequence, hash, or byte bound');
  }
}

function validateHealthEvent(event: ArchiveHealth, backend: 'turso' | 'neon'): void {
  if (
    !event ||
    event.backend !== backend ||
    !['uploading', 'staging', 'failed'].includes(event.state) ||
    typeof event.archiveId !== 'string' ||
    !ARCHIVE_ID_PATTERN.test(event.archiveId) ||
    typeof event.generationToken !== 'string' ||
    !GENERATION_TOKEN_PATTERN.test(event.generationToken) ||
    !isSafeInteger(event.workerFence) ||
    event.workerFence < 1 ||
    event.workerFence > 2_147_483_646 ||
    !isSafeInteger(event.healthRevision) ||
    event.healthRevision < 1 ||
    event.healthRevision > 2_147_483_646 ||
    !isSafeInteger(event.totalChunks) ||
    event.totalChunks < 1 ||
    event.totalChunks > ARCHIVE_PROTOCOL_LIMITS.maxChunks ||
    !isSafeInteger(event.nextSequence) ||
    event.nextSequence < 0 ||
    event.nextSequence > event.totalChunks ||
    !isSafeInteger(event.backlogChunks) ||
    event.backlogChunks !== Math.max(event.totalChunks - event.nextSequence, 0) ||
    !isSafeInteger(event.retries) ||
    event.retries < 0 ||
    event.retries > 1_024 ||
    (event.failureCode !== undefined &&
      !['timeout', 'retry_exhausted', 'target_error', 'manifest_error'].includes(event.failureCode))
  ) {
    throw new ArchiveTargetError('Archive health event violates its privacy or numeric bounds');
  }
}

function assertGenerationMatches(
  generation: GenerationRow,
  keyId: string,
  manifestSha256: string,
  generationToken: string,
  workerFence: number
): void {
  if (
    generation.keyId !== keyId ||
    generation.manifestSha256 !== manifestSha256 ||
    generation.generationToken !== generationToken ||
    generation.workerFence !== workerFence
  ) {
    throw new ArchiveTargetError(
      'Archive generation token, worker fence, or metadata does not match'
    );
  }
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

function assertGenerationWithinRecoveryWindow(generation: GenerationRow): void {
  if (
    generation.state === 'staging' &&
    (!isValidTimestamp(generation.stagingExpiresAt) ||
      timestampMilliseconds(generation.stagingExpiresAt) <= Date.now())
  ) {
    throw new ArchiveTargetError('Staging generation is outside its 24-hour recovery window');
  }
}

function isValidTimestamp(value: unknown): value is string | Date {
  return (
    (typeof value === 'string' || value instanceof Date) &&
    Number.isFinite(timestampMilliseconds(value))
  );
}

function timestampMilliseconds(value: string | Date): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function parseGenerationRow(row: ArchiveSqlRow): GenerationRow {
  const archiveId = asString(column(row, 'archive_id'), 'archive ID');
  const generationToken = asString(column(row, 'generation_token'), 'generation token');
  validateGenerationToken(generationToken);
  const workerFence = asInteger(column(row, 'worker_fence'), 'archive worker fence');
  const keyId = asString(column(row, 'key_id'), 'key ID');
  const manifestSha256 = asString(column(row, 'manifest_sha256'), 'manifest hash');
  const chunkCount = asInteger(column(row, 'chunk_count'), 'chunk count');
  const nextSequence = asInteger(column(row, 'next_sequence'), 'archive checkpoint');
  const state = asString(column(row, 'state'), 'archive state');
  const expirationValue = column(row, 'staging_expires_at');
  const stagingExpiresAt = expirationValue === null ? null : asTimestamp(expirationValue);
  const manifestValue = column(row, 'manifest_bytes');
  const healthRevision = asInteger(column(row, 'health_revision'), 'health revision');
  const healthEventShaValue = column(row, 'health_event_sha256');
  const healthEventSha256 =
    healthEventShaValue === null ? null : asString(healthEventShaValue, 'health event hash');
  const healthSequenceValue = column(row, 'health_next_sequence');
  const healthNextSequence =
    healthSequenceValue === null ? null : asInteger(healthSequenceValue, 'health checkpoint');
  validateGenerationInput({ archiveId, keyId, manifestSha256, chunkCount });
  if (
    workerFence < 0 ||
    workerFence > 2_147_483_646 ||
    healthRevision < 0 ||
    healthRevision > 2_147_483_646 ||
    (healthRevision === 0) !== (healthEventSha256 === null) ||
    (healthEventSha256 !== null && !HASH_PATTERN.test(healthEventSha256)) ||
    (healthNextSequence !== null &&
      (healthNextSequence < 0 || healthNextSequence > nextSequence)) ||
    nextSequence < 0 ||
    nextSequence > chunkCount ||
    (state !== 'staging' && state !== 'committed') ||
    (state === 'staging' && stagingExpiresAt === null) ||
    (state === 'committed' && stagingExpiresAt !== null)
  ) {
    throw new ArchiveTargetError('Persisted archive generation metadata is invalid');
  }
  const manifestBytes = manifestValue === null ? null : asBuffer(manifestValue, 'manifest bytes');
  if (manifestBytes !== null) {
    validatePublicArchiveManifest(manifestBytes, archiveId, keyId, chunkCount);
    if (createHash('sha256').update(manifestBytes).digest('hex') !== manifestSha256) {
      throw new ArchiveTargetError('Persisted archive manifest hash mismatch');
    }
  }
  if (state === 'committed' && (nextSequence !== chunkCount || manifestBytes === null)) {
    throw new ArchiveTargetError('Persisted committed archive generation is incomplete');
  }
  return {
    archiveId,
    generationToken,
    workerFence,
    keyId,
    manifestSha256,
    chunkCount,
    nextSequence,
    state,
    stagingExpiresAt,
    manifestBytes,
    healthRevision,
    healthEventSha256,
    healthNextSequence,
  };
}

function assertStoredChunkMatches(
  rows: readonly ArchiveSqlRow[],
  archiveId: string,
  expected: ArchiveChunkRead
): void {
  const row = rows.find(
    (candidate) => asInteger(column(candidate, 'sequence'), 'sequence') === expected.sequence
  );
  if (!row) throw new ArchiveTargetError('Idempotent archive batch is missing a persisted chunk');
  const actual = parseChunkRow(row, archiveId, expected.sequence);
  if (
    actual.idempotencyKey !== expected.idempotencyKey ||
    actual.ciphertextSha256 !== expected.ciphertextSha256 ||
    !actual.ciphertext.equals(expected.ciphertext)
  ) {
    throw new ArchiveTargetError('Archive chunk idempotency key conflicts with persisted bytes');
  }
}

function parseChunkRow(
  row: ArchiveSqlRow,
  archiveId: string,
  expectedSequence: number
): ArchiveChunkRead {
  if (asString(column(row, 'archive_id'), 'archive ID') !== archiveId) {
    throw new ArchiveTargetError('Archive target returned a chunk for another generation');
  }
  const sequence = asInteger(column(row, 'sequence'), 'chunk sequence');
  const idempotencyKey = asString(column(row, 'idempotency_key'), 'chunk idempotency key');
  const ciphertextSha256 = asString(column(row, 'ciphertext_sha256'), 'ciphertext hash');
  const ciphertext = asBuffer(column(row, 'ciphertext'), 'ciphertext');
  if (
    sequence !== expectedSequence ||
    idempotencyKey !== archiveId + ':' + sequence ||
    !HASH_PATTERN.test(ciphertextSha256) ||
    ciphertext.byteLength <= ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
    ciphertext.byteLength > ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
    createHash('sha256').update(ciphertext).digest('hex') !== ciphertextSha256
  ) {
    throw new ArchiveTargetError('Persisted archive chunk hash, sequence, or size is invalid');
  }
  return { sequence, idempotencyKey, ciphertextSha256, ciphertext };
}

function validateReadChunk(
  chunk: ArchiveChunkRead,
  archiveId: string,
  expectedSequence: number
): ArchiveChunkRead {
  if (!chunk || !Buffer.isBuffer(chunk.ciphertext)) {
    throw new ArchiveTargetError('Archive target returned an invalid ciphertext record');
  }
  validateChunkWrite(archiveId, chunk, expectedSequence);
  return {
    sequence: chunk.sequence,
    idempotencyKey: chunk.idempotencyKey,
    ciphertextSha256: chunk.ciphertextSha256,
    ciphertext: Buffer.from(chunk.ciphertext),
  };
}

function validatePublicArchiveManifest(
  bytes: Buffer,
  archiveId: string,
  keyId: string,
  chunkCount: number
): void {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.byteLength < 1 ||
    bytes.byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes
  ) {
    throw new ArchiveTargetError('Archive public manifest exceeds its byte bound');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ArchiveTargetError('Archive public manifest is not valid UTF-8 JSON');
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, MANIFEST_KEYS) ||
    raw.format !== 'insight-encrypted-archive' ||
    raw.version !== 1 ||
    raw.archiveId !== archiveId ||
    raw.keyId !== keyId ||
    raw.chunkBytes !== ARCHIVE_PROTOCOL_LIMITS.chunkBytes ||
    !Array.isArray(raw.blocks) ||
    raw.blocks.length !== chunkCount ||
    !isRecord(raw.sealedManifest) ||
    !hasExactKeys(raw.sealedManifest, SEALED_MANIFEST_KEYS)
  ) {
    throw new ArchiveTargetError('Archive public manifest metadata is inconsistent');
  }
  const sealed = raw.sealedManifest;
  if (
    typeof sealed.nonce !== 'string' ||
    !isCanonicalBase64(sealed.nonce, ARCHIVE_PROTOCOL_LIMITS.nonceBytes) ||
    typeof sealed.tag !== 'string' ||
    !isCanonicalBase64(sealed.tag, ARCHIVE_PROTOCOL_LIMITS.tagBytes) ||
    typeof sealed.ciphertext !== 'string' ||
    sealed.ciphertext.length === 0 ||
    !isCanonicalBase64(sealed.ciphertext) ||
    Buffer.from(sealed.ciphertext, 'base64').byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes
  ) {
    throw new ArchiveTargetError('Archive sealed manifest fields are invalid');
  }
  let totalCompressedBytes = 0;
  for (let index = 0; index < raw.blocks.length; index += 1) {
    const block: unknown = raw.blocks[index];
    if (
      !isRecord(block) ||
      !hasExactKeys(block, BLOCK_KEYS) ||
      block.sequence !== index ||
      !isSafeInteger(block.compressedBytes) ||
      block.compressedBytes < 1 ||
      block.compressedBytes > ARCHIVE_PROTOCOL_LIMITS.chunkBytes ||
      block.ciphertextBytes !== block.compressedBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
      !HASH_PATTERN.test(String(block.sha256)) ||
      typeof block.nonce !== 'string' ||
      !isCanonicalBase64(block.nonce, ARCHIVE_PROTOCOL_LIMITS.nonceBytes)
    ) {
      throw new ArchiveTargetError('Archive public manifest contains an invalid block descriptor');
    }
    totalCompressedBytes += block.compressedBytes;
    if (totalCompressedBytes > ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes) {
      throw new ArchiveTargetError('Archive public manifest exceeds the compressed byte limit');
    }
  }
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCanonicalBase64(value: string, expectedBytes?: number): boolean {
  const decoded = Buffer.from(value, 'base64');
  return (
    decoded.toString('base64') === value &&
    (expectedBytes === undefined || decoded.byteLength === expectedBytes)
  );
}

function column(row: ArchiveSqlRow, key: string): unknown {
  if (!Object.hasOwn(row, key)) throw new ArchiveTargetError('Archive SQL row is missing a column');
  return row[key];
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ArchiveTargetError('Persisted ' + label + ' is invalid');
  return value;
}

function asInteger(value: unknown, label: string): number {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ArchiveTargetError('Persisted ' + label + ' is outside its safe integer bound');
    }
    return Number(value);
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    value = Number(value);
  }
  if (!isSafeInteger(value)) throw new ArchiveTargetError('Persisted ' + label + ' is invalid');
  return value;
}

function asTimestamp(value: unknown): string | Date {
  if (
    (typeof value === 'string' && Number.isFinite(Date.parse(value))) ||
    (value instanceof Date && Number.isFinite(value.getTime()))
  ) {
    return value;
  }
  throw new ArchiveTargetError('Archive target returned an invalid staging expiration timestamp');
}

function asBuffer(value: unknown, label: string): Buffer {
  if (!(value instanceof Uint8Array)) {
    throw new ArchiveTargetError('Persisted ' + label + ' is not binary data');
  }
  return Buffer.from(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function chunkFileName(sequence: number): string {
  return 'chunk-' + String(sequence).padStart(6, '0') + '.bin';
}
