import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client';

import {
  S6_ATTEMPT_LEDGER_SCHEMA_VERSION,
  S6_LEGACY_SCHEMA_VERSION,
} from '../../src/lib/turso/s6/plan.ts';
import {
  readS6AttemptLedgerMigrationConfig,
  runS6AttemptLedgerMigration,
} from '../turso/migrate-s6-attempt-ledger.mts';
import { runS6BaseCappedProduction } from '../x402/s6-base-capped-production.mts';
import {
  assertS6ProductionDispatchEnabled,
  S6_PRODUCTION_DISPATCH_ENV,
  S6_PRODUCTION_ENABLE_ENV,
  S6RunnerError,
} from '../x402/s6-base-capped-runner.internal.mts';

const MIGRATION_V1 = new URL(
  '../../src/lib/turso/s6/migrations/0001_attempt_ledger.sql',
  import.meta.url
);
const PRODUCTION_ARGS = [
  '--target',
  'production',
  '--enable-production',
  '--enable-dispatch',
] as const;
const STAGING_ENV = {
  INSIGHT_S6_STAGING_TURSO_DATABASE_URL:
    'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
  INSIGHT_S6_STAGING_TURSO_AUTH_TOKEN: 'offline-placeholder',
};

async function sqlAt(url: URL): Promise<string> {
  return readFile(url, 'utf8');
}

async function withDatabase(run: (databaseUrl: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-migration-offline-'));
  try {
    await run(pathToFileURL(join(directory, 'ledger.db')).href);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('staging migration config accepts only the fixed staging database and explicit flag', () => {
  assert.deepEqual(
    readS6AttemptLedgerMigrationConfig(
      ['--target', 'staging', '--enable-staging-migration'],
      STAGING_ENV
    ),
    {
      url: STAGING_ENV.INSIGHT_S6_STAGING_TURSO_DATABASE_URL,
      authToken: 'offline-placeholder',
    }
  );
  assert.throws(
    () =>
      readS6AttemptLedgerMigrationConfig(['--target', 'staging', '--enable-staging-migration'], {
        ...STAGING_ENV,
        INSIGHT_S6_STAGING_TURSO_DATABASE_URL: 'libsql://replacement.turso.io',
      }),
    /not the approved Staging database/
  );
  assert.throws(
    () => readS6AttemptLedgerMigrationConfig(['--target', 'staging'], STAGING_ENV),
    /requires --enable-staging-migration/
  );
});

test('fresh offline migration installs immutable v1 and additive v2 objects', async () => {
  await withDatabase(async (url) => {
    await runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
      env: STAGING_ENV,
      createClient: () => createClient({ url }),
      log: () => undefined,
    });
    const client = createClient({ url });
    try {
      const markers = await client.execute(
        `SELECT schema_version FROM s6_attempt_ledger_schema
         UNION ALL SELECT schema_version FROM s6_attempt_ledger_schema_v2
         ORDER BY schema_version`
      );
      assert.deepEqual(
        markers.rows.map((row) => Number(row.schema_version)),
        [S6_LEGACY_SCHEMA_VERSION, S6_ATTEMPT_LEDGER_SCHEMA_VERSION]
      );
      const triggers = await client.execute({
        sql: `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 's6_%'`,
      });
      assert.equal(triggers.rows.length, 24);
      await assert.rejects(
        client.execute(
          'INSERT OR REPLACE INTO s6_attempt_ledger_schema_v2 (schema_version) VALUES (2)'
        )
      );
    } finally {
      client.close();
    }
  });
});

test('offline runner adds v2 to an already complete v1 schema without rewriting v1', async () => {
  await withDatabase(async (url) => {
    const client = createClient({ url });
    try {
      await client.executeMultiple(await sqlAt(MIGRATION_V1));
    } finally {
      client.close();
    }
    await runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
      env: STAGING_ENV,
      createClient: () => createClient({ url }),
      log: () => undefined,
    });
    const verify = createClient({ url });
    try {
      assert.equal(
        Number(
          (await verify.execute('SELECT schema_version FROM s6_attempt_ledger_schema')).rows[0]
            ?.schema_version
        ),
        S6_LEGACY_SCHEMA_VERSION
      );
      assert.equal(
        Number(
          (await verify.execute('SELECT schema_version FROM s6_attempt_ledger_schema_v2')).rows[0]
            ?.schema_version
        ),
        S6_ATTEMPT_LEDGER_SCHEMA_VERSION
      );
    } finally {
      verify.close();
    }
  });
});

test('offline migration fails closed on partial or replaceable markers', async () => {
  await withDatabase(async (url) => {
    const client = createClient({ url });
    try {
      await client.execute('CREATE TABLE s6_attempt_ledger_schema_v2 (schema_version INTEGER)');
    } finally {
      client.close();
    }
    await assert.rejects(
      runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
        env: STAGING_ENV,
        createClient: () => createClient({ url }),
        log: () => undefined,
      }),
      /attempt ledger migration failed/
    );
    const verify = createClient({ url });
    try {
      const tables = await verify.execute(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 's6_%'`
      );
      assert.deepEqual(
        tables.rows.map((row) => String(row.name)),
        ['s6_attempt_ledger_schema_v2']
      );
    } finally {
      verify.close();
    }
  });
});

test('production dispatch is default-off and checks CLI and environment gates', () => {
  const enabled = {
    [S6_PRODUCTION_ENABLE_ENV]: 'true',
    [S6_PRODUCTION_DISPATCH_ENV]: 'true',
  };
  assert.doesNotThrow(() => assertS6ProductionDispatchEnabled(PRODUCTION_ARGS, enabled));
  for (const [argv, env, code] of [
    [[], {}, 'production_target_required'],
    [PRODUCTION_ARGS, {}, 'production_disabled'],
    [PRODUCTION_ARGS, { [S6_PRODUCTION_ENABLE_ENV]: 'true' }, 'production_dispatch_disabled'],
  ] as const) {
    assert.throws(
      () => assertS6ProductionDispatchEnabled(argv, env),
      (error: unknown) => error instanceof S6RunnerError && error.code === code
    );
  }
});

test('production CLI entrypoint cannot accept caller callbacks or injected gate state', async () => {
  await assert.rejects(
    runS6BaseCappedProduction(),
    (error: unknown) => error instanceof S6RunnerError
  );
});
