# RWA Oracle Watch coverage

## Scope

Oracle Watch now guarantees global hourly history for PAXG and XAUT alongside
the existing global assets. These are tokenized-gold instruments with multiple
active oracle entries in the production `oracle_feeds` registry. The collector
uses the existing feed registry, Oracle Watch evaluator, and configured
feed-health store (Turso or Supabase); this adds two targets to the existing
hourly run and creates no new workflow, table, provider subscription, or
duplicate storage copy.

The initial read-only registry check on 2026-11-30 found active price-feed
records for PAXG from Chainlink, DIA, Flare, and Supra, and for XAUT from
Chainlink, DIA, and Supra. Some providers have multiple chain deployments; the
new history is deliberately global and evaluates each symbol once per hourly
pass instead of repeating the same asset across every chain. The registry also
contains an active PAXG `twap-token` row with no recorded successful sample;
directory presence alone does not count it as a validated observation source.

## Consumers

- `GET /api/v1/oracle-watch/history?symbol=PAXG` and the equivalent XAUT query
  return the global history series and identify the target as covered.
- The `oracle_watch_history` MCP tool uses the same coverage contract and tells
  callers to omit `chain` for these global-only assets.
- The existing Oracle Watch collector appends the derived feed-health summary
  to its configured history store. Existing Turso/Supabase routing and
  retention policies remain in force.

The history is suitable for retrospective feed agreement, deviation, trust,
and collection-staleness analysis. It is not a proof of reserve, issuer
solvency, token redemption, legal ownership, or a verified token-versus-gold
premium. The global health row is a derived cross-provider summary; it does not
persist each provider's full signed/native observation payload.

## Deliberate exclusions

- Equities and equity indices are not added to the generic Oracle Watch history
  yet. Current feeds include long heartbeat / market-session behavior, so
  applying a continuous crypto-style stale threshold can produce false alarms.
  A future equity integration must model market session, halt state, split and
  multiplier semantics before it can promise useful history.
- Yield-bearing treasury tokens such as USDY are not treated as $1 stablecoins
  or mixed into generic price consensus. They require explicit price-basis and
  NAV/accrual semantics.
- NAV, AUM, proof-of-reserve, issuer attestations, and fund redemption status
  are separate evidence classes. They must retain issuer/source attribution
  and must not count as independent price providers or enter a price quorum.
- PAXG/XAUT history does not authorize a trade and does not change the
  shadow-only RWA instrument admission policy.

## Resource and rollout contract

The collector runs hourly. Two added targets mean at most two additional
symbol evaluations per pass (48 per day), with provider fan-out bounded by the
existing concurrency limit. The collector already stores one derived row per
evaluated symbol in its configured history store. No new 15-minute price
snapshot fan-out is enabled, avoiding repeated cross-chain requests for every
deployment of the same RWA asset.

The API metadata and MCP guidance are generated from the same history-universe
definition as the collector. A target must not be advertised as covered unless
that collector writes it. Per-chain requests for PAXG/XAUT remain outside the
coverage promise; query them without a `chain` parameter.
