import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { targetRowsBody, type SourceArchiveChunk } from '../sync-supabase-snapshot-archives.mts';

function makeChunk(
  entries: unknown[],
  overrides: Partial<SourceArchiveChunk> = {}
): SourceArchiveChunk {
  const payload = JSON.stringify(entries);
  return {
    archive_id: 1,
    kind: 'price',
    archive_day: '2026-11-01',
    provider: 'chainlink',
    symbol: 'ETH',
    chain_id: 1,
    row_count: entries.length,
    checksum: createHash('sha256').update(payload, 'utf8').digest('hex'),
    payload,
    ...overrides,
  };
}

test('archive upsert payload omits the generated row_count column', () => {
  const body = targetRowsBody([makeChunk([{ id: 1, price: 123.45 }])]);
  const rows = JSON.parse(body) as Record<string, unknown>[];

  assert.equal(body.includes('"row_count"'), false);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'archive_day',
    'chain_id',
    'checksum',
    'entries',
    'kind',
    'provider',
    'symbol',
  ]);
  assert.equal((rows[0].entries as unknown[]).length, 1);
});

test('archive upsert keeps the source JSONB number text intact', () => {
  const payload = '[{"id":1,"price":12345678901234567890.12345678}]';
  const chunk = makeChunk([], { payload, row_count: 1 });
  chunk.checksum = createHash('sha256').update(payload, 'utf8').digest('hex');

  const body = targetRowsBody([chunk]);

  // Re-serializing through JS would round this value; the raw payload must win.
  assert.ok(body.includes(`"entries":${payload}`));
});

test('archive upsert rejects a row-count mismatch before the request', () => {
  assert.throws(
    () => targetRowsBody([makeChunk([{ id: 1 }], { row_count: 2 })]),
    /row count mismatch/
  );
});

test('archive upsert rejects a checksum mismatch before the request', () => {
  assert.throws(
    () => targetRowsBody([makeChunk([{ id: 1 }], { checksum: '0'.repeat(64) })]),
    /checksum mismatch/
  );
});
