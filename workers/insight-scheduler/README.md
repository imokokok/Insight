# Retired Insight Staging scheduler Worker

**Fully retired (2026-12-23).** No W2 clock exists anymore. The P1 W2 Staging
experiment — including the Supabase `pg_cron` clock documented below — ended
when PR #1196 removed `snapshot-collect.yml`, the collector bundles, and
`scripts/staging/p1-staging-w2-dispatch.mts` from `main`. There is nothing to
operate here; do not deploy this Worker, recreate any trigger, or resurrect any
W2 clock. Price collection now runs exclusively through the D1-only
`daily-report-cron.yml` pipeline.

Historical notes kept for the record:

The Cloudflare Cron design was retired before activation because all five
Free-plan Cron Trigger slots were occupied. `wrangler.jsonc` has no Cron
Trigger; do not deploy this Worker or create/replace a Cloudflare trigger for
P1.

The former "supported clock" — an explicitly activated Supabase Staging
`pg_cron` job that used `pg_net` to call the since-deleted `snapshot-collect.yml`
via `workflow_dispatch` — is retired together with that workflow. The native
GitHub schedule entrypoint was also retired. None of these paths may be
re-enabled or recreated.
