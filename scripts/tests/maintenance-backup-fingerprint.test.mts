import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fingerprintOrderedRows } from '../maintenance/backup-fingerprint.mjs';

async function* asAsyncIterable(values: readonly unknown[]): AsyncGenerator<unknown> {
  for (const value of values) {
    yield value;
  }
}

test('fingerprint reports count and first/last composite key boundaries for an ordered stream', async () => {
  const result = await fingerprintOrderedRows(
    asAsyncIterable([
      { id: 1, observed_at: '2026-12-01T00:00:00Z', value: { b: 2, a: 1 } },
      { id: 2, observed_at: '2026-12-01T00:30:00Z', value: { a: 3, b: 4 } },
    ]),
    ['id', 'observed_at']
  );

  assert.equal(result.rowCount, 2);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.firstPrimaryKey, [1, '2026-12-01T00:00:00Z']);
  assert.deepEqual(result.lastPrimaryKey, [2, '2026-12-01T00:30:00Z']);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.firstPrimaryKey));
});

test('fingerprints are stable when JSON object keys are inserted in a different order', async () => {
  const first = await fingerprintOrderedRows(
    asAsyncIterable([{ id: 'a', data: { z: 1, a: [true, null] } }]),
    ['id']
  );
  const second = await fingerprintOrderedRows(
    asAsyncIterable([{ data: { a: [true, null], z: 1 }, id: 'a' }]),
    ['id']
  );

  assert.equal(first.sha256, second.sha256);
});

test('fingerprints change when the ordered row stream changes', async () => {
  const ascending = await fingerprintOrderedRows(
    asAsyncIterable([
      { id: 1, value: 'a' },
      { id: 2, value: 'b' },
    ]),
    ['id']
  );
  const reversed = await fingerprintOrderedRows(
    asAsyncIterable([
      { id: 2, value: 'b' },
      { id: 1, value: 'a' },
    ]),
    ['id']
  );

  assert.notEqual(ascending.sha256, reversed.sha256);
  assert.notDeepEqual(ascending.firstPrimaryKey, reversed.firstPrimaryKey);
});

test('empty streams have a versioned digest and null primary-key boundaries', async () => {
  const result = await fingerprintOrderedRows(asAsyncIterable([]), ['id']);

  assert.equal(result.rowCount, 0);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(result.sha256, '');
  assert.equal(result.firstPrimaryKey, null);
  assert.equal(result.lastPrimaryKey, null);
});

test('fingerprint rejects an empty or unsafe primary-key definition', async () => {
  const rows = asAsyncIterable([{ id: 1 }]);
  await assert.rejects(fingerprintOrderedRows(rows, []), /non-empty array/i);
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: 1 }]), ['id;drop']),
    /SQL identifiers/i
  );
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: 1 }]), ['id', 'id']),
    /duplicate/i
  );
  const sparseColumns = ['id', 'other'];
  delete sparseColumns[0];
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: 1 }]), sparseColumns),
    /holes/i
  );
});

test('fingerprint rejects rows with absent, null, duplicate, or non-JSON primary keys', async () => {
  await assert.rejects(fingerprintOrderedRows(asAsyncIterable([{ other: 1 }]), ['id']), /missing/i);
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: null }]), ['id']),
    /null primary-key/i
  );
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: 1 }, { id: 1 }]), ['id']),
    /adjacent duplicate primary key/i
  );
  await assert.rejects(
    fingerprintOrderedRows(asAsyncIterable([{ id: 1, value: Number.NaN }]), ['id']),
    /finite JSON numbers/i
  );
});

test('fingerprint rejects cyclic rows and rows with accessors', async () => {
  const cyclic: { id: number; self?: unknown } = { id: 1 };
  cyclic.self = cyclic;
  await assert.rejects(fingerprintOrderedRows(asAsyncIterable([cyclic]), ['id']), /cyclic/i);

  const row = Object.defineProperty({ id: 1 }, 'value', {
    enumerable: true,
    get: () => 'not-allowed',
  });
  await assert.rejects(fingerprintOrderedRows(asAsyncIterable([row]), ['id']), /accessors/i);
});
