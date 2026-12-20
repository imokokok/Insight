import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_RELATIONS_PER_SCHEMA,
  P4_STORAGE_TARGETS,
  parsePostgresBackupManifestJson,
  validatePostgresBackupManifest,
} from '../maintenance/backup-manifest.mjs';

function validManifest(): unknown {
  return {
    version: 1,
    sources: [
      {
        provider: 'supabase-new',
        projectRef: 'abcdefghijklmnopqrst',
        schemas: [
          {
            name: 'public',
            tables: [{ name: 'execution_receipts', primaryKey: ['id'] }],
          },
          {
            name: 'auth',
            tables: [{ name: 'users', primaryKey: ['id'] }],
          },
        ],
      },
      {
        provider: 'neon',
        projectRef: 'ep-green-lake-123',
        schemas: [
          {
            name: 'public',
            tables: [{ name: 'settlement_evidence', primaryKey: ['id', 'observed_at'] }],
          },
        ],
      },
    ],
  };
}

test('backup manifest parses and freezes the complete supported source set', () => {
  const manifest = parsePostgresBackupManifestJson(JSON.stringify(validManifest()));

  assert.equal(manifest.version, 1);
  assert.deepEqual(
    manifest.sources.map((source) => source.provider),
    ['neon', 'supabase-new']
  );
  assert.deepEqual(
    manifest.sources.find((source) => source.provider === 'neon')?.schemas[0]?.tables[0]
      ?.primaryKey,
    ['id', 'observed_at']
  );
  assert.ok(Object.isFrozen(manifest));
  assert.ok(Object.isFrozen(manifest.sources));
  assert.ok(Object.isFrozen(manifest.sources[0]?.schemas));
  assert.ok(Object.isFrozen(manifest.sources[0]?.schemas[0]?.tables));
  assert.ok(Object.isFrozen(manifest.sources[0]?.schemas[0]?.tables[0]?.primaryKey));
});

test('backup manifest rejects malformed JSON, unsupported versions, and unknown properties', () => {
  assert.throws(() => parsePostgresBackupManifestJson('{'), /invalid/i);

  const wrongVersion = validManifest() as { version: number };
  wrongVersion.version = 2;
  assert.throws(() => validatePostgresBackupManifest(wrongVersion), /version must be 1/i);

  const withUnexpectedField = validManifest() as Record<string, unknown>;
  withUnexpectedField.extra = true;
  assert.throws(() => validatePostgresBackupManifest(withUnexpectedField), /unsupported fields/i);

  const sparseSources = validManifest() as { sources: unknown[] };
  delete sparseSources.sources[0];
  assert.throws(() => validatePostgresBackupManifest(sparseSources), /holes/i);

  const accessorManifest = validManifest() as Record<string, unknown>;
  Object.defineProperty(accessorManifest, 'sources', {
    enumerable: true,
    get: () => [],
  });
  assert.throws(() => validatePostgresBackupManifest(accessorManifest), /data fields/i);
});

test('backup manifest rejects incomplete source sets, duplicate providers, and duplicate project refs', () => {
  const incomplete = validManifest() as { sources: unknown[] };
  incomplete.sources.pop();
  assert.throws(() => validatePostgresBackupManifest(incomplete), /exactly one/i);

  const duplicateProvider = validManifest() as { sources: Array<Record<string, unknown>> };
  const secondSource = duplicateProvider.sources[1]!;
  duplicateProvider.sources[1] = {
    ...secondSource,
    provider: 'supabase-new',
    projectRef: 'zyxwvutsrqponmlkjihg',
    schemas: [
      {
        name: 'public',
        tables: [{ name: 'settlement_evidence', primaryKey: ['id', 'observed_at'] }],
      },
      { name: 'auth', tables: [{ name: 'users', primaryKey: ['id'] }] },
    ],
  };
  assert.throws(() => validatePostgresBackupManifest(duplicateProvider), /exactly one/i);

  const duplicateProjectRef = validManifest() as { sources: Array<Record<string, unknown>> };
  duplicateProjectRef.sources[1] = {
    ...duplicateProjectRef.sources[1],
    projectRef: 'abcdefghijklmnopqrst',
  };
  assert.throws(() => validatePostgresBackupManifest(duplicateProjectRef), /distinct project/i);
});

test('backup manifest caps each schema at 200 relations and rejects duplicate relations', () => {
  const overLimit = validManifest() as {
    sources: Array<{ schemas: Array<{ name: string; tables: unknown[] }> }>;
  };
  overLimit.sources[0]!.schemas[0]!.tables = Array.from(
    { length: MAX_RELATIONS_PER_SCHEMA + 1 },
    (_, index) => ({ name: 'table_' + index, primaryKey: ['id'] })
  );
  assert.throws(() => validatePostgresBackupManifest(overLimit), /200-relation safety cap/i);

  const duplicateTable = validManifest() as {
    sources: Array<{ schemas: Array<{ tables: unknown[] }> }>;
  };
  duplicateTable.sources[0]!.schemas[0]!.tables.push({
    name: 'execution_receipts',
    primaryKey: ['id'],
  });
  assert.throws(() => validatePostgresBackupManifest(duplicateTable), /duplicate table/i);

  const duplicateSchema = validManifest() as {
    sources: Array<{ schemas: Array<{ name: string; tables: unknown[] }> }>;
  };
  duplicateSchema.sources[0]!.schemas.push({
    name: 'public',
    tables: [{ name: 'another_table', primaryKey: ['id'] }],
  });
  assert.throws(() => validatePostgresBackupManifest(duplicateSchema), /duplicate schema/i);
});

test('backup manifest rejects missing, duplicated, and unsafe primary-key identifiers', () => {
  const noPrimaryKey = validManifest() as {
    sources: Array<{ schemas: Array<{ tables: Array<Record<string, unknown>> }> }>;
  };
  noPrimaryKey.sources[0]!.schemas[0]!.tables[0]!.primaryKey = [];
  assert.throws(() => validatePostgresBackupManifest(noPrimaryKey), /non-empty array/i);

  const duplicatePrimaryKey = validManifest() as {
    sources: Array<{ schemas: Array<{ tables: Array<Record<string, unknown>> }> }>;
  };
  duplicatePrimaryKey.sources[0]!.schemas[0]!.tables[0]!.primaryKey = ['id', 'id'];
  assert.throws(() => validatePostgresBackupManifest(duplicatePrimaryKey), /duplicate column/i);

  const unsafeName = validManifest() as {
    sources: Array<{ schemas: Array<{ tables: Array<Record<string, unknown>> }> }>;
  };
  unsafeName.sources[0]!.schemas[0]!.tables[0]!.name = 'orders;drop';
  assert.throws(() => validatePostgresBackupManifest(unsafeName), /lowercase SQL identifier/i);

  const unsafeAuthTable = validManifest() as {
    sources: Array<{ schemas: Array<{ name: string; tables: unknown[] }> }>;
  };
  unsafeAuthTable.sources[0]!.schemas[1]!.tables[0] = {
    name: 'oauth_clients',
    primaryKey: ['id'],
  };
  assert.throws(() => validatePostgresBackupManifest(unsafeAuthTable), /approved auth table set/i);

  const unsafeSchema = validManifest() as {
    sources: Array<{ schemas: Array<{ name: string }> }>;
  };
  unsafeSchema.sources[0]!.schemas[0]!.name = 'pg_catalog';
  assert.throws(() => validatePostgresBackupManifest(unsafeSchema), /approved backup schemas/i);
});

test('P4 no-R2 map keeps backup targets cross-database and raw audit retention explicitly proposed', () => {
  for (const target of P4_STORAGE_TARGETS) {
    assert.notEqual(target.source, target.target, `${target.source} must not back up into itself`);
    assert.equal(target.requiresApproval, true);
  }
  const audit = P4_STORAGE_TARGETS.find(
    (target) => target.kind === 'minimal-per-request-audit-events'
  );
  assert.ok(audit);
  assert.equal(audit?.retentionDays, 90);
  assert.match(audit?.retentionBasis ?? '', /legacy raw schema has no confirmed TTL/i);
  assert.ok(audit?.fields.includes('event_id'));
  assert.ok(audit?.excludedFields.includes('ip_address'));
  assert.ok(audit?.excludedFields.includes('user_agent'));
});
