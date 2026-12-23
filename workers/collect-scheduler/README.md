# Insight collect scheduler

This standalone Worker contains the separate T1/T2 scheduler routes. The collect
event's `scheduledTime` becomes the workflow's `scheduled_for` input. The T2
router selects reputation and safety every 2 hours, protocol TVL every 4 hours,
risk parameters every 6 hours, and feed reactivation every 12 hours.

`SCHEDULER_MODE` defaults to `dry-run`; `STAGING_COLLECTION_ENABLED`,
`PRODUCTION_COLLECTION_ENABLED`, and `T2_ROUTING_ENABLED` default to `false`.
Dispatch requires the `GITHUB_TOKEN` Worker secret and the repository's `main`
ref. Production collection also requires the explicit `activate_production`
input and `P1_COLLECT_PRODUCTION_ACTIVATED=true` repository variable.

This Worker is not a P1 W2 clock and must never dispatch W2 slots. The P1 W2
Staging clock — formerly the explicitly activated Staging Supabase `pg_cron`
job dispatching `snapshot-collect.yml` — is **fully retired (2026-12-23,
PR #1196)**: that workflow, the collector bundles, and the Staging dispatcher
script no longer exist on `main`. Price collection runs exclusively through the
D1-only `daily-report-cron.yml` pipeline. Do not recreate any W2 clock, the
retired native GitHub schedule, or the Staging `pg_cron` path.

This directory is local implementation only. Do not deploy it or enable its
triggers.
