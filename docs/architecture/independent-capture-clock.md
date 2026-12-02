# Independent capture clock

Status: implemented in an isolated worktree on 2026-12-02; not yet released or verified in production.

## Why this exists

The 15-minute raw snapshot is time-bound evidence. A later collection cannot reconstruct the missing price state, so a `pg_cron` worker startup timeout can permanently leave a slot empty even while later slots succeed. The existing Supabase fallback shares that same `pg_cron` startup pool.

## Scheduling path

- Supabase `pg_cron` remains the primary clock.
- The `insight-web` Cloudflare Worker runs one Cron Trigger at `7,22,37,52 * * * *` UTC, seven minutes into each 15-minute slot.
- The Worker sends one bounded PostgREST RPC to `dispatch_turso_fallbacks_if_unprojected()`. That existing service-role-only function checks the current slot and dispatch ledger, then queues the existing allowlisted GitHub Actions workflows only when recovery is still needed.
- GitHub Actions continues to run all collection and projection work. The GitHub dispatch token stays in Supabase Vault; the Worker reuses the already-provisioned `SUPABASE_SERVICE_ROLE_KEY` binding only to call the restricted RPC.

This adds an independent clock without adding another database, copying the GitHub token, moving price writes into the Worker, or changing the collector's ownership of a slot. In Turso-primary mode, the existing Turso ingest lease prevents two collectors from writing incompatible payloads for one slot. Supabase-mode commits and projection receipts remain idempotent.

## Limits and operating checks

The independent Worker removes `pg_cron` as the only clock, but it still depends on Supabase PostgREST, the database, and the database's `pg_net` outbound worker to queue GitHub dispatches. If Supabase or `pg_net` is unavailable for an entire 15-minute slot, the old slot is not backfilled: current prices cannot prove the price at that past time.

After release:

1. Confirm `insight-web` has the configured Cron Trigger and the existing `SUPABASE_SERVICE_ROLE_KEY` secret in Cloudflare Worker settings. The Supabase URL is bound from `NEXT_PUBLIC_SUPABASE_URL` at build time.
2. Check Worker observability logs for `[snapshot-clock]` outcomes. `dispatched=false` means the existing primary path already completed the slot; `dispatched=true` means the RPC queued a recovery request, not that GitHub accepted or completed it.
3. Confirm `cron_dispatch_runs` receives the GitHub dispatch callback and reaches `succeeded`; then reconcile expected slots against the active raw ledger in Turso. Do not use `turso_price_slot_receipts` as the capture ledger when `TURSO_PRICE_PROJECTION_MODE=turso`.
4. Measure whether missing-slot rate improves over at least 24 hours and whether the `pg_net` outbound worker is healthy. Keep the existing no-cross-slot-backfill rule. A historical missing slot is recorded as a gap rather than fabricated with a later observation.

## Rollback

Remove the scheduled trigger from `cloudflare.config.ts` and restore `vinext/server/fetch-handler` as the direct entrypoint, then release through the normal production workflow. Supabase `pg_cron` primary and fallback schedules remain available throughout.
