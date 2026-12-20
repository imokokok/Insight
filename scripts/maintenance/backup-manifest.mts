const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const SUPABASE_PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/;
const NEON_PROJECT_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const MAX_RELATIONS_PER_SCHEMA = 200;

export const P4_STORAGE_TARGETS = [
  {
    source: 'supabase-new',
    target: 'turso-insight',
    kind: 'encrypted-database-backup',
    cadence: 'daily',
    retentionDays: 21,
    retentionBasis: 'proposed; requires approval',
    requiresApproval: true,
  },
  {
    source: 'neon-settlement',
    target: 'turso-insight',
    kind: 'encrypted-database-backup',
    cadence: 'daily',
    retentionDays: 21,
    retentionBasis: 'proposed; requires approval',
    requiresApproval: true,
  },
  {
    source: 'turso-insight',
    target: 'neon-settlement',
    kind: 'compressed-database-backup',
    cadence: 'weekly',
    retentionDays: 28,
    retentionBasis: 'proposed; requires approval',
    requiresApproval: true,
  },
  {
    source: 'archive-b-snapshot-archives',
    target: 'turso-insight',
    kind: 'one-time-encrypted-history-export',
    cadence: 'one-time',
    retentionDays: 90,
    retentionBasis: 'proposed; retain through migration and restore acceptance',
    requiresApproval: true,
  },
  {
    source: 'api-key-usage-event-stream',
    target: 'neon-settlement',
    kind: 'minimal-per-request-audit-events',
    cadence: 'batched-continuous',
    retentionDays: 90,
    retentionBasis: 'proposed only; legacy raw schema has no confirmed TTL',
    fields: [
      'occurred_at',
      'api_key_hash',
      'endpoint_template',
      'method',
      'status_code',
      'response_time_ms',
      'event_id',
    ],
    excludedFields: [
      'raw query/path parameters',
      'request/response payload',
      'ip_address',
      'user_agent',
    ],
    requiresApproval: true,
  },
] as const;

export type PostgresBackupProvider = 'supabase-new' | 'neon';

export interface BackupTableManifest {
  readonly name: string;
  readonly primaryKey: readonly string[];
}

export interface BackupSchemaManifest {
  readonly name: string;
  readonly tables: readonly BackupTableManifest[];
}

export interface BackupSourceManifest {
  readonly provider: PostgresBackupProvider;
  readonly projectRef: string;
  readonly schemas: readonly BackupSchemaManifest[];
}

export interface PostgresBackupManifest {
  readonly version: 1;
  readonly sources: readonly BackupSourceManifest[];
}

type PlainRecord = Record<string, unknown>;

const ALLOWED_SCHEMAS: Readonly<Record<PostgresBackupProvider, ReadonlySet<string>>> = {
  'supabase-new': new Set(['auth', 'public']),
  neon: new Set(['public']),
};

const ALLOWED_AUTH_TABLES = new Set([
  'users',
  'identities',
  'sessions',
  'refresh_tokens',
  'mfa_amr_claims',
  'flow_state',
  'one_time_tokens',
]);

export function parsePostgresBackupManifestJson(json: string): PostgresBackupManifest {
  if (typeof json !== 'string' || json.trim().length === 0) {
    throw new Error('Backup manifest JSON must be a non-empty string');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new Error('Backup manifest JSON is invalid');
  }

  return validatePostgresBackupManifest(parsed);
}

export function validatePostgresBackupManifest(value: unknown): PostgresBackupManifest {
  const manifest = asRecord(value, 'manifest', ['version', 'sources']);
  if (manifest.version !== 1) {
    throw new Error('manifest.version must be 1');
  }
  assertDenseArray(manifest.sources, 'manifest.sources');
  if (manifest.sources.length !== 2) {
    throw new Error(
      'manifest.sources must include exactly one supabase-new source and one neon source'
    );
  }

  const sources = manifest.sources.map((source, index) => validateSource(source, index));
  const providers = new Set(sources.map((source) => source.provider));
  if (providers.size !== 2 || !providers.has('supabase-new') || !providers.has('neon')) {
    throw new Error(
      'manifest.sources must include exactly one supabase-new source and one neon source'
    );
  }
  const projectRefs = sources.map((source) => source.projectRef);
  if (new Set(projectRefs).size !== projectRefs.length) {
    throw new Error('manifest sources must refer to distinct project IDs');
  }

  sources.sort((left, right) => left.provider.localeCompare(right.provider));
  return Object.freeze({
    version: 1,
    sources: Object.freeze(sources),
  });
}

function validateSource(value: unknown, index: number): BackupSourceManifest {
  const path = 'manifest.sources[' + index + ']';
  const source = asRecord(value, path, ['provider', 'projectRef', 'schemas']);
  if (source.provider !== 'supabase-new' && source.provider !== 'neon') {
    throw new Error(path + '.provider is not supported');
  }
  const provider = source.provider;
  const projectRef = readString(source.projectRef, path + '.projectRef');
  const projectRefPattern =
    provider === 'supabase-new' ? SUPABASE_PROJECT_REF_PATTERN : NEON_PROJECT_REF_PATTERN;
  if (!projectRefPattern.test(projectRef)) {
    throw new Error(path + '.projectRef is invalid');
  }
  assertDenseArray(source.schemas, path + '.schemas');
  if (source.schemas.length === 0) {
    throw new Error(path + '.schemas must be a non-empty array');
  }

  const schemas = source.schemas.map((schema, schemaIndex) =>
    validateSchema(schema, provider, path + '.schemas[' + schemaIndex + ']')
  );
  if (!schemas.some((schema) => schema.name === 'public')) {
    throw new Error(path + '.schemas must include public');
  }
  if (provider === 'supabase-new' && !schemas.some((schema) => schema.name === 'auth')) {
    throw new Error(path + '.schemas must include auth');
  }
  if (new Set(schemas.map((schema) => schema.name)).size !== schemas.length) {
    throw new Error(path + '.schemas contains a duplicate schema');
  }

  schemas.sort((left, right) => left.name.localeCompare(right.name));
  return Object.freeze({
    provider,
    projectRef,
    schemas: Object.freeze(schemas),
  });
}

function validateSchema(
  value: unknown,
  provider: PostgresBackupProvider,
  path: string
): BackupSchemaManifest {
  const schema = asRecord(value, path, ['name', 'tables']);
  const name = readIdentifier(schema.name, path + '.name');
  if (!ALLOWED_SCHEMAS[provider].has(name)) {
    throw new Error(path + '.name is outside the approved backup schemas');
  }
  assertDenseArray(schema.tables, path + '.tables');
  if (schema.tables.length === 0) {
    throw new Error(path + '.tables must be a non-empty array');
  }
  if (schema.tables.length > MAX_RELATIONS_PER_SCHEMA) {
    throw new Error(path + '.tables exceeds the 200-relation safety cap');
  }

  const tables = schema.tables.map((table, tableIndex) =>
    validateTable(table, name, path + '.tables[' + tableIndex + ']')
  );
  if (new Set(tables.map((table) => table.name)).size !== tables.length) {
    throw new Error(path + '.tables contains a duplicate table');
  }
  tables.sort((left, right) => left.name.localeCompare(right.name));

  return Object.freeze({
    name,
    tables: Object.freeze(tables),
  });
}

function validateTable(value: unknown, schemaName: string, path: string): BackupTableManifest {
  const table = asRecord(value, path, ['name', 'primaryKey']);
  const name = readIdentifier(table.name, path + '.name');
  if (schemaName === 'auth' && !ALLOWED_AUTH_TABLES.has(name)) {
    throw new Error(path + '.name is outside the approved auth table set');
  }
  assertDenseArray(table.primaryKey, path + '.primaryKey');
  if (table.primaryKey.length === 0) {
    throw new Error(path + '.primaryKey must be a non-empty array');
  }
  const primaryKey = table.primaryKey.map((column, index) =>
    readIdentifier(column, path + '.primaryKey[' + index + ']')
  );
  if (new Set(primaryKey).size !== primaryKey.length) {
    throw new Error(path + '.primaryKey contains a duplicate column');
  }

  return Object.freeze({
    name,
    primaryKey: Object.freeze(primaryKey),
  });
}

function asRecord(value: unknown, path: string, allowedKeys: readonly string[]): PlainRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(path + ' must be an object');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(path + ' must be a plain JSON object');
  }

  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.length !== allowedKeys.length ||
    ownKeys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key)) ||
    allowedKeys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error(path + ' has missing or unsupported fields');
  }
  for (const key of allowedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(path + ' must contain only enumerable data fields');
    }
  }
  return value as PlainRecord;
}

function assertDenseArray(value: unknown, path: string): asserts value is unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(path + ' must be an array');
  }
  const ownNames = Object.getOwnPropertyNames(value);
  if (Object.getOwnPropertySymbols(value).length !== 0 || ownNames.length !== value.length + 1) {
    throw new Error(path + ' must not contain holes or extra properties');
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(path + ' must contain only enumerable data values');
    }
  }
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error(path + ' must be a non-empty trimmed string');
  }
  return value;
}

function readIdentifier(value: unknown, path: string): string {
  const identifier = readString(value, path);
  if (!IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(path + ' must be a lowercase SQL identifier of at most 63 characters');
  }
  return identifier;
}
