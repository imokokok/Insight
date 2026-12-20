import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_TABLES = 400;
const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SUPABASE_PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/;
const NEON_PROJECT_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

type Provider = 'supabase-new' | 'neon';
interface TableFingerprint {
  readonly schema: string;
  readonly table: string;
  readonly primaryKey: readonly string[];
  readonly rowCount: number;
  readonly sha256: string;
  readonly firstPrimaryKey: readonly string[] | null;
  readonly lastPrimaryKey: readonly string[] | null;
}

interface FingerprintRun {
  readonly provider: Provider;
  readonly projectRef: string;
  readonly capturedAt: string;
  readonly fingerprintFormat: 'postgres-jsonb-line-v1';
  readonly primaryKeyBoundaryEncoding: 'postgres-text';
  readonly snapshotIsolation: 'repeatable-read-read-only';
  readonly sourceDumpComparable: false;
  readonly tables: readonly TableFingerprint[];
}

interface LoadedFingerprint {
  readonly run: FingerprintRun;
  readonly sha256: string;
}

interface TableDifference {
  readonly schema: string;
  readonly table: string;
  readonly fields: readonly ('rowCount' | 'sha256' | 'firstPrimaryKey' | 'lastPrimaryKey')[];
}

export interface ParityComparisonReport {
  readonly version: 1;
  readonly status: 'MATCH' | 'MISMATCH';
  readonly dataFingerprintMatch: boolean;
  readonly parityGate: 'INCONCLUSIVE_WITHOUT_SHARED_WATERMARK';
  readonly comparisonContract: {
    readonly fingerprintFormat: 'postgres-jsonb-line-v1';
    readonly primaryKeyBoundaryEncoding: 'postgres-text';
    readonly snapshotIsolation: 'repeatable-read-read-only';
    readonly sharedSnapshot: false;
    readonly sourceDumpComparable: false;
  };
  readonly inputs: readonly {
    readonly provider: Provider;
    readonly capturedAt: string;
    readonly manifestSha256: string;
    readonly tableCount: number;
  }[];
  readonly comparedTableCount: number;
  readonly differences: readonly TableDifference[];
  readonly limitations: readonly string[];
}

/** Parse and compare two locally saved, versioned PostgreSQL fingerprint reports. */
export function compareParityManifests(
  left: unknown,
  right: unknown,
  leftSha256: string,
  rightSha256: string
): ParityComparisonReport {
  if (!SHA256_PATTERN.test(leftSha256) || !SHA256_PATTERN.test(rightSha256)) {
    throw new Error('Input manifest digests must be lowercase SHA-256 hex strings');
  }
  const leftRun = validateFingerprintRun(left);
  const rightRun = validateFingerprintRun(right);
  if (leftRun.provider === rightRun.provider) {
    throw new Error('Inputs must contain one supabase-new and one neon fingerprint report');
  }

  const leftTables = indexTables(leftRun.tables);
  const rightTables = indexTables(rightRun.tables);
  const leftKeys = [...leftTables.keys()].sort();
  const rightKeys = [...rightTables.keys()].sort();
  if (!sameStringArray(leftKeys, rightKeys)) {
    throw new Error('Fingerprint reports must cover exactly the same schema and table set');
  }

  const differences: TableDifference[] = [];
  for (const key of leftKeys) {
    const leftTable = leftTables.get(key);
    const rightTable = rightTables.get(key);
    if (!leftTable || !rightTable) throw new Error('Fingerprint table index is inconsistent');
    if (!sameStringArray(leftTable.primaryKey, rightTable.primaryKey)) {
      throw new Error(`Primary-key definition differs for ${leftTable.schema}.${leftTable.table}`);
    }
    const fields: TableDifference['fields'][number][] = [];
    if (leftTable.rowCount !== rightTable.rowCount) fields.push('rowCount');
    if (leftTable.sha256 !== rightTable.sha256) fields.push('sha256');
    if (!sameJson(leftTable.firstPrimaryKey, rightTable.firstPrimaryKey)) {
      fields.push('firstPrimaryKey');
    }
    if (!sameJson(leftTable.lastPrimaryKey, rightTable.lastPrimaryKey)) {
      fields.push('lastPrimaryKey');
    }
    if (fields.length > 0) {
      differences.push({ schema: leftTable.schema, table: leftTable.table, fields });
    }
  }

  const dataFingerprintMatch = differences.length === 0;
  return Object.freeze({
    version: 1,
    status: dataFingerprintMatch ? 'MATCH' : 'MISMATCH',
    dataFingerprintMatch,
    parityGate: 'INCONCLUSIVE_WITHOUT_SHARED_WATERMARK',
    comparisonContract: {
      fingerprintFormat: leftRun.fingerprintFormat,
      primaryKeyBoundaryEncoding: leftRun.primaryKeyBoundaryEncoding,
      snapshotIsolation: leftRun.snapshotIsolation,
      sharedSnapshot: false as const,
      sourceDumpComparable: false as const,
    },
    inputs: Object.freeze(
      [
        {
          provider: leftRun.provider,
          capturedAt: leftRun.capturedAt,
          manifestSha256: leftSha256,
          tableCount: leftRun.tables.length,
        },
        {
          provider: rightRun.provider,
          capturedAt: rightRun.capturedAt,
          manifestSha256: rightSha256,
          tableCount: rightRun.tables.length,
        },
      ].sort((a, b) => a.provider.localeCompare(b.provider))
    ),
    comparedTableCount: leftKeys.length,
    differences: Object.freeze(differences),
    limitations: Object.freeze([
      'The reports are independent repeatable-read snapshots and contain no shared watermark; equal fingerprints do not prove they represent the same point in time.',
      'The fingerprints are independent of database dump artifacts and do not validate a backup or restore.',
      'This comparison verifies reported fingerprints only; it cannot prove the collectors read the intended databases or complete table contents.',
      'No approved expected-scope manifest is supplied; both reports could omit the same required table and still match.',
      'The input report format contains whole-table fingerprints only; this comparator cannot localize differences by chunk.',
      'Only supabase-new and neon PostgreSQL fingerprint reports in postgres-jsonb-line-v1 format are supported; this does not verify Turso or Cloudflare D1 parity.',
    ]),
  });
}

function validateFingerprintRun(value: unknown): FingerprintRun {
  const record = asRecord(value, 'fingerprint report');
  assertExactKeys(
    record,
    [
      'provider',
      'projectRef',
      'capturedAt',
      'fingerprintFormat',
      'primaryKeyBoundaryEncoding',
      'snapshotIsolation',
      'sourceDumpComparable',
      'tables',
    ],
    'fingerprint report'
  );

  if (record.provider !== 'supabase-new' && record.provider !== 'neon') {
    throw new Error('fingerprint report.provider is not supported');
  }
  const provider = record.provider;
  if (
    typeof record.projectRef !== 'string' ||
    !(provider === 'supabase-new'
      ? SUPABASE_PROJECT_REF_PATTERN.test(record.projectRef)
      : NEON_PROJECT_REF_PATTERN.test(record.projectRef))
  ) {
    throw new Error('fingerprint report.projectRef is invalid');
  }
  if (
    typeof record.capturedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.capturedAt) ||
    new Date(record.capturedAt).toISOString() !== record.capturedAt
  ) {
    throw new Error('fingerprint report.capturedAt must be a canonical UTC timestamp');
  }
  if (record.fingerprintFormat !== 'postgres-jsonb-line-v1') {
    throw new Error('fingerprint report.fingerprintFormat is incompatible');
  }
  if (record.primaryKeyBoundaryEncoding !== 'postgres-text') {
    throw new Error('fingerprint report.primaryKeyBoundaryEncoding is incompatible');
  }
  if (record.snapshotIsolation !== 'repeatable-read-read-only') {
    throw new Error('fingerprint report.snapshotIsolation is incompatible');
  }
  if (record.sourceDumpComparable !== false) {
    throw new Error('fingerprint report.sourceDumpComparable must be false');
  }
  assertDenseArray(record.tables, 'fingerprint report.tables');
  if (record.tables.length === 0 || record.tables.length > MAX_TABLES) {
    throw new Error(`fingerprint report.tables must contain 1 to ${MAX_TABLES} entries`);
  }
  const tables = record.tables.map((table, index) => validateTable(table, index));
  if (new Set(tables.map(tableKey)).size !== tables.length) {
    throw new Error('fingerprint report.tables contains a duplicate schema and table');
  }
  return Object.freeze({
    provider,
    projectRef: record.projectRef,
    capturedAt: record.capturedAt,
    fingerprintFormat: 'postgres-jsonb-line-v1',
    primaryKeyBoundaryEncoding: 'postgres-text',
    snapshotIsolation: 'repeatable-read-read-only',
    sourceDumpComparable: false,
    tables: Object.freeze(tables),
  });
}

function validateTable(value: unknown, index: number): TableFingerprint {
  const path = `fingerprint report.tables[${index}]`;
  const record = asRecord(value, path);
  assertExactKeys(
    record,
    ['schema', 'table', 'primaryKey', 'rowCount', 'sha256', 'firstPrimaryKey', 'lastPrimaryKey'],
    path
  );
  if (typeof record.schema !== 'string' || !IDENTIFIER_PATTERN.test(record.schema)) {
    throw new Error(`${path}.schema is invalid`);
  }
  if (typeof record.table !== 'string' || !IDENTIFIER_PATTERN.test(record.table)) {
    throw new Error(`${path}.table is invalid`);
  }
  const rawPrimaryKey = record.primaryKey;
  assertDenseArray(rawPrimaryKey, `${path}.primaryKey`);
  if (
    rawPrimaryKey.length === 0 ||
    rawPrimaryKey.some(
      (column) => typeof column !== 'string' || !IDENTIFIER_PATTERN.test(column)
    ) ||
    new Set(rawPrimaryKey).size !== rawPrimaryKey.length
  ) {
    throw new Error(`${path}.primaryKey is invalid`);
  }
  const primaryKey = rawPrimaryKey.map((column) => column as string);
  const rowCount = record.rowCount;
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) {
    throw new Error(`${path}.rowCount must be a non-negative safe integer`);
  }
  if (typeof record.sha256 !== 'string' || !SHA256_PATTERN.test(record.sha256)) {
    throw new Error(`${path}.sha256 must be lowercase SHA-256 hex`);
  }
  const firstPrimaryKey = validateBoundary(
    record.firstPrimaryKey,
    primaryKey.length,
    `${path}.firstPrimaryKey`
  );
  const lastPrimaryKey = validateBoundary(
    record.lastPrimaryKey,
    primaryKey.length,
    `${path}.lastPrimaryKey`
  );
  if ((rowCount === 0) !== (firstPrimaryKey === null && lastPrimaryKey === null)) {
    throw new Error(`${path} must have null boundaries exactly when rowCount is zero`);
  }
  if (rowCount > 0 && (firstPrimaryKey === null || lastPrimaryKey === null)) {
    throw new Error(`${path} must include both boundaries when rowCount is positive`);
  }
  return Object.freeze({
    schema: record.schema,
    table: record.table,
    primaryKey: Object.freeze(primaryKey),
    rowCount,
    sha256: record.sha256,
    firstPrimaryKey,
    lastPrimaryKey,
  });
}

function validateBoundary(value: unknown, width: number, path: string): readonly string[] | null {
  if (value === null) return null;
  assertDenseArray(value, path);
  if (value.length !== width) {
    throw new Error(`${path} must be a text tuple matching its primary-key width`);
  }
  const tuple = value.map((part) => {
    if (typeof part !== 'string') {
      throw new Error(`${path} must be a text tuple matching its primary-key width`);
    }
    return part;
  });
  return Object.freeze(tuple);
}

function indexTables(tables: readonly TableFingerprint[]): Map<string, TableFingerprint> {
  return new Map(tables.map((table) => [tableKey(table), table]));
}

function tableKey(table: Pick<TableFingerprint, 'schema' | 'table'>): string {
  return `${table.schema}.${table.table}`;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must be a plain JSON object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new Error(`${path} must not contain symbol properties`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw new Error(`${path} must contain only enumerable data properties`);
    }
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  path: string
): void {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (!sameStringArray(actual, expected))
    throw new Error(`${path} has unexpected or missing fields`);
}

function assertDenseArray(value: unknown, path: string): asserts value is unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(`${path} must be a plain JSON array`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) {
      throw new Error(`${path} must not contain non-index properties`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw new Error(`${path} must contain only enumerable data entries`);
    }
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw new Error(`${path} must not be sparse`);
  }
}

async function loadFingerprint(path: string): Promise<LoadedFingerprint> {
  const info = await lstat(path);
  if (!info.isFile() || info.size <= 0 || info.size > MAX_INPUT_BYTES) {
    throw new Error(`Input must be a regular file between 1 and ${MAX_INPUT_BYTES} bytes`);
  }
  const bytes = await readFile(path);
  if (bytes.byteLength !== info.size || bytes.byteLength > MAX_INPUT_BYTES) {
    throw new Error('Input file changed while it was being read or exceeds the size limit');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw new Error('Input is not valid JSON');
  }
  return {
    run: validateFingerprintRun(parsed),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function parseArgs(argv: readonly string[]): { left: string; right: string } {
  let left: string | undefined;
  let right: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== '--left' && flag !== '--right') || !value || value.startsWith('--')) {
      throw new Error('Usage: --left <supabase-fingerprint.json> --right <neon-fingerprint.json>');
    }
    if (flag === '--left') {
      if (left) throw new Error('Usage: --left and --right must each be provided once');
      left = value;
    } else {
      if (right) throw new Error('Usage: --left and --right must each be provided once');
      right = value;
    }
    index += 1;
  }
  if (!left || !right) {
    throw new Error('Usage: --left <supabase-fingerprint.json> --right <neon-fingerprint.json>');
  }
  return { left: resolve(left), right: resolve(right) };
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const paths = parseArgs(argv);
  const [left, right] = await Promise.all([
    loadFingerprint(paths.left),
    loadFingerprint(paths.right),
  ]);
  const report = compareParityManifests(left.run, right.run, left.sha256, right.sha256);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.dataFingerprintMatch) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[compare-parity-manifests] FAILED:',
      error instanceof Error ? error.message : 'unknown error'
    );
    process.exitCode = 2;
  });
}
