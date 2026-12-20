import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { link, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

import { z } from 'zod';

const MAX_POSTGRES_INTEGER = 2_147_483_647;

const chunkSchema = z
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
    row_count: z.number().int().positive().max(100_000),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    payload: z.string().max(8_000_000),
  })
  .strict();

export const DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS = Object.freeze({
  maxCompressedBytes: 64 * 1024 * 1024,
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024,
  maxRows: 250_000,
  maxJsonlLineBytes: 8_000_000 * 8 + 4_096,
  maxPageResponseBytes: 64 * 1024 * 1024,
  pageSize: 100,
  requestTimeoutMs: 60_000,
});

export type SnapshotArchiveBackupLimits = {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxRows: number;
  maxJsonlLineBytes: number;
  maxPageResponseBytes: number;
  pageSize: number;
  requestTimeoutMs: number;
};

export class SnapshotArchiveBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotArchiveBackupError';
  }
}

export type SnapshotArchiveBackupResult = {
  rowCount: number;
  lastArchiveId: number;
  compressedBytes: number;
  uncompressedBytes: number;
};

export async function createSnapshotArchiveBackup(options: {
  baseUrl: string;
  serviceKey: string;
  destination: string;
  fetchImpl?: typeof fetch;
  limits?: Partial<SnapshotArchiveBackupLimits>;
}): Promise<SnapshotArchiveBackupResult> {
  const baseUrl = validateSupabaseArchiveUrl(options.baseUrl);
  if (!options.serviceKey.trim())
    throw new SnapshotArchiveBackupError('Missing archive service key');
  if (!options.destination.trim())
    throw new SnapshotArchiveBackupError('Missing archive destination');
  const limits = normalizeLimits(options.limits);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const gzip = createGzip({ level: 9 });
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let rowCount = 0;
  let cursor = 0;
  const partialPath = `${options.destination}.${randomUUID()}.partial`;
  let partialCreated = false;
  let partialCreateError: NodeJS.ErrnoException | undefined;
  let pipelineFinished = false;

  const compressedLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressedBytes += chunk.byteLength;
      if (compressedBytes > limits.maxCompressedBytes) {
        callback(
          new SnapshotArchiveBackupError('Compressed archive exceeds the configured byte limit')
        );
        return;
      }
      callback(null, chunk);
    },
  });
  const output = createWriteStream(partialPath, { flags: 'wx', mode: 0o600 });
  output.once('open', () => {
    partialCreated = true;
  });
  output.once('error', (error: NodeJS.ErrnoException) => {
    if (!partialCreated) partialCreateError = error;
  });
  const completed = pipeline(gzip, compressedLimit, output);
  completed.catch(() => undefined);

  try {
    // Do not issue source requests unless this run exclusively created its temporary output.
    await once(output, 'open');
    for (;;) {
      const url = new URL('/rest/v1/snapshot_archive_exports', baseUrl);
      url.searchParams.set(
        'select',
        'archive_id,kind,archive_day,provider,symbol,chain_id,row_count,checksum,payload'
      );
      url.searchParams.set('order', 'archive_id.asc');
      url.searchParams.set('archive_id', `gt.${cursor}`);
      url.searchParams.set('limit', String(limits.pageSize));

      let response: Response;
      try {
        response = await fetchImpl(url, {
          headers: {
            apikey: options.serviceKey,
            Authorization: `Bearer ${options.serviceKey}`,
          },
          signal: AbortSignal.timeout(limits.requestTimeoutMs),
        });
      } catch (error) {
        if (isAbortError(error)) {
          throw new SnapshotArchiveBackupError('Archive backup page request timed out');
        }
        throw new SnapshotArchiveBackupError('Archive backup page request failed');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new SnapshotArchiveBackupError(
          `Archive backup read failed with HTTP ${response.status}`
        );
      }

      const page: unknown = await readLimitedJsonResponse(response, limits.maxPageResponseBytes);
      let rows: z.infer<typeof chunkSchema>[];
      try {
        rows = z.array(chunkSchema).parse(page);
      } catch {
        throw new SnapshotArchiveBackupError('Archive backup page failed schema validation');
      }
      if (rows.length > limits.pageSize) {
        throw new SnapshotArchiveBackupError(
          'Archive backup page exceeded its configured row limit'
        );
      }
      if (rows.length === 0) break;
      if (rowCount + rows.length > limits.maxRows) {
        throw new SnapshotArchiveBackupError('Archive backup exceeds the configured row limit');
      }

      for (const row of rows) {
        if (row.archive_id <= cursor) {
          throw new SnapshotArchiveBackupError('Archive backup cursor did not advance');
        }
        const digest = createHash('sha256').update(row.payload, 'utf8').digest('hex');
        let entries: unknown;
        try {
          entries = JSON.parse(row.payload);
        } catch {
          throw new SnapshotArchiveBackupError(
            `Archive payload is not valid JSON at archive ID ${row.archive_id}`
          );
        }
        if (
          digest !== row.checksum ||
          !Array.isArray(entries) ||
          entries.length !== row.row_count
        ) {
          throw new SnapshotArchiveBackupError(
            `Archive backup validation failed at archive ID ${row.archive_id}`
          );
        }

        const line = `${JSON.stringify(row)}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (lineBytes > limits.maxJsonlLineBytes) {
          throw new SnapshotArchiveBackupError(
            `Archive JSONL line exceeded its configured byte limit at archive ID ${row.archive_id}`
          );
        }
        if (lineBytes > limits.maxUncompressedBytes - uncompressedBytes) {
          throw new SnapshotArchiveBackupError(
            'Uncompressed archive exceeds the configured byte limit'
          );
        }
        uncompressedBytes += lineBytes;
        if (!gzip.write(line)) await once(gzip, 'drain');
        cursor = row.archive_id;
        rowCount++;
      }
    }

    gzip.end();
    await completed;
    pipelineFinished = true;
    try {
      await link(partialPath, options.destination);
    } catch (error) {
      if (hasErrorCode(error, 'EEXIST')) {
        throw new SnapshotArchiveBackupError(
          'Archive backup destination already exists; refusing to overwrite it'
        );
      }
      throw error;
    }
    try {
      await unlink(partialPath);
      partialCreated = false;
    } catch {
      // The final name already points to the complete, closed file. A leftover
      // temporary hard link is safe and can be removed independently.
    }
    return { rowCount, lastArchiveId: cursor, compressedBytes, uncompressedBytes };
  } catch (error) {
    if (!pipelineFinished) {
      const failure = error instanceof Error ? error : new Error('Unknown archive backup failure');
      gzip.destroy(failure);
      compressedLimit.destroy(failure);
      output.destroy(failure);
    }
    await completed.catch(() => undefined);

    if (partialCreated) {
      try {
        await unlink(partialPath);
      } catch {
        throw new SnapshotArchiveBackupError(
          'Archive backup failed and its partial output could not be removed'
        );
      }
    }
    if (partialCreateError?.code === 'EEXIST') {
      throw new SnapshotArchiveBackupError(
        'Archive backup temporary output already exists; refusing to overwrite it'
      );
    }
    if (error instanceof SnapshotArchiveBackupError) throw error;
    throw new SnapshotArchiveBackupError('Archive backup failed; partial output was removed');
  }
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

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new SnapshotArchiveBackupError(`Missing required environment variable ${name}`);
  return value;
}

function validateSupabaseArchiveUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new SnapshotArchiveBackupError('SUPABASE_ARCHIVE_URL is invalid');
  }
  if (parsed.protocol !== 'https:') {
    throw new SnapshotArchiveBackupError('SUPABASE_ARCHIVE_URL must use HTTPS');
  }
  return parsed.toString();
}

function normalizeLimits(
  overrides: Partial<SnapshotArchiveBackupLimits> = {}
): SnapshotArchiveBackupLimits {
  const limits = { ...DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new SnapshotArchiveBackupError(`Invalid positive integer limit: ${name}`);
    }
  }
  return limits;
}

async function readLimitedJsonResponse(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isSafeInteger(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SnapshotArchiveBackupError(
      'Archive backup page exceeds the configured response byte limit'
    );
  }
  if (!response.body)
    throw new SnapshotArchiveBackupError('Archive backup page has no response body');

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let responseBytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - responseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SnapshotArchiveBackupError(
          'Archive backup page exceeds the configured response byte limit'
        );
      }
      responseBytes += value.byteLength;
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        throw new SnapshotArchiveBackupError('Archive backup page is not valid UTF-8');
      }
    }

    try {
      text += decoder.decode();
    } catch {
      throw new SnapshotArchiveBackupError('Archive backup page is not valid UTF-8');
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new SnapshotArchiveBackupError('Archive backup page is not valid JSON');
    }
  } finally {
    text = '';
    reader.releaseLock();
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export async function runSnapshotArchiveBackup(
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const result = await createSnapshotArchiveBackup({
    baseUrl: requiredEnv(env, 'SUPABASE_ARCHIVE_URL'),
    serviceKey: requiredEnv(env, 'SUPABASE_ARCHIVE_SERVICE_ROLE_KEY'),
    destination: requiredEnv(env, 'ARCHIVE_BACKUP_PATH'),
  });
  process.stdout.write(
    `Snapshot archive backup complete: ${result.rowCount} rows, ` +
      `${result.compressedBytes} compressed bytes, last archive ID ${result.lastArchiveId}.\n`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runSnapshotArchiveBackup().catch((error: unknown) => {
    const message =
      error instanceof SnapshotArchiveBackupError
        ? error.message
        : 'Archive backup failed; no partial output was retained';
    process.stderr.write(`Snapshot archive backup rejected: ${message}\n`);
    process.exitCode = 1;
  });
}
