import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { decodeBackupKey, encryptBackupFile } from './backup-encrypt.mjs';
import {
  parsePostgresBackupManifestJson,
  validatePostgresBackupManifest,
  type PostgresBackupManifest,
} from './backup-manifest.mjs';

const SUPABASE_PROJECT_REF = /^[a-z0-9]{20}$/;
const NEON_PROJECT_REF = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PRODUCTION_SUPABASE_REFS = new Set(['naevwrexybqodxinkrug', 'gwzrvltwlannxiqriegq']);
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

interface TrustedNonProductionDatabaseTarget {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly hostname: string;
}

// Keep empty until staging project IDs and concrete Neon hosts are verified independently.
const TRUSTED_NON_PRODUCTION_DATABASE_TARGETS: readonly TrustedNonProductionDatabaseTarget[] =
  Object.freeze([]);

export type PostgresBackupProvider = 'supabase-new' | 'neon';

export interface NonProductionPostgresTarget {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly targetEnvironment: string;
  readonly databaseUrl: string;
}

export interface PgServiceFiles {
  readonly directory: string;
  readonly serviceName: string;
  readonly environment: NodeJS.ProcessEnv;
}

export interface PgDumpInvocation {
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly command?: string;
}

export type PgDumpRunner = (invocation: PgDumpInvocation) => Promise<void>;

export interface PostgresExportOptions {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly manifest: PostgresBackupManifest;
  readonly outputPath: string;
  readonly databaseUrl?: string;
  readonly targetEnvironment?: string;
  readonly encryptionKey?: string;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly pgDumpRunner?: PgDumpRunner;
}

export interface PostgresExportResult {
  readonly status: 'dry-run' | 'encrypted';
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly outputFile: string;
  readonly outputBytes?: number;
  /** The pg_dump snapshot is not shared with the separate fingerprint collector. */
  readonly sourceFingerprintComparable: false;
}

export function validatePostgresTargetIdentity(
  provider: PostgresBackupProvider,
  projectRef: string
): void {
  if (provider !== 'supabase-new' && provider !== 'neon') {
    throw new Error('PostgreSQL backup provider is not supported');
  }
  const validRef = provider === 'supabase-new' ? SUPABASE_PROJECT_REF : NEON_PROJECT_REF;
  if (!validRef.test(projectRef)) {
    throw new Error('PostgreSQL backup project reference is invalid');
  }
  if (provider === 'supabase-new' && PRODUCTION_SUPABASE_REFS.has(projectRef)) {
    throw new Error('Production project references are blocked by this maintenance CLI');
  }
}

export function assertNonProductionPostgresTarget(target: NonProductionPostgresTarget): URL {
  validatePostgresTargetIdentity(target.provider, target.projectRef);
  if (target.targetEnvironment !== 'non-production') {
    throw new Error('PostgreSQL backup execution requires MAINTENANCE_TARGET_ENV=non-production');
  }
  if (typeof target.databaseUrl !== 'string' || target.databaseUrl.length === 0) {
    throw new Error('Missing MAINTENANCE_NON_PRODUCTION_DATABASE_URL');
  }

  let databaseUrl: URL;
  try {
    databaseUrl = new URL(target.databaseUrl);
  } catch {
    throw new Error('PostgreSQL database URL is invalid');
  }
  if (
    (databaseUrl.protocol !== 'postgres:' && databaseUrl.protocol !== 'postgresql:') ||
    !databaseUrl.hostname ||
    !databaseUrl.username ||
    !databaseUrl.password ||
    databaseUrl.pathname.length < 2
  ) {
    throw new Error('PostgreSQL database URL must include TLS credentials and a database name');
  }
  if (databaseUrl.searchParams.get('sslmode') === 'disable') {
    throw new Error('PostgreSQL maintenance connections must not disable TLS');
  }

  const hostname = databaseUrl.hostname.toLowerCase();
  const trustedTarget = TRUSTED_NON_PRODUCTION_DATABASE_TARGETS.find(
    (candidate) =>
      candidate.provider === target.provider && candidate.projectRef === target.projectRef
  );
  if (!trustedTarget) {
    throw new Error(
      'No reviewed non-production PostgreSQL target is configured; live execution is fail-closed'
    );
  }
  if (hostname !== trustedTarget.hostname) {
    throw new Error(
      'PostgreSQL database URL host does not match the trusted non-production target'
    );
  }
  return databaseUrl;
}

export async function withPostgresServiceFiles<T>(
  target: NonProductionPostgresTarget,
  operation: (files: PgServiceFiles) => Promise<T>
): Promise<T> {
  const url = assertNonProductionPostgresTarget(target);
  const directory = await mkdtemp(join(tmpdir(), 'insight-pg-maintenance-'));
  await chmod(directory, 0o700);

  const serviceName = 'insight-maintenance';
  const servicePath = join(directory, 'pg_service.conf');
  const passwordPath = join(directory, 'pgpass');
  const host = url.hostname;
  const port = url.port || '5432';
  const databaseName = decodeURIComponent(url.pathname.slice(1));
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if ([host, port, databaseName, username, password].some((part) => /[\r\n]/.test(part))) {
    await rm(directory, { recursive: true, force: true });
    throw new Error('PostgreSQL connection fields contain invalid line breaks');
  }

  const service = [
    `[${serviceName}]`,
    `host=${quoteLibpqValue(host)}`,
    `port=${port}`,
    `dbname=${quoteLibpqValue(databaseName)}`,
    `user=${quoteLibpqValue(username)}`,
    'sslmode=require',
    'connect_timeout=10',
    '',
  ].join('\n');
  const passwordLine =
    [host, port, databaseName, username, password].map(escapePgpassField).join(':') + '\n';

  try {
    await writeFile(servicePath, service, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await writeFile(passwordPath, passwordLine, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const environment: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? tmpdir(),
      LANG: 'C',
      PGSERVICE: serviceName,
      PGSERVICEFILE: servicePath,
      PGPASSFILE: passwordPath,
      PGCONNECT_TIMEOUT: '10',
    };
    return await operation({ directory, serviceName, environment });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function exportEncryptedPostgresBackup(
  options: PostgresExportOptions
): Promise<PostgresExportResult> {
  if (typeof options.outputPath !== 'string' || options.outputPath.length === 0) {
    throw new Error('PostgreSQL backup output path is invalid');
  }
  const outputPath = resolve(options.outputPath);
  if (options.outputPath.trim() !== options.outputPath || basename(outputPath).length === 0) {
    throw new Error('PostgreSQL backup output path is invalid');
  }
  validatePostgresTargetIdentity(options.provider, options.projectRef);
  const manifest = validatePostgresBackupManifest(options.manifest);
  const source = manifest.sources.find(
    (candidate) =>
      candidate.provider === options.provider && candidate.projectRef === options.projectRef
  );
  if (!source) {
    throw new Error('Requested PostgreSQL source is not present in the approved backup manifest');
  }

  const dryRun = options.dryRun ?? true;
  if (dryRun) {
    return Object.freeze({
      status: 'dry-run',
      provider: options.provider,
      projectRef: options.projectRef,
      outputFile: basename(outputPath),
      sourceFingerprintComparable: false,
    });
  }

  const target: NonProductionPostgresTarget = {
    provider: options.provider,
    projectRef: options.projectRef,
    targetEnvironment: options.targetEnvironment ?? '',
    databaseUrl: options.databaseUrl ?? '',
  };
  assertNonProductionPostgresTarget(target);
  const encryptionKey = options.encryptionKey ?? process.env.BACKUP_ENCRYPTION_KEY_B64;
  if (!encryptionKey) throw new Error('Missing BACKUP_ENCRYPTION_KEY_B64');
  const validatedKey = decodeBackupKey(encryptionKey);
  validatedKey.fill(0);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > DEFAULT_TIMEOUT_MS) {
    throw new Error('pg_dump timeout must be between 1 second and 30 minutes');
  }

  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  await assertDestinationDoesNotExist(outputPath);
  const directory = await mkdtemp(join(dirname(outputPath), '.insight-pg-export-'));
  await chmod(directory, 0o700);
  const plainDumpPath = join(directory, `database-${randomBytes(8).toString('hex')}.dump`);

  try {
    await withPostgresServiceFiles(target, async (serviceFiles) => {
      const handle = await open(plainDumpPath, 'wx', 0o600);
      await handle.close();
      const runner = options.pgDumpRunner ?? runPgDump;
      await runner({
        args: buildPgDumpArgs(
          manifest,
          options.provider,
          options.projectRef,
          plainDumpPath,
          serviceFiles.serviceName
        ),
        environment: serviceFiles.environment,
        timeoutMs,
      });
    });

    const dumpStat = await lstat(plainDumpPath);
    if (!dumpStat.isFile() || dumpStat.size === 0) {
      throw new Error('pg_dump did not produce a non-empty regular file');
    }
    await chmod(plainDumpPath, 0o600);
    await encryptBackupFile(plainDumpPath, outputPath, encryptionKey);
    const encryptedStat = await lstat(outputPath);
    return Object.freeze({
      status: 'encrypted',
      provider: options.provider,
      projectRef: options.projectRef,
      outputFile: basename(outputPath),
      outputBytes: encryptedStat.size,
      sourceFingerprintComparable: false,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function buildPgDumpArgs(
  manifestValue: unknown,
  provider: PostgresBackupProvider,
  projectRef: string,
  dumpPath: string,
  serviceName: string
): readonly string[] {
  const manifest = validatePostgresBackupManifest(manifestValue);
  const source = manifest.sources.find(
    (candidate) => candidate.provider === provider && candidate.projectRef === projectRef
  );
  if (!source) {
    throw new Error('Requested PostgreSQL source is not present in the approved backup manifest');
  }
  if (typeof dumpPath !== 'string' || dumpPath.length === 0 || /[\r\n]/.test(dumpPath)) {
    throw new Error('PostgreSQL dump path is invalid');
  }
  if (typeof serviceName !== 'string' || !/^[a-z0-9_-]+$/.test(serviceName)) {
    throw new Error('PostgreSQL service name is invalid');
  }
  const tableArgs = source.schemas.flatMap((schema) =>
    schema.tables.map((table) => `--table=${schema.name}.${table.name}`)
  );
  return Object.freeze([
    '--no-password',
    '--format=custom',
    '--no-owner',
    '--no-acl',
    '--strict-names',
    '--lock-wait-timeout=10000',
    ...tableArgs,
    '--file',
    dumpPath,
    '--dbname',
    `service=${serviceName}`,
  ]);
}

async function assertDestinationDoesNotExist(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error('PostgreSQL backup output already exists; refusing to overwrite it');
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('PostgreSQL backup output path is not available');
    }
  }
}

function quoteLibpqValue(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function escapePgpassField(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll(':', '\\:');
}

async function runPgDump(invocation: PgDumpInvocation): Promise<void> {
  const child = spawn(invocation.command ?? 'pg_dump', [...invocation.args], {
    env: invocation.environment,
    stdio: 'ignore',
  });
  await new Promise<void>((resolveRun, rejectRun) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, invocation.timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (error) rejectRun(error);
      else resolveRun();
    };
    child.once('error', () => finish(new Error('Unable to start pg_dump')));
    child.once('close', (code, signal) => {
      if (timedOut || signal !== null)
        finish(new Error('pg_dump exceeded its time limit or was interrupted'));
      else if (code !== 0) finish(new Error(`pg_dump exited with status ${String(code)}`));
      else finish();
    });
  });
}

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const provider = readFlag('--provider');
  const projectRef = readFlag('--project-ref');
  const outputPath = readFlag('--output');
  const manifestPath = readFlag('--manifest');
  if (process.argv.includes('--approved-non-production-project-ref')) {
    throw new Error('Caller-supplied PostgreSQL approval flags are not accepted');
  }
  if (
    (provider !== 'supabase-new' && provider !== 'neon') ||
    !projectRef ||
    !manifestPath ||
    !outputPath
  ) {
    throw new Error(
      'Usage: --provider <supabase-new|neon> --project-ref <ref> --manifest <json> --output <file.enc> [--execute-non-production]'
    );
  }
  const manifest = parsePostgresBackupManifestJson(await readFile(manifestPath, 'utf8'));
  const execute = process.argv.includes('--execute-non-production');
  const result = await exportEncryptedPostgresBackup({
    provider,
    projectRef,
    manifest,
    outputPath,
    dryRun: !execute,
    databaseUrl: process.env.MAINTENANCE_NON_PRODUCTION_DATABASE_URL,
    targetEnvironment: process.env.MAINTENANCE_TARGET_ENV,
    encryptionKey: process.env.BACKUP_ENCRYPTION_KEY_B64,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[postgres-export] FAILED:',
      error instanceof Error ? error.message : 'unknown error'
    );
    process.exitCode = 1;
  });
}
