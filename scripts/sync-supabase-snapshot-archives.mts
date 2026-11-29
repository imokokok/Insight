/**
 * Copy checksum-verified compressed snapshot archives from the hot Supabase
 * project into the dedicated archive project and prune expired archive rows.
 *
 * Verification contract: every POST to `/rest/v1/snapshot_archives` must return
 * 2xx and the returned rows must match the source `row_count` and `checksum`.
 * `row_count` is a generated column in both projects, so the request body must
 * never send it; the value is verified from the response instead.
 *
 * To check the next scheduled run after a change:
 *   gh run list --workflow supabase-archive-transfer.yml --limit 1
 *   gh run view <run-id> --log
 * A healthy run prints `Snapshot archive transfer complete: ...`. A 4xx in
 * `Upsert target archive batch failed with HTTP ...` means the payload or
 * target schema regressed; 429/5xx and timeouts are retried before failing.
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const BATCH_SIZE = 100;
const MAX_BATCHES = 500;

const sourceChunkSchema = z.object({
  archive_id: z.number().int().positive().safe(),
  kind: z.enum(['price', 'hourly']),
  archive_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  provider: z.string().min(1),
  symbol: z.string().min(1),
  chain_id: z.number().int().nonnegative(),
  row_count: z.number().int().positive().max(100_000),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.string().max(8_000_000),
});

export type SourceArchiveChunk = z.infer<typeof sourceChunkSchema>;

type TransferContext = {
  sourceUrl: string;
  sourceKey: string;
  targetUrl: string;
  targetKey: string;
};

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function requiredUrl(name: string): string {
  const value = requiredEnv(name).replace(/\/$/, '');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') throw new Error(`${name} must use HTTPS`);
  return value;
}

function endpoint(base: string, path: string, params: Record<string, string>): string {
  const url = new URL(`/rest/v1/${path}`, base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function request(
  url: string,
  key: string,
  init: RequestInit,
  label: string
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(60_000),
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          ...init.headers,
        },
      });
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      continue;
    }
    if (response.ok) return response;
    if (![408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(`${label} failed with HTTP ${response.status}`);
    }
    lastError = new Error(`${label} failed with HTTP ${response.status}`);
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw new Error(
    `${label} failed after retries: ${(lastError as Error)?.message ?? 'unknown error'}`
  );
}

async function readPendingChunks(context: TransferContext): Promise<SourceArchiveChunk[]> {
  const response = await request(
    endpoint(context.sourceUrl, 'snapshot_archive_exports', {
      select: 'archive_id,kind,archive_day,provider,symbol,chain_id,row_count,checksum,payload',
      order: 'archive_id.asc',
      limit: String(BATCH_SIZE),
    }),
    context.sourceKey,
    { method: 'GET' },
    'Read source archive batch'
  );
  const body: unknown = await response.json();
  return z.array(sourceChunkSchema).parse(body);
}

export function targetRowsBody(chunks: SourceArchiveChunk[]): string {
  return `[${chunks
    .map((chunk) => {
      const digest = createHash('sha256').update(chunk.payload, 'utf8').digest('hex');
      if (digest !== chunk.checksum) {
        throw new Error(`Source archive checksum mismatch at source ID ${chunk.archive_id}`);
      }
      const entries: unknown = JSON.parse(chunk.payload);
      if (!Array.isArray(entries) || entries.length !== chunk.row_count) {
        throw new Error(`Source archive row count mismatch at source ID ${chunk.archive_id}`);
      }
      // The target schema generates row_count from entries; send no value for
      // that column and verify its generated value in the upsert response.
      const metadata = JSON.stringify({
        kind: chunk.kind,
        archive_day: chunk.archive_day,
        provider: chunk.provider,
        symbol: chunk.symbol,
        chain_id: chunk.chain_id,
        checksum: chunk.checksum,
      });
      // Keep PostgreSQL's original JSONB number text intact. Parsing and
      // serializing entries through JS would round high-precision prices.
      return `${metadata.slice(0, -1)},"entries":${chunk.payload}}`;
    })
    .join(',')}]`;
}

async function upsertTarget(context: TransferContext, chunks: SourceArchiveChunk[]): Promise<void> {
  const response = await request(
    endpoint(context.targetUrl, 'snapshot_archives', {
      on_conflict: 'kind,archive_day,provider,symbol,chain_id',
      select: 'kind,archive_day,provider,symbol,chain_id,row_count,checksum',
    }),
    context.targetKey,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: targetRowsBody(chunks),
    },
    'Upsert target archive batch'
  );
  const returned = z
    .array(
      z.object({
        kind: z.enum(['price', 'hourly']),
        archive_day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        provider: z.string().min(1),
        symbol: z.string().min(1),
        chain_id: z.number().int().nonnegative(),
        row_count: z.number().int().positive(),
        checksum: z.string().regex(/^[a-f0-9]{64}$/),
      })
    )
    .parse(await response.json());
  const expected = new Map(
    chunks.map((chunk) => [
      JSON.stringify([chunk.kind, chunk.archive_day, chunk.provider, chunk.symbol, chunk.chain_id]),
      chunk,
    ])
  );
  if (returned.length !== chunks.length) {
    throw new Error(`Target upsert returned ${returned.length} rows; expected ${chunks.length}`);
  }
  for (const row of returned) {
    const key = JSON.stringify([row.kind, row.archive_day, row.provider, row.symbol, row.chain_id]);
    const chunk = expected.get(key);
    if (!chunk || row.row_count !== chunk.row_count || row.checksum !== chunk.checksum) {
      throw new Error(`Target upsert verification failed for ${row.kind} ${row.archive_day}`);
    }
    expected.delete(key);
  }
  if (expected.size !== 0)
    throw new Error(`Target upsert verified only ${returned.length} source keys`);
}

async function deleteSource(context: TransferContext, chunks: SourceArchiveChunk[]): Promise<void> {
  const ids = chunks.map((chunk) => chunk.archive_id);
  const response = await request(
    endpoint(context.sourceUrl, 'snapshot_archives', {
      archive_id: `in.(${ids.join(',')})`,
      select: 'archive_id',
    }),
    context.sourceKey,
    {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' },
    },
    'Delete verified source archive batch'
  );
  const body: unknown = await response.json();
  const deletedIds = z
    .array(z.object({ archive_id: z.number().int().positive().safe() }))
    .parse(body);
  const expected = new Set(ids);
  if (
    deletedIds.length !== ids.length ||
    deletedIds.some((row) => !expected.delete(row.archive_id)) ||
    expected.size !== 0
  ) {
    throw new Error(
      `Source archive deletion returned ${deletedIds.length} IDs; expected ${ids.length}`
    );
  }
}

async function countExpiredTargetRows(
  context: TransferContext,
  cutoffDay: string
): Promise<number> {
  const response = await request(
    endpoint(context.targetUrl, 'snapshot_archives', {
      select: 'archive_id',
      archive_day: `lt.${cutoffDay}`,
      limit: '1',
    }),
    context.targetKey,
    { method: 'GET', headers: { Prefer: 'count=exact' } },
    'Count expired target archive rows'
  );
  const range = response.headers.get('content-range');
  const match = range?.match(/^(?:\d+-\d+|\*)\/(\d+)$/);
  if (!match) throw new Error('Expired target archive count was not exact');
  return Number(match[1]);
}

async function deleteExpiredTargetRows(
  context: TransferContext,
  cutoffDay: string,
  expectedCount: number
): Promise<number> {
  let deletedCount = 0;
  for (;;) {
    const selected = await request(
      endpoint(context.targetUrl, 'snapshot_archives', {
        select: 'archive_id',
        archive_day: `lt.${cutoffDay}`,
        order: 'archive_id.asc',
        limit: String(BATCH_SIZE),
      }),
      context.targetKey,
      { method: 'GET' },
      'Select expired target archive rows'
    );
    const rows = z
      .array(z.object({ archive_id: z.number().int().positive().safe() }))
      .parse(await selected.json());
    if (rows.length === 0) break;
    const ids = rows.map((row) => row.archive_id);
    const response = await request(
      endpoint(context.targetUrl, 'snapshot_archives', {
        archive_id: `in.(${ids.join(',')})`,
        select: 'archive_id',
      }),
      context.targetKey,
      { method: 'DELETE', headers: { Prefer: 'return=representation' } },
      'Delete expired target archive rows'
    );
    const deleted = z
      .array(z.object({ archive_id: z.number().int().positive().safe() }))
      .parse(await response.json());
    const expectedIds = new Set(ids);
    if (
      deleted.length !== ids.length ||
      deleted.some((row) => !expectedIds.delete(row.archive_id)) ||
      expectedIds.size !== 0
    ) {
      throw new Error(
        `Expired archive deletion returned ${deleted.length} IDs; expected ${ids.length}`
      );
    }
    deletedCount += deleted.length;
  }
  if (deletedCount !== expectedCount) {
    throw new Error(
      `Expired archive cleanup deleted ${deletedCount} rows; predicate count was ${expectedCount}`
    );
  }
  return deletedCount;
}

async function main(): Promise<void> {
  const context: TransferContext = {
    sourceUrl: requiredUrl('SUPABASE_URL'),
    sourceKey: requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
    targetUrl: requiredUrl('SUPABASE_ARCHIVE_URL'),
    targetKey: requiredEnv('SUPABASE_ARCHIVE_SERVICE_ROLE_KEY'),
  };

  let moved = 0;
  let batches = 0;
  for (; batches < MAX_BATCHES; batches++) {
    const chunks = await readPendingChunks(context);
    if (chunks.length === 0) break;
    await upsertTarget(context, chunks);
    await deleteSource(context, chunks);
    moved += chunks.length;
  }

  if (batches === MAX_BATCHES) {
    throw new Error(`Reached the ${MAX_BATCHES}-batch safety limit; rerun to continue safely`);
  }
  const cutoffDay = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expiredCount = await countExpiredTargetRows(context, cutoffDay);
  const expiredDeleted = await deleteExpiredTargetRows(context, cutoffDay, expiredCount);
  console.log(
    `Snapshot archive transfer complete: ${moved} source rows moved in ${batches} batches; ` +
      `expired target rows deleted ${expiredDeleted}/${expiredCount} (cutoff ${cutoffDay}).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
