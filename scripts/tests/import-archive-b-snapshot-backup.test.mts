import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  ArchiveBackupValidationError,
  DEFAULT_LIMITS,
  assertStagingImportGate,
  idempotencyKeyFor,
  validateArchiveBBackup,
} from '../import-archive-b-snapshot-backup.mts';

// Every payload in this suite is generated from tiny synthetic fixture values.
type FixtureTestContext = { after(callback: () => void): void };

test('validates a synthetic JSONL gzip export and reports bounded dry-run batches', async (t) => {
  const rows = [syntheticRow(41), syntheticRow(42), syntheticRow(43)];
  const fixture = await writeFixture(t, rows);

  const report = await validateArchiveBBackup(fixture.archive, fixture.manifest, { batchSize: 2 });

  assert.equal(report.mode, 'dry-run');
  assert.equal(report.databaseWrites, 'disabled');
  assert.equal(report.rowCount, 3);
  assert.equal(report.firstArchiveId, 41);
  assert.equal(report.lastArchiveId, 43);
  assert.equal(report.concurrency, 1);
  assert.equal(report.idempotencyKeyStrategy, 'archive-b:<archive_id>');
  assert.deepEqual(report.batches, [
    { batch: 1, rowCount: 2, firstArchiveId: 41, lastArchiveId: 42 },
    { batch: 2, rowCount: 1, firstArchiveId: 43, lastArchiveId: 43 },
  ]);
});

test('rejects a malformed SHA256SUMS manifest before parsing rows', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(1)]);
  await writeFile(fixture.manifest, `${'0'.repeat(64)} *another-file.jsonl.gz\n`);

  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest),
    /SHA256SUMS record is malformed or names another file/
  );
});

test('rejects compressed bytes that do not match the SHA256SUMS digest', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(1)]);
  await writeFile(fixture.archive, Buffer.from('changed after manifest generation'));

  await assert.rejects(validateArchiveBBackup(fixture.archive, fixture.manifest), /SHA-256/);
});

test('rejects a gzip stream with an invalid trailer', async (t) => {
  const gzip = gzipSync(Buffer.from(`${JSON.stringify(syntheticRow(1))}\n`, 'utf8'));
  gzip[gzip.length - 8] ^= 0xff;
  const fixture = await writeFixtureBytes(t, gzip);

  await assert.rejects(validateArchiveBBackup(fixture.archive, fixture.manifest), /Gzip stream/);
});

test('rejects a row whose payload checksum is incorrect', async (t) => {
  const row = { ...syntheticRow(1), checksum: '0'.repeat(64) };
  const fixture = await writeFixture(t, [row]);

  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest),
    /payload checksum mismatch/
  );
});

test('rejects duplicate and out-of-order archive IDs', async (t) => {
  const duplicate = await writeFixture(t, [syntheticRow(9), syntheticRow(9)]);
  await assert.rejects(
    validateArchiveBBackup(duplicate.archive, duplicate.manifest),
    /duplicate or non-increasing/
  );

  const outOfOrder = await writeFixture(t, [syntheticRow(10), syntheticRow(8)]);
  await assert.rejects(
    validateArchiveBBackup(outOfOrder.archive, outOfOrder.manifest),
    /duplicate or non-increasing/
  );
});

test('rejects schema, payload JSON, and row_count mismatches', async (t) => {
  const extraField = await writeFixture(t, [{ ...syntheticRow(1), unexpected: true }]);
  await assert.rejects(
    validateArchiveBBackup(extraField.archive, extraField.manifest),
    /invalid unexpected field/
  );

  const invalidPayload = await writeFixture(t, [syntheticRow(2, 'not-json')]);
  await assert.rejects(
    validateArchiveBBackup(invalidPayload.archive, invalidPayload.manifest),
    /payload is not valid JSON/
  );

  const wrongCount = await writeFixture(t, [{ ...syntheticRow(3), row_count: 2 }]);
  await assert.rejects(
    validateArchiveBBackup(wrongCount.archive, wrongCount.manifest),
    /payload row_count mismatch/
  );
});

test('accepts exact configured byte and row boundaries and rejects one-under limits', async (t) => {
  const rows = [syntheticRow(20), syntheticRow(21)];
  const uncompressed = Buffer.from(
    `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    'utf8'
  );
  const compressed = gzipSync(uncompressed);
  const fixture = await writeFixtureBytes(t, compressed);
  const lineLimit = Math.max(...rows.map((row) => Buffer.byteLength(JSON.stringify(row), 'utf8')));
  const exact = {
    maxCompressedBytes: compressed.byteLength,
    maxUncompressedBytes: uncompressed.byteLength,
    maxJsonlLineBytes: lineLimit,
    maxRows: rows.length,
    batchSize: 1,
    timeoutMs: DEFAULT_LIMITS.timeoutMs,
    maxManifestBytes: DEFAULT_LIMITS.maxManifestBytes,
  };

  const report = await validateArchiveBBackup(fixture.archive, fixture.manifest, exact);
  assert.equal(report.rowCount, 2);
  assert.equal(report.batches.length, 2);

  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest, {
      ...exact,
      maxCompressedBytes: compressed.byteLength - 1,
    }),
    /Compressed archive exceeds/
  );
  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest, {
      ...exact,
      maxUncompressedBytes: uncompressed.byteLength - 1,
    }),
    /Uncompressed archive exceeds/
  );
  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest, {
      ...exact,
      maxJsonlLineBytes: lineLimit - 1,
    }),
    /JSONL line .* exceeds/
  );
  await assert.rejects(
    validateArchiveBBackup(fixture.archive, fixture.manifest, {
      ...exact,
      maxRows: rows.length - 1,
    }),
    /Archive row count exceeds/
  );
});

test('is deterministic across reruns and keeps the same archive idempotency key', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(70), syntheticRow(71)]);

  const first = await validateArchiveBBackup(fixture.archive, fixture.manifest);
  const second = await validateArchiveBBackup(fixture.archive, fixture.manifest);

  assert.deepEqual(second, first);
  assert.equal(idempotencyKeyFor(70), 'archive-b:70');
  assert.equal(idempotencyKeyFor(first.firstArchiveId!), idempotencyKeyFor(second.firstArchiveId!));
  assert.throws(() => idempotencyKeyFor(0), ArchiveBackupValidationError);
});

test('future import authorization requires explicit Staging and manual enablement', () => {
  assert.throws(() => assertStagingImportGate(undefined, true), /explicit Staging target/);
  assert.throws(() => assertStagingImportGate('production', true), /explicit Staging target/);
  assert.throws(() => assertStagingImportGate('staging', false), /manual enablement/);
  assert.doesNotThrow(() => assertStagingImportGate('staging', true));
});

function syntheticRow(archiveId: number, payload?: string) {
  const entries = payload ?? JSON.stringify([{ synthetic_fixture: archiveId }]);
  return {
    archive_id: archiveId,
    kind: 'price',
    archive_day: '2026-01-02',
    provider: 'synthetic-provider',
    symbol: 'SYNTH/UNIT',
    chain_id: 1,
    row_count: 1,
    checksum: createHash('sha256').update(entries, 'utf8').digest('hex'),
    payload: entries,
  };
}

async function writeFixture(t: FixtureTestContext, rows: object[]) {
  const contents = Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return writeFixtureBytes(t, gzipSync(contents));
}

async function writeFixtureBytes(t: FixtureTestContext, archiveBytes: Buffer) {
  const directory = await mkdtemp(join(tmpdir(), 'archive-b-synthetic-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fileName = 'snapshot-archives-12345.jsonl.gz';
  const archive = join(directory, fileName);
  const manifest = join(directory, 'SHA256SUMS');
  await writeFile(archive, archiveBytes);
  const digest = createHash('sha256').update(archiveBytes).digest('hex');
  await writeFile(manifest, `${digest} *${fileName}\n`);
  return { archive, manifest };
}
