# Insight collect scheduler

This standalone Worker declares the P1 30-minute collect trigger and the T2
hourly route at minute 7. The collect event's `scheduledTime` is passed through
as the workflow's `scheduled_for` input. The T2 router selects reputation and
safety every 2 hours, protocol TVL every 4 hours, risk parameters every 6 hours,
and feed reactivation every 12 hours; each dispatch receives the exact
`scheduled_for` slot from `scheduledTime`.

`SCHEDULER_MODE` defaults to `dry-run`; both
`STAGING_COLLECTION_ENABLED` and `PRODUCTION_COLLECTION_ENABLED` default to
`false`, and `T2_ROUTING_ENABLED` also defaults to `false`. Dispatch requires the
`GITHUB_TOKEN` Worker secret and the repository's `main` ref; the token only
needs the repository Actions write permission required by `workflow_dispatch`.

This Worker handles the separate T1/T2 scheduler routes. The native W2 path
uses `.github/workflows/p1-staging-scheduler.yml` directly and authenticates its
`snapshot-collect.yml` dispatch with that job's short-lived `github.token`,
scoped to `actions: write` and `contents: read`; it does not use this Worker's
credential or a token stored in Staging Vault. The separate pg_cron recovery
fallback has its own Vault-token prerequisite and remains inactive.
The workflow also requires its explicit `activate_production` input and the
`P1_COLLECT_PRODUCTION_ACTIVATED=true` repository variable before the Production
job can run.

This directory is local implementation only. Do not deploy it or enable its
Triggers as part of the P1 code task. Runtime activation follows the W1 Staging
four-slot validation and cutover gates.
