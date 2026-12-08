# P1 W2 Staging scheduler runbook

This runbook covers one isolated, 24-hour Staging continuity window. It does not change the Production Supabase scheduler. The schedule workflow dispatches the existing `snapshot-collect.yml` workflow, whose `collect-staging` job writes only to the allowlisted Staging Turso database.

## Schedule and safety boundaries

- `.github/workflows/p1-staging-scheduler.yml` runs at `:07` and `:37` UTC, away from the start of the hour. `:07` maps to the preceding `:00` half-hour slot; `:37` maps to `:30`.
- The scheduled workflow uses the repository `GITHUB_TOKEN` with only `actions: write` and `contents: read` to dispatch `snapshot-collect.yml` on `main`. It needs no PAT, Supabase `pg_cron`, `pg_net`, or secret stored in the database.
- The scheduler reads only the non-secret repository Actions variables `P1_STAGING_W2_START_AT` and `P1_STAGING_W2_END_AT`. It has no Staging database secret or Production credential. Only the dispatched child collector enters the `Staging` environment and receives the Staging-only Turso token.
- One W2 window is exactly 24 hours, inclusive of `start_at` and exclusive of `end_at`, with 48 expected half-hour slots. Both timestamps must be UTC ISO-8601 `:00` or `:30` boundaries, and `end_at` must equal `start_at + 24 hours`.
- The helper checks the Actions run's `created_at` and `run_started_at` fields, then checks its own resolution time. If any is more than 10 minutes after the expected `:07`/`:37` tick, the workflow fails without dispatching a late or backfilled slot. There are no retries or gap-filling runs. GitHub may delay or drop scheduled events under load, so a missed slot fails the complete W2 attempt.
- Outside an active window, no child collector is dispatched. Keep both W2 variables empty until ready. After the window is reconciled, disable the dedicated scheduler workflow and clear both variables so no further runners are allocated.

## Preflight

Before starting the 24-hour window, confirm:

1. The workflow is merged to the repository's default `main` branch and `P1 Staging W2 Scheduler` is enabled. GitHub schedule events run from the default branch only.
2. The GitHub `Staging` environment permits deployment from `main` and remains restricted to the isolated Staging configuration. The current required endpoints are checked inside `collect-staging`:
   - Supabase project URL: `https://xrcgknyremzuaibvmkoz.supabase.co`
   - Turso database URL: `libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io`
3. Staging environment variables `SUPABASE_URL` and `TURSO_PRICE_DATABASE_URL` match those exact endpoints, and the Staging environment secret `STAGING_TURSO_PRICE_AUTH_TOKEN` exists. Do not copy or read its value in chat, SQL, shell history, logs, or a local file. The collector blanks the Supabase service key and all provider RPC credentials, uses Turso `primary` mode, and skips Production evidence jobs.
4. No competing `snapshot-collect` workflow runs are expected to share the Staging concurrency group. The Staging job is serialized with `cancel-in-progress: false`.

## Start one W2 window

1. Choose a UTC half-hour boundary at least 15 minutes in the future. Use it as `start_at`; set `end_at` exactly 24 hours later. Since the schedule ticks at `:07` and `:37`, the first eligible capture follows the selected boundary by seven minutes.
2. In GitHub repository **Settings → Secrets and variables → Actions → Variables**, set these non-secret values:
   - `P1_STAGING_W2_START_AT` = selected UTC boundary, for example `2030-01-02T12:30:00.000Z`.
   - `P1_STAGING_W2_END_AT` = exactly 24 hours later, for example `2030-01-03T12:30:00.000Z`.
3. Confirm the dedicated `P1 Staging W2 Scheduler` workflow is enabled. Do not manually dispatch either workflow during the continuity window.
4. Save the chosen values and record the activation time. No Staging write happens until a scheduled slot is inside the active interval.

## Monitor and reconcile

The scheduler run only proves it computed and submitted one child dispatch. The child workflow and Turso readback are required evidence of a durable capture.

1. **Scheduler runs:** inspect every expected `p1-staging-scheduler.yml` schedule run on `main`. Require the run to be created at the intended cron tick, and fail the window if a schedule is absent, created late, failed, or produced no slot during an expected in-window interval.
2. **Collector runs:** inspect all 48 `snapshot-collect.yml` child runs on `main`. Each must be initiated by `workflow_dispatch`, include `staging_validation=true` and `turso_only_manual_validation=true`, start no later than 10 minutes after its expected `:07`/`:37` tick, and finish with `collect-staging` successful within its 20-minute timeout. Production `collect` and `evidence` must be skipped for every child run.
3. **Turso Staging data:** read `snapshot_slots.slot_ms` from the isolated Staging Turso database for the 48 expected timestamps. Confirm every expected half-hour timestamp appears exactly once and the in-window count is exactly 48. `slot_ms` is Unix epoch milliseconds.

Set the hard reconciliation deadline to `end_at + 30 minutes`. If any slot is missing, a scheduler or collector run failed/started late, a child dispatch was not accepted, a Production job ran, or the readback is incomplete by the deadline, mark the full W2 attempt failed. Start a new full window only after recording that failure; never backfill a gap and label the old interval continuous.

Example bounded readback (replace the UTC timestamps with the selected Staging window):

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

This returns exactly 48 expected rows; all must be `present`. Check for additional in-window slots separately:

```sql
SELECT count(*) AS slots_in_window
FROM snapshot_slots
WHERE slot_ms >= CAST(strftime('%s', '2030-01-02T12:30:00Z') AS INTEGER) * 1000
  AND slot_ms <  CAST(strftime('%s', '2030-01-03T12:30:00Z') AS INTEGER) * 1000;
```

Require `slots_in_window = 48`. Preserve the selected UTC window, scheduler run URLs, child run URLs and conclusions, and the bounded Turso readback result. Do not export credentials.

## Stop after reconciliation

After collecting the evidence (or declaring the attempt failed):

1. Disable `P1 Staging W2 Scheduler` in GitHub Actions. This is a separate workflow, so Production's `snapshot-collect.yml` remains active.
2. Clear `P1_STAGING_W2_START_AT` and `P1_STAGING_W2_END_AT` from repository Actions variables.
3. Verify the scheduler workflow is disabled and both variables are absent. Keep the Actions run records and final reconciliation as the W2 evidence package.

## References

- [GitHub Actions schedule and workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
- [Triggering workflows with `GITHUB_TOKEN`](https://docs.github.com/en/actions/concepts/security/github_token)
