# Coverage readiness operations

Design and rationale: [coverage-slo-design.md](./coverage-slo-design.md).

## Endpoints and ownership

- `GET /api/v1/coverage/policy`: discovery of current policy bytes and content ID.
  The newest policy is returned by default; an explicit `policyId` can request
  a supported immutable v2/v3 artifact for callers that have not migrated.
- `GET /api/v1/coverage/assessment?asset=USDC&chainId=1&policyId=...`:
  authenticated, existing coverage C2 metering (1 credit), no-store live report.
  Coverage does not replace pre-trade safety or principal authorization.
- `GET /api/v1/coverage/slo?hours=24` (also 168, 672): authenticated read-only
  fixed-slot statistics, existing coverage C2 metering. Storage failure is an
  error, never an empty healthy result.
- `/ops/coverage`: Ops-owner-only asset/chain matrix, 1/7/28-day windows,
  measured/expected slots, missing slots, signed availability and error budget.
- `GET /api/cron/coverage-slo`: CRON_SECRET-authenticated collection. Supabase
  dispatches the checked-in GitHub workflow at minutes 7/22/37/52; a guarded
  native GitHub schedule checks again five minutes later when the dispatch ledger
  is stale. Infrastructure and storage failures fail immediately. A target that
  remains unhealthy for two consecutive slots opens one failed workflow run;
  later unhealthy slots remain visible as warnings without repeating the failure
  email. Two consecutive healthy slots record a recovery notice. A one-slot
  healthy blip cannot reopen the same incident. The 24h rolling SLO remains
  visible as a warning and on the Ops page. Only the current policy contributes
  to current statistics; previous policy targets and immutable samples remain
  stored for audit. GitHub notification delivery depends on the owner's existing
  Actions settings; no external contact is sent a message by the code. Persistent
  below-target assets need coverage work or a separately reviewed profile, not a
  lower quorum. The dispatch ledger records collection success before evaluating
  incidents, so the delayed fallback does not repeat an already-recorded slot.

The GitHub Actions collector runs in the `Production` environment and reads the
dedicated coverage signing key plus the existing Ethereum and Base Alchemy RPC
URLs. Reviewed public RPC endpoints remain fallbacks. When the latest sample is
unhealthy, the workflow warning includes provider-level ages and exclusion
reasons to distinguish stale or unsupported feeds from collection and signer
failures. It omits prices, RPC URLs, and secret values.

Pyth Core HYPE/USD is also registered for HyperEVM collection. The [official
Pyth sponsored-feed list](https://docs.pyth.network/pro/sponsored-feeds) shows
the HYPE/USD feed with a one-hour heartbeat and 0.2% deviation trigger. Under
the five-minute coverage policy, older observations remain ineligible. Pyth
observations remain shadow-only until a feed-specific source-overlap review
promotes them; registering a feed does not weaken the quorum or make an old
reading count as fresh.

## Enable production

1. Apply `supabase/migrations/0056_coverage_slo.sql` before enabling collection.
   It is additive, enables RLS, and grants the service role only SELECT/INSERT.
   Summary RPC access is service-role only. Application retries use DO NOTHING.
2. Provision the dedicated `COVERAGE_SIGNER_PRIVATE_KEY` in the GitHub
   `Production` environment. The production deploy workflow forwards this
   allowlisted value to the `insight-web` Cloudflare Worker as a secret. Do not
   check the key into the repository, reuse another signer key, or place it in a
   plaintext Worker variable. Missing key yields an unsigned diagnostic report;
   the SDK refuses it for execution.
3. Distribute the signer address, key validity interval, revocation status and
   policy ID to consumers independently. The current reviewed reference is
   checked in at `protocol/coverage/trust/production-v5.json` and mirrored for
   discovery at
   `/.well-known/insight-coverage-trust.v1.json`. The proof, hosted mirror and
   policy discovery endpoint are not themselves a trust root: consumers must pin
   the reviewed bytes or signer address through their own authenticated deployment
   configuration. Key rotation needs an updated consumer trust list; revoked and
   ambiguous keys fail closed.
4. Deploy through the repository's normal validated mainline CI gate and apply
   migration `0057_coverage_slo_dispatcher.sql`. Set the GitHub Actions
   `CRON_SECRET` to the deployed server's existing cron credential. Run Coverage
   SLO manually once and check `/ops/coverage`. Enrollment begins on first
   collection; previous history is never fabricated. First full slot starts
   after enrollment and only completed slots enter the denominator.
5. Opt execution consumers in with pinned coverage options. An API upgrade alone
   does not activate the gate for existing integrations. No partner acceptance
   or activation is implied.

## SDK integration

```ts
import { InsightGuard, STRICT_COVERAGE_POLICY, coveragePolicyId } from 'oracle-insight-guard';

// These key records must come from your trusted deployment configuration.
const keys = deploymentTrust.coverageKeys;
const policy = STRICT_COVERAGE_POLICY;
const pin = (asset: string) => ({
  asset,
  evidenceChainId: 1,
  policy,
  policyId: coveragePolicyId(policy),
  keys,
});
const guard = new InsightGuard({
  apiKey: process.env.INSIGHT_API_KEY!,
  coverage: { source: pin('ETH'), destination: pin('USDC') },
});
// Existing executeSwap / executeSwapWithPriorSeal requests are unchanged.
// Both fetch live coverage, verify local pins and refuse provider entry on failure.
// The PriorSeal flow binds source/destination coverage digests and caps authorization
// lifetime. Keep result.coverageReports alongside the signed authorization.
```

Coverage options apply to `executeSwap` and `executeSwapWithPriorSeal`. Read-only
`check`, `assessSwap`, and non-intervening authorization methods retain their
existing meaning; use `withVerifiedCoverage` or PriorSeal's
`buildCoverageBoundIntent` / `withCoverageBoundIntent` to compose an external
executor explicitly. Callback execution must start immediately; if your callback
queues work, revalidate at the actual signer/provider boundary. There is no claim
of on-chain enforcement or guaranteed freshness after broadcast.

The standard profile rejects observations without an explicit matching provider
chain, even when an adapter is globally available. Chain-agnostic or cross-chain
price candidates need a separately reviewed evidence profile. Source-chain data
does not establish settlement-chain execution health.

## Diagnose failures

- `UNCLASSIFIED_PROVIDER`: review ownership/upstream data, then append a new policy;
  unknown providers cannot grant themselves independence. `strict-300s.v4`
  adds reviewed Pyth operator classification. Stork and Chronicle remain excluded
  until their source review is complete.
- `SOURCE_AGE_UNKNOWN` / `SOURCE_TIME_INVALID`: repair adapter timestamp provenance.
  Retrieval time cannot substitute for source time.
- `SOURCE_TOO_OLD`: refresh/repair the feed; report TTL cannot extend source TTL.
- `CHAIN_MISMATCH`: confirm actual provider-chain evidence. Do not substitute a
  testnet or a cross-chain candidate to make a green result.
- `INSUFFICIENT_COVERAGE` / `INSUFFICIENT_INDEPENDENCE`: inspect excluded, failed
  and classified providers. Three endpoints need not be three independent operators.
- `PRICE_DISAGREEMENT`: investigate the sources and pre-trade risk; a quorum alone
  does not establish price correctness.
- `MEASUREMENT_GAP`: inspect scheduler, cron authentication, deploy and database.
  Missing slots remain unavailable; a later successful request cannot fill them.
- `COVERAGE_SLO_ENROLLMENT_FAILED`, `COVERAGE_SLO_READ_FAILED`,
  `COVERAGE_SLO_PERSISTENCE_FAILED`, `COVERAGE_SLO_STORAGE_UNAVAILABLE`, or
  `COVERAGE_ALERT_HISTORY_UNAVAILABLE`: a coverage database request failed or
  exceeded its 20-second deadline. The cron response and GitHub job report the
  stage without exposing Supabase credentials. Check the project's API/database
  health and retry the current slot only; a completed slot is immutable.
- Data ready but signed readiness low: inspect signer configuration and expiry.

The first result in a slot is retained across retries; the database stamps its
own insertion time and rejects historical slot writes. A task crossing the slot
boundary fails instead of relabeling stale observations. This is an application
append-only log, not a tamper-proof ledger against the database owner. Keep at
least 35 days of samples; archival/deletion is a separately privileged operator
action. Retention changes must not remove samples within the 28-day window.

## Rollback and acceptance

Disable the collector workflow and remove explicit consumer opt-in to roll back
the new runtime path. Preserve historical reports and targets. Existing receipt
schemas and partner policies are unaffected. Never weaken the pinned policy as
an emergency workaround; use a newly reviewed version where requirements differ.

Acceptance commands: `npm run sdk:test`, `npx jest src/lib/coverage/__tests__
--runInBand`, `node --test scripts/tests/coverage-slo-sql.test.mjs`, then normal
repository validation/build. PriorSeal runs `npm test` for binding regressions.
The embedded PostgreSQL tests validate real SQL and permissions, not production
multi-connection load. Synthetic signing tests do not prove real-world feed
availability or customer adoption.
