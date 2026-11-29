import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

type CronTimeoutReport = {
  healthy: boolean;
  warning: boolean;
  window_60m: { count: number; alert_threshold: number; severity: string };
  window_24h: {
    count: number;
    alert_threshold: number;
    severity: string;
    first_at: string | null;
    last_at: string | null;
    affected_jobs: string[];
  };
};

test('ordered migrations replace the old report with the 60m incident / 24h warning contract', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA cron;
      CREATE TABLE cron.job(jobid bigint PRIMARY KEY, jobname text NOT NULL);
      CREATE TABLE cron.job_run_details(
        jobid bigint,
        start_time timestamptz NOT NULL,
        status text NOT NULL,
        return_message text
      );
      INSERT INTO cron.job VALUES (1, 'nightly'), (2, 'capture'), (3, 'projection');
    `);
    const [initial, replacement] = await Promise.all([
      readFile(
        new URL('../../supabase/migrations/0150_cron_startup_timeout_report.sql', import.meta.url),
        'utf8'
      ),
      readFile(
        new URL(
          '../../supabase/migrations/0153_cron_startup_timeout_report_semantics.sql',
          import.meta.url
        ),
        'utf8'
      ),
    ]);
    const report = async () =>
      (
        await db.query<{ report: CronTimeoutReport & { warning?: boolean } }>(
          'SELECT public.cron_startup_timeout_report() AS report'
        )
      ).rows[0].report;

    // A fresh database runs 0150 first and still sees the original definition.
    await db.exec(initial);
    await db.exec(`
      INSERT INTO cron.job_run_details(jobid, start_time, status, return_message)
      SELECT 1 + (v % 3), now() - interval '90 minutes' - (v * interval '1 hour'),
        'failed', 'job startup timeout'
      FROM generate_series(0, 11) v;
    `);
    const oldReport = await report();
    assert.equal(oldReport.healthy, false);
    assert.equal('warning' in oldReport, false);

    // 0151 is the replacement applied by the migration sequence.
    await db.exec(replacement);
    let result = await report();
    assert.equal(result.healthy, true);
    assert.equal(result.warning, true);
    assert.equal(result.window_60m.count, 0);
    assert.equal(result.window_60m.severity, 'ok');
    assert.equal(result.window_24h.count, 12);
    assert.equal(result.window_24h.severity, 'warning');

    // Three active failures inside 60m are the actual incident.
    await db.exec(`
      INSERT INTO cron.job_run_details(jobid, start_time, status, return_message)
      VALUES (1, now() - interval '10 minutes', 'failed', 'job startup timeout'),
             (2, now() - interval '20 minutes', 'failed', 'job startup timeout'),
             (3, now() - interval '30 minutes', 'failed', 'job startup timeout');
    `);
    result = await report();
    assert.equal(result.healthy, false);
    assert.equal(result.warning, true);
    assert.equal(result.window_60m.count, 3);
    assert.equal(result.window_60m.severity, 'critical');

    // Two active failures are below the 60m threshold and remain history-only.
    await db.exec(
      `DELETE FROM cron.job_run_details
       WHERE start_time >= now() - interval '60 minutes' AND jobid = 3`
    );
    result = await report();
    assert.equal(result.healthy, true);
    assert.equal(result.warning, true);
    assert.equal(result.window_60m.count, 2);
    assert.equal(result.window_60m.severity, 'ok');

    // A fully clean window reports no warning at all.
    await db.exec('DELETE FROM cron.job_run_details');
    result = await report();
    assert.deepEqual(result, {
      healthy: true,
      warning: false,
      window_60m: { count: 0, alert_threshold: 3, severity: 'ok' },
      window_24h: {
        count: 0,
        alert_threshold: 10,
        severity: 'ok',
        first_at: null,
        last_at: null,
        affected_jobs: [],
      },
    });
  } finally {
    await db.close();
  }
});
