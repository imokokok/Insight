# Staging D1 capacity and cost measurement

**Status: protocol only.** This is not a capacity result or production approval. No database/provider access, load test, migration, or deployment was performed while preparing it.

## Recorded evidence

The Cloudflare dashboard snapshot dated **2026-12-13 16:59 CST** showed 5 of 10 account databases and 13.47 MB of account storage against a displayed 5 GB figure. The proposed **insight-timeseries** target did not exist; the existing **insight-price-records** database was 36.86 kB.

That account-wide snapshot included non-Insight databases: 822 queries, 1.13k rows read, and 272 rows written in the first 8 hours 59 minutes of Dec 13; and 958.4k rows read, 99.85k rows written, and 5.69 MB-month from Dec 1–13. These historical totals are not the migrated workload or available headroom. Target per-database history and peak usage were unavailable.

Workers Paid entitlement and target D1, Workers, and Durable Objects usage remain unknown. Source review and the seven-day schedule-continuity verifier do not prove database capacity, an empty table, or an isolated restore.

## Preconditions

This document does not authorize provider/database access. A future run requires separate explicit scope authorization and a named owner; record approval for all of the following before a Staging run:

- Exact Staging account, D1 database ID, Worker environment, and **INSIGHT_TIMESERIES** binding; the test identity cannot write to Production.
- Reviewed schema and indexes in Staging. Any migration remains subject to the global serial migration lane and separate authorization.
- Workers Paid status, current provider limits, usage definitions, and source for each billing metric.
- Workload profile, run window, collection cadence, peak scenario, retention behavior, latency/error objectives, and budget ceilings.
- Synthetic or separately approved anonymized fixtures. Do not copy Production data under this protocol.

The 2026-12-13 architecture audit still records the target binding and schema/index migration, maintenance/retention owner, Workers Paid entitlement, representative capacity, and durable backup/restore as unresolved.

## Measurement plan

1. **Baseline:** collect up to 31 days of account and per-database daily metrics using an authorized read-only export. Record source, export time/timezone, identifiers, date range, partial/missing days, and metric definitions. Preserve the raw export and SHA-256. Separate account totals from per-database results.
2. **Test identity:** record app commit SHA, schema/migration version, Worker version/bindings, database ID, fixture version, owner, and measurement window.
3. **Representative load:** run Staging for at least seven consecutive days at the configured collection cadence. Include scheduled writes, Durable Object flush, user/operations reads, and approved retention. Use intended query shapes/indexes and record omitted or simulated paths.
4. **Peak/recovery:** run an approved peak collection and bounded catch-up/backfill. Exercise retries/timeouts without unbounded retries. Record concurrency, overlap, batch sizes, duration, and queued-work growth.
5. **Export impact:** time the chosen Staging export/snapshot and observe writer, latency, and schedule impact. Record the provider metric/log. A successful command alone does not prove export is non-blocking.
6. **Metrics:** record query count; provider-reported rows read/written; storage growth; latency; query shape/page depth; Worker requests/errors/CPU duration and percentiles; Durable Object calls/storage; batches, concurrency, retries, and schedule frequency. Capture provider-native billing values with source and window.
7. **Cost/limits:** compare per-database and account use with current applicable allowances and an approved safety margin. Do not convert app counters to billed units without provider evidence. SQL LIMIT does not bound scanned/billed rows. Label forecasts as estimates and state their inputs.

## Acceptance gates

A capacity result is **PASS** only with timestamped evidence for every gate:

| Gate               | Required evidence                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| Target identity    | Verified Staging database, Worker environment/binding, and no Production write path                     |
| Schema/query shape | Reviewed schema/index version; intended indexes, cursors, and bounded batches                           |
| Cadence/peak       | At least seven consecutive days at approved cadence, plus approved peak and bounded recovery            |
| Reliability        | Success/errors, timeouts, retries, overlap, schedule gaps; approved objectives met                      |
| Provider capacity  | Current provider-native per-database/account metrics, applicable limits, peak window, approved headroom |
| Cost               | Usage/cost source, account boundary, billing window, calculation; estimates reproducible and marked     |
| Export impact      | Measured duration and effect on writes/latency                                                          |
| Recovery           | Backup and isolated restore gates in **database-backup-restore-acceptance.md** pass                     |

Approve numeric latency, error-rate, utilization, and budget thresholds before the run; this document does not invent them. Missing target identity/provider usage, an unmeasured peak, absent backup proof, or export blocking required writes leaves the result **NEEDS-INFO** or **FAIL**, never PASS.

## Evidence record

Preserve owner/approval, UTC/CST times, outcome, resource IDs, environment/binding, commit/schema versions, fixture/schedule, raw exports and hashes, metric definitions/windows, scenario parameters, application/provider metrics and units, export impact, restore reference, approved thresholds and measured margin, deviations, and reviewer sign-off. Do not publish secrets, credentials, customer records, or unredacted tokens. A missing/unreadable provider export is not zero usage.
