# Independent capture clock

Status: the recovery path is deployed through the existing `insight-cf-sentinel` Cron trigger. Reconcile production slots for at least 24 hours before declaring the recovery rate improved.

## Why this exists

The 15-minute raw snapshot is time-bound evidence. A later collection cannot reconstruct the missing price state, so a `pg_cron` worker startup timeout can permanently leave a slot empty even while later slots succeed. The existing Supabase fallback shares that same `pg_cron` startup pool.

## Scheduling path

- Supabase `pg_cron` remains the primary clock.
- The existing `insight-cf-sentinel` Worker runs its recovery trigger at `7,22,37,52 * * * *` UTC, seven minutes into each 15-minute slot. Its five-minute health probe is unchanged.
- The recovery trigger calls the existing service-role-only `dispatch_turso_fallbacks_if_unprojected()` RPC with an 8-second timeout. The RPC uses the database clock to resolve the current slot, checks the shared dispatch ledger and receipts, and queues the existing snapshot/projection GitHub Actions only when that slot still needs work.
- A `dispatched=true` log means the RPC queued one or more GitHub workflow requests; it does not prove that GitHub accepted or completed them. The RPC dispatch token remains in Supabase Vault. Sentinel reuses its existing `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` credentials.
- If the RPC returns no work or fails, Sentinel retains its existing direct Turso/GitHub emergency path, which activates only after capture data is more than 45 minutes stale. If the RPC queues work, Sentinel skips this direct path to avoid duplicate runs.

This reuses the Sentinel's existing Cron trigger and credentials. It adds no Worker, database, account-level Cron trigger, or secret. The Cloudflare Workers Free account limit is five Cron triggers per account; the account was already at that limit, so adding a sixth trigger to `insight-web` failed deployment. See [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/).

## Limits and operating checks

The early clock no longer depends on `pg_cron` to wake up, but its RPC path still needs Supabase PostgREST, the database, and the `pg_net` outbound worker. If the RPC cannot run, the 45-minute direct Turso/GitHub path remains available. The collection workflow and Turso must still be reachable. A historical missing slot stays a gap; do not assign a later observation to an old slot.

Operating checks:

1. Confirm the Sentinel schedules remain `*/5 * * * *` and `7,22,37,52 * * * *`; the deployed Worker version is recorded in the cost-review closure.
2. For routine recovery, inspect `[snapshot-clock]` logs, `cron_dispatch_runs`, GitHub Actions results, and the raw Turso capture ledger. When the 45-minute direct path runs, inspect Sentinel's `dispatch:recent` KV record and the corresponding GitHub run; that path has no `dispatch_id` ledger row.
3. Reconcile expected 15-minute slots against Turso for at least 24 hours. Do not use `turso_price_slot_receipts` as the capture ledger when `TURSO_PRICE_PROJECTION_MODE=turso`.
4. If gaps persist, inspect `pg_cron` startup results, `pg_net`, the RPC result, and GitHub dispatch/workflow outcomes. Preserve the no-cross-slot-backfill rule.

## Rollback

Revert the Sentinel change through its normal repository release process, restoring the previous `2,17,32,47 * * * *` emergency-dispatch schedule. No `insight-web` Cron trigger or paid-plan change is required.
