import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

import {
  collectArchiveCleanupFailures,
  throwForArchiveCleanupFailures,
  type ArchiveCleanupFailure,
} from './archiveCleanup.mts';

export const ARCHIVE_PROTOCOL_LIMITS = Object.freeze({
  maxPlaintextBytes: 2 * 1024 * 1024 * 1024,
  // 2026-12-09 20:57 China-time plan addendum records a historical gzip size
  // of 145,727,713 bytes; this is a protocol limit, not capacity evidence.
  maxCompressedBytes: 160 * 1024 * 1024,
  chunkBytes: 64 * 1024,
  maxChunks: 2_560,
  maxManifestBytes: 1024 * 1024,
  maxProcessingMs: 15 * 60_000,
  nonceBytes: 12,
  tagBytes: 16,
  keyBytes: 32,
});

const FORMAT = 'insight-encrypted-archive';
const VERSION = 1;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const FILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const preparedArchiveBrand: unique symbol = Symbol('PreparedEncryptedArchive');
const verifiedArchiveBrand: unique symbol = Symbol('VerifiedArchive');

export type ArchiveBlockDescriptor = Readonly<{
  sequence: number;
  compressedBytes: number;
  ciphertextBytes: number;
  nonce: string;
  sha256: string;
}>;

export type PublicArchiveManifest = Readonly<{
  format: typeof FORMAT;
  version: typeof VERSION;
  archiveId: string;
  keyId: string;
  chunkBytes: number;
  blocks: readonly ArchiveBlockDescriptor[];
  sealedManifest: Readonly<{ nonce: string; ciphertext: string; tag: string }>;
}>;

export type PreparedEncryptedArchive = Readonly<{
  bundleDirectory: string;
  archiveId: string;
  keyId: string;
  chunkCount: number;
  compressedBytes: number;
  ciphertextBytes: number;
  manifestBytes: number;
  storageBytes: number;
  manifestSha256: string;
  blocks: readonly ArchiveBlockDescriptor[];
  readonly [preparedArchiveBrand]: true;
}>;

export type VerifiedArchive = Readonly<{
  archiveId: string;
  keyId: string;
  plaintextBytes: number;
  path: string;
  readonly [verifiedArchiveBrand]: true;
}>;

export class ArchiveProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveProtocolError';
  }
}

type PrivateArchiveManifest = {
  format: typeof FORMAT;
  version: typeof VERSION;
  archiveId: string;
  keyId: string;
  sourceId: string;
  createdAt: string;
  compression: 'gzip';
  plaintextBytes: number;
  plaintextSha256: string;
  compressedBytes: number;
  compressedSha256: string;
  blocks: ArchiveBlockDescriptor[];
};

export type PrepareEncryptedArchiveOptions = {
  archiveId: string;
  keyId: string;
  sourceId: string;
  key: Uint8Array;
  sourcePath: string;
  outputRoot?: string;
  createdAt?: string;
};

/**
 * Creates an immutable local bundle. Source bytes are gzip-compressed before
 * they are split into 64 KiB records and encrypted independently with
 * AES-256-GCM. The public manifest exposes only ciphertext hashes and routing
 * metadata; source byte count and hash live in a separately authenticated,
 * encrypted manifest.
 */
export async function prepareEncryptedArchive(
  options: PrepareEncryptedArchiveOptions
): Promise<PreparedEncryptedArchive> {
  validateId(options.archiveId, 'archiveId', FILE_ID_PATTERN);
  validateId(options.keyId, 'keyId', ID_PATTERN);
  validateId(options.sourceId, 'sourceId', ID_PATTERN);
  const key = normalizeKey(options.key);
  const createdAt = options.createdAt ?? new Date().toISOString();
  if (!isCanonicalIsoTimestamp(createdAt)) {
    throw new ArchiveProtocolError('createdAt must be a canonical UTC ISO timestamp');
  }

  const sourceInfo = await lstat(options.sourcePath).catch(() => null);
  if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink()) {
    throw new ArchiveProtocolError('Archive source must be a regular, non-symlink file');
  }
  if (sourceInfo.size > ARCHIVE_PROTOCOL_LIMITS.maxPlaintextBytes) {
    throw new ArchiveProtocolError('Archive source exceeds the plaintext byte limit');
  }

  const outputRoot = options.outputRoot ?? tmpdir();
  await mkdir(outputRoot, { recursive: true, mode: 0o700 });
  const bundleDirectory = await mkdtemp(join(outputRoot, `insight-${options.archiveId}-`));
  const plaintextHash = createHash('sha256');
  const compressedHash = createHash('sha256');
  const blocks: ArchiveBlockDescriptor[] = [];
  let plaintextBytes = 0;
  let compressedBytes = 0;

  const writeBlock = async (compressedBlock: Buffer): Promise<void> => {
    if (
      compressedBlock.byteLength < 1 ||
      compressedBlock.byteLength > ARCHIVE_PROTOCOL_LIMITS.chunkBytes
    ) {
      throw new ArchiveProtocolError('Compressed block is outside the configured size bound');
    }
    if (blocks.length >= ARCHIVE_PROTOCOL_LIMITS.maxChunks) {
      throw new ArchiveProtocolError('Archive exceeds the configured chunk-count limit');
    }
    const sequence = blocks.length;
    const nonce = randomBytes(ARCHIVE_PROTOCOL_LIMITS.nonceBytes);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: ARCHIVE_PROTOCOL_LIMITS.tagBytes,
    });
    cipher.setAAD(chunkAad(options.archiveId, options.keyId, sequence, compressedBlock.byteLength));
    const encrypted = Buffer.concat([
      cipher.update(compressedBlock),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const descriptor: ArchiveBlockDescriptor = Object.freeze({
      sequence,
      compressedBytes: compressedBlock.byteLength,
      ciphertextBytes: encrypted.byteLength,
      nonce: nonce.toString('base64'),
      sha256: createHash('sha256').update(encrypted).digest('hex'),
    });
    const chunkPath = chunkFilePath(bundleDirectory, sequence);
    await writeFile(chunkPath, encrypted, { flag: 'wx', mode: 0o600 });
    blocks.push(descriptor);
  };

  const sourceMeter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      plaintextBytes += chunk.byteLength;
      if (plaintextBytes > ARCHIVE_PROTOCOL_LIMITS.maxPlaintextBytes) {
        callback(new ArchiveProtocolError('Archive source exceeds the plaintext byte limit'));
        return;
      }
      plaintextHash.update(chunk);
      callback(null, chunk);
    },
  });
  const gzip = createGzip({ level: 6 });
  const processSignal = AbortSignal.timeout(ARCHIVE_PROTOCOL_LIMITS.maxProcessingMs);
  const source = createReadStream(options.sourcePath, {
    highWaterMark: ARCHIVE_PROTOCOL_LIMITS.chunkBytes,
    signal: processSignal,
  });
  const pipelineDone = pipeline(source, sourceMeter, gzip, { signal: processSignal });
  // Attach a rejection handler before consuming the gzip readable side so a
  // source error cannot escape as an unhandled rejection.
  pipelineDone.catch(() => undefined);

  try {
    let pending = Buffer.alloc(0);
    for await (const part of gzip) {
      if (processSignal.aborted)
        throw new ArchiveProtocolError('Archive preparation exceeded the processing time limit');
      const joined = pending.byteLength === 0 ? Buffer.from(part) : Buffer.concat([pending, part]);
      let offset = 0;
      while (joined.byteLength - offset >= ARCHIVE_PROTOCOL_LIMITS.chunkBytes) {
        const block = joined.subarray(offset, offset + ARCHIVE_PROTOCOL_LIMITS.chunkBytes);
        compressedBytes += block.byteLength;
        if (compressedBytes > ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes) {
          throw new ArchiveProtocolError('Compressed archive exceeds the configured byte limit');
        }
        compressedHash.update(block);
        await writeBlock(block);
        offset += ARCHIVE_PROTOCOL_LIMITS.chunkBytes;
      }
      pending = Buffer.from(joined.subarray(offset));
    }
    await pipelineDone;
    if (pending.byteLength > 0) {
      compressedBytes += pending.byteLength;
      if (compressedBytes > ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes) {
        throw new ArchiveProtocolError('Compressed archive exceeds the configured byte limit');
      }
      compressedHash.update(pending);
      await writeBlock(pending);
    }

    const finalSourceInfo = await lstat(options.sourcePath).catch(() => null);
    if (
      !finalSourceInfo?.isFile() ||
      finalSourceInfo.isSymbolicLink() ||
      finalSourceInfo.dev !== sourceInfo.dev ||
      finalSourceInfo.ino !== sourceInfo.ino ||
      finalSourceInfo.size !== sourceInfo.size ||
      finalSourceInfo.mtimeMs !== sourceInfo.mtimeMs ||
      finalSourceInfo.ctimeMs !== sourceInfo.ctimeMs ||
      plaintextBytes !== sourceInfo.size
    ) {
      throw new ArchiveProtocolError('Archive source changed while it was being read');
    }

    const privateManifest: PrivateArchiveManifest = {
      format: FORMAT,
      version: VERSION,
      archiveId: options.archiveId,
      keyId: options.keyId,
      sourceId: options.sourceId,
      createdAt,
      compression: 'gzip',
      plaintextBytes,
      plaintextSha256: plaintextHash.digest('hex'),
      compressedBytes,
      compressedSha256: compressedHash.digest('hex'),
      blocks,
    };
    const privateManifestBytes = Buffer.from(JSON.stringify(privateManifest), 'utf8');
    if (privateManifestBytes.byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes) {
      throw new ArchiveProtocolError('Authenticated manifest exceeds the configured size limit');
    }
    const manifestNonce = randomBytes(ARCHIVE_PROTOCOL_LIMITS.nonceBytes);
    const manifestCipher = createCipheriv('aes-256-gcm', key, manifestNonce, {
      authTagLength: ARCHIVE_PROTOCOL_LIMITS.tagBytes,
    });
    manifestCipher.setAAD(manifestAad(options.archiveId, options.keyId));
    const sealedManifest = {
      nonce: manifestNonce.toString('base64'),
      ciphertext: Buffer.concat([
        manifestCipher.update(privateManifestBytes),
        manifestCipher.final(),
      ]).toString('base64'),
      tag: manifestCipher.getAuthTag().toString('base64'),
    };
    const publicManifest: PublicArchiveManifest = {
      format: FORMAT,
      version: VERSION,
      archiveId: options.archiveId,
      keyId: options.keyId,
      chunkBytes: ARCHIVE_PROTOCOL_LIMITS.chunkBytes,
      blocks,
      sealedManifest,
    };
    const manifestBytes = Buffer.from(JSON.stringify(publicManifest), 'utf8');
    if (manifestBytes.byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes) {
      throw new ArchiveProtocolError('Public manifest exceeds the configured size limit');
    }
    await writeFile(join(bundleDirectory, 'manifest.json'), manifestBytes, {
      flag: 'wx',
      mode: 0o600,
    });

    const ciphertextBytes = blocks.reduce((sum, block) => sum + block.ciphertextBytes, 0);
    const storageBytes = ciphertextBytes + manifestBytes.byteLength;
    return Object.freeze({
      bundleDirectory,
      archiveId: options.archiveId,
      keyId: options.keyId,
      chunkCount: blocks.length,
      compressedBytes,
      ciphertextBytes,
      manifestBytes: manifestBytes.byteLength,
      storageBytes,
      manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
      blocks: Object.freeze([...blocks]),
      [preparedArchiveBrand]: true as const,
    });
  } catch (error) {
    gzip.destroy();
    source.destroy();
    await pipelineDone.catch(() => undefined);
    const cleanupFailures = await collectArchiveCleanupFailures([bundleDirectory]);
    throwForArchiveCleanupFailures('Archive preparation', error, cleanupFailures);
    if (error instanceof ArchiveProtocolError) throw error;
    throw new ArchiveProtocolError('Unable to prepare the encrypted archive bundle');
  }
}

/**
 * Decrypts into a mode-0700 private staging directory and returns a handle only
 * after every GCM tag, ciphertext hash, compressed hash, gzip stream, plaintext
 * length, and plaintext hash has passed. Callers may publish/import the path
 * only after this function resolves; failed runs delete all staged plaintext.
 */
export type DecryptArchiveOptions = Readonly<{ signal?: AbortSignal }>;

export async function decryptArchiveToVerifiedStage(
  bundleDirectory: string,
  keyInput: Uint8Array,
  stagingRoot = tmpdir(),
  options: DecryptArchiveOptions = {}
): Promise<VerifiedArchive> {
  if (options.signal && typeof options.signal.aborted !== 'boolean') {
    throw new ArchiveProtocolError('Archive verification signal is invalid');
  }
  const processSignal = AbortSignal.any([
    options.signal ?? new AbortController().signal,
    AbortSignal.timeout(ARCHIVE_PROTOCOL_LIMITS.maxProcessingMs),
  ]);
  assertArchiveVerificationActive(processSignal);
  const key = normalizeKey(keyInput);
  const manifestPath = join(bundleDirectory, 'manifest.json');
  const publicManifestBytes = await readBoundedRegularFile(
    manifestPath,
    ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes,
    'Archive manifest'
  );
  assertArchiveVerificationActive(processSignal);
  const publicManifest = parsePublicManifest(publicManifestBytes);
  const privateManifest = decryptPrivateManifest(publicManifest, key);
  validatePrivateManifest(privateManifest, publicManifest);

  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  assertArchiveVerificationActive(processSignal);
  const stagingDirectory = await mkdtemp(join(stagingRoot, 'insight-archive-verified-'));
  const compressedPath = join(stagingDirectory, 'compressed.gz');
  const plaintextPath = join(stagingDirectory, 'plaintext.bin');
  let compressedHandle: Awaited<ReturnType<typeof open>> | undefined;
  const compressedHash = createHash('sha256');
  let compressedBytes = 0;

  try {
    assertArchiveVerificationActive(processSignal);
    compressedHandle = await open(compressedPath, 'wx', 0o600);
    for (const descriptor of privateManifest.blocks) {
      if (processSignal.aborted) {
        throw new ArchiveProtocolError('Archive verification exceeded the processing time limit');
      }
      const encryptedPath = chunkFilePath(bundleDirectory, descriptor.sequence);
      const encrypted = await readBoundedRegularFile(
        encryptedPath,
        ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes,
        `Archive block ${descriptor.sequence}`,
        descriptor.ciphertextBytes
      );
      assertArchiveVerificationActive(processSignal);
      if (createHash('sha256').update(encrypted).digest('hex') !== descriptor.sha256) {
        throw new ArchiveProtocolError(
          `Archive block ${descriptor.sequence} ciphertext hash mismatch`
        );
      }
      const ciphertext = encrypted.subarray(
        0,
        encrypted.byteLength - ARCHIVE_PROTOCOL_LIMITS.tagBytes
      );
      const tag = encrypted.subarray(encrypted.byteLength - ARCHIVE_PROTOCOL_LIMITS.tagBytes);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        decodeBase64(descriptor.nonce, ARCHIVE_PROTOCOL_LIMITS.nonceBytes, 'block nonce'),
        { authTagLength: ARCHIVE_PROTOCOL_LIMITS.tagBytes }
      );
      decipher.setAAD(
        chunkAad(
          privateManifest.archiveId,
          privateManifest.keyId,
          descriptor.sequence,
          descriptor.compressedBytes
        )
      );
      decipher.setAuthTag(tag);
      let compressedBlock: Buffer;
      try {
        compressedBlock = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        throw new ArchiveProtocolError(
          `Archive block ${descriptor.sequence} authentication failed`
        );
      }
      if (compressedBlock.byteLength !== descriptor.compressedBytes) {
        throw new ArchiveProtocolError(`Archive block ${descriptor.sequence} length mismatch`);
      }
      compressedBytes += compressedBlock.byteLength;
      if (compressedBytes > ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes) {
        throw new ArchiveProtocolError('Compressed archive exceeds the configured byte limit');
      }
      compressedHash.update(compressedBlock);
      assertArchiveVerificationActive(processSignal);
      await compressedHandle.writeFile(compressedBlock);
      assertArchiveVerificationActive(processSignal);
    }
    await compressedHandle.close();
    compressedHandle = undefined;

    if (
      compressedBytes !== privateManifest.compressedBytes ||
      compressedHash.digest('hex') !== privateManifest.compressedSha256
    ) {
      throw new ArchiveProtocolError('Decrypted compressed archive integrity check failed');
    }

    const plaintextHash = createHash('sha256');
    let plaintextBytes = 0;
    const plaintextMeter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        plaintextBytes += chunk.byteLength;
        if (plaintextBytes > ARCHIVE_PROTOCOL_LIMITS.maxPlaintextBytes) {
          callback(
            new ArchiveProtocolError('Decompressed archive exceeds the plaintext byte limit')
          );
          return;
        }
        plaintextHash.update(chunk);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream(compressedPath, {
          highWaterMark: ARCHIVE_PROTOCOL_LIMITS.chunkBytes,
          signal: processSignal,
        }),
        createGunzip(),
        plaintextMeter,
        createWriteStream(plaintextPath, { flags: 'wx', mode: 0o600 }),
        { signal: processSignal }
      );
    } catch (error) {
      if (processSignal.aborted) {
        throw new ArchiveProtocolError('Archive verification was cancelled or timed out');
      }
      if (error instanceof ArchiveProtocolError) throw error;
      throw new ArchiveProtocolError('Decompressed archive is not a valid gzip stream');
    }

    assertArchiveVerificationActive(processSignal);
    const measuredPlaintextHash = plaintextHash.digest('hex');
    if (
      plaintextBytes !== privateManifest.plaintextBytes ||
      measuredPlaintextHash !== privateManifest.plaintextSha256
    ) {
      throw new ArchiveProtocolError('Plaintext archive integrity check failed');
    }
    await rm(compressedPath, { force: true });
    assertArchiveVerificationActive(processSignal);
    const verified = {
      archiveId: privateManifest.archiveId,
      keyId: privateManifest.keyId,
      plaintextBytes,
      path: plaintextPath,
      [verifiedArchiveBrand]: true as const,
    };
    return Object.freeze(verified);
  } catch (error) {
    const cleanupFailures: ArchiveCleanupFailure[] = [];
    if (compressedHandle) {
      try {
        await compressedHandle.close();
      } catch (closeError) {
        cleanupFailures.push({
          path: compressedPath,
          error: closeError,
          mayContainResidualData: false,
        });
      }
    }
    cleanupFailures.push(...(await collectArchiveCleanupFailures([stagingDirectory])));
    throwForArchiveCleanupFailures('Archive verification', error, cleanupFailures);
    if (processSignal.aborted) {
      throw new ArchiveProtocolError('Archive verification was cancelled or timed out');
    }
    if (error instanceof ArchiveProtocolError) throw error;
    throw new ArchiveProtocolError('Unable to verify and decrypt the archive');
  }
}

function assertArchiveVerificationActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ArchiveProtocolError('Archive verification was cancelled or timed out');
  }
}

export async function discardVerifiedArchive(archive: VerifiedArchive): Promise<void> {
  if (archive[verifiedArchiveBrand] !== true) {
    throw new ArchiveProtocolError('Only a verified archive stage can be discarded');
  }
  const stagingDirectory = join(archive.path, '..');
  const cleanupFailures = await collectArchiveCleanupFailures([stagingDirectory]);
  throwForArchiveCleanupFailures('Verified archive discard', undefined, cleanupFailures);
}

/** Remove a locally prepared encrypted bundle after upload/review is complete. */
export async function discardPreparedArchive(archive: PreparedEncryptedArchive): Promise<void> {
  if (archive[preparedArchiveBrand] !== true) {
    throw new ArchiveProtocolError('Only a locally prepared archive bundle can be discarded');
  }
  await rm(archive.bundleDirectory, { recursive: true, force: true });
}

export async function readPreparedArchiveManifest(
  archive: PreparedEncryptedArchive
): Promise<Buffer> {
  if (archive[preparedArchiveBrand] !== true) {
    throw new ArchiveProtocolError('Archive handle was not created by the local protocol');
  }
  const bytes = await readBoundedRegularFile(
    join(archive.bundleDirectory, 'manifest.json'),
    ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes,
    'Prepared archive manifest'
  );
  if (
    bytes.byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes ||
    createHash('sha256').update(bytes).digest('hex') !== archive.manifestSha256
  ) {
    throw new ArchiveProtocolError('Prepared archive manifest changed after creation');
  }
  const parsed = parsePublicManifest(bytes);
  if (
    parsed.archiveId !== archive.archiveId ||
    parsed.keyId !== archive.keyId ||
    parsed.blocks.length !== archive.chunkCount
  ) {
    throw new ArchiveProtocolError('Prepared archive metadata does not match its manifest');
  }
  return bytes;
}

/** Re-open an authenticated bundle after a process restart for checkpoint resume. */
export async function openPreparedEncryptedArchive(
  bundleDirectory: string,
  keyInput: Uint8Array
): Promise<PreparedEncryptedArchive> {
  const bytes = await readBoundedRegularFile(
    join(bundleDirectory, 'manifest.json'),
    ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes,
    'Prepared archive manifest'
  );
  const manifest = parsePublicManifest(bytes);
  const privateManifest = decryptPrivateManifest(manifest, normalizeKey(keyInput));
  validatePrivateManifest(privateManifest, manifest);
  return Object.freeze({
    bundleDirectory,
    archiveId: manifest.archiveId,
    keyId: manifest.keyId,
    chunkCount: manifest.blocks.length,
    compressedBytes: privateManifest.compressedBytes,
    ciphertextBytes: manifest.blocks.reduce((sum, block) => sum + block.ciphertextBytes, 0),
    manifestBytes: bytes.byteLength,
    storageBytes:
      manifest.blocks.reduce((sum, block) => sum + block.ciphertextBytes, 0) + bytes.byteLength,
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    blocks: Object.freeze([...manifest.blocks]),
    [preparedArchiveBrand]: true as const,
  });
}

export async function readPreparedArchiveChunk(
  archive: PreparedEncryptedArchive,
  sequence: number
): Promise<Buffer> {
  if (archive[preparedArchiveBrand] !== true) {
    throw new ArchiveProtocolError('Archive handle was not created by the local protocol');
  }
  const descriptor = archive.blocks[sequence];
  if (!descriptor || descriptor.sequence !== sequence) {
    throw new ArchiveProtocolError('Requested archive block is outside the manifest');
  }
  const path = chunkFilePath(archive.bundleDirectory, sequence);
  const bytes = await readBoundedRegularFile(
    path,
    ARCHIVE_PROTOCOL_LIMITS.chunkBytes + ARCHIVE_PROTOCOL_LIMITS.tagBytes,
    `Archive block ${sequence}`,
    descriptor.ciphertextBytes
  );
  if (createHash('sha256').update(bytes).digest('hex') !== descriptor.sha256) {
    throw new ArchiveProtocolError(`Archive block ${sequence} ciphertext hash mismatch`);
  }
  return bytes;
}

function parsePublicManifest(bytes: Buffer): PublicArchiveManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ArchiveProtocolError('Archive public manifest is not valid UTF-8 JSON');
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, [
      'format',
      'version',
      'archiveId',
      'keyId',
      'chunkBytes',
      'blocks',
      'sealedManifest',
    ])
  ) {
    throw new ArchiveProtocolError('Archive public manifest has an invalid shape');
  }
  if (
    raw.format !== FORMAT ||
    raw.version !== VERSION ||
    typeof raw.archiveId !== 'string' ||
    !FILE_ID_PATTERN.test(raw.archiveId) ||
    typeof raw.keyId !== 'string' ||
    !ID_PATTERN.test(raw.keyId) ||
    raw.chunkBytes !== ARCHIVE_PROTOCOL_LIMITS.chunkBytes ||
    !Array.isArray(raw.blocks) ||
    raw.blocks.length < 1 ||
    raw.blocks.length > ARCHIVE_PROTOCOL_LIMITS.maxChunks ||
    !isRecord(raw.sealedManifest) ||
    !hasExactKeys(raw.sealedManifest, ['nonce', 'ciphertext', 'tag']) ||
    typeof raw.sealedManifest.nonce !== 'string' ||
    typeof raw.sealedManifest.ciphertext !== 'string' ||
    typeof raw.sealedManifest.tag !== 'string'
  ) {
    throw new ArchiveProtocolError('Archive public manifest values are invalid');
  }

  const blocks = raw.blocks.map((candidate, index) => parseBlockDescriptor(candidate, index));
  decodeBase64(raw.sealedManifest.nonce, ARCHIVE_PROTOCOL_LIMITS.nonceBytes, 'manifest nonce');
  decodeBase64(raw.sealedManifest.tag, ARCHIVE_PROTOCOL_LIMITS.tagBytes, 'manifest tag');
  const sealedCiphertext = decodeBase64(
    raw.sealedManifest.ciphertext,
    undefined,
    'manifest ciphertext'
  );
  if (sealedCiphertext.byteLength > ARCHIVE_PROTOCOL_LIMITS.maxManifestBytes) {
    throw new ArchiveProtocolError('Authenticated manifest exceeds the configured size limit');
  }
  return {
    format: FORMAT,
    version: VERSION,
    archiveId: raw.archiveId,
    keyId: raw.keyId,
    chunkBytes: ARCHIVE_PROTOCOL_LIMITS.chunkBytes,
    blocks,
    sealedManifest: {
      nonce: raw.sealedManifest.nonce,
      ciphertext: raw.sealedManifest.ciphertext,
      tag: raw.sealedManifest.tag,
    },
  };
}

function decryptPrivateManifest(
  publicManifest: PublicArchiveManifest,
  key: Buffer
): PrivateArchiveManifest {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    decodeBase64(
      publicManifest.sealedManifest.nonce,
      ARCHIVE_PROTOCOL_LIMITS.nonceBytes,
      'manifest nonce'
    ),
    { authTagLength: ARCHIVE_PROTOCOL_LIMITS.tagBytes }
  );
  decipher.setAAD(manifestAad(publicManifest.archiveId, publicManifest.keyId));
  decipher.setAuthTag(
    decodeBase64(
      publicManifest.sealedManifest.tag,
      ARCHIVE_PROTOCOL_LIMITS.tagBytes,
      'manifest tag'
    )
  );
  const encrypted = decodeBase64(
    publicManifest.sealedManifest.ciphertext,
    undefined,
    'manifest ciphertext'
  );
  let clear: Buffer;
  try {
    clear = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch {
    throw new ArchiveProtocolError('Authenticated archive manifest verification failed');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clear));
  } catch {
    throw new ArchiveProtocolError('Authenticated archive manifest is not valid UTF-8 JSON');
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, [
      'format',
      'version',
      'archiveId',
      'keyId',
      'sourceId',
      'createdAt',
      'compression',
      'plaintextBytes',
      'plaintextSha256',
      'compressedBytes',
      'compressedSha256',
      'blocks',
    ])
  ) {
    throw new ArchiveProtocolError('Authenticated archive manifest has an invalid shape');
  }
  if (
    raw.format !== FORMAT ||
    raw.version !== VERSION ||
    typeof raw.archiveId !== 'string' ||
    typeof raw.keyId !== 'string' ||
    typeof raw.sourceId !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    raw.compression !== 'gzip' ||
    !Number.isSafeInteger(raw.plaintextBytes) ||
    typeof raw.plaintextSha256 !== 'string' ||
    !Number.isSafeInteger(raw.compressedBytes) ||
    typeof raw.compressedSha256 !== 'string' ||
    !Array.isArray(raw.blocks)
  ) {
    throw new ArchiveProtocolError('Authenticated archive manifest values are invalid');
  }
  return raw as unknown as PrivateArchiveManifest;
}

function validatePrivateManifest(
  privateManifest: PrivateArchiveManifest,
  publicManifest: PublicArchiveManifest
): void {
  if (
    privateManifest.format !== FORMAT ||
    privateManifest.version !== VERSION ||
    privateManifest.archiveId !== publicManifest.archiveId ||
    privateManifest.keyId !== publicManifest.keyId ||
    !ID_PATTERN.test(privateManifest.sourceId) ||
    !isCanonicalIsoTimestamp(privateManifest.createdAt) ||
    privateManifest.compression !== 'gzip' ||
    !Number.isSafeInteger(privateManifest.plaintextBytes) ||
    privateManifest.plaintextBytes < 0 ||
    privateManifest.plaintextBytes > ARCHIVE_PROTOCOL_LIMITS.maxPlaintextBytes ||
    !HASH_PATTERN.test(privateManifest.plaintextSha256) ||
    !Number.isSafeInteger(privateManifest.compressedBytes) ||
    privateManifest.compressedBytes < 1 ||
    privateManifest.compressedBytes > ARCHIVE_PROTOCOL_LIMITS.maxCompressedBytes ||
    !HASH_PATTERN.test(privateManifest.compressedSha256) ||
    privateManifest.blocks.length !== publicManifest.blocks.length
  ) {
    throw new ArchiveProtocolError(
      'Authenticated archive manifest does not match the public header'
    );
  }
  let compressedBytes = 0;
  for (let index = 0; index < privateManifest.blocks.length; index += 1) {
    const descriptor = parseBlockDescriptor(privateManifest.blocks[index], index);
    const publicDescriptor = publicManifest.blocks[index];
    if (
      descriptor.sequence !== publicDescriptor.sequence ||
      descriptor.compressedBytes !== publicDescriptor.compressedBytes ||
      descriptor.ciphertextBytes !== publicDescriptor.ciphertextBytes ||
      descriptor.nonce !== publicDescriptor.nonce ||
      descriptor.sha256 !== publicDescriptor.sha256
    ) {
      throw new ArchiveProtocolError('Public and authenticated archive block lists do not match');
    }
    compressedBytes += descriptor.compressedBytes;
  }
  if (compressedBytes !== privateManifest.compressedBytes) {
    throw new ArchiveProtocolError('Authenticated archive block lengths do not match the manifest');
  }
}

function parseBlockDescriptor(value: unknown, expectedSequence: number): ArchiveBlockDescriptor {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['sequence', 'compressedBytes', 'ciphertextBytes', 'nonce', 'sha256']) ||
    value.sequence !== expectedSequence ||
    !Number.isSafeInteger(value.compressedBytes) ||
    Number(value.compressedBytes) < 1 ||
    Number(value.compressedBytes) > ARCHIVE_PROTOCOL_LIMITS.chunkBytes ||
    value.ciphertextBytes !== Number(value.compressedBytes) + ARCHIVE_PROTOCOL_LIMITS.tagBytes ||
    typeof value.nonce !== 'string' ||
    typeof value.sha256 !== 'string' ||
    !HASH_PATTERN.test(value.sha256)
  ) {
    throw new ArchiveProtocolError(`Archive block descriptor ${expectedSequence} is invalid`);
  }
  decodeBase64(value.nonce, ARCHIVE_PROTOCOL_LIMITS.nonceBytes, `block ${expectedSequence} nonce`);
  return Object.freeze({
    sequence: expectedSequence,
    compressedBytes: Number(value.compressedBytes),
    ciphertextBytes: Number(value.ciphertextBytes),
    nonce: value.nonce,
    sha256: value.sha256,
  });
}

function chunkAad(
  archiveId: string,
  keyId: string,
  sequence: number,
  compressedBytes: number
): Buffer {
  return Buffer.from(
    `${FORMAT}\n${VERSION}\n${archiveId}\n${keyId}\nchunk\n${sequence}\n${compressedBytes}`,
    'utf8'
  );
}

function manifestAad(archiveId: string, keyId: string): Buffer {
  return Buffer.from(`${FORMAT}\n${VERSION}\n${archiveId}\n${keyId}\nmanifest`, 'utf8');
}

function chunkFilePath(directory: string, sequence: number): string {
  return join(directory, `chunk-${String(sequence).padStart(6, '0')}.bin`);
}

function normalizeKey(value: Uint8Array): Buffer {
  const key = Buffer.from(value);
  if (key.byteLength !== ARCHIVE_PROTOCOL_LIMITS.keyBytes) {
    throw new ArchiveProtocolError('AES-256-GCM key must contain exactly 32 bytes');
  }
  return key;
}

function decodeBase64(value: string, expectedBytes: number | undefined, field: string): Buffer {
  const decoded = Buffer.from(value, 'base64');
  if (
    decoded.toString('base64') !== value ||
    (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    throw new ArchiveProtocolError(`Archive ${field} is malformed`);
  }
  return decoded;
}

function validateId(value: string, label: string, pattern: RegExp): void {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ArchiveProtocolError(`${label} is malformed`);
  }
}

function isCanonicalIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

async function readBoundedRegularFile(
  path: string,
  maximumBytes: number,
  label: string,
  expectedBytes?: number
): Promise<Buffer> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, flags);
  } catch {
    throw new ArchiveProtocolError(`${label} is missing or cannot be opened safely`);
  }
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.size > maximumBytes ||
      (expectedBytes !== undefined && info.size !== expectedBytes)
    ) {
      throw new ArchiveProtocolError(`${label} has an invalid size or file type`);
    }
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } =
      info.size === 0 ? { bytesRead: 0 } : await handle.read(bytes, 0, info.size, 0);
    const after = await handle.stat();
    if (bytesRead !== info.size || after.size !== info.size) {
      throw new ArchiveProtocolError(`${label} changed while it was being read`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
