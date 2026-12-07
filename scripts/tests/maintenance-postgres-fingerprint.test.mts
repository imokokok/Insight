import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildFingerprintExportScript,
  collectDatabaseFingerprints,
  collectManifestFingerprints,
  fingerprintOrderedJsonLines,
  sourceTables,
  type FingerprintTableSpec,
} from '../maintenance/postgres-fingerprint.mjs';

import type { BackupSourceManifest } from '../maintenance/backup-manifest.mjs';

const projectRef = 'abcdefghijklmnopqrst';
const databaseUrl = `postgresql://user:secret@db.${projectRef}.supabase.co/postgres?sslmode=require`;
const source: BackupSourceManifest = {
  provider: 'supabase-new',
  projectRef,
  schemas: [
    { name: 'public', tables: [{ name: 'events', primaryKey: ['id'] }] },
    { name: 'auth', tables: [{ name: 'users', primaryKey: ['id'] }] },
  ],
};

async function* rowsFor(table: FingerprintTableSpec): AsyncGenerator<unknown> {
  if (table.schema === 'public') {
    for (let id = 1; id <= 1000; id += 1) yield { id, value: `event-${id}` };
  } else {
    yield { id: 'user-1', email: 'private@example.invalid' };
  }
}

test('fingerprint SQL is read-only, repeatable-read, manifest-limited, and ordered by primary key', () => {
  const tables = sourceTables(source);
  const sql = buildFingerprintExportScript(tables, 15_000);
  assert.match(sql, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.match(sql, /SET LOCAL statement_timeout = '15000ms'/);
  assert.match(sql, /SET LOCAL lock_timeout = '10000ms'/);
  assert.match(
    sql,
    /COPY \(SELECT jsonb_build_object\('row', to_jsonb\(t\), 'primary_key', jsonb_build_array\(t\."id"::text\)\)::text FROM "public"\."events" AS t ORDER BY t\."id"\) TO STDOUT/
  );
  assert.match(sql, /FROM "auth"\."users"/);
  assert.doesNotMatch(sql, /INSERT|UPDATE|DELETE|TRUNCATE|DROP/i);
  assert.throws(
    () =>
      buildFingerprintExportScript([{ schema: 'public', name: 'events;drop', primaryKey: ['id'] }]),
    /lowercase SQL identifier/i
  );
  assert.throws(
    () =>
      buildFingerprintExportScript([
        { schema: 'public', name: 'events', primaryKey: ['id', 'id'] },
      ]),
    /duplicate/i
  );
  assert.throws(
    () =>
      sourceTables({
        ...source,
        schemas: [
          ...source.schemas,
          { name: 'auth', tables: [{ name: 'audit_log', primaryKey: ['id'] }] },
        ],
      }),
    /outside the approved backup table set/i
  );
  assert.throws(
    () =>
      sourceTables({
        provider: 'neon',
        projectRef: 'review-only-neon-project',
        schemas: [
          { name: 'public', tables: [{ name: 'events', primaryKey: ['id'] }] },
          { name: 'auth', tables: [{ name: 'users', primaryKey: ['id'] }] },
        ],
      }),
    /outside the approved schema allowlist/i
  );
});

test('manifest fingerprints stream rows and report ordered counts, hashes, and key boundaries', async () => {
  const result = await collectManifestFingerprints({ source, rowsForTable: rowsFor });
  assert.equal(result.tables.length, 2);
  assert.deepEqual(
    result.tables.map(({ schema, table, rowCount }) => ({ schema, table, rowCount })),
    [
      { schema: 'public', table: 'events', rowCount: 1000 },
      { schema: 'auth', table: 'users', rowCount: 1 },
    ]
  );
  for (const table of result.tables) assert.match(table.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.tables[0].firstPrimaryKey, [1]);
  assert.deepEqual(result.tables[0].lastPrimaryKey, [1000]);
  assert.deepEqual(result.tables[1].firstPrimaryKey, ['user-1']);
  assert.deepEqual(result.tables[1].lastPrimaryKey, ['user-1']);
  assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
});

test('live JSONB line fingerprints preserve large numeric text and type their key boundaries', async () => {
  async function* jsonbLines(): AsyncGenerator<string> {
    yield '{"row":{"id":9007199254740992},"primary_key":["9007199254740992"]}';
    yield '{"row":{"id":9007199254740993},"primary_key":["9007199254740993"]}';
  }
  async function* oneJsonbLine(): AsyncGenerator<string> {
    yield '{"row":{"id":9007199254740992},"primary_key":["9007199254740992"]}';
  }

  const result = await fingerprintOrderedJsonLines(jsonbLines(), ['id']);
  const oneRow = await fingerprintOrderedJsonLines(oneJsonbLine(), ['id']);
  assert.equal(result.rowCount, 2);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(result.sha256, oneRow.sha256);
  assert.deepEqual(result.firstPrimaryKey, ['9007199254740992']);
  assert.deepEqual(result.lastPrimaryKey, ['9007199254740993']);
  await assert.rejects(
    fingerprintOrderedJsonLines(
      (async function* () {
        yield '{"row":{"id":1},"primary_key":["1"]}';
        yield '{"row":{"id":2},"primary_key":["1"]}';
      })(),
      ['id']
    ),
    /duplicate primary key/i
  );
});

test('database fingerprint command defaults to report-only and does not require DB credentials', async () => {
  const result = await collectDatabaseFingerprints({
    source,
    target: {
      provider: 'supabase-new',
      projectRef,
      targetEnvironment: '',
      databaseUrl: '',
    },
    outputPath: '/tmp/insight-fingerprints.json',
  });
  assert.deepEqual(result, {
    status: 'dry-run',
    provider: 'supabase-new',
    projectRef,
    tableCount: 2,
    outputFile: 'insight-fingerprints.json',
  });
});

test('fingerprint execution rejects mismatched and known production refs before connecting', async () => {
  await assert.rejects(
    collectDatabaseFingerprints({
      source,
      target: {
        provider: 'supabase-new',
        projectRef: 'zyxwvutsrqponmlkjihg',
        targetEnvironment: 'non-production',
        databaseUrl: 'postgresql://user:secret@db.zyxwvutsrqponmlkjihg.supabase.co/postgres',
      },
      outputPath: '/tmp/blocked.json',
      dryRun: false,
    }),
    /does not match the approved backup manifest source/i
  );
  await assert.rejects(
    collectDatabaseFingerprints({
      source: { ...source, projectRef: 'naevwrexybqodxinkrug' },
      target: {
        provider: 'supabase-new',
        projectRef: 'naevwrexybqodxinkrug',
        targetEnvironment: 'non-production',
        databaseUrl: 'postgresql://user:secret@db.naevwrexybqodxinkrug.supabase.co/postgres',
      },
      outputPath: '/tmp/blocked.json',
      dryRun: false,
    }),
    /Production project references/i
  );
  await assert.rejects(
    collectDatabaseFingerprints({
      source,
      target: {
        provider: 'supabase-new',
        projectRef,
        targetEnvironment: 'non-production',
        databaseUrl,
      },
      outputPath: '/tmp/blocked-unreviewed-target.json',
      dryRun: false,
    }),
    /No reviewed non-production PostgreSQL target is configured/i
  );
  await assert.rejects(
    collectDatabaseFingerprints({
      source: { ...source, projectRef: 'gwzrvltwlannxiqriegq' },
      target: {
        provider: 'supabase-new',
        projectRef: 'gwzrvltwlannxiqriegq',
        targetEnvironment: 'non-production',
        databaseUrl: 'postgresql://user:secret@db.gwzrvltwlannxiqriegq.supabase.co/postgres',
      },
      outputPath: '/tmp/blocked-new-production.json',
      dryRun: false,
    }),
    /Production project references/i
  );
});
