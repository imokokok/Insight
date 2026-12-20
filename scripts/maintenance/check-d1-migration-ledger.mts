import { readFileSync, readdirSync } from 'node:fs';

const [ledgerPath, mode, ...extra] = process.argv.slice(2);
if (!ledgerPath || extra.length || (mode !== undefined && mode !== '--require-current')) {
  throw new Error('Expected a D1 ledger JSON path and optional --require-current');
}

const local = readdirSync('migrations', { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  .map((entry) => entry.name)
  .sort();
if (!local.length || local.some((name) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(name))) {
  throw new Error('Invalid local D1 migration names');
}
const versions = local.map((name) => name.slice(0, 4));
if (new Set(versions).size !== versions.length) throw new Error('Duplicate D1 migration version');

const batches: unknown = JSON.parse(readFileSync(ledgerPath, 'utf8'));
if (
  !Array.isArray(batches) ||
  batches.length !== 1 ||
  batches[0]?.success !== true ||
  !Array.isArray(batches[0]?.results)
) {
  throw new Error('Invalid D1 ledger response');
}
const rows: unknown[] = batches[0].results;
if (rows.length >= 100) throw new Error('D1 ledger exceeds the bounded read window');
const applied = rows.map((row, index) => {
  if (
    !row ||
    typeof row !== 'object' ||
    !('id' in row) ||
    !('name' in row) ||
    row.id !== index + 1 ||
    typeof row.name !== 'string'
  ) {
    throw new Error('Invalid D1 ledger entry');
  }
  return row.name;
});
if (applied.length > local.length || applied.some((name, index) => name !== local[index])) {
  throw new Error('D1 ledger diverges from the ordered repository migrations');
}
const pending = local.slice(applied.length);
if (mode === '--require-current' && pending.length) throw new Error('D1 migrations remain pending');
console.log(JSON.stringify({ applied, pending }));
