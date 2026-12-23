import assert from 'node:assert/strict';
import { access, constants, readFile } from 'node:fs/promises';
import test from 'node:test';

test('Supabase is the authoritative Turso clock; the projection workflow is retired', async () => {
  const migration = await readFile(
    new URL('../../supabase/migrations/0121_supabase_primary_turso_scheduler.sql', import.meta.url),
    'utf8'
  );
  const snapshotWorkflow = await readFile(
    new URL('../../.github/workflows/snapshot-collect.yml', import.meta.url),
    'utf8'
  );

  assert.match(migration, /'github-dispatch-snapshot-collect', '0,15,30,45 \* \* \* \*'/);
  assert.match(migration, /'github-dispatch-turso-price-project', '3,18,33,48 \* \* \* \*'/);
  assert.match(migration, /'github-dispatch-turso-snapshot-fallback', '7,22,37,52 \* \* \* \*'/);
  assert.match(migration, /'github-dispatch-turso-projection-fallback', '10,25,40,55 \* \* \* \*'/);
  assert.match(migration, /SELECT public\.dispatch_turso_snapshot_fallback_if_unprojected\(\)/);
  assert.match(migration, /SELECT public\.dispatch_turso_projection_fallback_if_unprojected\(\)/);
  assert.match(
    migration,
    /'github-dispatch-snapshot-collect',\s+'github-dispatch-turso-price-project',\s+'github-dispatch-turso-snapshot-fallback'/
  );
  assert.match(snapshotWorkflow, /workflow_dispatch:[\s\S]*dispatch_id:[\s\S]*scheduled_for:/);
  assert.doesNotMatch(snapshotWorkflow, /\n\s*schedule:/);
  // The Turso price projection workflow was retired with the legacy feed
  // stores (2026-12-23); the historical migration cron rows stay untouched
  // (forward-only), but the workflow file must not come back.
  await assert.rejects(
    access(
      new URL('../../.github/workflows/turso-price-project.yml', import.meta.url),
      constants.F_OK
    )
  );
});

test('manual Turso-only snapshot validation skips Supabase side effects and evidence job', async () => {
  const snapshotWorkflow = await readFile(
    new URL('../../.github/workflows/snapshot-collect.yml', import.meta.url),
    'utf8'
  );
  const ingest = await readFile(
    new URL('../../src/lib/reports/snapshotIngest.ts', import.meta.url),
    'utf8'
  );
  const collector = await readFile(
    new URL('../../scripts/collect-snapshot.ts', import.meta.url),
    'utf8'
  );

  assert.match(snapshotWorkflow, /turso_only_manual_validation:[\s\S]*?default: false/);
  assert.match(
    snapshotWorkflow,
    /SNAPSHOT_TURSO_ONLY_MANUAL_VALIDATION:.*inputs\.turso_only_manual_validation/
  );
  assert.doesNotMatch(snapshotWorkflow, /^  evidence:|collect-market-reference\.mjs/m);
  assert.doesNotMatch(
    snapshotWorkflow,
    /TURSO_PRICE_RECORDS_MODE|TURSO_PRICE_RECORDS_FALLBACK_ON_MISS/
  );
  assert.doesNotMatch(snapshotWorkflow, /api\/cron\/price-records/);
  assert.match(snapshotWorkflow, /TURSO_PRICE_WRITE_MODE.*primary/);
  assert.match(collector, /SNAPSHOT_TURSO_ONLY_MANUAL_VALIDATION === 'true'/);
  assert.match(ingest, /tursoOnlyManualValidation/);
  assert.match(ingest, /SELECT slot_ms FROM snapshot_slots WHERE slot_ms=\? LIMIT 1/);
  assert.match(
    ingest,
    /if \(tursoOnlyManualValidation \|\| options\.skipLegacySideEffects\)[\s\S]*?Turso-primary capture skipped legacy Supabase cache and feed-health writes/
  );
});
