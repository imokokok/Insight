# Insight hosting architecture

Status: current production hosting is Cloudflare Workers. This is the operating
architecture and release guide, not a pending migration plan.

## Runtime and release ownership

| Layer                       | Service                     | Responsibility                                                                         |
| --------------------------- | --------------------------- | -------------------------------------------------------------------------------------- |
| Web app and API             | Cloudflare Workers + vinext | Next.js app runtime, static assets, edge delivery, consent-gated web analytics         |
| HTTP response cache         | Workers Cache               | CDN caching configured through the vinext Cloudflare adapter                           |
| Primary relational data     | Supabase                    | Existing PostgreSQL, Auth, and server-only data access                                 |
| Price and projection data   | Turso                       | Existing libSQL workloads and projections                                              |
| CI/CD and scheduled compute | GitHub Actions              | PR checks, serialized production release, scheduled data/ML jobs, and provenance audit |

The hosting change did not add KV or Cloudflare Images. Supabase and Turso remain
the data services. Long-running collectors and ML training stay in GitHub Actions
runners; the Worker only serves the application/API workload.

The Workers deployment uses `cloudflare.config.ts` and `vite.config.ts`. Its
compatibility date is pinned in code, Node compatibility is enabled, Workers
Cache is the CDN cache adapter, and Cloudflare logs/traces are enabled with query
string redaction and 10% sampling. `INSIGHT_RUNTIME=cloudflare` enables trusted
Cloudflare client-IP handling. `INSIGHT_RELEASE_SHA` is stamped from
`GITHUB_SHA` and exposed only through the no-store `/api/health/release` route.

### Supabase data-plane incident (recovered 2026-11-29)

A production GET to the fixed-scope Base lending challenge and the pre-trade
challenge returned `503 RATE_LIMIT_STORE_UNAVAILABLE`. The failure is inside
the shared Supabase rate-limit RPC (`increment_rate_limit`), before a payment
challenge is issued; it is not the pre-trade provider deadline. The Supabase
project is reported `ACTIVE_HEALTHY`; the function exists, is `SECURITY DEFINER`,
and `service_role` has `EXECUTE`. The health advisor returned no lints. However,
read-only PostgREST access to `rate_limits` timed out after 30 seconds with the
local service-role configuration, and the SQL management query also timed
out. Follow-up platform logs now confirm this is broader than the rate-limit
RPC: PostgreSQL logged `FATAL` SQLSTATE `57P03` (`the database system is not
accepting connections`) at 2026-11-28 20:05:55 UTC, followed by repeated
SQLSTATE `57014` statement timeouts. PostgREST recorded 895 repeated
`Warp server error: Thread killed by timeout manager` events in the available
log window. Supavisor later recorded `EAUTHQUERY` failures stating that a
connection to the database was not available. A read-only query of
`pg_stat_activity` also ended with a database connection timeout. One
`pg_cron` startup timeout was recorded for job 267
(`cleanup_expired_price_records()`); later scheduled executions of that job
completed, so it is evidence of transient pressure, not proof that this job is
the cause. The observed timestamps were 00:56 UTC for statement timeouts,
01:06 UTC for the cron startup timeout, 02:14–02:54 UTC for repeated PostgREST
timeouts, and 04:18–04:19 UTC for Supavisor connection failures on
2026-11-29; the earlier `57P03` event is dated 2026-11-28 above. The project
control plane still reports `ACTIVE_HEALTHY`, and the health advisor has no
lints. These signals establish a project-specific
database/data-plane connectivity incident, but they do not identify whether
the underlying cause is database resource pressure, a provider-side connection
path problem, or a particular query. [Supabase's global status page](https://status.supabase.com/)
reporting normal service does not rule out a single-project fault.

At 2026-11-29 04:52:56 UTC, read-only SQL began succeeding again. The follow-up
query saw 17 database sessions, 2 active queries, and no remaining
`codex-diagnostic-*` rows. The production smoke then passed all REST x402/MPP,
MCP, symbol catalog, and public risk-tier checks. Release run
[#46226924771](https://github.com/imokokok/Insight/actions/runs/46226924771)
deployed `51c229fa1ce9ff545e13521a60f530b7a91af90c`; the production domain SHA
assertion and post-deploy smoke both passed, and the release manifest was
verified. No database schema, privilege, or fail-open changes were made during
this recovery. The triggering cause remains unconfirmed; if the symptoms
return, keep rate limiting fail-closed and preserve the UTC log evidence for
Supabase support rather than changing database behavior without a diagnosis.

The initial diagnostic release `7b01b7ba5129137770d96822dd72be04d53f4baf`
passed the domain SHA check, but its live smoke encountered the database
incident and rolled back to `7f0c07176852830ed2f02eee6851625427357810`; the
restored release showed the same failures. After Supabase recovered, the latest
main release above deployed the bounded upstream cause logging and passed its
production smoke. Keep the fail-closed rate-limit behavior; do not switch to a
process-local memory store, change database privileges, or rotate credentials
without a specific error proving which one is wrong.

## GitHub Actions is the release controller

`.github/workflows/deploy-production.yml` is the only production release path.
It preserves the merged-PR evidence gate, serial release queue, live payment-rail
smoke, domain SHA assertion, and guarded automatic rollback. Before building or
deploying, it now runs the same live smoke against the current production
baseline. A failed baseline stops automatic releases before any Worker version
is changed. An operator can manually dispatch a targeted fix with
`allow_unhealthy_baseline=true`; the post-release smoke and guarded rollback
remain active. Each Worker version carries the full source SHA as its tag and
links the GitHub Actions run in its message. `.github/workflows/production-provenance-audit.yml`
checks recent version tags and files review issues for missing or off-main SHAs.

Before upload, the release gate compares the released Git tree with the exact PR
head tree whose required checks passed; a rebase may change the commit SHA, but
the content tree must remain identical. The production build records both that
tree SHA and a SHA-256 digest over `dist/` and `.cloudflare/output/`. The Actions
summary shows the identities, and a JSON manifest is retained as a workflow
artifact for 90 days. Successful domain-SHA and live-smoke checks mark the
manifest verified; failed releases retain build provenance without claiming a
successful release.

This manifest is trace evidence, not yet artifact promotion. CI's browser smoke
currently builds with Next/Turbopack, while production uses `npm run
build:vinext`; those outputs are not interchangeable. Keep the production build
and its digest explicit until the rate-limit-store incident is resolved and a
vinext artifact has matching release validation.

Required GitHub `Production` environment configuration:

- `CLOUDFLARE_API_TOKEN` secret: Workers Scripts Write on the target account and
  Workers Routes Write scoped only to the `oracleinsight.xyz` zone. This lets the
  release workflow deploy `insight-web` and maintain its production route; it
  does not grant DNS-record edit access.
- `CLOUDFLARE_ACCOUNT_ID` variable.
- `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` variables. They
  are public client configuration and must be present during the Vite build.
- `SUPABASE_ARCHIVE_SERVICE_ROLE_KEY` secret: server-only access to the dedicated
  snapshot archive project. The archive project URL is public configuration and
  is pinned in `cloudflare.config.ts`.
- `NEON_SETTLEMENT_READ_ENABLED` variable: defaults to `false`; set to `true` only
  after the three settlement tables are copied and verified. The production
  release passes it as a Worker Var; setting it back to `false` and releasing
  routes settlement reads to Turso again.
- Optional `CLOUDFLARE_WORKER_NAME` variable; default is `insight-web`.

The release job passes the GitHub `Production` secrets through an explicit
allowlist in `scripts/write-cloudflare-worker-secrets.mts`. It writes a mode
`0600` temporary JSON file in the runner directory, then `cf deploy` uploads
those values as Worker Secrets with the first Worker version. The file is not
checked into the repository or printed in logs. The allowlist excludes CI
credentials such as `CLOUDFLARE_API_TOKEN` and unrelated repository secrets.
Runtime configuration values are passed from GitHub
`Production` variables into `cloudflare.config.ts` as Worker Vars.

The workflow stops before deployment when required Supabase, Turso, signing,
cron, or CSRF/JWT secrets are absent. If `MPP_ENABLED=true`, it also requires
the MPP key and the x402 production configuration. Restore missing values from
their original secret source into GitHub `Production` before releasing; secret
values are intentionally not read back from the Worker or printed by CI.

Keep the Cloudflare token in GitHub's secret store. Do not use the local
Wrangler OAuth credential as a GitHub Actions secret. Configure application
runtime secrets in Cloudflare Workers' secret store separately from CI
credentials; never put Supabase service-role, Turso auth, payment, Sentry, or
other runtime secrets into public `NEXT_PUBLIC_*` variables.

For a configuration change, compare the current GitHub `Production` variable
and secret names against the values the app still reads. Put public build-time
values in the protected GitHub environment and private runtime values in Worker
secrets. Remove obsolete platform-only settings from the active deployment
configuration. Verify the Supabase, Turso, provider API, signing, cron, payment,
and Sentry configuration without printing secret values. A local Cloudflare
build does not prove production secrets exist.

## Custom domain cutover

The production Worker serves `https://www.oracleinsight.xyz`; production release
verification checks the public domain's reported SHA, health/readiness routes,
and payment smoke. The apex `oracleinsight.xyz` is managed separately from the
`www` Worker route. A `workers.dev` preview URL is not evidence of production
domain behavior. Vercel is retired for Insight production and is not a fallback
release target.

## Validation and platform limits

Use the repository's pinned Node.js 22.23.2. Local code checks are `npm run
build:vinext` and `npm run deploy:vinext -- --dry-run`; neither publishes a
production release. `npx vinext check` reports Next.js API compatibility and
must be rerun when using vinext or Next.js features not already covered here.

Vinext is still beta and the app's compatibility scan is not 100%; payment,
authentication, middleware, caching, and route behavior need production-like
smoke coverage before cutover. Workers CPU limits vary by Cloudflare plan. Keep
heavy jobs in GitHub Actions and verify the selected plan's CPU limit against
the slowest application API routes before moving production traffic. No paid
Cloudflare plan change is included in this migration.

See [production readiness](production-readiness.md) and the
[release/rollback runbook](release-runbook.md) for operational gates.
The second Supabase archive project and transfer process are documented in
[the archive-project runbook](supabase-archive-project.md).
