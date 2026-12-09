import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient, type Client } from '@libsql/client/web';

import { S6_ATTEMPT_LEDGER_SCHEMA_VERSION } from '../../src/lib/turso/s6/plan.ts';

const STAGING_DATABASE_URL_ENV = 'INSIGHT_S6_STAGING_TURSO_DATABASE_URL';
const STAGING_AUTH_TOKEN_ENV = 'INSIGHT_S6_STAGING_TURSO_AUTH_TOKEN';
const APPROVED_STAGING_TURSO_HOST = 'insight-staging-imokokok.aws-ap-southeast-1.turso.io';
const MIGRATION_SQL_PATH = fileURLToPath(
  new URL('../../src/lib/turso/s6/migrations/0001_attempt_ledger.sql', import.meta.url)
);

export interface S6AttemptLedgerMigrationConfig {
  readonly url: string;
  readonly authToken: string;
}

export interface S6AttemptLedgerMigrationDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createClient?: (config: S6AttemptLedgerMigrationConfig) => Client;
  readonly migrationSql?: string;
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
 * Apply the versioned schema once, atomically. Existing or partial state is a
 * hard failure; this path never drops, replaces, or repairs S6 tables.
 */
async function applyS6AttemptLedgerMigration(client: Client, migrationSql: string): Promise<void> {
  const transaction = await client.transaction('write');
  try {
    const existing = await transaction.execute({
      sql: `
        SELECT name FROM sqlite_schema
        WHERE type IN ('table', 'trigger') AND name GLOB 's6_attempt_*'
        LIMIT 1
      `,
    });
    if (existing.rows.length > 0) throw new Error('S6 schema already exists');

    await transaction.executeMultiple(migrationSql);
    const installed = await transaction.execute(
      'SELECT schema_version FROM s6_attempt_ledger_schema'
    );
    if (
      installed.rows.length !== 1 ||
      Number(installed.rows[0]?.schema_version) !== S6_ATTEMPT_LEDGER_SCHEMA_VERSION
    ) {
      throw new Error('S6 schema version marker is invalid');
    }
    await transaction.commit();
  } catch {
    await transaction.rollback().catch(() => undefined);
    throw new Error('S6 Turso attempt ledger migration failed');
  } finally {
    transaction.close();
  }
}

export async function runS6AttemptLedgerMigration(
  argv: readonly string[],
  dependencies: S6AttemptLedgerMigrationDependencies = {}
): Promise<void> {
  const config = readS6AttemptLedgerMigrationConfig(argv, dependencies.env);
  const migrationSql = dependencies.migrationSql ?? (await readFile(MIGRATION_SQL_PATH, 'utf8'));
  const client = (dependencies.createClient ?? ((options) => createClient(options)))(config);
  try {
    await applyS6AttemptLedgerMigration(client, migrationSql);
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
