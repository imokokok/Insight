import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

import {
  DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS,
  SnapshotArchiveBackupError,
  createSnapshotArchiveBackup,
} from '../backup-supabase-snapshot-archives.mts';
import { DEFAULT_LIMITS } from '../import-archive-b-snapshot-backup.mts';

type TestContext = { after(callback: () => void): void };

function syntheticRow(archiveId: number, payload = '[{"value":"synthetic"}]') {
  return {
    archive_id: archiveId,
    kind: 'price' as const,
    archive_day: '2026-12-09',
    provider: 'synthetic-provider',
    symbol: 'SYN',
    chain_id: 1,
    row_count: 1,
    checksum: createHash('sha256').update(payload, 'utf8').digest('hex'),
    payload,
  };
}

async function destinationFor(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'archive-b-export-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'snapshot-archives-123.jsonl.gz');
}

async function assertNoPartialFiles(destination: string): Promise<void> {
  const entries = await readdir(dirname(destination));
  assert.equal(
    entries.some((entry) => entry.endsWith('.partial')),
    false
  );
}

function pagedFetch(rows: ReturnType<typeof syntheticRow>[], cursors: number[] = []): typeof fetch {
  return async (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input.toString());
    const after = Number(url.searchParams.get('archive_id')?.slice('gt.'.length));
    const limit = Number(url.searchParams.get('limit'));
    cursors.push(after);
    const page = rows.filter((row) => row.archive_id > after).slice(0, limit);
    return new Response(JSON.stringify(page), { status: 200 });
  };
}

const baseOptions = (destination: string, fetchImpl: typeof fetch) => ({
  baseUrl: 'https://synthetic-archive.invalid',
  serviceKey: 'synthetic-service-key',
  destination,
  fetchImpl,
});

test('producer limits match importer package, row, and line boundaries', () => {
  assert.equal(
    DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS.maxCompressedBytes,
    DEFAULT_LIMITS.maxCompressedBytes
  );
  assert.equal(
    DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS.maxUncompressedBytes,
    DEFAULT_LIMITS.maxUncompressedBytes
  );
  assert.equal(DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS.maxRows, DEFAULT_LIMITS.maxRows);
  assert.equal(
    DEFAULT_SNAPSHOT_ARCHIVE_BACKUP_LIMITS.maxJsonlLineBytes,
    DEFAULT_LIMITS.maxJsonlLineBytes
  );
});

test('exports ordered synthetic pages and reports bounded package metadata', async (t) => {
  const destination = await destinationFor(t);
  const rows = [syntheticRow(10), syntheticRow(11), syntheticRow(12)];
  const cursors: number[] = [];
  const result = await createSnapshotArchiveBackup({
    ...baseOptions(destination, pagedFetch(rows, cursors)),
    limits: { pageSize: 2 },
  });

  const compressed = await readFile(destination);
  const decodedRows = gunzipSync(compressed)
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(decodedRows, rows);
  assert.deepEqual(cursors, [0, 11, 12]);
  assert.deepEqual(result, {
    rowCount: 3,
    lastArchiveId: 12,
    compressedBytes: compressed.byteLength,
    uncompressedBytes: Buffer.byteLength(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`),
  });
  await assertNoPartialFiles(destination);
});

test('decodes a multibyte UTF-8 character split across bounded response chunks', async (t) => {
  const destination = await destinationFor(t);
  const row = syntheticRow(1, '[{"value":"雪🧪"}]');
  const encoded = Buffer.from(JSON.stringify([row]), 'utf8');
  const splitAt = encoded.indexOf(Buffer.from('雪', 'utf8')) + 1;
  const fetchImpl: typeof fetch = async (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input.toString());
    if (url.searchParams.get('archive_id') !== 'gt.0') return new Response('[]', { status: 200 });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded.subarray(0, splitAt));
          controller.enqueue(encoded.subarray(splitAt));
          controller.close();
        },
      }),
      { status: 200 }
    );
  };

  const result = await createSnapshotArchiveBackup({
    ...baseOptions(destination, fetchImpl),
  });
  const decoded = gunzipSync(await readFile(destination))
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(result.rowCount, 1);
  assert.equal(decoded[0].payload, '[{"value":"雪🧪"}]');
  await assertNoPartialFiles(destination);
});

test('does not expose the destination until the complete gzip is ready', async (t) => {
  const destination = await destinationFor(t);
  const row = syntheticRow(1);
  let notifyFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    notifyFetchStarted = resolve;
  });
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  const fetchImpl: typeof fetch = async (input) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input.toString());
    if (url.searchParams.get('archive_id') !== 'gt.0') return new Response('[]', { status: 200 });
    notifyFetchStarted();
    await fetchGate;
    return new Response(JSON.stringify([row]), { status: 200 });
  };
  const pending = createSnapshotArchiveBackup({ ...baseOptions(destination, fetchImpl) });

  await fetchStarted;
  try {
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    assert.equal(
      (await readdir(dirname(destination))).filter((entry) => entry.endsWith('.partial')).length,
      1
    );
  } finally {
    releaseFetch();
  }
  await pending;
  await readFile(destination);
  await assertNoPartialFiles(destination);
});

test('rejects producer rows that differ from importer schema bounds', async (t) => {
  const base = syntheticRow(1);
  const invalidRows = [
    { ...base, archive_day: '2026-02-30' },
    { ...base, chain_id: 2_147_483_648 },
    { ...base, extra_column: 'synthetic-only' },
  ];

  for (const row of invalidRows) {
    const destination = await destinationFor(t);
    await assert.rejects(
      createSnapshotArchiveBackup({
        ...baseOptions(destination, pagedFetch([row])),
      }),
      /schema validation/
    );
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    await assertNoPartialFiles(destination);
  }
});

test('rejects aggregate row overflow and removes partial output', async (t) => {
  const destination = await destinationFor(t);
  const rows = [syntheticRow(1), syntheticRow(2), syntheticRow(3)];

  await assert.rejects(
    createSnapshotArchiveBackup({
      ...baseOptions(destination, pagedFetch(rows)),
      limits: { maxRows: 2, pageSize: 2 },
    }),
    /configured row limit/
  );
  await assert.rejects(readFile(destination), { code: 'ENOENT' });
  await assertNoPartialFiles(destination);
});

test('rejects compressed, uncompressed, and line byte overflows and removes partial output', async (t) => {
  const row = syntheticRow(1);
  for (const limits of [
    { maxCompressedBytes: 1 },
    { maxUncompressedBytes: 1 },
    { maxJsonlLineBytes: 1 },
  ]) {
    const destination = await destinationFor(t);
    await assert.rejects(
      createSnapshotArchiveBackup({ ...baseOptions(destination, pagedFetch([row])), limits }),
      SnapshotArchiveBackupError
    );
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    await assertNoPartialFiles(destination);
  }
});

test('caps a Supabase page before JSON parsing and removes partial output', async (t) => {
  const destination = await destinationFor(t);
  const fetchImpl: typeof fetch = async () => new Response(Buffer.alloc(17, 0x61), { status: 200 });

  await assert.rejects(
    createSnapshotArchiveBackup({
      ...baseOptions(destination, fetchImpl),
      limits: { maxPageResponseBytes: 16 },
    }),
    /response byte limit/
  );
  await assert.rejects(readFile(destination), { code: 'ENOENT' });
  await assertNoPartialFiles(destination);
});

test('refuses an existing destination and preserves its contents', async (t) => {
  const destination = await destinationFor(t);
  const sentinel = Buffer.from('pre-existing synthetic file');
  await writeFile(destination, sentinel, { flag: 'wx' });

  await assert.rejects(
    createSnapshotArchiveBackup({
      ...baseOptions(destination, pagedFetch([syntheticRow(1)])),
    }),
    /already exists; refusing to overwrite/
  );
  assert.deepEqual(await readFile(destination), sentinel);
  assert.deepEqual(await readdir(dirname(destination)), ['snapshot-archives-123.jsonl.gz']);
});
