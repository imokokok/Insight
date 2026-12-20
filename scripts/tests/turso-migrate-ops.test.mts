import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readOpsStagingMigrationConfig, runOpsStagingMigration } from '../turso/migrate-ops.mts';

const ENABLED_STAGING_ARGS = ['--target', 'staging', '--enable-staging-migration'];
const STAGING_ENV = {
  ARCHIVE_B_STAGING_TURSO_DATABASE_URL:
    'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
  ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN: 'synthetic-test-token',
};

test('ops migration is off by default and ignores production fallback credentials', async () => {
  let clientConstructed = false;
  const productionOnlyEnv = {
    TURSO_DATABASE_URL: 'libsql://insight-production-acme.turso.io',
    TURSO_PRICE_DATABASE_URL: 'libsql://insight-production-acme.turso.io',
    TURSO_PRICE_AUTH_TOKEN: 'synthetic-production-token',
  };
  const dependencies = {
    env: productionOnlyEnv,
    createClient: () => {
      clientConstructed = true;
      throw new Error('must not construct a client');
    },
  };

  await assert.rejects(runOpsStagingMigration([], dependencies), /explicit --target staging/);
  await assert.rejects(
    runOpsStagingMigration(ENABLED_STAGING_ARGS, dependencies),
    /Missing dedicated Staging configuration/
  );
  assert.equal(clientConstructed, false);
});

test('ops migration rejects Production, unknown targets, and missing manual enablement', () => {
  assert.throws(
    () =>
      readOpsStagingMigrationConfig(
        ['--target', 'production', '--enable-staging-migration'],
        STAGING_ENV
      ),
    /explicit --target staging/
  );
  assert.throws(
    () =>
      readOpsStagingMigrationConfig(
        ['--target', 'unknown', '--enable-staging-migration'],
        STAGING_ENV
      ),
    /explicit --target staging/
  );
  assert.throws(
    () => readOpsStagingMigrationConfig(['--target', 'staging'], STAGING_ENV),
    /--enable-staging-migration/
  );
});

test('ops migration rejects production and unknown database identities before client creation', async () => {
  let clientConstructed = false;
  await assert.rejects(
    runOpsStagingMigration(ENABLED_STAGING_ARGS, {
      env: {
        ...STAGING_ENV,
        ARCHIVE_B_STAGING_TURSO_DATABASE_URL: 'libsql://insight-production-acme.turso.io',
      },
      createClient: () => {
        clientConstructed = true;
        throw new Error('must not construct a client');
      },
    }),
    /not the approved insight-staging database/
  );
  assert.equal(clientConstructed, false);

  assert.throws(
    () =>
      readOpsStagingMigrationConfig(ENABLED_STAGING_ARGS, {
        ...STAGING_ENV,
        ARCHIVE_B_STAGING_TURSO_DATABASE_URL: 'libsql://insight-staging-unknown.turso.io',
      }),
    /not the approved insight-staging database/
  );
  assert.throws(
    () =>
      readOpsStagingMigrationConfig(ENABLED_STAGING_ARGS, {
        ...STAGING_ENV,
        ARCHIVE_B_STAGING_TURSO_DATABASE_URL: `${STAGING_ENV.ARCHIVE_B_STAGING_TURSO_DATABASE_URL}:1234`,
      }),
    /not the approved insight-staging database/
  );
});

test('ops migration accepts only the explicit Staging config and closes the injected client', async () => {
  assert.deepEqual(readOpsStagingMigrationConfig(ENABLED_STAGING_ARGS, STAGING_ENV), {
    url: STAGING_ENV.ARCHIVE_B_STAGING_TURSO_DATABASE_URL,
    authToken: STAGING_ENV.ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN,
  });

  let migrationApplied = false;
  let clientClosed = false;
  const client = { close: () => (clientClosed = true) } as never;
  await runOpsStagingMigration(ENABLED_STAGING_ARGS, {
    env: STAGING_ENV,
    createClient: (config) => {
      assert.equal(config.url, STAGING_ENV.ARCHIVE_B_STAGING_TURSO_DATABASE_URL);
      return client;
    },
    applyMigrations: async (injectedClient) => {
      assert.equal(injectedClient, client);
      migrationApplied = true;
    },
    log: () => undefined,
  });

  assert.equal(migrationApplied, true);
  assert.equal(clientClosed, true);
});
