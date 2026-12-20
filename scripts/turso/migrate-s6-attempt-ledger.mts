import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient, type Client } from '@libsql/client/web';

import {
  S6_ATTEMPT_LEDGER_SCHEMA_VERSION,
  S6_LEGACY_SCHEMA_VERSION,
} from '../../src/lib/turso/s6/plan.ts';

const STAGING_DATABASE_URL_ENV = 'INSIGHT_S6_STAGING_TURSO_DATABASE_URL';
const STAGING_AUTH_TOKEN_ENV = 'INSIGHT_S6_STAGING_TURSO_AUTH_TOKEN';
const APPROVED_STAGING_TURSO_HOST = 'insight-staging-imokokok.aws-ap-southeast-1.turso.io';
const LEGACY_MIGRATION_SQL_PATH = fileURLToPath(
  new URL('../../src/lib/turso/s6/migrations/0001_attempt_ledger.sql', import.meta.url)
);
const ASSET_MIGRATION_SQL_PATH = fileURLToPath(
  new URL('../../src/lib/turso/s6/migrations/0002_asset_slots.sql', import.meta.url)
);
const LEGACY_TABLES = [
  's6_attempt_ledger_schema',
  's6_attempt_plans',
  's6_attempt_reservations',
  's6_attempt_outcomes',
];
const LEGACY_TRIGGERS = [
  's6_attempt_ledger_schema_insert_once',
  's6_attempt_ledger_schema_no_update',
  's6_attempt_ledger_schema_no_delete',
  's6_attempt_plans_insert_once',
  's6_attempt_plans_no_update',
  's6_attempt_plans_no_delete',
  's6_attempt_reservations_validate_insert',
  's6_attempt_reservations_no_update',
  's6_attempt_reservations_no_delete',
  's6_attempt_outcomes_validate_insert',
  's6_attempt_outcomes_no_update',
  's6_attempt_outcomes_no_delete',
];
const ASSET_TABLES = [
  's6_attempt_ledger_schema_v2',
  's6_asset_attempt_plans_v2',
  's6_asset_attempt_reservations_v2',
  's6_asset_attempt_outcomes_v2',
];
const ASSET_TRIGGERS = [
  's6_attempt_ledger_schema_v2_insert_once',
  's6_attempt_ledger_schema_v2_no_update',
  's6_attempt_ledger_schema_v2_no_delete',
  's6_asset_attempt_plans_v2_validate_insert',
  's6_asset_attempt_plans_v2_no_update',
  's6_asset_attempt_plans_v2_no_delete',
  's6_asset_attempt_reservations_v2_validate_insert',
  's6_asset_attempt_reservations_v2_no_update',
  's6_asset_attempt_reservations_v2_no_delete',
  's6_asset_attempt_outcomes_v2_validate_insert',
  's6_asset_attempt_outcomes_v2_no_update',
  's6_asset_attempt_outcomes_v2_no_delete',
];
const ALL_S6_OBJECTS = [...LEGACY_TABLES, ...LEGACY_TRIGGERS, ...ASSET_TABLES, ...ASSET_TRIGGERS];

export interface S6AttemptLedgerMigrationConfig {
  readonly url: string;
  readonly authToken: string;
}

export interface S6AttemptLedgerMigrationDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createClient?: (config: S6AttemptLedgerMigrationConfig) => Client;
  /** Version-1 SQL injection retained for atomic offline migration tests. */
  readonly migrationSql?: string;
  /** Version-2 additive SQL injection retained for atomic offline migration tests. */
  readonly assetMigrationSql?: string;
  readonly log?: (message: string) => void;
}

/** Require explicit intent and the approved existing Staging database target. */
export function readS6AttemptLedgerMigrationConfig(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): S6AttemptLedgerMigrationConfig {
  let target: string | undefined;
  let manuallyEnabled = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--enable-staging-migration') {
      if (manuallyEnabled) throw new Error('Repeated option: --enable-staging-migration');
      manuallyEnabled = true;
      continue;
    }
    if (argument === '--target') {
      if (target !== undefined || !argv[index + 1] || argv[index + 1]?.startsWith('--')) {
        throw new Error('Missing or repeated value for --target');
      }
      target = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown migration option: ${argument}`);
  }

  if (target !== 'staging') {
    throw new Error('S6 attempt ledger migration requires --target staging');
  }
  if (!manuallyEnabled) {
    throw new Error('S6 attempt ledger migration requires --enable-staging-migration');
  }

  const url = env[STAGING_DATABASE_URL_ENV]?.trim();
  const authToken = env[STAGING_AUTH_TOKEN_ENV]?.trim();
  if (!url || !authToken) throw new Error('S6 Staging Turso configuration is missing');

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('S6 Staging Turso URL is invalid');
  }
  if (
    !['libsql:', 'https:'].includes(parsed.protocol) ||
    parsed.hostname.toLowerCase() !== APPROVED_STAGING_TURSO_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new Error('S6 Turso migration target is not the approved Staging database');
  }
  return { url, authToken };
}

/**
 * Install v1 and v2 together on a fresh database, or add v2 to a complete v1
 * database. Published v1 tables and rows are never rewritten or removed.
 */
async function applyS6AttemptLedgerMigration(
  client: Client,
  legacyMigrationSql: string,
  assetMigrationSql: string
): Promise<void> {
  const transaction = await client.transaction('write');
  try {
    const objects = await transaction.execute({
      sql: `
        SELECT name, type FROM sqlite_schema
        WHERE type IN ('table', 'trigger')
          AND (name GLOB 's6_attempt_*' OR name GLOB 's6_asset_attempt_*')
      `,
    });
    const names = objects.rows.map((row) => String(row.name));
    const legacyObjects = [...LEGACY_TABLES, ...LEGACY_TRIGGERS];
    const assetObjects = [...ASSET_TABLES, ...ASSET_TRIGGERS];
    const hasLegacyState = names.some((name) => legacyObjects.includes(name));
    const hasAssetState = names.some((name) => assetObjects.includes(name));

    if (
      names.some((name) => !ALL_S6_OBJECTS.includes(name)) ||
      (hasLegacyState && !hasAssetState && !sameObjectSet(names, legacyObjects)) ||
      (hasAssetState && !sameObjectSet(names, ALL_S6_OBJECTS))
    ) {
      throw new Error('S6 schema state is incomplete or unexpected');
    }

    if (!hasLegacyState && !hasAssetState) {
      await transaction.executeMultiple(legacyMigrationSql);
      await assertSchemaVersion(transaction, 's6_attempt_ledger_schema', S6_LEGACY_SCHEMA_VERSION);
      await assertInstalledObjects(transaction, LEGACY_TABLES, LEGACY_TRIGGERS);
      await transaction.executeMultiple(assetMigrationSql);
    } else if (hasLegacyState && !hasAssetState) {
      await assertSchemaVersion(transaction, 's6_attempt_ledger_schema', S6_LEGACY_SCHEMA_VERSION);
      await assertInstalledObjects(transaction, LEGACY_TABLES, LEGACY_TRIGGERS);
      await transaction.executeMultiple(assetMigrationSql);
    } else if (hasLegacyState && hasAssetState) {
      await assertSchemaVersion(transaction, 's6_attempt_ledger_schema', S6_LEGACY_SCHEMA_VERSION);
      await assertInstalledObjects(transaction, LEGACY_TABLES, LEGACY_TRIGGERS);
      await assertSchemaVersion(
        transaction,
        's6_attempt_ledger_schema_v2',
        S6_ATTEMPT_LEDGER_SCHEMA_VERSION
      );
      await assertInstalledObjects(transaction, ASSET_TABLES, ASSET_TRIGGERS);
    } else {
      throw new Error('S6 schema state is incomplete or unexpected');
    }

    await assertSchemaVersion(
      transaction,
      's6_attempt_ledger_schema_v2',
      S6_ATTEMPT_LEDGER_SCHEMA_VERSION
    );
    await assertInstalledObjects(transaction, ASSET_TABLES, ASSET_TRIGGERS);
    await assertExactInstalledObjects(transaction, ALL_S6_OBJECTS);
    await transaction.commit();
  } catch {
    await transaction.rollback().catch(() => undefined);
    throw new Error('S6 Turso attempt ledger migration failed');
  } finally {
    transaction.close();
  }
}

async function assertSchemaVersion(
  executor: Pick<Client, 'execute'>,
  table: string,
  expectedVersion: number
): Promise<void> {
  if (!['s6_attempt_ledger_schema', 's6_attempt_ledger_schema_v2'].includes(table)) {
    throw new Error('S6 schema marker name is invalid');
  }
  const installed = await executor.execute(`SELECT schema_version FROM ${table}`);
  if (
    installed.rows.length !== 1 ||
    Number(installed.rows[0]?.schema_version) !== expectedVersion
  ) {
    throw new Error('S6 schema version marker is invalid');
  }
}

async function assertInstalledObjects(
  executor: Pick<Client, 'execute'>,
  tables: readonly string[],
  triggers: readonly string[]
): Promise<void> {
  const result = await executor.execute({
    sql: `
      SELECT name FROM sqlite_schema
      WHERE type IN ('table', 'trigger')
        AND (name GLOB 's6_attempt_*' OR name GLOB 's6_asset_attempt_*')
    `,
  });
  const installed = new Set(result.rows.map((row) => String(row.name)));
  if ([...tables, ...triggers].some((name) => !installed.has(name))) {
    throw new Error('S6 migration objects are incomplete');
  }
}

async function assertExactInstalledObjects(
  executor: Pick<Client, 'execute'>,
  expected: readonly string[]
): Promise<void> {
  const result = await executor.execute({
    sql: `
      SELECT name FROM sqlite_schema
      WHERE type IN ('table', 'trigger')
        AND (name GLOB 's6_attempt_*' OR name GLOB 's6_asset_attempt_*')
    `,
  });
  const installed = result.rows.map((row) => String(row.name));
  if (!sameObjectSet(installed, expected)) {
    throw new Error('S6 migration object set drifted');
  }
}

function sameObjectSet(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    right.every((name) => left.includes(name))
  );
}

export async function runS6AttemptLedgerMigration(
  argv: readonly string[],
  dependencies: S6AttemptLedgerMigrationDependencies = {}
): Promise<void> {
  const config = readS6AttemptLedgerMigrationConfig(argv, dependencies.env);
  const legacyMigrationSql =
    dependencies.migrationSql ?? (await readFile(LEGACY_MIGRATION_SQL_PATH, 'utf8'));
  const assetMigrationSql =
    dependencies.assetMigrationSql ?? (await readFile(ASSET_MIGRATION_SQL_PATH, 'utf8'));
  const client = (dependencies.createClient ?? ((options) => createClient(options)))(config);
  try {
    await applyS6AttemptLedgerMigration(client, legacyMigrationSql, assetMigrationSql);
    const message = `S6 Turso attempt ledger schema v${S6_ATTEMPT_LEDGER_SCHEMA_VERSION} is ready.\n`;
    if (dependencies.log) dependencies.log(message.trimEnd());
    else process.stdout.write(message);
  } finally {
    client.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runS6AttemptLedgerMigration(process.argv.slice(2)).catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : 'S6 Turso attempt ledger migration failed';
    process.stderr.write(`S6 Turso attempt ledger migration rejected: ${message}\n`);
    process.exitCode = 1;
  });
}
