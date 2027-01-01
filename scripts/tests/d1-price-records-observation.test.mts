import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  D1_DATABASE_ID,
  OBSERVATION_ROW_LIMIT,
  OBSERVATION_SQL,
  resolveAccountId,
  validateQueryResponse,
} from '../d1-price-records-observation.mts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = readFileSync(
  resolve(root, '.github/workflows/d1-price-records-observation.yml'),
  'utf8'
);
const helperSource = readFileSync(
  resolve(root, 'scripts/d1-price-records-observation.mts'),
  'utf8'
);
const d1Migration = readFileSync(resolve(root, 'migrations/0001_price_records.sql'), 'utf8');

test('the fixed query is a single indexed SELECT with a hard row-return bound', () => {
  assert.equal(
    OBSERVATION_SQL,
    'SELECT timestamp_ms FROM price_records INDEXED BY price_records_timestamp_idx ORDER BY timestamp_ms DESC LIMIT 25'
  );
  assert.equal(OBSERVATION_ROW_LIMIT, 25);
  assert.match(OBSERVATION_SQL, /^SELECT\b/i);
  assert.doesNotMatch(OBSERVATION_SQL, /;/);
  assert.doesNotMatch(
    OBSERVATION_SQL,
    /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|VACUUM|PRAGMA)\b/i
  );
  assert.match(
    d1Migration,
    /CREATE INDEX IF NOT EXISTS price_records_timestamp_idx\s+ON price_records\(timestamp_ms DESC\)/i
  );
  assert.match(OBSERVATION_SQL, /INDEXED BY price_records_timestamp_idx/);
  assert.match(OBSERVATION_SQL, /ORDER BY timestamp_ms DESC LIMIT 25$/);
  assert.match(helperSource, /d1\/database\/\$\{D1_DATABASE_ID\}\/query/);
});

test('the D1 database id is a fixed non-input target', () => {
  assert.equal(D1_DATABASE_ID, 'c23c2775-998b-48a5-b428-7b53e25a3d24');
  assert.ok(helperSource.includes(`D1_DATABASE_ID = '${D1_DATABASE_ID}'`));
  assert.doesNotMatch(helperSource, /process\.env\.D1_DATABASE_ID/);
});

test('the configured default account is required and cannot be overridden by workflow input', () => {
  const expectedAccountId = 'a'.repeat(32);
  assert.equal(resolveAccountId(expectedAccountId), expectedAccountId);
  assert.equal(resolveAccountId(undefined), null);
  assert.equal(resolveAccountId(''), null);
  assert.equal(resolveAccountId('user-controlled-account'), null);
});

test('the workflow is read-only, production-gated, main-only, and has no user SQL input', () => {
  assert.match(workflow, /^name: D1 Price Records Indexed Read-only Observation$/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /^\s+environment: Production$/m);
  assert.match(workflow, /^\s+if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(workflow, /^  workflow_dispatch: \{\}$/m);
  // The scheduled trigger was removed 2027-01-01: the P2 "empty table for seven
  // days" gate is superseded by the D1 hourly cutover, and GitHub cron could
  // not hit the fixed 13:17 UTC slot. Only manual dispatch remains.
  assert.doesNotMatch(workflow, /^  schedule:\s*$/m);
  assert.doesNotMatch(workflow, /^    - cron:/m);
  assert.match(workflow, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ vars\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  assert.match(workflow, /D1_OBSERVATION_API_TOKEN: \$\{\{ secrets\.D1_OBSERVATION_API_TOKEN \}\}/);
  assert.deepEqual(workflow.match(/\$\{\{\s*secrets\.[^}]+\}\}/g), [
    '${{ secrets.D1_OBSERVATION_API_TOKEN }}',
  ]);
  assert.doesNotMatch(workflow, /^\s+[a-z_]+:\s*write\s*$/im);
  assert.doesNotMatch(workflow, /^\s+inputs:/m);
  assert.doesNotMatch(
    `${workflow}\n${helperSource}`,
    /cleanup-expired|d1-price-records-retention\.yml/i
  );
  assert.equal((helperSource.match(/\bfetch\(/g) ?? []).length, 1);
  assert.doesNotMatch(helperSource, /process\.env\.(?:SQL|D1_SQL)|\bsql\s*:\s*process\.env/i);
});

test('response validation fails closed unless D1 confirms zero writes', () => {
  const payload = {
    success: true,
    result: [
      {
        success: true,
        meta: {
          rows_read: 6,
          rows_written: 0,
          changed_db: false,
          changes: 0,
          timings: { sql_duration_ms: 1.5 },
        },
        results: [{ id: 42 }],
      },
    ],
  };

  assert.deepEqual(validateQueryResponse(payload), {
    rows_read: 6,
    rows_written: 0,
    rows_returned: 1,
    query_duration_ms: 1.5,
  });

  const wroteRows = structuredClone(payload);
  wroteRows.result[0].meta.rows_written = 1;
  assert.throws(() => validateQueryResponse(wroteRows), /rows_written other than zero/);

  const missingWriteCount = structuredClone(payload) as {
    success: boolean;
    result: Array<{
      success: boolean;
      meta: Record<string, unknown>;
      results: Array<Record<string, unknown>>;
    }>;
  };
  delete missingWriteCount.result[0].meta.rows_written;
  assert.throws(
    () => validateQueryResponse(missingWriteCount),
    /missing valid rows_read or rows_written/
  );
});
