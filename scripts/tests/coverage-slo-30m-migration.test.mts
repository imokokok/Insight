import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';

const migration = await readFile(
  new URL(
    '../../supabase/migrations/20261213234811_0164_coverage_slo_30m_namespace.sql',
    import.meta.url
  ),
  'utf8'
);
const baseline = await readFile(
  new URL('../../supabase/migrations/0056_coverage_slo.sql', import.meta.url),
  'utf8'
);
const legacy30mSummary = await readFile(
  new URL('../../supabase/migrations/20261208162458_0159_collect_cadence_30m.sql', import.meta.url),
  'utf8'
);

test('creates a gated 30-minute namespace without rewriting legacy coverage samples', async () => {
  const db = new PGlite();
  try {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
    await db.exec(baseline);
    await db.exec(legacy30mSummary);

    await db.query(
      `INSERT INTO public.coverage_slo_targets (id, asset, chain_id, policy_id, objective_bps)
       VALUES ('ETH:1:legacy', 'ETH', 1, '0x${'a'.repeat(64)}', 9900)`
    );
    await db.query(
      `INSERT INTO public.coverage_slo_samples (target_id, slot, status, signed_ready, reasons, proof)
       VALUES (
         'ETH:1:legacy',
         floor(extract(epoch FROM clock_timestamp()) / 900)::bigint * 900,
         'PASS', true, '[]'::jsonb, '{}'::jsonb
       )`
    );

    await db.exec(migration);

    const tables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name IN (
         'coverage_slo_samples', 'coverage_slo_samples_30m', 'coverage_slo_cadence_rollout'
       ) ORDER BY table_name`
    );
    assert.deepEqual(
      tables.rows.map((row) => row.table_name),
      ['coverage_slo_cadence_rollout', 'coverage_slo_samples', 'coverage_slo_samples_30m']
    );

    const legacy = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.coverage_slo_samples'
    );
    assert.equal(legacy.rows[0]?.count, '1');

    const rollout = await db.query<{ start_slot: string }>(
      'SELECT public.coverage_slo_30m_rollout_status()::text AS start_slot'
    );
    const startSlot = Number(rollout.rows[0]?.start_slot);
    assert.ok(Number.isSafeInteger(startSlot));
    assert.equal(startSlot % 1800, 0);

    const summary = await db.query<{ result: unknown }>(
      'SELECT public.coverage_slo_summary_30m(24, 1800) AS result'
    );
    const summaryRows = summary.rows[0]?.result;
    assert.ok(Array.isArray(summaryRows));
    assert.equal(summaryRows.length, 1);
    assert.equal(summaryRows[0]?.id, 'ETH:1:legacy');
    assert.equal(Number(summaryRows[0]?.observed), 0);
    assert.equal(summaryRows[0]?.latest, null);
    assert.ok(Number(summaryRows[0]?.missing) >= 0);

    const privileges = await db.query<{ anonymous_read: boolean; service_read: boolean }>(
      `SELECT
        has_table_privilege('anon', 'public.coverage_slo_samples_30m', 'SELECT') AS anonymous_read,
        has_table_privilege('service_role', 'public.coverage_slo_samples_30m', 'SELECT') AS service_read`
    );
    assert.deepEqual(privileges.rows[0], { anonymous_read: false, service_read: true });
  } finally {
    await db.close();
  }
});
