# Production readiness and operations

This runbook is the release gate for the website and API. It complements the
[cron dispatcher runbook](cron-dispatcher.md); it does not replace the existing
data pipeline or change any public response contract.

## Service objectives

Measure these objectives over a rolling 30-day window. Alert on the shorter
windows so the team can react before the monthly objective is consumed.

| Signal                                    | Objective                            | Alert threshold                          |
| ----------------------------------------- | ------------------------------------ | ---------------------------------------- |
| Website and `/api/v1/health` availability | 99.95%                               | below 99.9% for 30 minutes               |
| Authenticated v1 API availability         | 99.9%                                | 5xx above 1% for 10 minutes              |
| Cached/read API latency                   | p95 below 400 ms                     | p95 above 750 ms for 15 minutes          |
| Heavy safety/analytics latency            | p95 below 2 seconds                  | p95 above 3 seconds for 15 minutes       |
| Price snapshot freshness                  | latest snapshot below 45 minutes old | `/api/v1/health/ready` returns 503 twice |
| Client stability                          | uncaught error sessions below 0.5%   | above 1% for 15 minutes                  |

Use `X-Request-Id` to correlate client reports, server logs, Sentry events, and
API-key usage records. `Server-Timing` exposes application processing time for
browser and synthetic monitoring without changing response bodies.

## Monitoring setup

The configured no-cost guard is the existing Supabase-dispatched GitHub Actions
workflow `turso-control-plane-alert.yml`. It checks deep readiness hourly and
now checks that daily Turso and Supabase asset exports have a successful run
within 36 hours, and that the monthly archive export has a successful run
within 1,000 hours. It opens or closes deduplicated GitHub Issues. This reuses
the existing dispatcher and does not add a service or schedule. An hourly
probe cannot measure continuous uptime or meet the one-minute objective below;
an independent external uptime monitor is not configured.

1. If an uptime monitor is already included in an existing account, check
   `/api/v1/health` every minute and `/api/v1/health/ready` every five minutes.
   Page after two consecutive readiness failures; a single stale snapshot can
   recover on the next scheduled collection.
2. Enable Sentry release tracking and alerts for new regressions, 5xx rate, and
   frontend crash-free sessions. Keep `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_ORG`, and
   `SENTRY_PROJECT` in the deployment secret store, never in repository files.
3. Use Cloudflare Web Analytics for Core Web Vitals. Compare p75 LCP, INP, and
   CLS by route after every material frontend release. The consent-gated beacon
   is enabled only when `NEXT_PUBLIC_CLOUDFLARE_WEB_ANALYTICS_TOKEN` is set.
4. Route GitHub Actions failures for the quality gate and six product-critical
   data jobs to the on-call channel.
5. Review CSP violation logs weekly. The policy is report-only so existing
   wallet, payment, documentation, and monitoring integrations keep working.
   After 14 clean days, remove only proven false positives and promote the same
   policy to `Content-Security-Policy` in a dedicated release.

## Backup and restore

The database is the system of record. This project intentionally operates on
Supabase Free: automatic backups and PITR are not release requirements. The
current no-cost recovery copies are compressed GitHub Actions artifacts; they
are not encrypted logical exports stored outside GitHub. The existing backup
workflows validate compressed data before upload and include a `SHA256SUMS`
manifest. After downloading an artifact, verify it from its containing
directory with `sha256sum --check --strict SHA256SUMS` before attempting a
restore. Never commit a database dump or connection credential to Git.

The 2026-09-06 production audit reported no provider-managed recovery points,
which is expected on Free. Keep a recent logical export before every schema or
billing change and perform a restore drill against an isolated local or
non-production database.

- Target RPO: 24 hours when daily logical exports are maintained.
- Target RTO: four hours for database restore and application validation.
- The approved operating constraint is no new storage service and no backup
  spend. The encrypted offsite-export target is therefore out of scope while
  no already-approved destination exists; the GitHub artifact copies remain
  the only in-scope recovery copies, and their retention/access limitations must
  stay explicit. Do not provision a new destination as routine maintenance.
- Export a schema-only snapshot after every migration release.
- Run a restore drill in an isolated local Supabase/Postgres environment every
  month. Use an already-existing non-production project only when one is
  available; do not create a remote project solely for the drill.

Restore drill:

1. Record the backup timestamp, current migration number, and expected row
   counts for `price_snapshots`, `credit_wallet`, `credit_ledger`, and
   `subscriptions`.
2. Verify the downloaded artifact checksum, then restore into the existing
   local Supabase/Postgres environment. Never overwrite the live project or
   create a new remote project solely for a drill.
3. Apply only migrations newer than the restored backup.
4. Run `npm run validate`, then verify liveness, readiness, login, public price
   data, one read-only API-key request, and credit balance reconciliation.
5. Compare row counts and the newest snapshot timestamp. Document duration and
   any manual step; stop the local services after saving the evidence.

## Database security gate

Run the Supabase security advisor after every database migration. A release is
blocked by exposed `SECURITY DEFINER` functions, owner-privileged views, or RLS
being disabled on a table reachable through the Data API.

1. Apply migrations to staging and run
   `supabase db advisors --linked --type security --level warn`.
2. Confirm internal RPCs and datasets remain service-role-only. Exercise the
   server API that wraps each changed object; never validate by putting a
   service-role key in a browser.
3. Verify anonymous requests cannot read `price_snapshots` or
   `market_reference_hourly`, while snapshot collection, readiness,
   market-reference reads, billing, and rate limiting continue to work through
   the server.
4. Treat the advisor's leaked-password-protection warning as an accepted Free
   plan limitation. Keep the application's existing 8–128 character,
   uppercase/lowercase/number/symbol validation on registration and password
   changes, and re-test those flows after auth changes.
5. Do not make Pro-only Auth or backup features a launch requirement unless the
   project owner explicitly changes the cost boundary.
6. Export the post-migration schema and attach the advisor result, including
   accepted Free-plan warnings, to the release evidence.

## Release checklist

`main` is protected: updates must arrive through a pull request with current
`validate`, `smoke`, and `analyze` checks. Force pushes, branch deletion, and
non-linear history are disabled. Scheduled npm synchronization and ML promotion
publish reviewable branches instead of writing to `main`. Because those pull
requests are created with `GITHUB_TOKEN`, GitHub leaves their native PR runs in
`action_required` until an owner approves them. The separately dispatched runs
verify the branch but do not fill the required PR check slots. Approve the
native runs on the pull request before merging; a green dispatch alone is not
merge readiness.
The scheduled npm sync checks for an existing open release PR before doing
another update, so one unresolved release does not create duplicate PRs every
six hours.

Dependabot npm updates are also checked with `npm ci`. A known upstream npm
optional-peer lockfile bug can make Dependabot emit an inconsistent lockfile.
Only after that exact failure, the trusted `Repair Dependabot npm lockfile`
workflow verifies the bot identity, repository, branch, immutable head SHA, and
the two allowed manifest files; it then rebuilds the lockfile with package
scripts disabled and refreshes the committed cron bundles. GitHub marks the
native pull-request runs for that repaired commit as `action_required`; the
repair attempts to approve those exact-SHA runs so branch protection sees the
real PR checks, without launching duplicate dispatch runs. If GitHub rejects
that approval, an owner must approve the native runs. It never handles a
human-authored PR or a workflow-file change.

Prettier minor updates are intentionally excluded from the grouped development
dependency update because 3.9 changes the formatting of existing sources. Treat
that upgrade as a dedicated formatting migration rather than mixing it into an
otherwise mechanical dependency PR.

1. Use the Node.js version pinned in `.node-version` and run `npm ci`. The
   `pre-push` hook runs the offline verifier, full CI validation, production
   build, and Chromium smoke suite with inert CI configuration against the
   branch's merge base with `origin/main`. It fails early if the pinned Node
   version or `origin/main` is unavailable.
2. Run `npm run validate:ci`; it checks linting, formatting, types, unit and
   contract coverage, unused code, SDK compatibility, RWA registry and execution
   profiles, committed cron bundles, production build, and the homepage
   JavaScript budget. The main Quality Gate avoids rebuilding the application in
   its `validate` job because the parallel `smoke` job already performs that same
   production build before Playwright; deployment still requires both jobs.
3. Run `npm run test:e2e -- --project=chromium` locally when auth, routing, or
   API middleware changes. CI repeats the smoke suite on every pull request.
4. Apply pending Supabase migrations before code that relies on them. Confirm
   RLS policies and service-role-only tables in a staging project.
5. Workers runs at the edge; verify database latency to Supabase and Turso from
   the deployed Worker rather than assuming geographic locality.
6. Deploy to a Cloudflare preview, check `/`, `/login`, `/settings`, `/docs/api`, liveness,
   readiness, and a real authenticated API request. Confirm that data timestamps
   advance and that wallet/payment integrations are still reachable.
7. When the Robinhood issuer-context surface is included, configure a dedicated
   `ROBINHOOD_RPC_URL` and call
   `/api/v1/rwa/robinhood/context?symbol=AAPL&verifyOnchain=true`. Require matching
   REST/on-chain UID, deployment and multiplier fields; never treat this check as
   independent oracle quorum or execution authorization.
8. Promote the already-tested artifact. Watch 5xx rate, p95 latency, Sentry, CSP
   reports, and snapshot freshness for at least 30 minutes.

The gated GitHub production release (`deploy-production.yml`) builds the app
with vinext and deploys the Cloudflare Worker. CI's browser smoke still builds
with Next/Turbopack, so that browser artifact is not promoted to production; the
release manifest records the separate vinext artifact digest. It requires a scoped
`CLOUDFLARE_API_TOKEN` repository secret and `CLOUDFLARE_ACCOUNT_ID` repository
variable in the `Production` environment. The job tags each Worker version with
the full commit SHA, verifies that the public domain serves that exact SHA, and
then runs the live payment-rail smoke. GitHub Actions remains responsible for
heavy scheduled data and ML work; Cloudflare serves the web application and API.

When the deployment is live, the release workflow smoke-tests the payment rails.
An application-class failure rolls the Worker back automatically only while the
public domain still reports this run's SHA; infrastructure-class failures
(timeouts, 429, 502/503/504) are retried and never trigger a rollback. The
decision table, rollback guard, and manual fallback are in
`docs/operations/release-runbook.md`.

## Load and failure testing

Do not run load tests against production billing endpoints. In staging, replay a
representative mix of cached reads, authenticated v1 reads, safety calculations,
invalid payloads, and unauthorized requests. Increase concurrency gradually and
record p50/p95/p99, error rate, Supabase connections, and rate-limit results.

The pre-authentication burst shield protects each application instance from
cheap floods before database-backed authentication. The distributed rate limit
remains authoritative across instances. Validate both behaviours during the
staging test, including `429`, `Retry-After`, and recovery after the window.

## Incident and rollback

1. Declare the incident, freeze deployments, and capture the first failing
   request ID, release identifier, readiness response, and latest data-job run.
2. Separate application failure from dependency failure: liveness proves the
   process is serving; readiness checks database reachability and snapshot age.
3. Roll back the application release when errors correlate with the release,
   following the [release rollback runbook](release-runbook.md). Do not roll
   back a database migration until its down migration and data-loss impact have
   been reviewed.
4. For stale data, use the manual recovery route or workflow described in the
   cron dispatcher runbook, then verify the newest snapshot timestamp.
5. For credential exposure, rotate the affected secret, invalidate API keys or
   sessions where applicable, redeploy, and review access logs.
6. Close only after availability, error rate, latency, and freshness have stayed
   healthy for 30 minutes. Write a blameless follow-up with an owner and date for
   every action item.

### Operator kill switch (issuance halt)

`/ops/issuance` halts pre-trade verdict issuance without a deployment. The halt
is read on the hot path _before_ any upstream oracle call, so it takes effect on
the next request and never depends on the data sources that may be implicated in
the incident. While it is engaged every pre-trade surface (REST, MCP, partner and
demo) returns a signed `BLOCK` carrying the recorded reason, and each refusal is
audited like any other check.

Use the halt when the oracle inputs themselves are suspect and authorising trades
must stop immediately. Use a rollback when the defect is in the application and
normal operation can be restored by reverting.

- Engage or release it from `/ops/issuance`. A reason is mandatory; it is written
  to `ops_admin_actions` together with the operator id and the before/after state.
- The switch is read fresh on every request — it is not cached, so engaging it
  takes effect immediately and releasing it does too.
- If the control row cannot be read, issuance continues and the failure is logged
  at error level: a genuinely unreadable database already fails closed at the
  pre-trade audit write, and halting on a transient read error would turn a
  partial failure into a total outage. Any `/ops` page shows a banner when the
  state is halted or unreadable.
- A halt left engaged is easy to miss, because pre-trade keeps answering
  normally — just with `BLOCK`s. Recheck the banner before closing an incident,
  and roll the migration back only after confirming the switch is released.
