import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { p1StagingW2SetupSql } from '../staging/p1-staging-w2-dispatch.mts';

const setupScriptUrl = new URL('../staging/p1-staging-w2-dispatch.mts', import.meta.url);
const workflowUrl = new URL('../../.github/workflows/snapshot-collect.yml', import.meta.url);
const start = '2099-01-01T00:00:00Z';
const end = '2099-01-02T00:00:00Z';
const activateNextWindowSql = `
  WITH clock AS (SELECT clock_timestamp() AS now_at),
  utc_clock AS (
    SELECT now_at, now_at AT TIME ZONE 'UTC' AS now_utc FROM clock
  ),
  boundary AS (
    SELECT now_utc,
           date_trunc('hour', now_utc) + CASE
             WHEN extract(minute FROM now_utc) < 30 THEN interval '30 minutes'
             ELSE interval '1 hour'
           END AS next_boundary
    FROM utc_clock
  ),
  chosen AS (
    SELECT CASE
      WHEN next_boundary <= now_utc + interval '7 minutes'
        THEN next_boundary + interval '30 minutes'
      ELSE next_boundary
    END AS start_utc
    FROM boundary
  )
  SELECT p1_staging_w2.activate(
    start_utc AT TIME ZONE 'UTC',
    (start_utc + interval '24 hours') AT TIME ZONE 'UTC'
  )
  FROM chosen
`;

async function createDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE SCHEMA cron;
    CREATE TABLE cron.job (
      jobid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      jobname text NOT NULL,
      schedule text NOT NULL,
      command text NOT NULL
    );
    CREATE FUNCTION cron.schedule(p_jobname text, p_schedule text, p_command text)
    RETURNS bigint LANGUAGE plpgsql AS $$
    DECLARE v_jobid bigint;
    BEGIN
      INSERT INTO cron.job(jobname, schedule, command)
      VALUES (p_jobname, p_schedule, p_command)
      RETURNING jobid INTO v_jobid;
      RETURN v_jobid;
    END;
    $$;
    CREATE FUNCTION cron.unschedule(p_jobid bigint)
    RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM cron.job WHERE jobid = p_jobid;
      RETURN FOUND;
    END;
    $$;
    CREATE SCHEMA vault;
    CREATE TABLE vault.secrets(name text PRIMARY KEY);
    CREATE TABLE vault.decrypted_secrets(name text PRIMARY KEY, decrypted_secret text);
    CREATE SCHEMA net;
    CREATE TABLE net._http_response(
      id bigint PRIMARY KEY,
      timed_out boolean,
      error_msg text,
      status_code integer,
      created timestamptz NOT NULL
    );
    CREATE TABLE net.requests(
      request_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      url text NOT NULL,
      headers jsonb NOT NULL,
      body jsonb NOT NULL,
      timeout_milliseconds integer NOT NULL
    );
    CREATE FUNCTION net.http_post(
      url text,
      headers jsonb,
      body jsonb,
      timeout_milliseconds integer
    ) RETURNS bigint LANGUAGE plpgsql AS $$
    DECLARE v_request_id bigint;
    BEGIN
      INSERT INTO net.requests(url, headers, body, timeout_milliseconds)
      VALUES ($1, $2, $3, $4)
      RETURNING request_id INTO v_request_id;
      RETURN v_request_id;
    END;
    $$;
  `);

  const setup = p1StagingW2SetupSql.replace(
    /DO \$preflight\$[\s\S]*?\$preflight\$;/,
    '-- Supabase extension availability is covered by static assertions in this test.'
  );
  await db.exec(setup);
  await db.exec("SET cron.timezone = 'UTC'");
  return db;
}

async function activate(db: PGlite): Promise<{ startAt: string; endAt: string }> {
  await db.query('INSERT INTO vault.secrets(name) VALUES ($1) ON CONFLICT DO NOTHING', [
    'p1_staging_github_workflow_dispatch_token',
  ]);
  await db.query(activateNextWindowSql);
  const config = await db.query<{ start_at: string; end_at: string }>(
    'SELECT start_at::text AS start_at, end_at::text AS end_at FROM p1_staging_w2.config'
  );
  return { startAt: config.rows[0].start_at, endAt: config.rows[0].end_at };
}

function addMinutes(timestamp: string, minutes: number): string {
  return new Date(Date.parse(timestamp) + minutes * 60_000).toISOString();
}

async function setClock(db: PGlite, now: string): Promise<void> {
  const literal = now.replaceAll("'", "''");
  await db.exec(`
    CREATE OR REPLACE FUNCTION p1_staging_w2.clock_utc()
    RETURNS timestamptz LANGUAGE sql VOLATILE SET search_path = pg_catalog
    AS $$ SELECT '${literal}'::timestamptz $$;
  `);
}

test('W2 SQL installs inert objects and enforces an exact 48-slot UTC window', async () => {
  const db = await createDb();
  try {
    const jobs = await db.query('SELECT count(*)::int AS count FROM cron.job');
    assert.equal(jobs.rows[0].count, 0, 'install must not start an idle recurring cron job');

    const slots = await db.query<{ count: number; first: string; last: string }>(
      `
      SELECT count(*)::int AS count, min(slot_at)::text AS first, max(slot_at)::text AS last
      FROM p1_staging_w2.expected_slots($1::timestamptz, $2::timestamptz)
    `,
      [start, end]
    );
    assert.equal(slots.rows[0].count, 48);
    assert.match(slots.rows[0].first, /2099-01-01 00:00:00/);
    assert.match(slots.rows[0].last, /2099-01-01 23:30:00/);

    const leadBoundary = await db.query<{ at_7m: string; at_37m: string; at_38m: string }>(`
      SELECT
        p1_staging_w2.activation_start_window(
          '2099-01-01T00:23:00Z', '2099-01-01T00:30:00Z'
        ) AS at_7m,
        p1_staging_w2.activation_start_window(
          '2099-01-01T00:23:00Z', '2099-01-01T01:00:00Z'
        ) AS at_37m,
        p1_staging_w2.activation_start_window(
          '2099-01-01T00:22:00Z', '2099-01-01T01:00:00Z'
        ) AS at_38m
    `);
    assert.deepEqual(leadBoundary.rows[0], {
      at_7m: 'too_soon',
      at_37m: 'valid',
      at_38m: 'too_far',
    });

    const decision = async (
      now: string,
      windowStart = start,
      token = true,
      timezone = 'UTC',
      windowEnd = end
    ) =>
      db.query<{ tick_at: string | null; slot_at: string | null; decision: string }>(
        `SELECT tick_at::text AS tick_at, slot_at::text AS slot_at, decision
         FROM p1_staging_w2.decide(
          $1::timestamptz, $2::timestamptz, $3::timestamptz, true, $4, $5
        )`,
        [now, windowStart, windowEnd, timezone, token]
      );

    assert.equal(
      (await decision('2099-01-01T00:07:00Z')).rows[0].slot_at?.slice(0, 19),
      '2099-01-01 00:00:00'
    );
    assert.equal(
      (await decision('2099-01-01T00:37:00Z')).rows[0].slot_at?.slice(0, 19),
      '2099-01-01 00:30:00'
    );
    assert.equal((await decision('2099-01-01T00:17:00Z')).rows[0].decision, 'dispatch_queued');
    assert.equal((await decision('2099-01-01T00:17:01Z')).rows[0].decision, 'stale_tick');
    assert.equal(
      (
        await decision(
          '2099-01-01T00:07:00Z',
          '2099-01-01T00:30:00Z',
          true,
          'UTC',
          '2099-01-02T00:30:00Z'
        )
      ).rows[0].decision,
      'before_start'
    );
    assert.equal(
      (await decision('2099-01-01T00:07:00Z', start, false)).rows[0].decision,
      'missing_token'
    );
    assert.equal(
      (await decision('2099-01-01T00:07:00Z', start, true, 'Asia/Shanghai')).rows[0].decision,
      'invalid_config'
    );
    assert.equal((await decision('2099-01-02T00:00:00Z')).rows[0].decision, 'window_complete');
    assert.equal(
      (
        await db.query<{ decision: string }>(`
      SELECT decision FROM p1_staging_w2.decide(
        '2099-01-01T00:07:00Z', '2099-01-01T00:00:00Z', '2099-01-01T23:30:00Z', true, 'UTC', true
      )
    `)
      ).rows[0].decision,
      'invalid_config',
      'a 23.5h window must not produce a partial slot set'
    );
  } finally {
    await db.close();
  }
});

test('installer emits setup SQL only for an explicit print request', () => {
  const scriptPath = fileURLToPath(setupScriptUrl);
  const noFlag = spawnSync(process.execPath, ['--import', 'tsx', scriptPath], {
    encoding: 'utf8',
  });
  assert.equal(noFlag.status, 2);
  assert.equal(noFlag.stdout, '');
  assert.match(noFlag.stderr, /--print-sql/);

  const print = spawnSync(process.execPath, ['--import', 'tsx', scriptPath, '--print-sql'], {
    encoding: 'utf8',
  });
  assert.equal(print.status, 0, print.stderr);
  assert.equal(print.stdout, `${p1StagingW2SetupSql}\n`);
});

test('installed Staging functions are not callable by public application roles', async () => {
  const db = await createDb();
  try {
    const grants = await db.query<{
      role_name: string;
      schema_usage: boolean;
      activate_execute: boolean;
      dispatch_execute: boolean;
    }>(`
      SELECT role_name,
             has_schema_privilege(role_name, 'p1_staging_w2', 'USAGE') AS schema_usage,
             has_function_privilege(role_name, 'p1_staging_w2.activate(timestamptz,timestamptz)', 'EXECUTE') AS activate_execute,
             has_function_privilege(role_name, 'p1_staging_w2.dispatch_tick()', 'EXECUTE') AS dispatch_execute
      FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS roles(role_name)
      ORDER BY role_name
    `);
    assert.deepEqual(grants.rows, [
      {
        role_name: 'anon',
        schema_usage: false,
        activate_execute: false,
        dispatch_execute: false,
      },
      {
        role_name: 'authenticated',
        schema_usage: false,
        activate_execute: false,
        dispatch_execute: false,
      },
      {
        role_name: 'service_role',
        schema_usage: false,
        activate_execute: false,
        dispatch_execute: false,
      },
    ]);
  } finally {
    await db.close();
  }
});

test('a scheduler tick resolved after 10 minutes fails closed and unschedules', async () => {
  const db = await createDb();
  try {
    await db.exec("SET cron.timezone = 'UTC'");
    await db.query('INSERT INTO vault.decrypted_secrets(name, decrypted_secret) VALUES ($1, $2)', [
      'p1_staging_github_workflow_dispatch_token',
      'ghp_test_only_never_sent',
    ]);
    const window = await activate(db);
    // :07/:37 is the dispatch tick; start_at is :00/:30. At start_at + 18m
    // the corresponding scheduled tick is 11 minutes late and must not dispatch.
    await setClock(db, addMinutes(window.startAt, 18));
    await db.query('SELECT p1_staging_w2.dispatch_tick()');

    const audit = await db.query<{ decision: string; http_state: string }>(
      'SELECT decision, http_state FROM p1_staging_w2.dispatch_audit'
    );
    assert.deepEqual(audit.rows, [{ decision: 'stale_tick', http_state: 'not_sent' }]);
    assert.equal(
      (await db.query('SELECT count(*)::int AS count FROM net.requests')).rows[0].count,
      0
    );
    assert.equal((await db.query('SELECT active FROM p1_staging_w2.config')).rows[0].active, false);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM cron.job')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});

test('activation requires Vault metadata, a 24h window and lead time; deactivation removes the cron job', async () => {
  const db = await createDb();
  try {
    await assert.rejects(db.query(activateNextWindowSql), /Vault token metadata is missing/);
    await db.query('INSERT INTO vault.secrets(name) VALUES ($1)', [
      'p1_staging_github_workflow_dispatch_token',
    ]);
    await assert.rejects(
      db.query('SELECT p1_staging_w2.activate($1::timestamptz, $2::timestamptz)', [
        start,
        '2099-01-02T00:30:00Z',
      ]),
      /exact UTC half-hour boundaries exactly 24 hours apart/
    );
    await assert.rejects(
      db.query('SELECT p1_staging_w2.activate($1::timestamptz, $2::timestamptz)', [
        '2026-01-01T00:00:00Z',
        '2026-01-02T00:00:00Z',
      ]),
      /at least 7 minutes of lead time/
    );
    await assert.rejects(
      db.query('SELECT p1_staging_w2.activate($1::timestamptz, $2::timestamptz)', [start, end]),
      /within the next 37 minutes/
    );

    await activate(db);
    const active = await db.query<{ count: number; schedule: string }>(
      'SELECT count(*)::int AS count, min(schedule) AS schedule FROM cron.job'
    );
    assert.equal(active.rows[0].count, 1);
    assert.equal(active.rows[0].schedule, '7,37 * * * *');
    await db.query('SELECT p1_staging_w2.deactivate()');
    assert.equal((await db.query('SELECT count(*)::int AS count FROM cron.job')).rows[0].count, 0);
    assert.equal((await db.query('SELECT active FROM p1_staging_w2.config')).rows[0].active, false);
  } finally {
    await db.close();
  }
});

test('missing runtime token fails closed; 204 is audited as accepted dispatch only', async () => {
  const db = await createDb();
  try {
    await db.exec("SET cron.timezone = 'UTC'");
    const window = await activate(db);
    await setClock(db, addMinutes(window.startAt, 7));
    await db.query('SELECT p1_staging_w2.dispatch_tick()');
    const missing = await db.query<{ decision: string; state: string }>(`
      SELECT decision, http_state AS state FROM p1_staging_w2.dispatch_audit
    `);
    assert.deepEqual(missing.rows, [{ decision: 'missing_token', state: 'not_sent' }]);
    assert.equal(
      (await db.query('SELECT count(*)::int AS count FROM net.requests')).rows[0].count,
      0
    );
    assert.equal((await db.query('SELECT active FROM p1_staging_w2.config')).rows[0].active, false);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM cron.job')).rows[0].count, 0);
  } finally {
    await db.close();
  }

  const acceptedDb = await createDb();
  try {
    await acceptedDb.exec("SET cron.timezone = 'UTC'");
    await acceptedDb.query(
      'INSERT INTO vault.decrypted_secrets(name, decrypted_secret) VALUES ($1, $2)',
      ['p1_staging_github_workflow_dispatch_token', 'ghp_test_only_never_sent']
    );
    const window = await activate(acceptedDb);
    await setClock(acceptedDb, addMinutes(window.startAt, 7));
    await acceptedDb.query('SELECT p1_staging_w2.dispatch_tick()');
    const request = await acceptedDb.query<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }>('SELECT url, headers, body FROM net.requests');
    assert.equal(request.rows.length, 1);
    assert.match(request.rows[0].url, /actions\/workflows\/snapshot-collect\.yml\/dispatches$/);
    assert.deepEqual(request.rows[0].body, {
      ref: 'main',
      inputs: {
        scheduled_for: new Date(Date.parse(window.startAt)).toISOString(),
        staging_validation: 'true',
        turso_only_manual_validation: 'true',
      },
    });
    assert.equal(request.rows[0].headers.Authorization, 'Bearer ghp_test_only_never_sent');

    const [{ request_id: requestId }] = (
      await acceptedDb.query<{ request_id: number }>('SELECT request_id FROM net.requests')
    ).rows;
    await acceptedDb.query(
      'INSERT INTO net._http_response(id, status_code, created) VALUES ($1, 204, $2)',
      [requestId, addMinutes(window.startAt, 7)]
    );
    await acceptedDb.query('SELECT p1_staging_w2.audit_responses()');
    const audit = await acceptedDb.query<{
      decision: string;
      http_state: string;
      http_status: number;
    }>('SELECT decision, http_state, http_status FROM p1_staging_w2.dispatch_audit');
    assert.deepEqual(audit.rows, [
      { decision: 'dispatch_queued', http_state: 'accepted', http_status: 204 },
    ]);
    assert.equal(
      (await acceptedDb.query('SELECT active FROM p1_staging_w2.config')).rows[0].active,
      true
    );

    const sql = p1StagingW2SetupSql;
    assert.match(sql, /p1_staging_w2\.activate\(/);
    assert.match(sql, /p1_staging_w2\.deactivate\(/);
    assert.doesNotMatch(
      sql,
      /SELECT\s+cron\.schedule\([\s\S]*?\)\s+AS\s+p1_staging_w2_cron_job_id/
    );
  } finally {
    await acceptedDb.close();
  }

  const restartDb = await createDb();
  try {
    await restartDb.exec("SET cron.timezone = 'UTC'");
    const firstWindow = await activate(restartDb);
    await setClock(restartDb, addMinutes(firstWindow.startAt, 7));
    await restartDb.query('SELECT p1_staging_w2.dispatch_tick()');
    assert.equal(
      (await restartDb.query('SELECT active FROM p1_staging_w2.config')).rows[0].active,
      false
    );

    await restartDb.query(
      'INSERT INTO vault.decrypted_secrets(name, decrypted_secret) VALUES ($1, $2)',
      ['p1_staging_github_workflow_dispatch_token', 'ghp_test_only_never_sent']
    );
    const retryStart = firstWindow.endAt;
    const retryEnd = addMinutes(retryStart, 24 * 60);
    await restartDb.query(
      'UPDATE p1_staging_w2.config SET active = true, start_at = $1, end_at = $2 WHERE singleton = true',
      [retryStart, retryEnd]
    );
    await restartDb.query(
      "SELECT cron.schedule('p1-staging-w2-dispatch', '7,37 * * * *', 'SELECT p1_staging_w2.dispatch_tick();')"
    );
    await setClock(restartDb, addMinutes(retryStart, 7));
    await restartDb.query('SELECT p1_staging_w2.dispatch_tick()');
    assert.equal(
      (await restartDb.query('SELECT active FROM p1_staging_w2.config')).rows[0].active,
      true
    );
    assert.equal(
      (await restartDb.query('SELECT count(*)::int AS count FROM net.requests')).rows[0].count,
      1
    );
  } finally {
    await restartDb.close();
  }

  const rejectedDb = await createDb();
  try {
    await rejectedDb.exec("SET cron.timezone = 'UTC'");
    await rejectedDb.query(
      'INSERT INTO vault.decrypted_secrets(name, decrypted_secret) VALUES ($1, $2)',
      ['p1_staging_github_workflow_dispatch_token', 'ghp_test_only_never_sent']
    );
    const window = await activate(rejectedDb);
    await setClock(rejectedDb, addMinutes(window.startAt, 7));
    await rejectedDb.query('SELECT p1_staging_w2.dispatch_tick()');
    const [{ request_id: rejectedRequestId }] = (
      await rejectedDb.query<{ request_id: number }>('SELECT request_id FROM net.requests')
    ).rows;
    await rejectedDb.query(
      'INSERT INTO net._http_response(id, status_code, created) VALUES ($1, 401, $2)',
      [rejectedRequestId, addMinutes(window.startAt, 7)]
    );
    await setClock(rejectedDb, addMinutes(window.startAt, 37));
    await rejectedDb.query('SELECT p1_staging_w2.dispatch_tick()');
    assert.equal(
      (await rejectedDb.query('SELECT active FROM p1_staging_w2.config')).rows[0].active,
      false
    );
    assert.equal(
      (await rejectedDb.query('SELECT count(*)::int AS count FROM cron.job')).rows[0].count,
      0
    );
    assert.equal(
      (await rejectedDb.query('SELECT count(*)::int AS count FROM net.requests')).rows[0].count,
      1
    );
    assert.equal(
      (await rejectedDb.query('SELECT http_state FROM p1_staging_w2.dispatch_audit')).rows[0]
        .http_state,
      'rejected'
    );
  } finally {
    await rejectedDb.close();
  }
});

test('collector dispatch inputs are staging-only and gate the Staging job', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /staging_validation/);
  assert.match(workflow, /turso_only_manual_validation/);
  assert.match(workflow, /run-name:.*inputs\.scheduled_for/);
  assert.match(workflow, /environment:\s*\n\s*name:\s*Staging/);
  assert.match(workflow, /collect-staging:[\s\S]*?timeout-minutes:\s*20/);
  assert.match(
    workflow,
    /collect-staging:[\s\S]*?if:.*workflow_dispatch.*inputs\.staging_validation/
  );
  assert.match(
    workflow,
    /collect:\s+if:.*!\(github\.event_name == 'workflow_dispatch' && inputs\.staging_validation\)/
  );
});
