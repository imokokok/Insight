# Retired Insight Staging scheduler Worker

The Cloudflare Cron design was retired before activation because all five
Free-plan Cron Trigger slots were occupied. `wrangler.jsonc` has no Cron
Trigger; do not deploy this Worker or create/replace a Cloudflare trigger for
P1.

P1 W2 has one supported clock: an explicitly activated Supabase Staging
`pg_cron` job that uses `pg_net` to call `snapshot-collect.yml` on `main` with
`workflow_dispatch`. It sends `scheduled_for`, `staging_validation=true`, and
`turso_only_manual_validation=true`. The collector uses the isolated Staging
environment; its Production collection and evidence jobs are skipped.

The native GitHub schedule entrypoint is retired. Do not re-enable or recreate
it, and never run a second W2 clock alongside the Staging job. Installing the
Staging SQL setup creates functions but does not create a recurring job; only
`p1_staging_w2.activate(start_at, end_at)` schedules the bounded 24-hour run.
Follow the canonical [Staging pg_cron runbook](../../docs/operations/p1-staging-pg-cron-w2.md).
