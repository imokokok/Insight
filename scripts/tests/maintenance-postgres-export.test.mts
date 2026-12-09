import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { parsePostgresBackupManifestJson } from '../maintenance/backup-manifest.mjs';
import {
  assertNonProductionPostgresTarget,
  buildPgDumpArgs,
  exportEncryptedPostgresBackup,
  validatePostgresTargetIdentity,
  withPostgresServiceFiles,
  type NonProductionPostgresTarget,
} from '../maintenance/postgres-export.mjs';

const projectRef = 'abcdefghijklmnopqrst';
const neonProjectRef = 'review-only-neon-project';
const databaseUrl = `postgresql://postgres:pass%3Aword%5Ctail@db.${projectRef}.supabase.co:5432/postgres?sslmode=require`;
const manifest = parsePostgresBackupManifestJson(
  JSON.stringify({
    version: 1,
    sources: [
      {
        provider: 'supabase-new',
        projectRef,
        schemas: [
          { name: 'public', tables: [{ name: 'events', primaryKey: ['id'] }] },
          { name: 'auth', tables: [{ name: 'users', primaryKey: ['id'] }] },
        ],
      },
      {
        provider: 'neon',
        projectRef: neonProjectRef,
        schemas: [{ name: 'public', tables: [{ name: 'market_data', primaryKey: ['id'] }] }],
      },
    ],
  })
);

async function withTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-postgres-export-test-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function target(overrides: Partial<NonProductionPostgresTarget> = {}): NonProductionPostgresTarget {
  return {
    provider: 'supabase-new',
    projectRef,
    targetEnvironment: 'non-production',
    databaseUrl,
    ...overrides,
  };
}

test('PostgreSQL execution blocks both production refs and fails closed without trusted staging targets', () => {
  for (const productionRef of ['naevwrexybqodxinkrug', 'gwzrvltwlannxiqriegq']) {
    assert.throws(
      () => validatePostgresTargetIdentity('supabase-new', productionRef),
      /Production project references/i
    );
  }
  assert.throws(
    () => assertNonProductionPostgresTarget(target()),
    /No reviewed non-production PostgreSQL target is configured/i
  );
  assert.throws(
    () => assertNonProductionPostgresTarget(target({ targetEnvironment: 'production' })),
    /MAINTENANCE_TARGET_ENV=non-production/i
  );
  assert.throws(
    () =>
      assertNonProductionPostgresTarget(
        target({
          databaseUrl: databaseUrl.replace('sslmode=require', 'sslmode=disable'),
        })
      ),
    /disable TLS/i
  );
  assert.throws(
    () =>
      assertNonProductionPostgresTarget({
        provider: 'neon',
        projectRef: neonProjectRef,
        targetEnvironment: 'non-production',
        databaseUrl: `postgresql://user:secret@ep-review-only.neon.tech/postgres?sslmode=require`,
      }),
    /No reviewed non-production PostgreSQL target is configured/i
  );
});

test('pg_dump receives only exact tables listed in the validated manifest', () => {
  const args = buildPgDumpArgs(manifest, 'supabase-new', projectRef, '/tmp/scoped.dump', 'safe');
  assert.deepEqual(
    args.filter((argument) => argument.startsWith('--table=')),
    ['--table=auth.users', '--table=public.events']
  );
  assert.ok(args.includes('--strict-names'));
  assert.equal(args.includes('--schema=public'), false);
  assert.equal(args.at(-1), 'service=safe');
  assert.throws(
    () => buildPgDumpArgs({ version: 1, sources: [] }, 'supabase-new', projectRef, '/tmp/x', 's'),
    /exactly one supabase-new source and one neon source/i
  );
  assert.throws(
    () => buildPgDumpArgs(manifest, 'neon', 'missing-neon-project', '/tmp/x', 's'),
    /not present in the approved backup manifest/i
  );
});

test('service-file creation cannot run until a code-reviewed non-production DB target is configured', async () => {
  let callbackCalls = 0;
  await assert.rejects(
    withPostgresServiceFiles(target(), async () => {
      callbackCalls += 1;
    }),
    /No reviewed non-production PostgreSQL target is configured/i
  );
  assert.equal(callbackCalls, 0);
});

test('export requires a valid manifest and live execution stays blocked before pg_dump or file creation', async () => {
  await withTempDirectory(async (directory) => {
    let runnerCalls = 0;
    await assert.rejects(
      exportEncryptedPostgresBackup({
        provider: 'supabase-new',
        projectRef,
        manifest: { version: 1, sources: [] } as never,
        outputPath: join(directory, 'backup.dump.enc'),
        dryRun: true,
      }),
      /exactly one supabase-new source and one neon source/i
    );

    const dryRun = await exportEncryptedPostgresBackup({
      provider: 'supabase-new',
      projectRef,
      manifest,
      outputPath: join(directory, 'backup.dump.enc'),
      pgDumpRunner: async () => {
        runnerCalls += 1;
      },
    });
    assert.equal(dryRun.status, 'dry-run');
    assert.equal(dryRun.sourceFingerprintComparable, false);
    await assert.rejects(
      exportEncryptedPostgresBackup({
        provider: 'supabase-new',
        projectRef,
        manifest,
        targetEnvironment: 'non-production',
        databaseUrl,
        outputPath: join(directory, 'live.enc'),
        encryptionKey: 'valid-shape-is-not-a-target-approval',
        dryRun: false,
        pgDumpRunner: async () => {
          runnerCalls += 1;
          await writeFile(join(directory, 'unexpected.dump'), 'should never run');
        },
      }),
      /No reviewed non-production PostgreSQL target is configured/i
    );
    assert.equal(runnerCalls, 0);
    assert.deepEqual(await readdir(directory), []);
  });
});
