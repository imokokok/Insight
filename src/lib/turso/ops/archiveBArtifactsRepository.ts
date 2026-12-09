import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { isArchiveBStagingSchemaCurrent } from './schema';

import type { Client } from '@libsql/client/web';

export const ARCHIVE_B_CHUNK_BYTES = 256 * 1024;
export const ARCHIVE_B_CHUNKS_PER_TRANSACTION = 4;
export const ARCHIVE_B_MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
export const ARCHIVE_B_MAX_CHUNKS = 256;

const ARCHIVE_B_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const ARCHIVE_B_MAX_ROWS = 250_000;
const ARCHIVE_B_MAX_SOURCE_PART_BYTES = 64 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,96}$/;

export class ArchiveBArtifactStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveBArtifactStoreError';
  }
}

export type ArchiveBArtifactDescriptor = {
  artifactSha256: string;
  sourceRunId: string;
  artifactName: string;
  compressedBytes: number;
  uncompressedBytes: number;
  archiveRowCount: number;
  encryptionKeyId: string;
};

export type ArchiveBTargetAuthorization = {
  target: string;
  manuallyEnabled: boolean;
};

export type ArchiveBStoreResult = {
  artifactSha256: string;
  status: 'complete';
  compressedBytes: number;
  chunkCount: number;
  manifestInserted: number;
  insertedChunks: number;
  existingChunksVerified: number;
  completionUpdated: number;
  concurrency: 1;
  chunksPerTransaction: number;
};

export type ArchiveBRestoreResult = {
  artifactSha256: string;
  restoredBytes: number;
  chunkCount: number;
};

type ArchiveBChunk = {
  chunkIndex: number;
  plaintextBytes: number;
  plaintextSha256: string;
  nonce: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
};

type ArchiveBManifestRow = ArchiveBArtifactDescriptor & {
  chunkSize: number;
  chunkCount: number;
  status: 'staging' | 'complete';
  createdAt: string;
  completedAt: string | null;
};

type WriteCounts = { inserted: number; verifiedExisting: number };

const INSERT_MANIFEST_SQL = `
  INSERT INTO archive_b_artifacts (
    artifact_sha256, source_run_id, artifact_name, compressed_bytes,
    uncompressed_bytes, archive_row_count, chunk_size, chunk_count,
    encryption_key_id, status, created_at, completed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?, NULL)
  ON CONFLICT (artifact_sha256) DO NOTHING
`;

const READ_MANIFEST_SQL = `
  SELECT artifact_sha256, source_run_id, artifact_name, compressed_bytes,
         uncompressed_bytes, archive_row_count, chunk_size, chunk_count,
         encryption_key_id, status, created_at, completed_at
  FROM archive_b_artifacts WHERE artifact_sha256 = ?
`;

const INSERT_CHUNK_SQL = `
  INSERT INTO archive_b_chunks (
    artifact_sha256, chunk_index, plaintext_bytes, plaintext_sha256,
    nonce, auth_tag, ciphertext
  ) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (artifact_sha256, chunk_index) DO NOTHING
`;

const READ_CHUNK_SQL = `
  SELECT chunk_index, plaintext_bytes, plaintext_sha256, nonce, auth_tag, ciphertext
  FROM archive_b_chunks WHERE artifact_sha256 = ? AND chunk_index = ?
`;

const CHUNK_AGGREGATE_SQL = `
  SELECT COUNT(*) AS chunk_count, MIN(chunk_index) AS min_index,
         MAX(chunk_index) AS max_index, SUM(plaintext_bytes) AS total_bytes
  FROM archive_b_chunks WHERE artifact_sha256 = ?
`;

/** AAD binds each encrypted chunk to its archive and exact position. */
export function archiveBChunkAad(
  artifactSha256: string,
  chunkIndex: number,
  chunkCount: number
): Buffer {
  if (!SHA256_PATTERN.test(artifactSha256)) {
    throw new ArchiveBArtifactStoreError('Archive SHA-256 is malformed');
  }
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
    throw new ArchiveBArtifactStoreError('Chunk index is invalid');
  }
  if (!Number.isSafeInteger(chunkCount) || chunkCount < 1 || chunkIndex >= chunkCount) {
    throw new ArchiveBArtifactStoreError('Chunk count is invalid');
  }
  return Buffer.from(
    `insight-archive-b:v1\n${artifactSha256}\n${chunkIndex}\n${chunkCount}`,
    'utf8'
  );
}

/**
 * Persist an already validated local package using an injected Turso client.
 * The function never creates a client. It checks Staging/manual authorization,
 * snapshots and verifies the complete source before any database call, and
 * never applies schema upgrades automatically.
 */
export async function storeArchiveBArtifact(
  client: Client,
  descriptor: ArchiveBArtifactDescriptor,
  source: AsyncIterable<Uint8Array>,
  encryptionKey: Uint8Array,
  authorization: ArchiveBTargetAuthorization,
  now: () => string = () => new Date().toISOString()
): Promise<ArchiveBStoreResult> {
  assertStagingArchiveBAuthorization(authorization);
  const chunkCount = validateDescriptor(descriptor);
  assertEncryptionKey(encryptionKey);
  // Verify a private, bounded snapshot before the first database call. This
  // prevents a late whole-source hash failure from leaving poisoned chunks.
  const verifiedSource = await collectVerifiedSource(source, descriptor);
  const key = Buffer.from(encryptionKey);
  try {
    return await persistVerifiedArchiveBArtifact(
      client,
      descriptor,
      chunkCount,
      verifiedSource,
      key,
      now
    );
  } finally {
    verifiedSource.fill(0);
    key.fill(0);
  }
}

async function persistVerifiedArchiveBArtifact(
  client: Client,
  descriptor: ArchiveBArtifactDescriptor,
  chunkCount: number,
  verifiedSource: Buffer,
  key: Buffer,
  now: () => string
): Promise<ArchiveBStoreResult> {
  if (!(await isArchiveBStagingSchemaCurrent(client))) {
    throw new ArchiveBArtifactStoreError(
      'Turso Archive B schema v11 is not installed; use the separately reviewed Staging migration first'
    );
  }

  const manifestInserted = await insertOrVerifyManifest(client, descriptor, chunkCount, now());
  let insertedChunks = 0;
  let existingChunksVerified = 0;
  let nextChunkIndex = 0;
  let pending: ArchiveBChunk[] = [];

  for await (const plaintext of verifiedFixedChunks(bufferParts(verifiedSource), descriptor)) {
    if (nextChunkIndex >= chunkCount) {
      throw new ArchiveBArtifactStoreError('Archive produced more chunks than its manifest');
    }
    pending.push(
      encryptChunk(plaintext, descriptor.artifactSha256, nextChunkIndex, chunkCount, key)
    );
    nextChunkIndex++;
    if (pending.length === ARCHIVE_B_CHUNKS_PER_TRANSACTION) {
      const counts = await insertOrVerifyChunkBatch(
        client,
        descriptor.artifactSha256,
        chunkCount,
        pending,
        key
      );
      insertedChunks += counts.inserted;
      existingChunksVerified += counts.verifiedExisting;
      pending = [];
    }
  }

  if (pending.length > 0) {
    const counts = await insertOrVerifyChunkBatch(
      client,
      descriptor.artifactSha256,
      chunkCount,
      pending,
      key
    );
    insertedChunks += counts.inserted;
    existingChunksVerified += counts.verifiedExisting;
  }
  if (nextChunkIndex !== chunkCount) {
    throw new ArchiveBArtifactStoreError('Archive chunk count does not match its manifest');
  }

  await verifyChunkAggregate(
    client,
    descriptor.artifactSha256,
    descriptor.compressedBytes,
    chunkCount
  );
  const storedManifest = await readManifest(client, descriptor.artifactSha256);
  if (!storedManifest || !sameManifest(storedManifest, descriptor, chunkCount)) {
    throw new ArchiveBArtifactStoreError('Stored archive manifest changed before verification');
  }
  // A count and byte-total check cannot detect ciphertext corruption. Read,
  // authenticate, and hash the whole stored package before making it complete.
  for await (const _chunk of decryptArchiveBChunks(client, storedManifest, key)) {
    // The generator validates GCM tags, per-chunk hashes, ordering, and the
    // final artifact SHA-256 without retaining the package in memory.
  }
  const completionResult = await client.execute({
    sql: `UPDATE archive_b_artifacts
          SET status = 'complete', completed_at = ?
          WHERE artifact_sha256 = ? AND status = 'staging'`,
    args: [now(), descriptor.artifactSha256],
  });
  const completionUpdated = rowsAffected(completionResult.rowsAffected);
  if (completionUpdated > 1) {
    throw new ArchiveBArtifactStoreError('Archive completion changed an unexpected row count');
  }

  const manifest = await readManifest(client, descriptor.artifactSha256);
  if (!manifest || manifest.status !== 'complete' || !manifest.completedAt) {
    throw new ArchiveBArtifactStoreError('Archive manifest did not reach complete status');
  }

  return {
    artifactSha256: descriptor.artifactSha256,
    status: 'complete',
    compressedBytes: descriptor.compressedBytes,
    chunkCount,
    manifestInserted,
    insertedChunks,
    existingChunksVerified,
    completionUpdated,
    concurrency: 1,
    chunksPerTransaction: ARCHIVE_B_CHUNKS_PER_TRANSACTION,
  };
}

/**
 * Restore a completed package to a new local file. Ciphertext is fetched in
 * four-chunk pages; plaintext is written to a private temporary file and is
 * linked into place only after GCM, per-chunk SHA, and whole-artifact SHA pass.
 */
export async function restoreArchiveBArtifact(
  client: Client,
  artifactSha256: string,
  encryptionKeyId: string,
  encryptionKey: Uint8Array,
  destinationPath: string,
  authorization: ArchiveBTargetAuthorization
): Promise<ArchiveBRestoreResult> {
  assertStagingArchiveBAuthorization(authorization);
  if (!SHA256_PATTERN.test(artifactSha256)) {
    throw new ArchiveBArtifactStoreError('Archive SHA-256 is malformed');
  }
  assertKeyId(encryptionKeyId);
  assertEncryptionKey(encryptionKey);
  const key = Buffer.from(encryptionKey);
  if (!(await isArchiveBStagingSchemaCurrent(client))) {
    throw new ArchiveBArtifactStoreError('Turso Archive B schema v11 is not installed');
  }

  const manifest = await readManifest(client, artifactSha256);
  if (!manifest || manifest.status !== 'complete' || !manifest.completedAt) {
    throw new ArchiveBArtifactStoreError('Archive is missing or not complete');
  }
  if (manifest.encryptionKeyId !== encryptionKeyId) {
    throw new ArchiveBArtifactStoreError('Encryption key ID does not match the archive manifest');
  }
  await verifyChunkAggregate(client, artifactSha256, manifest.compressedBytes, manifest.chunkCount);

  const destination = resolve(destinationPath);
  try {
    await lstat(destination);
    throw new ArchiveBArtifactStoreError('Restore destination already exists');
  } catch (error) {
    if (error instanceof ArchiveBArtifactStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ArchiveBArtifactStoreError('Restore destination cannot be checked');
    }
  }
  const temporary = resolve(
    dirname(destination),
    `.${basename(destination)}.archive-b-${randomBytes(8).toString('hex')}.partial`
  );

  try {
    await pipeline(
      Readable.from(decryptArchiveBChunks(client, manifest, key)),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 })
    );
    await link(temporary, destination);
    await unlink(temporary);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    if (error instanceof ArchiveBArtifactStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ArchiveBArtifactStoreError('Restore destination already exists');
    }
    throw new ArchiveBArtifactStoreError('Archive restore failed integrity or file checks');
  }

  return {
    artifactSha256,
    restoredBytes: manifest.compressedBytes,
    chunkCount: manifest.chunkCount,
  };
}

export function assertStagingArchiveBAuthorization(
  authorization: ArchiveBTargetAuthorization
): void {
  if (authorization.target !== 'staging') {
    throw new ArchiveBArtifactStoreError('Archive B writes require an explicit Staging target');
  }
  if (authorization.manuallyEnabled !== true) {
    throw new ArchiveBArtifactStoreError('Archive B writes require explicit manual enablement');
  }
}

async function insertOrVerifyManifest(
  client: Client,
  descriptor: ArchiveBArtifactDescriptor,
  chunkCount: number,
  createdAt: string
): Promise<number> {
  const result = await client.execute({
    sql: INSERT_MANIFEST_SQL,
    args: [
      descriptor.artifactSha256,
      descriptor.sourceRunId,
      descriptor.artifactName,
      descriptor.compressedBytes,
      descriptor.uncompressedBytes,
      descriptor.archiveRowCount,
      ARCHIVE_B_CHUNK_BYTES,
      chunkCount,
      descriptor.encryptionKeyId,
      createdAt,
    ],
  });
  const inserted = rowsAffected(result.rowsAffected);
  if (inserted > 1)
    throw new ArchiveBArtifactStoreError('Manifest insert changed an unexpected row count');

  const existing = await readManifest(client, descriptor.artifactSha256);
  if (!existing || !sameManifest(existing, descriptor, chunkCount)) {
    throw new ArchiveBArtifactStoreError('Existing archive manifest conflicts with this package');
  }
  return inserted;
}

async function insertOrVerifyChunkBatch(
  client: Client,
  artifactSha256: string,
  chunkCount: number,
  chunks: readonly ArchiveBChunk[],
  encryptionKey: Uint8Array
): Promise<WriteCounts> {
  if (chunks.length < 1 || chunks.length > ARCHIVE_B_CHUNKS_PER_TRANSACTION) {
    throw new ArchiveBArtifactStoreError('Chunk transaction exceeds the configured batch limit');
  }
  const transaction = await client.transaction('write');
  let inserted = 0;
  let verifiedExisting = 0;
  try {
    for (const chunk of chunks) {
      const result = await transaction.execute({
        sql: INSERT_CHUNK_SQL,
        args: [
          artifactSha256,
          chunk.chunkIndex,
          chunk.plaintextBytes,
          chunk.plaintextSha256,
          chunk.nonce,
          chunk.authTag,
          chunk.ciphertext,
        ],
      });
      const changed = rowsAffected(result.rowsAffected);
      if (changed === 1) {
        inserted++;
        continue;
      }
      if (changed !== 0) {
        throw new ArchiveBArtifactStoreError('Chunk insert changed an unexpected row count');
      }

      const prior = await transaction.execute({
        sql: READ_CHUNK_SQL,
        args: [artifactSha256, chunk.chunkIndex],
      });
      const row = prior.rows[0];
      if (prior.rows.length !== 1 || !row) {
        throw new ArchiveBArtifactStoreError('Existing chunk conflicts with the source package');
      }
      const existingChunk: ArchiveBChunk = {
        chunkIndex: Number(row.chunk_index),
        plaintextBytes: Number(row.plaintext_bytes),
        plaintextSha256: String(row.plaintext_sha256),
        nonce: databaseBytes(row.nonce, 'nonce'),
        authTag: databaseBytes(row.auth_tag, 'authentication tag'),
        ciphertext: databaseBytes(row.ciphertext, 'ciphertext'),
      };
      if (
        existingChunk.chunkIndex !== chunk.chunkIndex ||
        existingChunk.plaintextBytes !== chunk.plaintextBytes ||
        existingChunk.plaintextSha256 !== chunk.plaintextSha256
      ) {
        throw new ArchiveBArtifactStoreError('Existing chunk conflicts with the source package');
      }
      decryptChunk(existingChunk, artifactSha256, chunkCount, encryptionKey);
      verifiedExisting++;
    }
    await transaction.commit();
    return { inserted, verifiedExisting };
  } catch (error) {
    await transaction.rollback().catch(() => undefined);
    if (error instanceof ArchiveBArtifactStoreError) throw error;
    throw new ArchiveBArtifactStoreError('Chunk transaction failed; archive remains recoverable');
  }
}

async function* verifiedFixedChunks(
  source: AsyncIterable<Uint8Array>,
  descriptor: ArchiveBArtifactDescriptor
): AsyncGenerator<Buffer> {
  const digest = createHash('sha256');
  let totalBytes = 0;
  let pending = Buffer.alloc(0);

  for await (const sourcePart of source) {
    const part = Buffer.from(sourcePart);
    if (part.length === 0) continue;
    totalBytes += part.length;
    if (totalBytes > descriptor.compressedBytes || totalBytes > ARCHIVE_B_MAX_COMPRESSED_BYTES) {
      throw new ArchiveBArtifactStoreError('Source package exceeded its validated byte limit');
    }
    digest.update(part);
    let offset = 0;
    while (offset < part.length) {
      const take = Math.min(ARCHIVE_B_CHUNK_BYTES - pending.length, part.length - offset);
      pending =
        pending.length === 0
          ? Buffer.from(part.subarray(offset, offset + take))
          : Buffer.concat([pending, part.subarray(offset, offset + take)], pending.length + take);
      offset += take;
      if (pending.length === ARCHIVE_B_CHUNK_BYTES) {
        yield pending;
        pending = Buffer.alloc(0);
      }
    }
  }

  if (pending.length > 0) yield pending;
  if (
    totalBytes !== descriptor.compressedBytes ||
    digest.digest('hex') !== descriptor.artifactSha256
  ) {
    throw new ArchiveBArtifactStoreError('Source package changed after validation');
  }
}

async function collectVerifiedSource(
  source: AsyncIterable<Uint8Array>,
  descriptor: ArchiveBArtifactDescriptor
): Promise<Buffer> {
  // validateDescriptor() has already capped this allocation at 64 MiB.
  const snapshot = Buffer.alloc(descriptor.compressedBytes);
  const digest = createHash('sha256');
  let offset = 0;
  try {
    for await (const sourcePart of source) {
      const partBytes = sourcePart.byteLength;
      if (
        !Number.isSafeInteger(partBytes) ||
        partBytes < 0 ||
        partBytes > ARCHIVE_B_MAX_SOURCE_PART_BYTES ||
        partBytes > snapshot.length - offset
      ) {
        throw new ArchiveBArtifactStoreError('Source package exceeded its validated byte limit');
      }
      const part = Buffer.from(sourcePart);
      if (part.length === 0) continue;
      part.copy(snapshot, offset);
      digest.update(part);
      offset += part.length;
    }
  } catch (error) {
    snapshot.fill(0);
    if (error instanceof ArchiveBArtifactStoreError) throw error;
    throw new ArchiveBArtifactStoreError('Source package could not be read before persistence');
  }

  if (offset !== descriptor.compressedBytes || digest.digest('hex') !== descriptor.artifactSha256) {
    snapshot.fill(0);
    throw new ArchiveBArtifactStoreError(
      'Source package failed byte-count or SHA-256 verification before persistence'
    );
  }
  return snapshot;
}

async function* bufferParts(snapshot: Buffer): AsyncGenerator<Uint8Array> {
  const partBytes = 64 * 1024;
  for (let offset = 0; offset < snapshot.length; offset += partBytes) {
    yield snapshot.subarray(offset, Math.min(offset + partBytes, snapshot.length));
  }
}

function encryptChunk(
  plaintext: Buffer,
  artifactSha256: string,
  chunkIndex: number,
  chunkCount: number,
  key: Uint8Array
): ArchiveBChunk {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(archiveBChunkAad(artifactSha256, chunkIndex, chunkCount));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    chunkIndex,
    plaintextBytes: plaintext.length,
    plaintextSha256: createHash('sha256').update(plaintext).digest('hex'),
    nonce,
    authTag: cipher.getAuthTag(),
    ciphertext,
  };
}

async function* decryptArchiveBChunks(
  client: Client,
  manifest: ArchiveBManifestRow,
  key: Uint8Array
): AsyncGenerator<Buffer> {
  const digest = createHash('sha256');
  let totalBytes = 0;
  let expectedIndex = 0;

  while (expectedIndex < manifest.chunkCount) {
    const page = await client.execute({
      sql: `SELECT chunk_index, plaintext_bytes, plaintext_sha256, nonce, auth_tag, ciphertext
            FROM archive_b_chunks
            WHERE artifact_sha256 = ? AND chunk_index >= ?
            ORDER BY chunk_index LIMIT ?`,
      args: [manifest.artifactSha256, expectedIndex, ARCHIVE_B_CHUNKS_PER_TRANSACTION],
    });
    if (page.rows.length === 0)
      throw new ArchiveBArtifactStoreError('Archive chunk sequence is incomplete');

    for (const row of page.rows) {
      const chunkIndex = Number(row.chunk_index);
      if (chunkIndex !== expectedIndex) {
        throw new ArchiveBArtifactStoreError('Archive chunk metadata is invalid');
      }
      const plaintext = decryptChunk(
        {
          chunkIndex,
          plaintextBytes: Number(row.plaintext_bytes),
          plaintextSha256: String(row.plaintext_sha256),
          nonce: databaseBytes(row.nonce, 'nonce'),
          authTag: databaseBytes(row.auth_tag, 'authentication tag'),
          ciphertext: databaseBytes(row.ciphertext, 'ciphertext'),
        },
        manifest.artifactSha256,
        manifest.chunkCount,
        key
      );
      digest.update(plaintext);
      totalBytes += plaintext.length;
      expectedIndex++;
      yield plaintext;
    }
  }

  if (
    expectedIndex !== manifest.chunkCount ||
    totalBytes !== manifest.compressedBytes ||
    digest.digest('hex') !== manifest.artifactSha256
  ) {
    throw new ArchiveBArtifactStoreError(
      'Restored package SHA-256 or byte count does not match its manifest'
    );
  }
}

function decryptChunk(
  chunk: ArchiveBChunk,
  artifactSha256: string,
  chunkCount: number,
  key: Uint8Array
): Buffer {
  if (
    !Number.isSafeInteger(chunk.chunkIndex) ||
    chunk.chunkIndex < 0 ||
    chunk.chunkIndex >= chunkCount ||
    !Number.isSafeInteger(chunk.plaintextBytes) ||
    chunk.plaintextBytes < 1 ||
    chunk.plaintextBytes > ARCHIVE_B_CHUNK_BYTES ||
    !SHA256_PATTERN.test(chunk.plaintextSha256) ||
    chunk.nonce.length !== 12 ||
    chunk.authTag.length !== 16 ||
    chunk.ciphertext.length !== chunk.plaintextBytes
  ) {
    throw new ArchiveBArtifactStoreError('Archive chunk metadata is invalid');
  }

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, chunk.nonce, { authTagLength: 16 });
    decipher.setAAD(archiveBChunkAad(artifactSha256, chunk.chunkIndex, chunkCount));
    decipher.setAuthTag(chunk.authTag);
    plaintext = Buffer.concat([decipher.update(chunk.ciphertext), decipher.final()]);
  } catch {
    throw new ArchiveBArtifactStoreError(
      `Archive chunk authentication failed at index ${chunk.chunkIndex}`
    );
  }
  if (
    plaintext.length !== chunk.plaintextBytes ||
    createHash('sha256').update(plaintext).digest('hex') !== chunk.plaintextSha256
  ) {
    throw new ArchiveBArtifactStoreError(
      `Archive chunk checksum failed at index ${chunk.chunkIndex}`
    );
  }
  return plaintext;
}

async function verifyChunkAggregate(
  client: Client,
  artifactSha256: string,
  expectedBytes: number,
  expectedChunkCount: number
): Promise<void> {
  const result = await client.execute({ sql: CHUNK_AGGREGATE_SQL, args: [artifactSha256] });
  const row = result.rows[0];
  if (
    result.rows.length !== 1 ||
    Number(row.chunk_count) !== expectedChunkCount ||
    Number(row.min_index) !== 0 ||
    Number(row.max_index) !== expectedChunkCount - 1 ||
    Number(row.total_bytes) !== expectedBytes
  ) {
    throw new ArchiveBArtifactStoreError(
      'Stored chunk count or byte total does not match its manifest'
    );
  }
}

async function readManifest(
  client: Client,
  artifactSha256: string
): Promise<ArchiveBManifestRow | null> {
  const result = await client.execute({ sql: READ_MANIFEST_SQL, args: [artifactSha256] });
  const row = result.rows[0];
  if (!row) return null;
  return {
    artifactSha256: String(row.artifact_sha256),
    sourceRunId: String(row.source_run_id),
    artifactName: String(row.artifact_name),
    compressedBytes: Number(row.compressed_bytes),
    uncompressedBytes: Number(row.uncompressed_bytes),
    archiveRowCount: Number(row.archive_row_count),
    chunkSize: Number(row.chunk_size),
    chunkCount: Number(row.chunk_count),
    encryptionKeyId: String(row.encryption_key_id),
    status: String(row.status) as ArchiveBManifestRow['status'],
    createdAt: String(row.created_at),
    completedAt: row.completed_at === null ? null : String(row.completed_at),
  };
}

function sameManifest(
  actual: ArchiveBManifestRow,
  expected: ArchiveBArtifactDescriptor,
  chunkCount: number
): boolean {
  return (
    actual.artifactSha256 === expected.artifactSha256 &&
    actual.sourceRunId === expected.sourceRunId &&
    actual.artifactName === expected.artifactName &&
    actual.compressedBytes === expected.compressedBytes &&
    actual.uncompressedBytes === expected.uncompressedBytes &&
    actual.archiveRowCount === expected.archiveRowCount &&
    actual.chunkSize === ARCHIVE_B_CHUNK_BYTES &&
    actual.chunkCount === chunkCount &&
    actual.encryptionKeyId === expected.encryptionKeyId &&
    (actual.status === 'staging' || actual.status === 'complete') &&
    ((actual.status === 'staging' && actual.completedAt === null) ||
      (actual.status === 'complete' && actual.completedAt !== null))
  );
}

function validateDescriptor(descriptor: ArchiveBArtifactDescriptor): number {
  if (!SHA256_PATTERN.test(descriptor.artifactSha256)) {
    throw new ArchiveBArtifactStoreError('Archive SHA-256 is malformed');
  }
  const nameMatch = /^snapshot-archives-(\d+)\.jsonl\.gz$/.exec(descriptor.artifactName);
  if (!nameMatch || nameMatch[1] !== descriptor.sourceRunId) {
    throw new ArchiveBArtifactStoreError('Archive name and source run ID do not match');
  }
  if (
    !Number.isSafeInteger(descriptor.compressedBytes) ||
    descriptor.compressedBytes < 1 ||
    descriptor.compressedBytes > ARCHIVE_B_MAX_COMPRESSED_BYTES
  ) {
    throw new ArchiveBArtifactStoreError('Archive size is outside the configured byte limit');
  }
  if (
    !Number.isSafeInteger(descriptor.uncompressedBytes) ||
    descriptor.uncompressedBytes < 0 ||
    descriptor.uncompressedBytes > ARCHIVE_B_MAX_UNCOMPRESSED_BYTES
  ) {
    throw new ArchiveBArtifactStoreError(
      'Archive uncompressed size is outside the configured byte limit'
    );
  }
  if (
    !Number.isSafeInteger(descriptor.archiveRowCount) ||
    descriptor.archiveRowCount < 0 ||
    descriptor.archiveRowCount > ARCHIVE_B_MAX_ROWS
  ) {
    throw new ArchiveBArtifactStoreError('Archive row count is outside the configured limit');
  }
  assertKeyId(descriptor.encryptionKeyId);
  const chunkCount = Math.ceil(descriptor.compressedBytes / ARCHIVE_B_CHUNK_BYTES);
  if (chunkCount < 1 || chunkCount > ARCHIVE_B_MAX_CHUNKS) {
    throw new ArchiveBArtifactStoreError('Archive chunk count is outside the configured limit');
  }
  return chunkCount;
}

function assertKeyId(value: string): void {
  if (!KEY_ID_PATTERN.test(value)) {
    throw new ArchiveBArtifactStoreError('Encryption key ID is invalid');
  }
}

function assertEncryptionKey(value: Uint8Array): void {
  if (!value || typeof value.byteLength !== 'number' || value.byteLength !== 32) {
    throw new ArchiveBArtifactStoreError('Archive encryption key must contain exactly 32 bytes');
  }
}

function databaseBytes(value: unknown, label: string): Buffer {
  if (!value || typeof (value as { byteLength?: unknown }).byteLength !== 'number') {
    throw new ArchiveBArtifactStoreError(`Stored ${label} is invalid`);
  }
  return Buffer.from(value as Uint8Array);
}

function rowsAffected(value: number | bigint | undefined): number {
  const count = Number(value ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new ArchiveBArtifactStoreError('Database returned an invalid affected-row count');
  }
  return count;
}
