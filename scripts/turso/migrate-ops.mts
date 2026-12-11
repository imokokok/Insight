import { createClient, type Client } from '@libsql/client/web';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureApiKeyUsageSchema,
  isApiKeyUsageSchemaCurrent,
  API_KEY_USAGE_SCHEMA_VERSION,
} from '@/lib/turso/ops/apiKeyUsageSchema';
import {
  ensureArchiveBStagingSchema,
  ensureTursoOpsSchema,
  isArchiveBStagingSchemaCurrent,
  TURSO_OPS_SCHEMA_VERSION,
} from '@/lib/turso/ops/schema';

const STAGING_DATABASE_URL_ENV = 'ARCHIVE_B_STAGING_TURSO_DATABASE_URL';
const STAGING_AUTH_TOKEN_ENV = 'ARCHIVE_B_STAGING_TURSO_AUTH_TOKEN';
const APPROVED_STAGING_TURSO_HOST = 'insight-staging-imokokok.aws-ap-southeast-1.turso.io';

export type OpsStagingMigrationConfig = { url: string; authToken: string };

export type OpsMigrationDependencies = {
  env?: NodeJS.ProcessEnv;
  createClient?: (config: OpsStagingMigrationConfig) => Client;
  applyMigrations?: (client: Client) => Promise<void>;
  log?: (message: string) => void;
};

/**
 * Require a deliberate Staging target and dedicated credentials. Generic
 * Turso/ops/price environment variables are intentionally never fallbacks.
 */
export function readOpsStagingMigrationConfig(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): OpsStagingMigrationConfig {
  let target: string | undefined;
  let manuallyEnabled = false;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--enable-staging-migration') {
      if (manuallyEnabled) throw new Error('Repeated option: --enable-staging-migration');
      manuallyEnabled = true;
      continue;
    }
    if (argument === '--target') {
      if (target !== undefined || !argv[index + 1] || argv[index + 1].startsWith('--')) {
        throw new Error('Missing or repeated value for --target');
      }
      target = argv[++index];
      continue;
    }
    throw new Error(`Unknown migration option: ${argument}`);
  }

  if (target !== 'staging') {
    throw new Error('Ops schema migration requires the explicit --target staging option');
  }
  if (!manuallyEnabled) {
    throw new Error('Ops schema migration requires --enable-staging-migration');
  }

  const url = env[STAGING_DATABASE_URL_ENV]?.trim();
  const authToken = env[STAGING_AUTH_TOKEN_ENV]?.trim();
  if (!url || !authToken) {
    throw new Error(
      `Missing dedicated Staging configuration: ${STAGING_DATABASE_URL_ENV} and ${STAGING_AUTH_TOKEN_ENV}`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Staging Turso URL is invalid');
  }
  const host = parsed.hostname.toLowerCase();
  const stagingHost = host === APPROVED_STAGING_TURSO_HOST;
  if (
    !['libsql:', 'https:'].includes(parsed.protocol) ||
    !stagingHost ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new Error('Turso migration target is not the approved insight-staging database');
  }

  return { url, authToken };
}

/** Validate all intent and target identity before constructing a client. */
export async function runOpsStagingMigration(
  argv: readonly string[],
  dependencies: OpsMigrationDependencies = {}
): Promise<void> {
  const config = readOpsStagingMigrationConfig(argv, dependencies.env);
  const client = (dependencies.createClient ?? ((options) => createClient(options)))(config);
  try {
    await (dependencies.applyMigrations ?? applyOpsMigrations)(client);
    (dependencies.log ?? console.log)(
      `Turso Staging ops schema v${TURSO_OPS_SCHEMA_VERSION} and API usage schema v${API_KEY_USAGE_SCHEMA_VERSION} are ready.`
    );
  } finally {
    client.close();
  }
}

async function applyOpsMigrations(client: Client): Promise<void> {
  await ensureTursoOpsSchema(client);
  await ensureArchiveBStagingSchema(client);
  await ensureApiKeyUsageSchema(client);
  if (!(await isArchiveBStagingSchemaCurrent(client))) {
    throw new Error('Turso Archive B schema version marker was not installed');
  }
  if (!(await isApiKeyUsageSchemaCurrent(client))) {
    throw new Error('Turso API usage schema version marker was not installed');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  runOpsStagingMigration(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Turso Staging migration failed';
    process.stderr.write(`Turso Staging migration rejected: ${message}\n`);
    process.exitCode = 1;
  });
}
