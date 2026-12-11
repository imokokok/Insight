import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

import { createClient, type Client } from '@libsql/client/web';
import { z } from 'zod';

import {
  storeArchiveBArtifact,
  type ArchiveBArtifactDescriptor,
  type ArchiveBStoreResult,
} from '../src/lib/turso/ops/archiveBArtifactsRepository.ts';

const MAX_PAYLOAD_CODE_UNITS = 8_000_000;
const MAX_EXPORT_ROW_COUNT = 100_000;
const MAX_POSTGRES_INTEGER = 2_147_483_647;
const LINE_OVERHEAD_ALLOWANCE = 4_096;
const APPROVED_STAGING_TURSO_HOST = 'insight-staging-imokokok.aws-ap-southeast-1.turso.io';
export const ARCHIVE_B_TURSO_REQUEST_TIMEOUT_MS = 30_000;

// These are fail-closed operational limits, not observed archive capacity.
// The line cap allows an estimated 8x JSON escape expansion of the exporter's
// 8,000,000-code-unit payload cap, plus a fixed metadata allowance.
export const DEFAULT_LIMITS = Object.freeze({
  maxCompressedBytes: 64 * 1024 * 1024,
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024,
  maxJsonlLineBytes: MAX_PAYLOAD_CODE_UNITS * 8 + LINE_OVERHEAD_ALLOWANCE,
  maxRows: 250_000,
  batchSize: 100,
  timeoutMs: 15 * 60 * 1000,
  maxManifestBytes: 4_096,
});

export type ArchiveBackupLimits = {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxJsonlLineBytes: number;
  maxRows: number;
  batchSize: number;
  timeoutMs: number;
  maxManifestBytes: number;
};
export type ArchiveBackupLimitOverrides = Partial<ArchiveBackupLimits>;

const archiveExportRowSchema = z
  .object({
    archive_id: z.number().int().positive().safe(),
    kind: z.enum(['price', 'hourly']),
    archive_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine(isCalendarDate),
    provider: z.string().min(1),
    symbol: z.string().min(1),
    chain_id: z.number().int().nonnegative().max(MAX_POSTGRES_INTEGER),
    row_count: z.number().int().positive().max(MAX_EXPORT_ROW_COUNT),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    payload: z.string().max(MAX_PAYLOAD_CODE_UNITS),
  })
  .strict();

type ArchiveExportRow = z.infer<typeof archiveExportRowSchema>;

export class ArchiveBackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveBackupValidationError';
  }
}

export type BatchWindow = {
  batch: number;
  rowCount: number;
  firstArchiveId: number;
  lastArchiveId: number;
};

export type ArchiveBackupReport = {
  mode: 'dry-run';
  databaseWrites: 'disabled';
  artifact: string;
  compressedSha256: string;
  compressedBytes: number;
  uncompressedBytes: number;
  rowCount: number;
  firstArchiveId: number | null;
  lastArchiveId: number | null;
  batchSize: number;
  concurrency: 1;
  idempotencyKeyStrategy: 'artifact_sha256:chunk_index';
  batches: BatchWindow[];
};

type StagingWriterConfig = { url: string; authToken: string; encryptionKeyId: string };
type ArchiveBackupCliDependencies = {
  env?: NodeJS.ProcessEnv;
  createStagingClient?: (config: Pick<StagingWriterConfig, 'url' | 'authToken'>) => Client;
  store?: typeof storeArchiveBArtifact;
  writeStdout?: (text: string) => void;
};

/**
 * Validate the workflow's single-file SHA256SUMS manifest, the compressed
 * bytes, and every JSONL row. This function only reads local files and returns
 * metadata; it never opens a database, R2 client, or network connection.
 */
export async function validateArchiveBBackup(
  archivePathInput: string,
  manifestPathInput: string,
  overrides: ArchiveBackupLimitOverrides = {}
): Promise<ArchiveBackupReport> {
  const limits = normalizeLimits(overrides);
  const archivePath = resolve(archivePathInput);
  const manifestPath = resolve(manifestPathInput);
  const archiveName = basename(archivePath);

  if (dirname(archivePath) !== dirname(manifestPath)) {
    throw new ArchiveBackupValidationError('Archive and SHA256SUMS must be in the same directory');
  }
  if (basename(manifestPath) !== 'SHA256SUMS') {
    throw new ArchiveBackupValidationError('Manifest file must be named SHA256SUMS');
  }
  if (!/^snapshot-archives-[0-9]+\.jsonl\.gz$/.test(archiveName)) {
    throw new ArchiveBackupValidationError(
      'Archive filename does not match the Archive B export format'
    );
  }

  const [archiveInfo, manifestInfo] = await Promise.all([lstat(archivePath), lstat(manifestPath)]);
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink()) {
    throw new ArchiveBackupValidationError('Archive must be a regular, non-symlink file');
  }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) {
    throw new ArchiveBackupValidationError('SHA256SUMS must be a regular, non-symlink file');
  }
  if (archiveInfo.size > limits.maxCompressedBytes) {
    throw new ArchiveBackupValidationError('Compressed archive exceeds the configured byte limit');
  }
  if (manifestInfo.size > limits.maxManifestBytes) {
    throw new ArchiveBackupValidationError('SHA256SUMS exceeds the configured byte limit');
  }

  const expectedDigest = await readExpectedDigest(manifestPath, archiveName, limits);
  const measuredDigest = await hashFile(archivePath, limits);
  if (measuredDigest.bytes !== archiveInfo.size || measuredDigest.digest !== expectedDigest) {
    throw new ArchiveBackupValidationError('Archive SHA-256 does not match SHA256SUMS');
  }
  await assertFileUnchanged(archivePath, archiveInfo);

  const parsed = await validateJsonl(archivePath, expectedDigest, limits);
  await assertFileUnchanged(archivePath, archiveInfo);

  return {
    mode: 'dry-run',
    databaseWrites: 'disabled',
    artifact: archiveName,
    compressedSha256: measuredDigest.digest,
    compressedBytes: measuredDigest.bytes,
    uncompressedBytes: parsed.uncompressedBytes,
    rowCount: parsed.rowCount,
    firstArchiveId: parsed.firstArchiveId,
    lastArchiveId: parsed.lastArchiveId,
    batchSize: limits.batchSize,
    concurrency: 1,
    idempotencyKeyStrategy: 'artifact_sha256:chunk_index',
    batches: parsed.batches,
  };
}

/**
 * Authorization contract for the Staging-only writer.
 */
export function assertStagingImportGate(
  target: string | undefined,
  manuallyEnabled: boolean
): void {
  if (target !== 'staging') {
    throw new ArchiveBackupValidationError('Archive imports require an explicit Staging target');
  }
  if (manuallyEnabled !== true) {
    throw new ArchiveBackupValidationError('Archive imports require manual enablement');
  }
}

/**
 * Enforce the CLI's write-intent gates. A Staging request additionally needs
 * dedicated Staging credentials and an installed v11 schema. Production is
 * never an accepted target.
 */
export function assertImportCliMode(options: {
  apply: boolean;
  target: string | undefined;
  manuallyEnabled: boolean;
}): 'dry-run' | 'staging-import' {
  if (!options.apply && (options.target !== undefined || options.manuallyEnabled)) {
    throw new ArchiveBackupValidationError(
      'Staging import target and enable flags require explicit --apply'
    );
  }
  if (!options.apply) return 'dry-run';

  assertStagingImportGate(options.target, options.manuallyEnabled);
  return 'staging-import';
}

function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

function normalizeLimits(overrides: ArchiveBackupLimitOverrides): ArchiveBackupLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new ArchiveBackupValidationError(`Invalid positive integer limit: ${name}`);
    }
  }
  return limits;
}

async function readExpectedDigest(
  manifestPath: string,
  archiveName: string,
  limits: ArchiveBackupLimits
): Promise<string> {
  const contents = await readFile(manifestPath);
  if (contents.byteLength > limits.maxManifestBytes) {
    throw new ArchiveBackupValidationError('SHA256SUMS exceeds the configured byte limit');
  }
  const text = contents.toString('utf8');
  if (!text.endsWith('\n') || text.includes('\r') || text.slice(0, -1).includes('\n')) {
    throw new ArchiveBackupValidationError(
      'SHA256SUMS must contain exactly one newline-terminated record'
    );
  }
  const match = /^([a-f0-9]{64}) ([ *])([^\n]+)\n$/.exec(text);
  if (!match || match[3] !== archiveName) {
    throw new ArchiveBackupValidationError('SHA256SUMS record is malformed or names another file');
  }
  return match[1];
}

async function hashFile(
  path: string,
  limits: ArchiveBackupLimits
): Promise<{ digest: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(path, {
      highWaterMark: 64 * 1024,
      signal: AbortSignal.timeout(limits.timeoutMs),
    })) {
      bytes += chunk.length;
      if (bytes > limits.maxCompressedBytes) {
        throw new ArchiveBackupValidationError(
          'Compressed archive exceeds the configured byte limit'
        );
      }
      hash.update(chunk);
    }
  } catch (error) {
    if (error instanceof ArchiveBackupValidationError) throw error;
    if (isAbortError(error))
      throw new ArchiveBackupValidationError('Archive hashing exceeded its time limit');
    throw new ArchiveBackupValidationError('Unable to read the local archive file');
  }
  return { digest: hash.digest('hex'), bytes };
}

async function validateJsonl(
  archivePath: string,
  expectedDigest: string,
  limits: ArchiveBackupLimits
): Promise<{
  uncompressedBytes: number;
  rowCount: number;
  firstArchiveId: number | null;
  lastArchiveId: number | null;
  batches: BatchWindow[];
}> {
  const hash = createHash('sha256');
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let rowCount = 0;
  let previousArchiveId = 0;
  let firstArchiveId: number | null = null;
  let lastArchiveId: number | null = null;
  let lineNumber = 0;
  let pendingParts: Buffer[] = [];
  let pendingLineBytes = 0;
  let pendingBatchRows = 0;
  let pendingBatchFirstId = 0;
  let pendingBatchLastId = 0;
  const batches: BatchWindow[] = [];

  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.length;
      if (compressedBytes > limits.maxCompressedBytes) {
        callback(
          new ArchiveBackupValidationError('Compressed archive exceeds the configured byte limit')
        );
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const output = new PassThrough({ highWaterMark: 64 * 1024 });
  const signal = AbortSignal.timeout(limits.timeoutMs);
  const completed = pipeline(
    createReadStream(archivePath, { highWaterMark: 64 * 1024, signal }),
    tap,
    createGunzip({ chunkSize: 64 * 1024 }),
    output,
    { signal }
  );
  completed.catch(() => undefined);

  const addPart = (part: Buffer) => {
    if (part.length === 0) return;
    pendingLineBytes += part.length;
    if (pendingLineBytes > limits.maxJsonlLineBytes) {
      throw new ArchiveBackupValidationError(
        `JSONL line ${lineNumber + 1} exceeds the configured byte limit`
      );
    }
    pendingParts.push(part);
  };

  const finishBatch = () => {
    if (pendingBatchRows === 0) return;
    batches.push({
      batch: batches.length + 1,
      rowCount: pendingBatchRows,
      firstArchiveId: pendingBatchFirstId,
      lastArchiveId: pendingBatchLastId,
    });
    pendingBatchRows = 0;
  };

  const consumeLine = (line: Buffer) => {
    lineNumber++;
    if (line.length === 0) {
      throw new ArchiveBackupValidationError(`JSONL line ${lineNumber} is empty`);
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(line);
    } catch {
      throw new ArchiveBackupValidationError(`JSONL line ${lineNumber} is not valid UTF-8`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ArchiveBackupValidationError(`JSONL line ${lineNumber} is not valid JSON`);
    }
    const parsed = archiveExportRowSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail =
        issue?.code === 'unrecognized_keys'
          ? 'unexpected field'
          : `${issue?.path.join('.') || 'row'} field`;
      throw new ArchiveBackupValidationError(`JSONL line ${lineNumber} has an invalid ${detail}`);
    }
    const row: ArchiveExportRow = parsed.data;
    if (row.archive_id <= previousArchiveId) {
      throw new ArchiveBackupValidationError(
        `archive_id order is duplicate or non-increasing at JSONL line ${lineNumber}`
      );
    }
    if (rowCount >= limits.maxRows) {
      throw new ArchiveBackupValidationError('Archive row count exceeds the configured limit');
    }

    const payloadDigest = createHash('sha256').update(row.payload, 'utf8').digest('hex');
    if (payloadDigest !== row.checksum) {
      throw new ArchiveBackupValidationError(
        `payload checksum mismatch at archive_id ${row.archive_id}`
      );
    }
    let entries: unknown;
    try {
      entries = JSON.parse(row.payload);
    } catch {
      throw new ArchiveBackupValidationError(
        `payload is not valid JSON at archive_id ${row.archive_id}`
      );
    }
    if (!Array.isArray(entries) || entries.length !== row.row_count) {
      throw new ArchiveBackupValidationError(
        `payload row_count mismatch at archive_id ${row.archive_id}`
      );
    }

    if (pendingBatchRows === 0) pendingBatchFirstId = row.archive_id;
    pendingBatchRows++;
    pendingBatchLastId = row.archive_id;
    rowCount++;
    if (firstArchiveId === null) firstArchiveId = row.archive_id;
    previousArchiveId = row.archive_id;
    lastArchiveId = row.archive_id;
    if (pendingBatchRows === limits.batchSize) finishBatch();
  };

  try {
    for await (const chunk of output) {
      uncompressedBytes += chunk.length;
      if (uncompressedBytes > limits.maxUncompressedBytes) {
        throw new ArchiveBackupValidationError(
          'Uncompressed archive exceeds the configured byte limit'
        );
      }
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        if (newline === -1) {
          addPart(chunk.subarray(offset));
          break;
        }
        addPart(chunk.subarray(offset, newline));
        consumeLine(Buffer.concat(pendingParts, pendingLineBytes));
        pendingParts = [];
        pendingLineBytes = 0;
        offset = newline + 1;
      }
    }
    await completed;
  } catch (error) {
    output.destroy();
    await completed.catch(() => undefined);
    if (error instanceof ArchiveBackupValidationError) throw error;
    if (isAbortError(error))
      throw new ArchiveBackupValidationError('Archive validation exceeded its time limit');
    throw new ArchiveBackupValidationError('Gzip stream is corrupt, truncated, or unreadable');
  }

  if (pendingLineBytes !== 0) {
    throw new ArchiveBackupValidationError('JSONL data is missing its final newline');
  }
  if (hash.digest('hex') !== expectedDigest || compressedBytes === 0) {
    throw new ArchiveBackupValidationError(
      'Archive changed during validation or failed SHA-256 verification'
    );
  }
  finishBatch();

  return { uncompressedBytes, rowCount, firstArchiveId, lastArchiveId, batches };
}

async function assertFileUnchanged(
  path: string,
  original: Awaited<ReturnType<typeof lstat>>
): Promise<void> {
  const current = await lstat(path);
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== original.dev ||
    current.ino !== original.ino ||
    current.size !== original.size ||
    current.mtimeMs !== original.mtimeMs ||
    current.ctimeMs !== original.ctimeMs
  ) {
    throw new ArchiveBackupValidationError('Archive file changed during validation');
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export async function runArchiveBackupCli(
  argv: string[],
  dependencies: ArchiveBackupCliDependencies = {}
): Promise<void> {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    if (name === '--help' || name === '-h') return;
    if (name === '--apply' || name === '--enable-staging-import') {
      if (options.has(name)) {
        throw new ArchiveBackupValidationError(`Repeated option: ${name}`);
      }
      options.set(name, '');
      continue;
    }
    if (name !== '--archive' && name !== '--manifest' && name !== '--target') {
      throw new ArchiveBackupValidationError(`Unknown option: ${name}`);
    }
    if (options.has(name) || !argv[index + 1] || argv[index + 1].startsWith('--')) {
      throw new ArchiveBackupValidationError(`Missing or repeated value for ${name}`);
    }
    options.set(name, argv[++index]);
  }
  const mode = assertImportCliMode({
    apply: options.has('--apply'),
    target: options.get('--target'),
    manuallyEnabled: options.has('--enable-staging-import'),
  });
  const archive = options.get('--archive');
  const manifest = options.get('--manifest');
  if (!archive || !manifest) {
    throw new ArchiveBackupValidationError('Both --archive and --manifest are required');
  }

  const report = await validateArchiveBBackup(archive, manifest);
  const writeStdout = dependencies.writeStdout ?? ((text: string) => process.stdout.write(text));
  if (mode === 'dry-run') {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const staging = readStagingWriterConfig(dependencies.env ?? process.env);
  const sourceRunId = /^snapshot-archives-(\d+)\.jsonl\.gz$/.exec(basename(archive))?.[1];
  if (!sourceRunId) {
    throw new ArchiveBackupValidationError('Archive filename has no source workflow run ID');
  }
  const descriptor: ArchiveBArtifactDescriptor = {
    artifactSha256: report.compressedSha256,
    sourceRunId,
    artifactName: basename(archive),
    compressedBytes: report.compressedBytes,
    uncompressedBytes: report.uncompressedBytes,
    archiveRowCount: report.rowCount,
    encryptionKeyId: staging.encryptionKeyId,
  };

  const client = (dependencies.createStagingClient ?? createStagingTursoClient)(staging);
  let stored: ArchiveBStoreResult;
  try {
    stored = await (dependencies.store ?? storeArchiveBArtifact)(
      client,
      descriptor,
      createReadStream(archive, {
        highWaterMark: 64 * 1024,
        signal: AbortSignal.timeout(DEFAULT_LIMITS.timeoutMs),
      }),
      staging.encryptionKey,
      { target: 'staging', manuallyEnabled: true }
    );
  } finally {
    client.close();
  }

  writeStdout(
    `${JSON.stringify(
      {
        mode: 'staging-import',
        databaseWrites: 'staging-only',
        artifact: report.artifact,
        compressedSha256: report.compressedSha256,
        compressedBytes: report.compressedBytes,
        uncompressedBytes: report.uncompressedBytes,
        rowCount: report.rowCount,
        batchSize: report.batchSize,
        concurrency: report.concurrency,
        stored,
      },
      null,
      2
    )}\n`
  );
}

function readStagingWriterConfig(env: NodeJS.ProcessEnv): StagingWriterConfig & {
  encryptionKey: Buffer;
} {
  const url = env.ARCHIVE_B_STAGING_TURSO_DATABASE_URL?.trim();
  const authToken = env.ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN?.trim();
  const encodedKey = env.ARCHIVE_B_STAGING_ENCRYPTION_KEY_BASE64?.trim();
  const encryptionKeyId = env.ARCHIVE_B_STAGING_ENCRYPTION_KEY_ID?.trim();
  if (!url || !authToken || !encodedKey || !encryptionKeyId) {
    throw new ArchiveBackupValidationError(
      'Staging import requires the dedicated Staging URL, auth token, encryption key, and key ID'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ArchiveBackupValidationError('Staging Turso URL is invalid');
  }
  const host = parsed.hostname.toLowerCase();
  const approvedStagingHost = host === APPROVED_STAGING_TURSO_HOST;
  if (
    !['libsql:', 'https:'].includes(parsed.protocol) ||
    !approvedStagingHost ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new ArchiveBackupValidationError(
      'Turso target is not the approved insight-staging database'
    );
  }
  if (!/^[A-Za-z0-9._-]{1,96}$/.test(encryptionKeyId)) {
    throw new ArchiveBackupValidationError('Staging encryption key ID is invalid');
  }

  const encryptionKey = Buffer.from(encodedKey, 'base64');
  if (encryptionKey.length !== 32 || encryptionKey.toString('base64') !== encodedKey) {
    throw new ArchiveBackupValidationError(
      'Staging encryption key must be canonical base64 for 32 bytes'
    );
  }
  return { url, authToken, encryptionKey, encryptionKeyId };
}

function createStagingTursoClient(config: StagingWriterConfig): Client {
  const deadline = AbortSignal.timeout(DEFAULT_LIMITS.timeoutMs);
  return createClient({
    url: config.url,
    authToken: config.authToken,
    concurrency: 1,
    fetch: createArchiveBStagingFetch(deadline),
  });
}

/** Bound every remote Turso HTTP request and the full write/readback phase. */
export function createArchiveBStagingFetch(
  overallDeadline: AbortSignal,
  requestTimeoutMs = ARCHIVE_B_TURSO_REQUEST_TIMEOUT_MS,
  fetchImplementation: typeof fetch = globalThis.fetch
): typeof fetch {
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new ArchiveBackupValidationError('Turso request timeout must be a positive integer');
  }

  return async (input, init) => {
    const inputSignal = input instanceof Request ? input.signal : undefined;
    const requestDeadline = AbortSignal.timeout(requestTimeoutMs);
    const signals = [overallDeadline, requestDeadline, init?.signal, inputSignal].filter(
      (signal): signal is AbortSignal => signal !== undefined
    );
    const signal = AbortSignal.any(signals);
    if (signal.aborted) throw signal.reason;
    return fetchImplementation(input, { ...init, signal });
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      'Archive B local backup validator (dry-run by default)',
      'Usage: node --import tsx scripts/import-archive-b-snapshot-backup.mts --archive <file.jsonl.gz> --manifest <directory/SHA256SUMS>',
      'Write intent requires --apply --target staging --enable-staging-import.',
      'Writes require dedicated ARCHIVE_B_STAGING_TURSO_* and ARCHIVE_B_STAGING_ENCRYPTION_* configuration.',
      'Only the approved insight-staging Turso database is accepted; Production is impossible.',
      '',
    ].join('\n')
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  if (process.argv.slice(2).some((argument) => argument === '--help' || argument === '-h')) {
    printHelp();
  } else {
    runArchiveBackupCli(process.argv.slice(2)).catch((error: unknown) => {
      const message =
        error instanceof ArchiveBackupValidationError
          ? error.message
          : 'Local Archive B validation failed';
      process.stderr.write(`Archive B backup rejected: ${message}\n`);
      process.exitCode = 1;
    });
  }
}
