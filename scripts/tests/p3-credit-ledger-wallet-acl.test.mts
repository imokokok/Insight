import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { PGlite } from '@electric-sql/pglite';

const migrationSql = await readFile(
  new URL(
    '../../supabase-new/migrations/20261211162149_0162_credit_ledger_wallet_acl_hardening.sql',
    import.meta.url
  ),
  'utf8'
);

const ownUserId = '11111111-1111-4111-8111-111111111111';
const otherUserId = '22222222-2222-4222-8222-222222222222';
const nonSelectPrivileges = [
  'can_insert',
  'can_update',
  'can_delete',
  'can_truncate',
  'can_reference',
  'can_trigger',
] as const;

async function createFixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated;

    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid
      LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO PUBLIC;
    GRANT EXECUTE ON FUNCTION auth.uid() TO PUBLIC;

    CREATE TABLE public.credit_ledger (
      user_id uuid NOT NULL,
      delta integer NOT NULL
    );
    CREATE TABLE public.credit_wallet (
      user_id uuid PRIMARY KEY,
      balance integer NOT NULL
    );
    ALTER TABLE public.credit_ledger ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.credit_wallet ENABLE ROW LEVEL SECURITY;
    CREATE POLICY credit_ledger_own ON public.credit_ledger
      FOR SELECT TO PUBLIC USING (user_id = auth.uid());
    CREATE POLICY credit_wallet_own ON public.credit_wallet
      FOR SELECT TO PUBLIC USING (user_id = auth.uid());
    GRANT ALL PRIVILEGES ON TABLE public.credit_ledger, public.credit_wallet
      TO anon, authenticated, service_role;

    CREATE FUNCTION public.top_up_credits(p_user_id uuid, p_amount integer)
      RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
      AS $$
      DECLARE v_balance integer;
      BEGIN
        UPDATE public.credit_wallet
          SET balance = balance + p_amount
          WHERE user_id = p_user_id
          RETURNING balance INTO v_balance;
        INSERT INTO public.credit_ledger(user_id, delta) VALUES (p_user_id, p_amount);
        RETURN v_balance;
      END;
      $$;
    ALTER FUNCTION public.top_up_credits(uuid, integer) OWNER TO postgres;
    ALTER FUNCTION public.top_up_credits(uuid, integer) SET search_path = pg_catalog;
    REVOKE ALL ON FUNCTION public.top_up_credits(uuid, integer)
      FROM PUBLIC, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION public.top_up_credits(uuid, integer) TO service_role;
  `);
  await db.query('INSERT INTO public.credit_ledger(user_id, delta) VALUES ($1, 3), ($2, 9)', [
    ownUserId,
    otherUserId,
  ]);
  await db.query('INSERT INTO public.credit_wallet(user_id, balance) VALUES ($1, 3), ($2, 9)', [
    ownUserId,
    otherUserId,
  ]);
  return db;
}

async function readTablePrivileges(db: PGlite) {
  const result = await db.query(`
    SELECT roles.role_name, tables.table_name,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'SELECT') AS can_select,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'INSERT') AS can_insert,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'UPDATE') AS can_update,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'DELETE') AS can_delete,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'TRUNCATE') AS can_truncate,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'REFERENCES') AS can_reference,
      has_table_privilege(roles.role_name, format('public.%I', tables.table_name), 'TRIGGER') AS can_trigger
    FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('postgres')) AS roles(role_name)
    CROSS JOIN (VALUES ('credit_ledger'), ('credit_wallet')) AS tables(table_name)
    ORDER BY roles.role_name, tables.table_name
  `);
  return result.rows;
}

test('0162 removes client mutation and TRUNCATE grants while retaining own-row reads and service-role RPC writes', async () => {
  const db = await createFixture();
  try {
    const before = await readTablePrivileges(db);
    for (const row of before.filter((entry) =>
      ['anon', 'authenticated'].includes(entry.role_name)
    )) {
      assert.equal(row.can_select, true);
      for (const privilege of nonSelectPrivileges) assert.equal(row[privilege], true);
    }

    await db.exec(migrationSql);

    assert.doesNotMatch(migrationSql, /\bON SCHEMA\b|\bFUNCTION\b/i);

    const schemaAcl = await db.query(`
      SELECT role_name,
        has_schema_privilege(role_name, 'public', 'USAGE') AS can_use_public,
        has_schema_privilege(role_name, 'public', 'CREATE') AS can_create_in_public
      FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS roles(role_name)
      ORDER BY role_name
    `);
    assert.deepEqual(
      schemaAcl.rows.map((row) => [row.role_name, row.can_use_public, row.can_create_in_public]),
      [
        ['anon', true, false],
        ['authenticated', true, false],
        ['service_role', true, false],
      ]
    );

    const after = await readTablePrivileges(db);
    for (const row of after) {
      const clientRole = row.role_name === 'anon' || row.role_name === 'authenticated';
      const expectedSelect =
        row.role_name === 'authenticated' ||
        row.role_name === 'service_role' ||
        row.role_name === 'postgres';
      assert.equal(row.can_select, expectedSelect, `${row.role_name} SELECT on ${row.table_name}`);
      for (const privilege of nonSelectPrivileges) {
        assert.equal(
          row[privilege],
          !clientRole,
          `${row.role_name} ${privilege} on ${row.table_name}`
        );
      }
    }

    const tableState = await db.query(`
      SELECT relname AS table_name, relrowsecurity AS rls_enabled,
        relforcerowsecurity AS force_rls, pg_catalog.pg_get_userbyid(relowner) AS owner
      FROM pg_catalog.pg_class
      WHERE oid IN ('public.credit_ledger'::regclass, 'public.credit_wallet'::regclass)
      ORDER BY relname
    `);
    assert.deepEqual(
      tableState.rows.map((row) => [row.table_name, row.rls_enabled, row.force_rls, row.owner]),
      [
        ['credit_ledger', true, false, 'postgres'],
        ['credit_wallet', true, false, 'postgres'],
      ]
    );

    const policies = await db.query(`
      SELECT tablename, cmd, roles, qual, with_check
      FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename IN ('credit_ledger', 'credit_wallet')
      ORDER BY tablename
    `);
    assert.equal(policies.rows.length, 2);
    for (const policy of policies.rows) {
      assert.equal(policy.cmd, 'SELECT');
      assert.deepEqual(policy.roles, ['public']);
      assert.match(policy.qual, /auth\.uid\(\).*user_id|user_id.*auth\.uid\(\)/);
      assert.equal(policy.with_check, null);
    }

    await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${ownUserId}';`);
    const ownLedger = await db.query(
      'SELECT user_id::text AS user_id FROM public.credit_ledger ORDER BY user_id'
    );
    const ownWallet = await db.query(
      'SELECT user_id::text AS user_id FROM public.credit_wallet ORDER BY user_id'
    );
    assert.deepEqual(
      ownLedger.rows.map((row) => row.user_id),
      [ownUserId]
    );
    assert.deepEqual(
      ownWallet.rows.map((row) => row.user_id),
      [ownUserId]
    );
    await db.exec('RESET ROLE; RESET request.jwt.claim.sub;');

    const functionAcl = await db.query(`
      SELECT has_function_privilege('service_role', 'public.top_up_credits(uuid,integer)', 'EXECUTE') AS service_role_can_execute,
        has_function_privilege('anon', 'public.top_up_credits(uuid,integer)', 'EXECUTE') AS anon_can_execute,
        has_function_privilege('authenticated', 'public.top_up_credits(uuid,integer)', 'EXECUTE') AS authenticated_can_execute,
        (SELECT pg_catalog.pg_get_userbyid(proowner) FROM pg_catalog.pg_proc WHERE oid = 'public.top_up_credits(uuid,integer)'::regprocedure) AS function_owner,
        (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = 'public.top_up_credits(uuid,integer)'::regprocedure) AS security_definer,
        (SELECT coalesce(proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog'] FROM pg_catalog.pg_proc WHERE oid = 'public.top_up_credits(uuid,integer)'::regprocedure) AS fixed_search_path
    `);
    assert.deepEqual(functionAcl.rows[0], {
      service_role_can_execute: true,
      anon_can_execute: false,
      authenticated_can_execute: false,
      function_owner: 'postgres',
      security_definer: true,
      fixed_search_path: true,
    });

    await db.exec('SET ROLE service_role;');
    const rpcWrite = await db.query(
      'SELECT public.top_up_credits($1::uuid, $2::integer) AS balance',
      [otherUserId, 4]
    );
    assert.equal(rpcWrite.rows[0].balance, 13);
    await db.exec('RESET ROLE;');

    const persisted = await db.query(
      `
      SELECT w.balance, count(l.*)::integer AS ledger_rows
      FROM public.credit_wallet AS w
      JOIN public.credit_ledger AS l USING (user_id)
      WHERE w.user_id = $1::uuid
      GROUP BY w.balance
    `,
      [otherUserId]
    );
    assert.deepEqual(persisted.rows, [{ balance: 13, ledger_rows: 2 }]);
  } finally {
    await db.close();
  }
});
