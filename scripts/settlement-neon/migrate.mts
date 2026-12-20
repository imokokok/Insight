import { readFile } from 'node:fs/promises';
import { neon } from '@neondatabase/serverless';

const args = process.argv.slice(2);
if (args.length !== 1 || !['--check', '--apply'].includes(args[0])) {
  throw new Error('Expected --check or --apply');
}
const url = process.env.NEON_SETTLEMENT_DATABASE_URL;
if (!url) throw new Error('NEON_SETTLEMENT_DATABASE_URL is required');
const sql = neon(url);
const migration = await readFile(
  new URL('./0001_market_binding_evidence.sql', import.meta.url),
  'utf8'
);

async function inspect(): Promise<string[]> {
  const rows = await sql.query(
    `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'settlement_market_watch'
        AND column_name IN ('market_slug', 'gamma_id', 'rule_text', 'outcomes_json')
      ORDER BY column_name`,
    []
  );
  const columns = new Map(rows.map((row) => [String(row.column_name), row]));
  for (const name of ['market_slug', 'gamma_id']) {
    if (columns.get(name)?.data_type !== 'text')
      throw new Error('Settlement base schema is unavailable or incompatible');
  }
  const pending: string[] = [];
  for (const name of ['rule_text', 'outcomes_json']) {
    const column = columns.get(name);
    if (!column) pending.push(name);
    else if (column.data_type !== 'text' || column.is_nullable !== 'YES') {
      throw new Error('Settlement evidence column has an incompatible definition');
    }
  }
  return pending;
}

async function main(): Promise<void> {
  const pending = await inspect();
  console.log(JSON.stringify({ pending }));
  if (args[0] === '--check') return;
  if (pending.length) await sql.query(migration, []);
  const remaining = await inspect();
  if (remaining.length) throw new Error('Settlement evidence migration is incomplete');
  console.log(JSON.stringify({ verified: true, pending: remaining }));
}

main().catch(() => {
  console.error(
    'Settlement schema migration failed; inspect the target schema and workflow configuration.'
  );
  process.exitCode = 1;
});
