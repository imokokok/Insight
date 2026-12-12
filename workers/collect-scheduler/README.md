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

This Worker is not a P1 W2 clock and must not dispatch W2 slots. The only W2
clock is the explicitly activated Staging Supabase `pg_cron` job. Its
`pg_net` request dispatches `snapshot-collect.yml` on `main` with
`scheduled_for`, `staging_validation=true`, and
`turso_only_manual_validation=true`. The SQL installer creates functions but
no job; activation is explicit. The retired native GitHub schedule must not be
reintroduced or run alongside Staging `pg_cron`.

This directory is local implementation only. Do not deploy it or enable its
triggers as part of the P1 W2 workflow. Follow the canonical
[Staging pg_cron runbook](../../docs/operations/p1-staging-pg-cron-w2.md).
