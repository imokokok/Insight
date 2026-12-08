# Retired Insight Staging scheduler Worker

The Cloudflare Cron design was retired before activation because all five Free-plan Cron Trigger slots were occupied. `wrangler.jsonc` has no Cron Trigger; do not deploy this Worker or create/replace a Cloudflare trigger for P1.

P1 W2's 24-hour Staging clock is an explicitly activated Supabase Staging `pg_cron` job. It calls `snapshot-collect.yml` through `pg_net` `workflow_dispatch`, with `scheduled_for`, `staging_validation=true`, and `turso_only_manual_validation=true`. The native GitHub `schedule` event is not the 48-slot clock. The Staging job uses the isolated `Staging` environment; Production collection and evidence jobs are skipped.

Follow the Staging-only setup, token, stop, resource, and 48-slot reconciliation procedure in [`docs/operations/p1-staging-w2-scheduler.md`](../../docs/operations/p1-staging-w2-scheduler.md). The setup SQL creates no recurring job. Only call `p1_staging_w2.activate(start_at, end_at)` after confirming the selected project is Staging, Vault contains the narrowly scoped temporary token, and the UTC half-hour boundary is more than seven and no more than 37 minutes in the future.
