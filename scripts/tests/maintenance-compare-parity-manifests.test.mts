import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { compareParityManifests, main } from '../maintenance/compare-parity-manifests.mjs';

const validTable = {
  schema: 'public',
  table: 'accounts',
  primaryKey: ['id'],
  rowCount: 2,
  sha256: 'a'.repeat(64),
  firstPrimaryKey: ['1'],
  lastPrimaryKey: ['2'],
};

function run(provider: 'supabase-new' | 'neon', table = validTable) {
  return {
    provider,
    projectRef: provider === 'supabase-new' ? 'a'.repeat(20) : 'neon-project-1',
    capturedAt:
      provider === 'supabase-new' ? '2026-12-14T01:00:00.000Z' : '2026-12-14T01:01:00.000Z',
    fingerprintFormat: 'postgres-jsonb-line-v1',
    primaryKeyBoundaryEncoding: 'postgres-text',
    snapshotIsolation: 'repeatable-read-read-only',
    sourceDumpComparable: false,
    tables: [table],
  };
}

test('matching fingerprints are reported without claiming a shared snapshot', () => {
  const report = compareParityManifests(
    run('supabase-new'),
    run('neon'),
    'b'.repeat(64),
    'c'.repeat(64)
  );

  assert.equal(report.status, 'MATCH');
  assert.equal(report.dataFingerprintMatch, true);
  assert.equal(report.parityGate, 'INCONCLUSIVE_WITHOUT_SHARED_WATERMARK');
  assert.equal(report.comparisonContract.sharedSnapshot, false);
  assert.equal(report.comparedTableCount, 1);
  assert.equal(report.inputs.length, 2);
});

test('reports per-table count, digest and boundary mismatches', () => {
  const changed = {
    ...validTable,
    rowCount: 3,
    sha256: 'd'.repeat(64),
    lastPrimaryKey: ['3'],
  };
  const report = compareParityManifests(
    run('supabase-new'),
    run('neon', changed),
    'b'.repeat(64),
    'c'.repeat(64)
  );

  assert.equal(report.status, 'MISMATCH');
  assert.deepEqual(report.differences, [
    { schema: 'public', table: 'accounts', fields: ['rowCount', 'sha256', 'lastPrimaryKey'] },
  ]);
});

test('rejects incompatible table scopes and primary-key ordering', () => {
  assert.throws(
    () =>
      compareParityManifests(
        run('supabase-new'),
        run('neon', { ...validTable, table: 'api_keys' }),
        'b'.repeat(64),
        'c'.repeat(64)
      ),
    /exactly the same schema and table set/i
  );
  assert.throws(
    () =>
      compareParityManifests(
        run('supabase-new', {
          ...validTable,
          primaryKey: ['tenant_id', 'id'],
          firstPrimaryKey: ['tenant-a', '1'],
          lastPrimaryKey: ['tenant-z', '9'],
        }),
        run('neon'),
        'b'.repeat(64),
        'c'.repeat(64)
      ),
    /primary-key definition differs/i
  );
});

test('validates report format, exact fields and row boundaries', () => {
  assert.throws(
    () =>
      compareParityManifests(
        { ...run('supabase-new'), extra: true },
        run('neon'),
        'b'.repeat(64),
        'c'.repeat(64)
      ),
    /unexpected or missing fields/i
  );
  assert.throws(
    () =>
      compareParityManifests(
        run('supabase-new', { ...validTable, rowCount: 0 }),
        run('neon'),
        'b'.repeat(64),
        'c'.repeat(64)
      ),
    /null boundaries exactly/i
  );
  assert.throws(
    () =>
      compareParityManifests(
        run('supabase-new'),
        run('supabase-new'),
        'b'.repeat(64),
        'c'.repeat(64)
      ),
    /one supabase-new and one neon/i
  );

  const accessorReport = run('supabase-new');
  Object.defineProperty(accessorReport, 'provider', {
    get() {
      throw new Error('getter must not execute');
    },
  });
  assert.throws(
    () => compareParityManifests(accessorReport, run('neon'), 'b'.repeat(64), 'c'.repeat(64)),
    /data properties/i
  );

  const symbolReport = run('supabase-new');
  Object.defineProperty(symbolReport, Symbol('extra'), { value: true });
  assert.throws(
    () => compareParityManifests(symbolReport, run('neon'), 'b'.repeat(64), 'c'.repeat(64)),
    /symbol properties/i
  );

  const decoratedArrayReport = run('supabase-new');
  Object.defineProperty(decoratedArrayReport.tables, 'metadata', { value: true });
  assert.throws(
    () => compareParityManifests(decoratedArrayReport, run('neon'), 'b'.repeat(64), 'c'.repeat(64)),
    /non-index properties/i
  );
});

test('CLI reads bounded local fingerprint files and returns mismatch exit status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insight-parity-compare-'));
  const left = join(directory, 'supabase.json');
  const right = join(directory, 'neon.json');
  try {
    await Promise.all([
      writeFile(left, JSON.stringify(run('supabase-new'))),
      writeFile(right, JSON.stringify(run('neon', { ...validTable, sha256: 'e'.repeat(64) }))),
    ]);
    const originalWrite = process.stdout.write;
    let output = '';
    process.stdout.write = ((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    }) as typeof process.stdout.write;
    const originalExitCode = process.exitCode;
    try {
      process.exitCode = 0;
      await main(['--left', left, '--right', right]);
      assert.equal(process.exitCode, 1);
      assert.equal(JSON.parse(output).status, 'MISMATCH');
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = originalExitCode;
    }

    assert.equal((await readFile(left, 'utf8')).includes('"projectRef"'), true);
    const cli = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'scripts/maintenance/compare-parity-manifests.mts',
        '--left',
        left,
        '--right',
        right,
      ],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    assert.equal(cli.status, 1);
    assert.equal(JSON.parse(cli.stdout).dataFingerprintMatch, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
