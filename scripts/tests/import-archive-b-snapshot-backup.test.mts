import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  ARCHIVE_B_TURSO_REQUEST_TIMEOUT_MS,
  DEFAULT_LIMITS,
  createArchiveBStagingFetch,
  assertImportCliMode,
  assertStagingImportGate,
  runArchiveBackupCli,
  validateArchiveBBackup,
} from '../import-archive-b-snapshot-backup.mts';

import type { Client } from '@libsql/client/web';

// Every payload in this suite is generated from tiny synthetic fixture values.
type FixtureTestContext = { after(callback: () => void): void };

test('validates a synthetic JSONL gzip export and reports bounded dry-run batches', async (t) => {
  const rows = [syntheticRow(41), syntheticRow(42), syntheticRow(43)];
  const fixture = await writeFixture(t, rows);

  const report = await validateArchiveBBackup(fixture.archive, fixture.manifest, { batchSize: 2 });

  assert.equal(report.mode, 'dry-run');
  assert.equal(report.databaseWrites, 'disabled');
  assert.equal(report.compressedSha256, fixture.digest);
  assert.equal(report.rowCount, 3);
  assert.equal(report.firstArchiveId, 41);
  assert.equal(report.lastArchiveId, 43);
  assert.equal(report.concurrency, 1);
  assert.equal(report.idempotencyKeyStrategy, 'artifact_sha256:chunk_index');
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

test('is deterministic across reruns and keeps the same package idempotency strategy', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(70), syntheticRow(71)]);

  const first = await validateArchiveBBackup(fixture.archive, fixture.manifest);
  const second = await validateArchiveBBackup(fixture.archive, fixture.manifest);

  assert.deepEqual(second, first);
  assert.equal(second.idempotencyKeyStrategy, 'artifact_sha256:chunk_index');
});

test('import authorization requires explicit Staging and manual enablement', () => {
  assert.throws(() => assertStagingImportGate(undefined, true), /explicit Staging target/);
  assert.throws(() => assertStagingImportGate('production', true), /explicit Staging target/);
  assert.throws(() => assertStagingImportGate('staging', false), /manual enablement/);
  assert.doesNotThrow(() => assertStagingImportGate('staging', true));
});

test('CLI defaults to dry-run and rejects write flags without explicit apply', () => {
  assert.equal(
    assertImportCliMode({ apply: false, target: undefined, manuallyEnabled: false }),
    'dry-run'
  );
  assert.throws(
    () => assertImportCliMode({ apply: false, target: 'staging', manuallyEnabled: true }),
    /require explicit --apply/
  );
});

test('CLI rejects Production and requires Staging plus manual enablement', () => {
  assert.throws(
    () => assertImportCliMode({ apply: true, target: 'production', manuallyEnabled: true }),
    /explicit Staging target/
  );
  assert.throws(
    () => assertImportCliMode({ apply: true, target: 'staging', manuallyEnabled: false }),
    /manual enablement/
  );
  assert.equal(
    assertImportCliMode({ apply: true, target: 'staging', manuallyEnabled: true }),
    'staging-import'
  );
});

test('CLI default dry-run never constructs a client or reads Staging credentials', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(111)]);
  let clientConstructed = false;
  let output = '';

  await runArchiveBackupCli(['--archive', fixture.archive, '--manifest', fixture.manifest], {
    env: {},
    createStagingClient: () => {
      clientConstructed = true;
      throw new Error('dry-run must not create a Turso client');
    },
    writeStdout: (text) => (output += text),
  });

  assert.equal(clientConstructed, false);
  assert.equal(JSON.parse(output).databaseWrites, 'disabled');
});

test('CLI Staging writer uses only the approved identity and explicit manual gate', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(112)]);
  const key = Buffer.alloc(32, 0x42);
  const env = {
    ARCHIVE_B_STAGING_TURSO_DATABASE_URL:
      'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
    ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN: 'synthetic-staging-token',
    ARCHIVE_B_STAGING_ENCRYPTION_KEY_BASE64: key.toString('base64'),
    ARCHIVE_B_STAGING_ENCRYPTION_KEY_ID: 'synthetic-key-v1',
    TURSO_PRICE_DATABASE_URL: 'libsql://insight-production-acme.turso.io',
    TURSO_PRICE_AUTH_TOKEN: 'synthetic-production-token',
  };
  let clientClosed = false;
  let output = '';
  let storeCalls = 0;
  const client = { close: () => (clientClosed = true) } as unknown as Client;

  await runArchiveBackupCli(
    [
      '--archive',
      fixture.archive,
      '--manifest',
      fixture.manifest,
      '--apply',
      '--target',
      'staging',
      '--enable-staging-import',
    ],
    {
      env,
      createStagingClient: (config) => {
        assert.equal(config.url, env.ARCHIVE_B_STAGING_TURSO_DATABASE_URL);
        assert.equal(config.authToken, env.ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN);
        return client;
      },
      store: async (_client, descriptor, source, encryptionKey, authorization) => {
        storeCalls++;
        assert.equal(descriptor.sourceRunId, '12345');
        assert.equal(descriptor.archiveRowCount, 1);
        assert.deepEqual(encryptionKey, key);
        assert.deepEqual(authorization, { target: 'staging', manuallyEnabled: true });
        const parts: Buffer[] = [];
        for await (const part of source) parts.push(Buffer.from(part));
        assert.deepEqual(Buffer.concat(parts), await readFile(fixture.archive));
        return {
          artifactSha256: descriptor.artifactSha256,
          status: 'complete',
          compressedBytes: descriptor.compressedBytes,
          chunkCount: 1,
          manifestInserted: 1,
          insertedChunks: 1,
          existingChunksVerified: 0,
          completionUpdated: 1,
          concurrency: 1,
          chunksPerTransaction: 4,
        };
      },
      writeStdout: (text) => (output += text),
    }
  );

  assert.equal(storeCalls, 1);
  assert.equal(clientClosed, true);
  const result = JSON.parse(output);
  assert.equal(result.mode, 'staging-import');
  assert.equal(result.databaseWrites, 'staging-only');
  assert.equal('payload' in result, false);
  assert.equal(output.includes('synthetic-staging-token'), false);
  assert.equal(output.includes(key.toString('base64')), false);
});

test('Turso fetch aborts a stalled request at the per-request timeout', async () => {
  const overall = new AbortController();
  const requestTimeoutMs = 15;
  const stalledFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const boundedFetch = createArchiveBStagingFetch(overall.signal, requestTimeoutMs, stalledFetch);
  // AbortSignal.timeout() may use an unref'd timer. Keep this test's event loop
  // alive until the bounded request has exercised that timer.
  const keepAlive = setTimeout(() => undefined, 2_000);

  try {
    await assert.rejects(
      boundedFetch(new Request('https://synthetic-staging.invalid/rpc')),
      (error: unknown) => error instanceof Error && error.name === 'TimeoutError'
    );
    assert.equal(ARCHIVE_B_TURSO_REQUEST_TIMEOUT_MS, 30_000);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('Turso fetch aborts in-flight and subsequent requests at the overall deadline', async () => {
  const overall = new AbortController();
  let requestsStarted = 0;
  const stalledFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      requestsStarted++;
      const signal = init?.signal;
      assert.ok(signal);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const boundedFetch = createArchiveBStagingFetch(overall.signal, 60_000, stalledFetch);
  const request = boundedFetch(new Request('https://synthetic-staging.invalid/rpc'));
  overall.abort(new DOMException('synthetic overall deadline', 'TimeoutError'));

  await assert.rejects(request, /synthetic overall deadline/);
  await assert.rejects(
    boundedFetch(new Request('https://synthetic-staging.invalid/rpc')),
    /synthetic overall deadline/
  );
  assert.equal(requestsStarted, 1);
});

test('CLI refuses unknown Staging endpoint and bad encryption key before client creation', async (t) => {
  const fixture = await writeFixture(t, [syntheticRow(113)]);
  const args = [
    '--archive',
    fixture.archive,
    '--manifest',
    fixture.manifest,
    '--apply',
    '--target',
    'staging',
    '--enable-staging-import',
  ];
  const completeEnv = {
    ARCHIVE_B_STAGING_TURSO_DATABASE_URL: 'libsql://insight-staging-unknown.turso.io',
    ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN: 'synthetic-staging-token',
    ARCHIVE_B_STAGING_ENCRYPTION_KEY_BASE64: Buffer.alloc(32).toString('base64'),
    ARCHIVE_B_STAGING_ENCRYPTION_KEY_ID: 'synthetic-key-v1',
  };
  let clientConstructed = false;
  const dependencies = {
    createStagingClient: () => {
      clientConstructed = true;
      throw new Error('unapproved target must not construct a client');
    },
    writeStdout: () => undefined,
  };
  await assert.rejects(
    runArchiveBackupCli(args, { ...dependencies, env: completeEnv }),
    /not the approved insight-staging database/
  );
  assert.equal(clientConstructed, false);

  await assert.rejects(
    runArchiveBackupCli(args, {
      ...dependencies,
      env: {
        ...completeEnv,
        ARCHIVE_B_STAGING_TURSO_DATABASE_URL:
          'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
        ARCHIVE_B_STAGING_ENCRYPTION_KEY_BASE64: 'not-a-key',
      },
    }),
    /canonical base64 for 32 bytes/
  );
  assert.equal(clientConstructed, false);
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
  return { archive, manifest, digest };
}
