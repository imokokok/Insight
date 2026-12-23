# P1 W2 Staging pg_cron runbook (canonical)

> **RETIRED (2026-12-23, PR #1196).** This runbook is historical record only.
> The P1 W2 Staging experiment is fully retired: `snapshot-collect.yml`, the
> collector cron bundles, and `scripts/staging/p1-staging-w2-dispatch.mts` have
> been removed from `main`, so every instruction below now references artifacts
> that no longer exist. Do not install the Staging SQL, create the GitHub
> token, activate `p1_staging_w2`, or operate any W2 clock. Price collection
> runs exclusively through the D1-only `daily-report-cron.yml` pipeline.

This was the sole current operator runbook for P1 W2 in the isolated Insight
Staging project while the experiment was active. It is not a migration. The only supported W2 clock was the
explicitly activated Staging Supabase `pg_cron` job, which used `pg_net` to
call `snapshot-collect.yml` on `main` through `workflow_dispatch` with
`scheduled_for`, `staging_validation=true`, and
`turso_only_manual_validation=true`. The child collector uses the isolated
Staging environment; Production collection and evidence jobs are skipped. This
path does not change the Production Supabase scheduler.

The native GitHub Actions schedule entrypoint is retired and removed from the
source tree. Do not re-enable or recreate it, and never operate two W2 clocks in
the same window. Installing the SQL setup installs the Staging functions only;
it does not create a cron job. The recurring job exists only after an operator
explicitly calls `p1_staging_w2.activate(start_at, end_at)` in Staging.

**Latest recorded read-only Staging snapshot (2026-12-08 20:20 Asia/Shanghai):**
project `xrcgknyremzuaibvmkoz` had `pg_cron` and `pg_net` installed, config
`active=false`, zero `p1_staging_w2.dispatch_audit` rows, no
`p1-staging-w2-dispatch` job, and no Vault token metadata. The task context
supplied for this documentation review also reports W2 inactive, no dispatcher
job or Vault token metadata, and zero audit rows. This task did not re-read
Staging or inspect token material. No W2 activation is authorized by this
runbook edit.

## Clock and bounds

- Supabase Staging `pg_cron` wakes on `7,37 * * * *` in UTC. Each `:07` tick maps to the preceding `:00` half-hour slot; each `:37` tick maps to `:30`.
- One window is exactly 24 hours, inclusive of `start_at` and exclusive of `end_at`: 48 half-hour slots. The workflow receives only `scheduled_for`, `staging_validation=true`, and `turso_only_manual_validation=true` on `ref=main`.
- Activation requires `start_at` to be a UTC half-hour boundary more than seven and no more than 37 minutes after activation, and `end_at = start_at + 24 hours`. This lets the next available boundary start the window without leaving a recurring job idle for hours. If the immediate next boundary is less than or equal to seven minutes away, select the following boundary; at most one pre-start tick/audit can occur.
- The recurring job exists only after explicit activation and through automatic stop; activation is limited to the next 7–37-minute boundary window, so at most one pre-start tick/audit can occur. It stops itself at the first cron tick after `end_at` (within seven minutes), on a missing token, an invalid/stale tick, or any enqueue/HTTP failure. The explicit `deactivate()` function stops it immediately.
- The bounded load is 48 GitHub dispatch requests, at most one pre-start tick/audit, and one stopping tick per W2 window, with a five-second HTTP timeout. It creates at most one dispatch audit per tick/slot. No idle recurring job should remain after setup or after a window.

## Required access and secret handling

1. In GitHub, create a fine-grained personal access token for **only** `imokokok/Insight`. Grant only `Actions: write` and `Metadata: read`; do not grant contents, secrets, administration, or organization permissions. Choose the shortest available expiry (target seven days) and revoke it immediately after W2 finishes or fails.
2. In the selected **Staging Supabase project's Dashboard Vault UI**, create a secret named `p1_staging_github_workflow_dispatch_token`. Enter the PAT directly in Vault. Never put it in chat, SQL text/history, shell commands/history, a local file, or logs, and never read the value back.
3. `pg_net` is beta. Its request queue is unlogged, and the queued Authorization header exists in the database until the request is processed or removed. A database role with direct access to that queue can read the header; the `net` schema is not exposed through the Data API by default. Keep direct database access limited during W2. `net._http_response` is retained for about six hours by default; reconcile W2 before that evidence expires. Do not change the extension's queue or response tables directly.

## Install and activate in Staging

1. Confirm that the native GitHub schedule entrypoint remains retired. The last recorded GitHub state is workflow `445129184` = `disabled_manually`, with both W2 variables absent. Do not re-enable or recreate that workflow or set those variables. If a second W2 clock or unexpected W2 variable is present, stop; do not start the Staging clock until the duplicate path is resolved through an explicitly authorized operation.
2. In the Supabase Dashboard, verify the project name/ref is the isolated Staging project. Confirm `pg_cron` and `pg_net` are enabled, `pg_net` is installed in the `extensions` schema, and `cron.timezone` is `UTC`, `GMT`, or `Etc/UTC`. Do not change Production extension settings.
3. Create the GitHub fine-grained token and Vault secret described above. Do not continue until the secret **name** exists; never read its value back.
4. From the repository root, print the reviewed installer SQL with `node --import tsx scripts/staging/p1-staging-w2-dispatch.mts --print-sql`. This TypeScript source generator only writes SQL text to stdout; it has no database client and makes no connection. Review the output, then manually paste it into the isolated Staging project's SQL Editor. The SQL preflight checks extensions, schemas, and UTC. It installs or updates the dedicated locked-down schema and functions but **does not schedule anything**. If a job named `p1-staging-w2-dispatch` already exists, stop and inspect it; do not replace it or rerun setup over an active run.
5. Confirm the Vault secret metadata exists. When ready to start W2, choose a half-hour boundary more than seven and no more than 37 minutes in the future. You may preview the nearest viable boundary with this read-only query; if the next boundary is within seven minutes, it selects the one after it:

   ```sql
   WITH clock AS (SELECT clock_timestamp() AS now_at),
   utc_clock AS (
     SELECT now_at AT TIME ZONE 'UTC' AS now_utc FROM clock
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
   SELECT start_utc AT TIME ZONE 'UTC' AS start_at,
          (start_utc + interval '24 hours') AT TIME ZONE 'UTC' AS end_at
   FROM chosen;
   ```

6. Activate once from the Staging SQL Editor using the two returned values. Replace both placeholders; do not run the statement as written:

   ```sql
   SELECT p1_staging_w2.activate(
     '<selected-start-at>'::timestamptz,
     '<selected-end-at>'::timestamptz
   );
   ```

   The returned value is the cron job ID. The function checks the exact 24-hour UTC boundary, more-than-7/no-more-than-37-minute start window, timezone, Vault secret metadata, and absence of another job. If any check fails or the preview is now stale, calculate the next viable boundary; do not work around the guard.

7. To stop early, run `SELECT p1_staging_w2.deactivate();`. After any stop or natural expiry, verify `p1_staging_w2.config.active=false` and that `cron.job` has no `p1-staging-w2-dispatch` row. Revoke the GitHub token in GitHub and delete its Vault secret after the W2 attempt. Keep the non-secret audit rows as evidence.

## Readback gates

Use the separate `P1 Staging W2 Readback` workflow on `main` for bounded,
read-only checks. It is manually dispatched, does not create a collection clock,
and reads no snapshot payloads. Use a dedicated read-only Turso credential;
never reuse the collector token or the GitHub dispatch PAT. Before using the
read-only credential, verify issuer-side evidence binds it to database
`insight-staging`, scope `read-only`, and a sufficient expiry. Only after that
check may the matching Staging environment secret and exact evidence marker
`STAGING_TURSO_READONLY_TOKEN_EVIDENCE=verified:insight-staging:read-only` be set.
Do not read token values into chat, SQL, shell history, local files, or logs.

1. **W1 preflight:** while both W2 repository variables are absent, run
   `p1-staging-readback.yml` with `mode=preflight` and the historical W1 interval
   `2026-12-07T16:00:00.000Z`–`2026-12-07T18:00:00.000Z`. Require exactly four
   expected keys, `returned_rows=4`, `slots_in_window=4`, `complete=true`, and
   every result `present`. The interval count is capped at five as an overflow
   sentinel; any extra or missing key blocks W2.
2. **W2 final reconciliation:** after `end_at`, run the same workflow with
   `mode=reconcile` and the exact configured `start_at` and `end_at`. Require
   `expected_rows=48`, `returned_rows=48`, `slots_in_window=48`,
   `complete=true`, `deadline_met=true`, and `present` for all 48 rows. The
   bounded query uses indexed `slot_ms` equality/range predicates and returns no
   payload. Complete it strictly before `end_at + 30 minutes`; an absent, late,
   failed, incomplete, or over-deadline readback fails the whole W2 attempt.

The readback workflow is verification only. It does not dispatch collection,
count as one of the 48 slots, or create a second clock. Preserve its run URL and
JSON result as W2 evidence.

## Monitor and reconcile

The asynchronous `pg_net` HTTP response with status `204` means only that GitHub accepted the workflow dispatch request. It does not prove that a runner started, that the Staging job passed, or that a snapshot was written. Use all three evidence sources below.

1. **Supabase dispatch and cron audit:** inspect `p1_staging_w2.dispatch_audit` for the selected window. Require exactly one `dispatch_queued` row per expected slot, `http_state='accepted'`, and `http_status=204`; no `missing_token`, `stale_tick`, `enqueue_error`, rejected, timeout, transport error, or missing-response rows. Inspect `cron.job_run_details` for every tick and confirm the schedule stopped. Audit stores status and error codes only, never response bodies or the Vault value.
2. **GitHub Actions:** inspect all 48 `snapshot-collect.yml` runs on `main`. The run name includes the Staging label and `scheduled_for` slot. For each slot, require an Actions run initiated by `workflow_dispatch`, a successful `collect-staging` job, and skipped Production `collect`/`evidence` jobs. Require `run_started_at` to be no later than ten minutes after its expected `:07`/`:37` tick and the run to finish successfully within the job's 20-minute timeout. A queued/backfilled run that starts late does not count as continuous coverage, even if it later writes the expected slot.
3. **Turso Staging data:** query Staging `snapshot_slots.slot_ms` for the 48 expected timestamps. `slot_ms` is Unix epoch milliseconds. Confirm every expected half-hour timestamp has exactly one row, with no missing or extra in-window slot. This readback is the proof of durable capture; a workflow success by itself is not.

Set a hard reconciliation deadline of `end_at + 30 minutes`. The final scheduled slot is dispatched about 23 minutes before the end, the job timeout is 20 minutes, and the ten-minute runner-start allowance is bounded; the remainder is for reading evidence. Do not extend the deadline to accept a queued backfill. If a slot is missing, its run failed or started late, an HTTP response is not accepted, or evidence is incomplete by the deadline, mark the entire W2 attempt failed and run a new full 24-hour window. Do not fill gaps manually and call the old window continuous.

Example Turso/libSQL query (replace the two UTC values with the actual Staging window):

```sql
WITH RECURSIVE expected(slot_ms, n) AS (
  SELECT CAST(strftime('%s', '2030-01-02T12:30:00Z') AS INTEGER) * 1000, 0
  UNION ALL
  SELECT slot_ms + 1800000, n + 1 FROM expected WHERE n < 47
)
SELECT expected.n,
       expected.slot_ms,
       CASE WHEN snapshot_slots.slot_ms IS NULL THEN 'MISSING' ELSE 'present' END AS result
FROM expected
LEFT JOIN snapshot_slots ON snapshot_slots.slot_ms = expected.slot_ms
ORDER BY expected.n;
```

The query must return 48 rows, all `present`. Check the in-window count separately and require exactly 48:

```sql
SELECT count(*) AS slots_in_window
FROM snapshot_slots
WHERE slot_ms >= CAST(strftime('%s', '2030-01-02T12:30:00Z') AS INTEGER) * 1000
  AND slot_ms <  CAST(strftime('%s', '2030-01-03T12:30:00Z') AS INTEGER) * 1000;
```

Save the selected window, the 48 run URLs and conclusions, the cron/HTTP audit, and the Turso query result. Avoid exporting token-bearing pg_net queue data. Supabase's default six-hour response retention makes prompt reconciliation necessary; keep the separate audit and Actions evidence for the final review.

## Stop after reconciliation

After collecting the evidence or declaring the attempt failed:

1. Verify `p1_staging_w2.config.active=false` and that `cron.job` has no
   `p1-staging-w2-dispatch` row. The job stops itself at the first cron tick
   after `end_at`; use `p1_staging_w2.deactivate()` only for an authorized early
   stop or failure response.
2. Keep `P1_STAGING_W2_START_AT` and `P1_STAGING_W2_END_AT` absent. Do not
   enable or recreate the retired GitHub schedule. Preserve the failed run and
   reconciliation evidence; do not backfill a missed slot.
3. Revoke the temporary GitHub PAT and delete its Staging Vault secret after
   the W2 attempt. Preserve non-secret audit rows and run results.

## References

- [Supabase Cron](https://supabase.com/docs/guides/cron)
- [Supabase pg_net](https://supabase.com/docs/guides/database/extensions/pg_net)
- [Supabase Vault](https://supabase.com/docs/guides/database/vault)
- [GitHub workflow dispatch REST API](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
