import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';

const PLAN_ID = 'insight-s6-base-assets-v2';
const POLICY_FINGERPRINT = 'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519';
const SOURCE_IDENTITY = 'insight-imokokok.aws-ap-southeast-1.turso.io';
const CUTOVER_ID = '6b30a910-217f-4a88-83df-970bff7614b1';
const CONFLICTING_CUTOVER_ID = '7a005b0a-72d1-4f43-8c1c-a951f1e2f447';
const ITEM_CAP = '20000';
const TOTAL_CAP = '120000';
const migrationSql = await readFile(
  new URL(
    '../../supabase-new/migrations/20261209192651_0160_s6_attempt_ledger.sql',
    import.meta.url
  ),
  'utf8'
);
const snapshotIntegrityMigrationSql = await readFile(
  new URL(
    '../../supabase-new/migrations/20261211112732_0161_s6_ledger_snapshot_integrity.sql',
    import.meta.url
  ),
  'utf8'
);

const assets = [
  ['BTC', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap']],
  ['ETH', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap']],
  ['USDC', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap']],
  ['COMP', ['api3', 'chainlink', 'dia', 'twap']],
  ['UNI', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap']],
  ['BNB', ['band', 'chainlink', 'dia']],
];

function receipt(overrides = {}) {
  return {
    sourceSchemaStatus: 'source_schema_absent_verified',
    sourceSchemaVersion: 'absent',
    missingSourceTables: [
      's6_attempt_ledger_schema',
      's6_attempt_plans',
      's6_attempt_reservations',
      's6_attempt_outcomes',
      's6_attempt_ledger_schema_v2',
      's6_asset_attempt_plans_v2',
      's6_asset_attempt_reservations_v2',
      's6_asset_attempt_outcomes_v2',
    ],
    writerIdentityVerified: true,
    noAlternativeDatabaseOrBranch: true,
    noAlternativeLedger: true,
    noLocalJournal: true,
    noExternalAttempts: true,
    noLedgerlessAttempts: true,
    targetHasNoPartialS6State: true,
    legacyWriterFrozen: true,
    inFlightDrained: true,
    recoveryHistoryReviewed: true,
    sourceHistoryNoPriorLedgerDeletion: true,
    ...overrides,
  };
}

async function createDatabase() {
  const db = new PGlite();
  await db.exec(
    'CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;'
  );
  await db.exec(migrationSql);
  await db.exec(snapshotIntegrityMigrationSql);
  return db;
}

async function bootstrap(
  db,
  sourceEvidence = receipt(),
  cutoverId = CUTOVER_ID,
  sourceIdentity = SOURCE_IDENTITY
) {
  const result = await db.query(
    'SELECT s6_private.bootstrap_empty_plan($1, $2, $3, $4::uuid, $5::jsonb) AS snapshot',
    [PLAN_ID, POLICY_FINGERPRINT, sourceIdentity, cutoverId, JSON.stringify(sourceEvidence)]
  );
  return result.rows[0].snapshot;
}

async function reserve(db, asset, expectedParticipants) {
  const result = await db.query(
    'SELECT public.s6_ledger_reserve_attempt($1, $2, $3, 1, $4::jsonb, $5::bigint, $6::bigint) AS snapshot',
    [PLAN_ID, POLICY_FINGERPRINT, asset, JSON.stringify(expectedParticipants), ITEM_CAP, TOTAL_CAP]
  );
  return result.rows[0].snapshot;
}

async function outcome(db, asset, status, transactionHash = null) {
  const result = await db.query(
    'SELECT public.s6_ledger_record_outcome($1, $2, $3, $4) AS snapshot',
    [PLAN_ID, asset, status, transactionHash]
  );
  return result.rows[0].snapshot;
}

test('the migration applies on PGlite and exposes only the three runtime RPCs', async () => {
  const db = await createDatabase();
  try {
    const version = await db.query('SELECT version() AS version');
    const majorVersion = Number(version.rows[0].version.match(/^PostgreSQL (\d+)/)?.[1]);
    assert.ok(majorVersion >= 17, `expected PostgreSQL 17+, received ${version.rows[0].version}`);

    const acl = await db.query(
      `SELECT
        has_function_privilege('service_role', 'public.s6_ledger_read_plan(text)', 'EXECUTE') AS service_read,
        has_function_privilege('service_role', 'public.s6_ledger_reserve_attempt(text,text,text,integer,jsonb,bigint,bigint)', 'EXECUTE') AS service_reserve,
        has_function_privilege('service_role', 'public.s6_ledger_record_outcome(text,text,text,text)', 'EXECUTE') AS service_outcome,
        has_function_privilege('anon', 'public.s6_ledger_read_plan(text)', 'EXECUTE') AS anon_read,
        has_function_privilege('authenticated', 'public.s6_ledger_read_plan(text)', 'EXECUTE') AS authenticated_read,
        has_function_privilege('anon', 'public.s6_ledger_reserve_attempt(text,text,text,integer,jsonb,bigint,bigint)', 'EXECUTE') AS anon_reserve,
        has_function_privilege('authenticated', 'public.s6_ledger_reserve_attempt(text,text,text,integer,jsonb,bigint,bigint)', 'EXECUTE') AS authenticated_reserve,
        has_function_privilege('anon', 'public.s6_ledger_record_outcome(text,text,text,text)', 'EXECUTE') AS anon_outcome,
        has_function_privilege('authenticated', 'public.s6_ledger_record_outcome(text,text,text,text)', 'EXECUTE') AS authenticated_outcome,
        has_function_privilege('postgres', 's6_private.bootstrap_empty_plan(text,text,text,uuid,jsonb)', 'EXECUTE') AS owner_bootstrap,
        has_function_privilege('anon', 's6_private.bootstrap_empty_plan(text,text,text,uuid,jsonb)', 'EXECUTE') AS anon_bootstrap,
        has_function_privilege('authenticated', 's6_private.bootstrap_empty_plan(text,text,text,uuid,jsonb)', 'EXECUTE') AS authenticated_bootstrap,
        has_function_privilege('service_role', 's6_private.bootstrap_empty_plan(text,text,text,uuid,jsonb)', 'EXECUTE') AS service_bootstrap,
        has_function_privilege('postgres', 's6_private.snapshot(text)', 'EXECUTE') AS owner_snapshot,
        has_function_privilege('service_role', 's6_private.snapshot(text)', 'EXECUTE') AS service_snapshot,
        has_function_privilege('service_role', 's6_private.prevent_mutation()', 'EXECUTE') AS service_mutation_trigger,
        (SELECT pg_catalog.pg_get_userbyid(proowner) = 'postgres' FROM pg_proc WHERE proname = 'bootstrap_empty_plan') AS postgres_owned_bootstrap,
        (SELECT coalesce(proconfig, ARRAY[]::text[]) @> ARRAY['search_path=""'] FROM pg_proc WHERE proname = 'bootstrap_empty_plan') AS empty_search_path_bootstrap,
        (SELECT pg_catalog.pg_get_userbyid(proowner) = 'postgres' AND coalesce(proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog'] FROM pg_proc WHERE proname = 'prevent_mutation') AS postgres_owned_mutation_trigger,
        (SELECT count(*)::integer FROM pg_proc WHERE proname = 's6_ledger_initialize_plan') AS public_initialize_count,
        (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosecdef AND n.nspname IN ('public', 's6_private')) AS security_definer_count,
        (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosecdef AND n.nspname IN ('public', 's6_private') AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres') AS postgres_owned_definer_count,
        (SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosecdef AND n.nspname IN ('public', 's6_private') AND coalesce(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=""']) AS empty_search_path_definer_count`
    );
    assert.deepEqual(acl.rows[0], {
      service_read: true,
      service_reserve: true,
      service_outcome: true,
      anon_read: false,
      authenticated_read: false,
      anon_reserve: false,
      authenticated_reserve: false,
      anon_outcome: false,
      authenticated_outcome: false,
      owner_bootstrap: true,
      anon_bootstrap: false,
      authenticated_bootstrap: false,
      service_bootstrap: false,
      owner_snapshot: true,
      service_snapshot: false,
      service_mutation_trigger: false,
      postgres_owned_bootstrap: true,
      empty_search_path_bootstrap: true,
      postgres_owned_mutation_trigger: true,
      public_initialize_count: 0,
      security_definer_count: 4,
      postgres_owned_definer_count: 4,
      empty_search_path_definer_count: 4,
    });

    const schemaVersion = await db.query(
      'SELECT version FROM s6_private.schema_version WHERE singleton IS TRUE'
    );
    assert.equal(schemaVersion.rows[0].version, 2);

    const read = await db.query('SELECT public.s6_ledger_read_plan($1) AS snapshot', [PLAN_ID]);
    assert.equal(read.rows[0].snapshot, null);

    await db.exec('SET ROLE service_role');
    await assert.rejects(
      db.query('SELECT s6_private.bootstrap_empty_plan($1, $2, $3, $4::uuid, $5::jsonb)', [
        PLAN_ID,
        POLICY_FINGERPRINT,
        SOURCE_IDENTITY,
        CUTOVER_ID,
        JSON.stringify(receipt()),
      ]),
      (error) => error.code === '42501'
    );
    await assert.rejects(
      db.query('SELECT * FROM s6_private.plans'),
      (error) => error.code === '42501'
    );
    await assert.rejects(
      db.query('UPDATE s6_private.plans SET legacy_reserved_atomic_usdc = 1'),
      (error) => error.code === '42501'
    );
    await db.exec('RESET ROLE');
  } finally {
    await db.close();
  }
});

test('the owner-only bootstrap requires full source-absence evidence and is atomic/idempotent', async () => {
  const db = await createDatabase();
  try {
    await assert.rejects(bootstrap(db, null), (error) => error.code === '22023');
    await assert.rejects(
      bootstrap(db, receipt({ noAlternativeLedger: false })),
      (error) => error.code === '22023'
    );
    const empty = await db.query(
      'SELECT (SELECT count(*) FROM s6_private.bootstrap_receipts) AS receipts, (SELECT count(*) FROM s6_private.plans) AS plans'
    );
    assert.deepEqual(empty.rows[0], { receipts: 0, plans: 0 });

    await assert.rejects(
      bootstrap(db, receipt({ sourceSchemaStatus: 'v2' })),
      (error) => error.code === '22023'
    );
    await assert.rejects(
      bootstrap(db, receipt({ missingSourceTables: receipt().missingSourceTables.slice(1) })),
      (error) => error.code === '22023'
    );
    await assert.rejects(
      bootstrap(db, receipt({ noLedgerlessAttempts: false })),
      (error) => error.code === '22023'
    );
    await assert.rejects(
      bootstrap(db, receipt(), CUTOVER_ID, 'another-database.example'),
      (error) => error.code === '22023'
    );

    const first = await bootstrap(db);
    assert.equal(first.schemaVersion, 2);
    assert.equal(first.planId, PLAN_ID);
    assert.equal(first.legacyReservedAtomicUsdc, '0');
    assert.deepEqual(first.attempts, []);
    assert.deepEqual(
      Object.keys(first.bootstrapReceipt).sort(),
      [
        'receiptId',
        'sourceLedgerId',
        'sourceMode',
        'reservationCount',
        'reservedAtomicUsdc',
        'receiptPayloadText',
        'summarySha256',
      ].sort()
    );
    assert.equal(first.bootstrapReceipt.sourceLedgerId, SOURCE_IDENTITY);
    assert.equal(first.bootstrapReceipt.sourceMode, 'schema_absent_verified');
    assert.equal(first.bootstrapReceipt.reservationCount, 0);
    assert.equal(first.bootstrapReceipt.reservedAtomicUsdc, '0');
    assert.equal(first.bootstrapReceipt.summarySha256.length, 64);
    assert.equal(typeof first.bootstrapReceipt.receiptPayloadText, 'string');

    const payloadText = first.bootstrapReceipt.receiptPayloadText;
    const payload = JSON.parse(payloadText);
    const persistedPayloadText = await db.query(
      'SELECT verification_payload::text AS payload_text FROM s6_private.bootstrap_receipts WHERE singleton IS TRUE'
    );
    assert.equal(payloadText, persistedPayloadText.rows[0].payload_text);
    assert.equal(
      first.bootstrapReceipt.summarySha256,
      createHash('sha256').update(Buffer.from(payloadText, 'utf8')).digest('hex')
    );
    assert.deepEqual(Object.keys(payload).sort(), [
      'cutoverId',
      'inFlightDrained',
      'legacyWriterFrozen',
      'missingSourceTables',
      'noAlternativeDatabaseOrBranch',
      'noAlternativeLedger',
      'noExternalAttempts',
      'noLedgerlessAttempts',
      'noLocalJournal',
      'recoveryHistoryReviewed',
      'reservationCount',
      'reservedAtomicUsdc',
      'sourceDatabaseIdentity',
      'sourceHistoryNoPriorLedgerDeletion',
      'sourceMode',
      'sourceSchemaStatus',
      'sourceSchemaVersion',
      'targetGenerationId',
      'targetHasNoPartialS6State',
      'targetPlanId',
      'writerIdentityVerified',
    ]);
    assert.equal(payload.targetPlanId, first.planId);
    assert.equal(payload.targetGenerationId, first.generationId);
    assert.equal(payload.sourceDatabaseIdentity, first.bootstrapReceipt.sourceLedgerId);
    assert.equal(payload.sourceMode, first.bootstrapReceipt.sourceMode);
    assert.equal(payload.reservationCount, first.bootstrapReceipt.reservationCount);
    assert.equal(payload.reservedAtomicUsdc, first.bootstrapReceipt.reservedAtomicUsdc);

    const persisted = await db.query(
      `SELECT idempotency_key, source_identity, source_schema_status, source_schema_version,
              source_mode, reservation_count, reserved_atomic_usdc, cutover_id::text,
              target_plan_id, target_generation_id::text, verification_payload,
              evidence_sha256,
              pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(verification_payload::text, 'UTF8')), 'hex') AS recomputed_sha256
       FROM s6_private.bootstrap_receipts`
    );
    assert.equal(persisted.rows[0].source_identity, SOURCE_IDENTITY);
    assert.equal(persisted.rows[0].source_schema_status, 'source_schema_absent_verified');
    assert.equal(persisted.rows[0].source_schema_version, 'absent');
    assert.equal(persisted.rows[0].source_mode, 'schema_absent_verified');
    assert.equal(persisted.rows[0].reservation_count, 0);
    assert.equal(persisted.rows[0].reserved_atomic_usdc, 0);
    assert.equal(persisted.rows[0].cutover_id, CUTOVER_ID);
    assert.equal(persisted.rows[0].target_plan_id, PLAN_ID);
    assert.equal(persisted.rows[0].target_generation_id, first.generationId);
    assert.deepEqual(
      persisted.rows[0].verification_payload.missingSourceTables,
      receipt().missingSourceTables
    );
    assert.equal(persisted.rows[0].verification_payload.targetGenerationId, first.generationId);
    assert.equal(persisted.rows[0].evidence_sha256, persisted.rows[0].recomputed_sha256);
    assert.equal(first.bootstrapReceipt.summarySha256, persisted.rows[0].evidence_sha256);

    const replay = await bootstrap(db);
    assert.deepEqual(replay, first);

    await assert.rejects(
      bootstrap(db, receipt(), CONFLICTING_CUTOVER_ID),
      (error) => error.code === '55000'
    );

    const readAgain = await db.query('SELECT public.s6_ledger_read_plan($1) AS snapshot', [
      PLAN_ID,
    ]);
    assert.deepEqual(readAgain.rows[0].snapshot, first);
  } finally {
    await db.close();
  }
});

test('snapshot fails closed when the persisted owner receipt digest is inconsistent', async () => {
  const db = await createDatabase();
  try {
    await bootstrap(db);
    await db.exec(
      'DROP TRIGGER bootstrap_receipts_no_update_delete ON s6_private.bootstrap_receipts'
    );
    await db.query(
      "UPDATE s6_private.bootstrap_receipts SET evidence_sha256 = pg_catalog.repeat('b', 64)"
    );
    await assert.rejects(
      db.query('SELECT public.s6_ledger_read_plan($1)', [PLAN_ID]),
      (error) => error.code === '23514' && error.message.includes('S6_BOOTSTRAP_RECEIPT_INVALID')
    );
  } finally {
    await db.close();
  }
});

test('snapshot fails closed when the installed schema version marker is missing', async () => {
  const db = await createDatabase();
  try {
    await bootstrap(db);
    await db.exec('DROP TRIGGER schema_version_no_update_delete ON s6_private.schema_version');
    await db.query('DELETE FROM s6_private.schema_version WHERE singleton IS TRUE');
    await assert.rejects(
      db.query('SELECT public.s6_ledger_read_plan($1)', [PLAN_ID]),
      (error) => error.code === '55000' && error.message.includes('S6_SCHEMA_VERSION_UNSUPPORTED')
    );
  } finally {
    await db.close();
  }
});

test('reservations serialize by asset, outcomes are idempotent, and unknown stays charged', async () => {
  const db = await createDatabase();
  try {
    await bootstrap(db);

    await assert.rejects(reserve(db, 'ETH', assets[1][1]), (error) => error.code === '23514');
    const btc = await reserve(db, assets[0][0], assets[0][1]);
    assert.equal(btc.attempts.length, 1);
    assert.equal(btc.attempts[0].status, 'reserved');

    await assert.rejects(
      reserve(db, assets[0][0], assets[0][1]),
      (error) => error.code === '23505'
    );

    const unknown = await outcome(db, 'BTC', 'unknown');
    assert.equal(unknown.attempts[0].status, 'unknown');
    assert.equal((await outcome(db, 'BTC', 'unknown')).attempts[0].status, 'unknown');
    await assert.rejects(outcome(db, 'BTC', 'failed'), (error) => error.code === '23514');

    for (const [asset, participants] of assets.slice(1)) {
      await reserve(db, asset, participants);
    }

    const full = await db.query('SELECT public.s6_ledger_read_plan($1) AS snapshot', [PLAN_ID]);
    const snapshot = full.rows[0].snapshot;
    assert.equal(snapshot.attempts.length, 6);
    assert.equal(
      snapshot.attempts.reduce((total, attempt) => total + BigInt(attempt.amountAtomicUsdc), 0n),
      120000n
    );
    assert.deepEqual(
      snapshot.attempts.map((attempt) => [attempt.asset, attempt.status]),
      [
        ['BTC', 'unknown'],
        ['ETH', 'reserved'],
        ['USDC', 'reserved'],
        ['COMP', 'reserved'],
        ['UNI', 'reserved'],
        ['BNB', 'reserved'],
      ]
    );
  } finally {
    await db.close();
  }
});

test('migration refuses pre-existing partial S6 objects rather than replacing them', async () => {
  for (const partialState of [
    'CREATE SCHEMA s6_private',
    'CREATE TABLE public.s6_attempt_plans (id integer)',
  ]) {
    const db = new PGlite();
    try {
      await db.exec(partialState);
      await assert.rejects(db.exec(migrationSql), (error) => error.code === '55000');
      await db.exec('ROLLBACK');
      const functions = await db.query(
        "SELECT count(*)::integer AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 's6_ledger_%'"
      );
      assert.equal(functions.rows[0].count, 0);
      assert.equal(
        (await db.query("SELECT to_regclass('s6_private.schema_version') AS marker")).rows[0]
          .marker,
        null
      );
    } finally {
      await db.close();
    }
  }
});
