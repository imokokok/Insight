import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { fingerprintOrderedRows, type RowsFingerprint } from './backup-fingerprint.mjs';
import {
  parsePostgresBackupManifestJson,
  type BackupSchemaManifest,
  type BackupSourceManifest,
  type BackupTableManifest,
  type PostgresBackupProvider,
} from './backup-manifest.mjs';
import {
  assertNonProductionPostgresTarget,
  validatePostgresTargetIdentity,
  withPostgresServiceFiles,
  type NonProductionPostgresTarget,
} from './postgres-export.mjs';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_TABLES_PER_SCHEMA = 200;
const MAX_ROW_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const QUEUE_CAPACITY = 1;
const APPROVED_AUTH_TABLES = new Set([
  'users',
  'identities',
  'sessions',
  'refresh_tokens',
  'mfa_amr_claims',
  'flow_state',
  'one_time_tokens',
]);

export interface FingerprintTableSpec {
  readonly schema: string;
  readonly name: string;
  readonly primaryKey: readonly string[];
}

export interface PostgresTableFingerprint extends RowsFingerprint {
  readonly schema: string;
  readonly table: string;
  readonly primaryKey: readonly string[];
}

export interface FingerprintRunResult {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly capturedAt: string;
  readonly fingerprintFormat: 'postgres-jsonb-line-v1';
  readonly primaryKeyBoundaryEncoding: 'postgres-text';
  readonly snapshotIsolation: 'repeatable-read-read-only';
  /** This snapshot is independent of pg_dump and cannot validate that backup. */
  readonly sourceDumpComparable: false;
  readonly tables: readonly PostgresTableFingerprint[];
}

export type TableRowsProvider = (table: FingerprintTableSpec) => AsyncIterable<unknown>;

export interface FingerprintRunOptions {
  readonly source: BackupSourceManifest;
  readonly rowsForTable: TableRowsProvider;
}

export interface ManifestFingerprintsResult {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly tables: readonly PostgresTableFingerprint[];
}

export interface DatabaseFingerprintOptions {
  readonly source: BackupSourceManifest;
  readonly target: NonProductionPostgresTarget;
  readonly outputPath: string;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
}

export function sourceTables(source: BackupSourceManifest): readonly FingerprintTableSpec[] {
  validatePostgresTargetIdentity(source.provider, source.projectRef);
  const tables: FingerprintTableSpec[] = [];
  for (const schema of source.schemas) {
    validateIdentifier(schema.name, 'schema');
    if (!Array.isArray(schema.tables) || schema.tables.length === 0) {
      throw new Error('Every backup schema must declare at least one table');
    }
    if (schema.tables.length > MAX_TABLES_PER_SCHEMA) {
      throw new Error('Backup schema exceeds the 200-table safety cap');
    }
    for (const table of schema.tables) {
      validateTable(source.provider, schema, table);
      tables.push({
        schema: schema.name,
        name: table.name,
        primaryKey: table.primaryKey,
      });
    }
  }
  if (tables.length === 0) throw new Error('Backup source contains no tables');
  return Object.freeze(tables);
}

export function buildFingerprintExportScript(
  tables: readonly FingerprintTableSpec[],
  statementTimeoutMs = DEFAULT_TIMEOUT_MS
): string {
  if (!Array.isArray(tables) || tables.length === 0) {
    throw new Error('Fingerprint collection requires at least one table');
  }
  if (tables.length > MAX_TABLES_PER_SCHEMA * 2) {
    throw new Error('Fingerprint collection exceeds the 400-table safety cap');
  }
  if (
    !Number.isSafeInteger(statementTimeoutMs) ||
    statementTimeoutMs < 1000 ||
    statementTimeoutMs > DEFAULT_TIMEOUT_MS
  ) {
    throw new Error('Fingerprint statement timeout must be between 1 second and 30 minutes');
  }
  for (const table of tables) validateTableSpec(table);

  const lines = [
    '\\set ON_ERROR_STOP on',
    '\\set QUIET 1',
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    `SET LOCAL statement_timeout = '${statementTimeoutMs}ms';`,
    "SET LOCAL lock_timeout = '10000ms';",
  ];
  tables.forEach((table, index) => {
    lines.push(
      `\\echo __INSIGHT_TABLE_START_${index}__`,
      `COPY (SELECT jsonb_build_object('row', to_jsonb(t), 'primary_key', jsonb_build_array(${table.primaryKey.map((column: string) => `t.${quoteIdentifier(column)}::text`).join(', ')}))::text FROM ${quoteIdentifier(table.schema)}.${quoteIdentifier(table.name)} AS t ORDER BY ${table.primaryKey.map((column: string) => `t.${quoteIdentifier(column)}`).join(', ')}) TO STDOUT;`,
      `\\echo __INSIGHT_TABLE_END_${index}__`
    );
  });
  lines.push('COMMIT;', '');
  return lines.join('\n');
}

export async function collectManifestFingerprints(
  options: FingerprintRunOptions
): Promise<ManifestFingerprintsResult> {
  const tables = sourceTables(options.source);
  const fingerprints: PostgresTableFingerprint[] = [];
  for (const table of tables) {
    const fingerprint = await fingerprintOrderedRows(options.rowsForTable(table), table.primaryKey);
    fingerprints.push(
      Object.freeze({
        schema: table.schema,
        table: table.name,
        primaryKey: Object.freeze([...table.primaryKey]),
        ...fingerprint,
      })
    );
  }
  return Object.freeze({
    provider: options.source.provider,
    projectRef: options.source.projectRef,
    tables: Object.freeze(fingerprints),
  });
}

/** Hashes the exact PostgreSQL JSONB text output to preserve large numeric values. */
export async function fingerprintOrderedJsonLines(
  lines: AsyncIterable<string>,
  primaryKeyColumns: readonly string[]
): Promise<RowsFingerprint> {
  if (
    lines === null ||
    (typeof lines !== 'object' && typeof lines !== 'function') ||
    typeof (lines as AsyncIterable<string>)[Symbol.asyncIterator] !== 'function'
  ) {
    throw new Error('PostgreSQL fingerprint rows must be an AsyncIterable');
  }
  if (!Array.isArray(primaryKeyColumns) || primaryKeyColumns.length === 0) {
    throw new Error('Primary-key columns must be a non-empty array');
  }
  for (const column of primaryKeyColumns) validateIdentifier(column, 'primary-key column');

  const hash = createHash('sha256');
  hash.update('INSIGHT-POSTGRES-JSONB-LINES-V1\n', 'utf8');
  hash.update(JSON.stringify(primaryKeyColumns), 'utf8');
  hash.update('\n', 'utf8');
  let rowCount = 0;
  let firstPrimaryKey: readonly string[] | null = null;
  let lastPrimaryKey: readonly string[] | null = null;
  let previousPrimaryKey: string | undefined;

  for await (const line of lines) {
    if (
      typeof line !== 'string' ||
      line.length === 0 ||
      Buffer.byteLength(line, 'utf8') > MAX_ROW_BYTES
    ) {
      throw new Error('PostgreSQL emitted an empty or oversized fingerprint row');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error('PostgreSQL emitted an invalid JSON fingerprint row');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('PostgreSQL fingerprint row must be an object');
    }
    const record = parsed as Record<string, unknown>;
    if (record.row === null || typeof record.row !== 'object' || Array.isArray(record.row)) {
      throw new Error('PostgreSQL fingerprint row payload must be an object');
    }
    if (
      !Array.isArray(record.primary_key) ||
      record.primary_key.length !== primaryKeyColumns.length ||
      record.primary_key.some((value) => typeof value !== 'string')
    ) {
      throw new Error('PostgreSQL fingerprint row has an invalid text primary key');
    }
    const primaryKey = record.primary_key as string[];
    const primaryKeyJson = JSON.stringify(primaryKey);
    if (primaryKeyJson === previousPrimaryKey) {
      throw new Error(
        'Ordered PostgreSQL fingerprint stream contains an adjacent duplicate primary key'
      );
    }
    previousPrimaryKey = primaryKeyJson;
    if (rowCount === Number.MAX_SAFE_INTEGER) {
      throw new Error('PostgreSQL fingerprint row count exceeds the safe integer range');
    }
    const boundary = Object.freeze([...primaryKey]);
    if (firstPrimaryKey === null) firstPrimaryKey = boundary;
    lastPrimaryKey = boundary;
    rowCount += 1;
    hash.update(line, 'utf8');
    hash.update('\n', 'utf8');
  }

  return Object.freeze({
    rowCount,
    sha256: hash.digest('hex'),
    firstPrimaryKey,
    lastPrimaryKey,
  });
}

export async function collectDatabaseFingerprints(options: DatabaseFingerprintOptions): Promise<
  | FingerprintRunResult
  | {
      readonly status: 'dry-run';
      readonly provider: string;
      readonly projectRef: string;
      readonly tableCount: number;
      readonly outputFile: string;
    }
> {
  if (typeof options.outputPath !== 'string' || options.outputPath.length === 0) {
    throw new Error('Fingerprint output path is invalid');
  }
  const outputPath = resolve(options.outputPath);
  if (options.outputPath.trim() !== options.outputPath || basename(outputPath).length === 0) {
    throw new Error('Fingerprint output path is invalid');
  }
  if (options.dryRun ?? true) {
    const tables = sourceTables(options.source);
    validatePostgresTargetIdentity(options.source.provider, options.source.projectRef);
    return Object.freeze({
      status: 'dry-run',
      provider: options.source.provider,
      projectRef: options.source.projectRef,
      tableCount: tables.length,
      outputFile: basename(outputPath),
    });
  }
  if (
    options.target.provider !== options.source.provider ||
    options.target.projectRef !== options.source.projectRef
  ) {
    throw new Error('Fingerprint target does not match the approved backup manifest source');
  }
  assertNonProductionPostgresTarget(options.target);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > DEFAULT_TIMEOUT_MS) {
    throw new Error('Fingerprint process timeout must be between 1 second and 30 minutes');
  }
  const tables = sourceTables(options.source);
  const outputDir = dirname(outputPath);
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await assertOutputDoesNotExist(outputPath);
  const directory = await mkdtemp(join(outputDir, '.insight-pg-fingerprint-'));
  await chmod(directory, 0o700);
  const scriptPath = join(directory, 'fingerprint.sql');
  const resultPath = join(directory, 'fingerprint.json');

  try {
    await writeFile(scriptPath, buildFingerprintExportScript(tables, timeoutMs), {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    const result = await withPostgresServiceFiles(options.target, async (serviceFiles) =>
      runPsqlFingerprintCommand({
        source: options.source,
        tables,
        scriptPath,
        environment: serviceFiles.environment,
        timeoutMs,
      })
    );
    const serialized = JSON.stringify(result, null, 2) + '\n';
    await writeFile(resultPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const staged = await open(resultPath, 'r+');
    try {
      await staged.sync();
    } finally {
      await staged.close();
    }
    // Link is atomic and refuses to replace an existing evidence file.
    await link(resultPath, outputPath);
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runPsqlFingerprintCommand(args: {
  readonly source: BackupSourceManifest;
  readonly tables: readonly FingerprintTableSpec[];
  readonly scriptPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<FingerprintRunResult> {
  const child = spawn(
    'psql',
    [
      '--no-psqlrc',
      '--quiet',
      '--tuples-only',
      '--no-align',
      '--dbname',
      'service=insight-maintenance',
      '--file',
      args.scriptPath,
    ],
    { env: args.environment, stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once('error', () => resolveExit({ code: -1, signal: null }));
      child.once('close', (code, signal) => resolveExit({ code, signal }));
    }
  );
  let timedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
  }, args.timeoutMs);
  const reader = createInterface({ input: child.stdout });
  const results: PostgresTableFingerprint[] = [];
  let tableIndex = 0;
  let current:
    | {
        readonly queue: BoundedAsyncQueue<string>;
        readonly fingerprint: Promise<RowsFingerprint>;
      }
    | undefined;
  try {
    for await (const rawLine of reader) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === `__INSIGHT_TABLE_START_${tableIndex}__`) {
        if (current || tableIndex >= args.tables.length) {
          throw new Error('psql emitted an unexpected table boundary');
        }
        const queue = new BoundedAsyncQueue<string>(QUEUE_CAPACITY);
        const table = args.tables[tableIndex];
        const fingerprint = fingerprintOrderedJsonLines(queue, table.primaryKey);
        fingerprint.catch((error: unknown) => queue.fail(error));
        current = { queue, fingerprint };
        continue;
      }
      if (line === `__INSIGHT_TABLE_END_${tableIndex}__`) {
        if (!current) throw new Error('psql ended a table without a matching start');
        current.queue.close();
        const fingerprint = await current.fingerprint;
        const table = args.tables[tableIndex];
        results.push(
          Object.freeze({
            schema: table.schema,
            table: table.name,
            primaryKey: Object.freeze([...table.primaryKey]),
            ...fingerprint,
          })
        );
        current = undefined;
        tableIndex += 1;
        continue;
      }
      if (!current || line.length === 0) {
        throw new Error('psql emitted data outside a table result');
      }
      if (Buffer.byteLength(line, 'utf8') > MAX_ROW_BYTES) {
        throw new Error('A PostgreSQL row exceeds the 64 MiB fingerprint safety cap');
      }
      await current.queue.push(line);
    }

    const status = await childExit;
    if (timedOut || status.signal !== null || status.code !== 0) {
      throw new Error(
        timedOut || status.signal !== null
          ? 'psql exceeded its time limit or was interrupted'
          : `psql exited with status ${String(status.code)}`
      );
    }
    if (current || tableIndex !== args.tables.length) {
      throw new Error('psql ended before every manifest table was fingerprinted');
    }
  } catch (error) {
    reader.close();
    current?.queue.fail(error);
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await childExit;
    throw error;
  } finally {
    clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
  }

  return Object.freeze({
    provider: args.source.provider,
    projectRef: args.source.projectRef,
    capturedAt: new Date().toISOString(),
    fingerprintFormat: 'postgres-jsonb-line-v1',
    primaryKeyBoundaryEncoding: 'postgres-text',
    snapshotIsolation: 'repeatable-read-read-only',
    sourceDumpComparable: false,
    tables: Object.freeze(results),
  });
}

class BoundedAsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly consumers: Array<{
    readonly resolve: (result: IteratorResult<T>) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  private readonly producers: Array<() => void> = [];
  private closed = false;
  private failure: unknown;

  constructor(private readonly capacity: number) {}

  async push(value: T): Promise<void> {
    while (true) {
      if (this.failure !== undefined) throw this.failure;
      if (this.closed) throw new Error('Fingerprint row queue is closed');
      const consumer = this.consumers.shift();
      if (consumer) {
        consumer.resolve({ value, done: false });
        return;
      }
      if (this.values.length < this.capacity) {
        this.values.push(value);
        return;
      }
      await new Promise<void>((resolveWait) => this.producers.push(resolveWait));
    }
  }

  close(): void {
    this.closed = true;
    while (this.consumers.length > 0) {
      this.consumers.shift()?.resolve({ value: undefined, done: true });
    }
    while (this.producers.length > 0) this.producers.shift()?.();
  }

  fail(error: unknown): void {
    this.failure = error ?? new Error('Fingerprint queue failed');
    this.closed = true;
    while (this.consumers.length > 0) {
      this.consumers.shift()?.reject(this.failure);
    }
    while (this.producers.length > 0) this.producers.shift()?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async (): Promise<IteratorResult<T>> => {
        if (this.failure !== undefined) throw this.failure;
        if (this.values.length > 0) {
          const value = this.values.shift() as T;
          this.producers.shift()?.();
          return { value, done: false };
        }
        if (this.closed) return { value: undefined, done: true };
        return await new Promise<IteratorResult<T>>((resolveNext, rejectNext) => {
          this.consumers.push({ resolve: resolveNext, reject: rejectNext });
        });
      },
    };
  }
}

function validateTable(
  provider: PostgresBackupProvider,
  schema: BackupSchemaManifest,
  table: BackupTableManifest
): void {
  validateIdentifier(table.name, 'table');
  if (!Array.isArray(table.primaryKey) || table.primaryKey.length === 0) {
    throw new Error('Every fingerprint table must have a non-empty primary key');
  }
  if (new Set(table.primaryKey).size !== table.primaryKey.length) {
    throw new Error('Fingerprint primary-key columns contain a duplicate');
  }
  for (const column of table.primaryKey) validateIdentifier(column, 'primary-key column');
  if (
    (provider === 'supabase-new' && schema.name !== 'public' && schema.name !== 'auth') ||
    (provider === 'neon' && schema.name !== 'public')
  ) {
    throw new Error('Fingerprint source schema is outside the approved schema allowlist');
  }
  if (
    provider === 'supabase-new' &&
    schema.name === 'auth' &&
    !APPROVED_AUTH_TABLES.has(table.name)
  ) {
    throw new Error('Fingerprint auth table is outside the approved backup table set');
  }
}

function validateTableSpec(table: FingerprintTableSpec): void {
  if (table === null || typeof table !== 'object') {
    throw new Error('Fingerprint table must be an object');
  }
  validateIdentifier(table.schema, 'schema');
  validateIdentifier(table.name, 'table');
  if (!Array.isArray(table.primaryKey) || table.primaryKey.length === 0) {
    throw new Error('Fingerprint primary-key columns must be a non-empty array');
  }
  if (new Set(table.primaryKey).size !== table.primaryKey.length) {
    throw new Error('Fingerprint primary-key columns contain a duplicate');
  }
  for (const column of table.primaryKey) validateIdentifier(column, 'primary-key column');
}

function validateIdentifier(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(`Fingerprint ${label} must be a lowercase SQL identifier`);
  }
}

function quoteIdentifier(value: string): string {
  validateIdentifier(value, 'SQL identifier');
  return `"${value}"`;
}

async function assertOutputDoesNotExist(path: string): Promise<void> {
  try {
    await lstat(path);
    throw new Error('Fingerprint output already exists; refusing to overwrite it');
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Fingerprint output path is not available');
    }
  }
}

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const provider = readFlag('--provider');
  const projectRef = readFlag('--project-ref');
  const manifestPath = readFlag('--manifest');
  const outputPath = readFlag('--output');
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
      'Usage: --provider <supabase-new|neon> --project-ref <ref> --manifest <json> --output <json> [--execute-non-production]'
    );
  }
  const manifest = parsePostgresBackupManifestJson(await readFile(manifestPath, 'utf8'));
  const source = manifest.sources.find(
    (candidate) => candidate.provider === provider && candidate.projectRef === projectRef
  );
  if (!source) throw new Error('Requested source is not present in the backup manifest');
  const execute = process.argv.includes('--execute-non-production');
  const result = await collectDatabaseFingerprints({
    source,
    target: {
      provider,
      projectRef,
      targetEnvironment: process.env.MAINTENANCE_TARGET_ENV ?? '',
      databaseUrl: process.env.MAINTENANCE_NON_PRODUCTION_DATABASE_URL ?? '',
    },
    outputPath,
    dryRun: !execute,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[postgres-fingerprint] FAILED:',
      error instanceof Error ? error.message : 'unknown error'
    );
    process.exitCode = 1;
  });
}
