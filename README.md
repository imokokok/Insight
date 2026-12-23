# Insight — Oracle Risk Intelligence & Decision-Input Integrity

**Go beneath the price.** Insight makes oracle observations, source reliability, and price-dependent decision risks inspectable for DeFi applications, operators, developers, and AI agents. It compares freshness, source independence, cross-source agreement, and relevant protocol or market evidence to produce explainable assessments and, when signing is configured, portable signed evidence.

Oracle transparency and risk intelligence are the shared product core. Four reviewed scenario modules apply that core to lending, perpetuals, DEX swaps, and prediction markets. In Agent workflows, the same method provides decision-input integrity: Insight evaluates evidence before an application, agent, or person decides whether to act.

Insight works independently of [PriorSeal](https://github.com/imokokok/PriorSeal). Buyers can use Insight for assessment and evidence, PriorSeal for explicit authorization and execution accountability, or combine them while keeping their trust roots and verification scopes separate.

[Explore coverage and evidence](https://www.oracleinsight.xyz/coverage) · [Verify signed evidence](https://www.oracleinsight.xyz/verify) · [Develop with Insight](https://www.oracleinsight.xyz/developers)

## Start here

| Goal                                                   | Where to go                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| Inspect oracle sources, freshness, and observed prices | [Coverage and Evidence](https://www.oracleinsight.xyz/coverage) |
| Assess the inputs behind a supported decision          | [Solutions](https://www.oracleinsight.xyz/solutions)            |
| Compare supported scenarios and their risk checks      | [Solutions](https://www.oracleinsight.xyz/solutions)            |
| Choose REST, AI / MCP, or SDK                          | [Developers](https://www.oracleinsight.xyz/developers)          |
| Install a focused Agent Skill                          | [Agent Skills](https://www.oracleinsight.xyz/ai)                |
| Verify a signed assessment or evidence pack            | [Independent verifier](https://www.oracleinsight.xyz/verify)    |
| Run the website and API locally                        | [Local development](#local-development)                         |

## How Insight assesses a decision

A supported pre-trade workflow combines a proposed action with the relevant oracle, market, and protocol evidence, reviewed scenario checks, and caller-owned policy. Insight returns a status, reasons, evidence coverage, and freshness; an optional attestation is included only when signing is available. The application, agent, or person decides whether to act.

```text
Evidence and freshness → Scenario checks → Explainable assessment → Optional signed evidence
                                                                           ↓
                                                   Application or person decides whether to act
```

| Scenario           | Assessment focus                                                                                         | Key boundary                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Lending            | Oracle-dependent collateral and debt inputs, protocol parameters, and projected position after an action | Supported markets and direct-call profiles vary by chain. Position inputs such as post-action LTV are caller-declared. |
| Perpetuals         | Underlying and margin inputs, declared leverage, and supported order bindings                            | Insight does not model a venue's mark-price or liquidation engine. Order evidence is profile-specific.                 |
| DEX swaps          | Source and destination prices, venue quote quality, execution thresholds, and supported call details     | Guarded swaps admit reviewed exact-call profiles; they do not cover arbitrary routes or transaction shapes.            |
| Prediction markets | Polymarket and Hyperliquid HIP-4 market rules, lifecycle, quotes, and available source evidence          | This is not oracle consensus or an assessment of event truth or probability.                                           |

These are four scenario modules on one evidence and assessment foundation, not four separate products. **Pre-Trade Decision Intelligence** applies this evidence and assessment method to a proposed action across supported scenarios; it does not give Insight authority over the transaction.

## Coverage, freshness, and availability

Insight integrates oracle feeds exclusively through its reviewed D1 feed registry — 200 exact Chainlink AggregatorV3 USD feeds plus 55 pinned Chainlink exchange-rate aggregators for wrapped/LST assets across eight EVM deployment chains (Ethereum, Optimism, BNB Chain, Polygon, HyperEVM, Base, Arbitrum, Avalanche), Chainlink OCR2 Transmissions feeds on Solana mainnet decoded from the reference data directory, 33 reviewed Pyth Core feeds on Solana mainnet, HyperEVM, and Pyth Core EVM deployments on Ethereum, Optimism and Arbitrum, WINkLink aggregator feeds on TRON mainnet and Reflector SEP-40 feeds on Stellar pubnet (crypto and XAU/USD forex contract), RedStone Push on-chain AggregatorV3 feeds (pinned Ethereum/BSC/Base/Ink deployments for SolvBTC, asBNB, ezETH, LBTC and USDT0 USD/rate references), plus Band, DIA (pinned asset quotations), Supra (USD, direct equity/commodity references, and exchange-rate pairs), Flare FTSOv2, and API3 dAPI USD + exchange-rate sources — 417 active rows in the last published snapshot, published hourly from the reviewed reserve-plan feed catalog (`docs/feed-catalog.md`). Coverage is whitelist-based: a feed must be written into the reviewed Feed document, approved, and registered before any collection, resolution, or storage consumes it, and unregistered feeds fail closed by design. A reviewed Guard profile is narrower still: it names the admitted scenario, protocol, action shape, and evidence checks.

Payment availability is a separate dimension. Do not infer payment support from oracle or Guard coverage. For a particular route, the live `PAYMENT-REQUIRED` response and its `accepts[]` options are authoritative; see the [x402 guide](https://www.oracleinsight.xyz/docs/x402) and [current pricing](https://www.oracleinsight.xyz/pricing).

> Registry feeds are snapshotted hourly, and reputation scores are recalculated hourly from that data. Insight is not a continuously updating oracle feed. Check the assessment's own timestamps, coverage, and validity before relying on it.

<details>
<summary>Reviewed Guard coverage snapshot</summary>

This compact snapshot distinguishes reviewed Guard profiles from broader oracle-data coverage. Profile counts and availability can change; use the relevant product page and the live response for the exact asset, chain, and action.

| Guard family       | Base                | BNB and multichain EVM                                       | Solana                                        | HyperEVM and other notes                                                           |
| ------------------ | ------------------- | ------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Lending            | 4 reviewed profiles | 13 profiles across Base, Polygon, Arbitrum, and BNB          | 5 profiles                                    | HyperLend, Morpho Blue, and Euler V2; HyperLend is limited to reviewed markets.    |
| Swap               | 3 EVM profiles      | 2 BNB EVM profiles                                           | 2 Orca Whirlpool profiles; legacy `swap` only | Settlement chains are limited to the configured profile set.                       |
| Perpetuals         | Synthetix Perps V3  | Aster is a half-tier profile without exact-order attestation | Drift v2 is frozen and marked `STALE`         | Hyperliquid has a separate reviewed profile.                                       |
| Prediction markets | —                   | —                                                            | —                                             | Chain-neutral market metadata and entry-to-settlement mapping; no per-chain Guard. |

**Lending** checks supported collateral and debt oracle inputs and caller-declared post-action LTV. **Swap** checks quote and call identity, thresholds, and price inputs; it never routes, signs, or broadcasts a transaction. **Perpetuals** checks oracle inputs and supported order evidence, not venue liquidation logic. **Prediction markets** checks market metadata and selected quotes; it does not assess event outcomes. See [Solutions](https://www.oracleinsight.xyz/solutions) for current scenario coverage.

For reviewed Polymarket crypto Up/Down contracts, the Prediction Guard can require a fresh top-of-book quote for the selected outcome. Settlement-evidence packs compare a declared result with an independent Kraken one-minute candle direction; they are cross-source consistency checks, not exact replays of Polymarket's Chainlink TWAP calculation. A signed assessment is available only when its production attester is configured.

</details>

## Verify the evidence

Use the [Independent verifier](https://www.oracleinsight.xyz/verify) to inspect supported signed evidence. When configured, an EIP-712 signature shows who issued the signed fields and whether they changed. It does not prove that the underlying prices are correct, reproduce every assessment rule, or show that an application followed a verdict. Reviewers must independently trust the attester key or key registry.

Insight never signs or broadcasts the user's subject transaction. Its verdicts are advisory: an application or agent receiving `BLOCK` may still act. An optional Guard SDK helper can enforce a caller's own policy inside that application before its own submission path; it does not give Insight enforcement authority.

Some displayed context, including token-security and manipulation-cost signals, is informational and does not feed the verdict or signed assessment. Signed evidence should not be described as covering those signals unless the specific schema says so.

## Explore and integrate

- **[REST API](https://www.oracleinsight.xyz/docs/api)** — versioned `/api/v1/` endpoints for oracle evidence, risk assessment, supported safety checks, and verification.
- **[Guard SDK](https://www.oracleinsight.xyz/build)** — TypeScript tools for assessment and monitoring, with optional application-owned execution gates and supported price or fill evidence.
- **[MCP server](https://www.oracleinsight.xyz/ai)** — agent access through the hosted endpoint or local stdio/HTTP transports.

REST, MCP, and SDK calls can use the same API-key credit wallet. Public x402 offers and settlement options are route-specific and may change; consult the live endpoint and [pricing page](https://www.oracleinsight.xyz/pricing) rather than inferring availability from this README.

Insight's [Pulse Trail](https://github.com/imokokok/insight-pulse-trail) is a historical verification record, not a real-time pre-trade check. Trail attestations use a dedicated sample key and carry no production trust weight.

## Local development

Requires Node.js 22.x; the repository pins 22.23.2. From the repository root:

```bash
npm install
npm run dev
```

See [`.env.local.example`](.env.local.example) and [`src/lib/config/serverEnv.ts`](src/lib/config/serverEnv.ts) for environment configuration. Production requires Supabase credentials, `CSRF_SECRET`, and `JWT_SECRET`. Signed pre-trade attestations require `ATTESTATION_SIGNER_PRIVATE_KEY`.

To run the MCP server separately:

```bash
npm run mcp:stdio
npm run mcp:http
```

The app uses Next.js, React, TypeScript, Tailwind CSS, and Supabase. Supabase remains the store for auth, user profiles, and audit/evidence data only. The price API path is live-only (since 2026-12-23): prices come from oracle providers and persist exclusively in Cloudflare D1 (`daily-report-cron.yml`); the legacy Supabase/Turso price stores are retired and must not be resurrected. App routes and API handlers live under `src/app/`; core oracle, risk, attestation, and billing logic lives under `src/lib/`; MCP code lives under `src/mcp/`.

### Regenerate scheduled cron bundles

`.github/cron-dist/` is generated output and should not be edited by hand. The same source, lockfile, and Node 22.23.2 produced different bundles on `darwin/arm64` and the required `ubuntu-24.04` x64 CI runner. Therefore `npm run build:cron` and `npm run build:cron:check` require Ubuntu 24.04 x64 and the pinned Node version; other hosts fail early with the supported path.

To refresh bundles from a managed worktree, dispatch **Rebuild cron bundles** from `main` with its `ref` input set to the task branch. It runs `npm ci`, the standard generator, and the bundle check, then uploads `cron-bundles-<run-id>` without committing or pushing. Download that artifact into the task worktree and replace its `.github/cron-dist/` contents with the artifact files; use `npm run wt -- ship <task> --message "chore(cron): rebuild bundles"` to commit and update the PR.

On other hosts, the local pre-commit planner prints a skip notice for this platform-specific bundle check while continuing its other fast checks. The direct `build:cron:check` command fails early, and the required PR `validate:generated` job performs the canonical generation check on Ubuntu.

## Project identity

Insight is an API and Agent service and issues no token. Its active ERC-8004 agent registration is on BNB Mainnet. The Monad registration is a historical deployment record, not an active product or collection target.

| Network                    | Registration                                                                                                                                           | Token |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| BNB Mainnet                | Identity Registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`; Reputation Registry `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`; active agent #375779 | None  |
| Monad Mainnet (historical) | Same ERC-8004 registries; historical agent #10414                                                                                                      | None  |
| BNB Testnet                | None                                                                                                                                                   | None  |

Insight's protocol promotion chain makes registry changes reconstructible, but a committed pointer or configured key can still be wrong or expire. The chain provides verifiability, not automatic trust. Review the [current promotion pointer](protocol/mainline/current-promotion.json) and [lineage verifier](scripts/verify-release-lineage-promotion.mjs), then independently establish which pointer and key to trust.

## Documentation

- [Product positioning](docs/product-positioning.md)
- [Developer integrations](https://www.oracleinsight.xyz/developers) · [AI / MCP](https://www.oracleinsight.xyz/ai) · [API reference](https://www.oracleinsight.xyz/docs/api)
- [Solutions](https://www.oracleinsight.xyz/solutions) · [Coverage and Evidence](https://www.oracleinsight.xyz/coverage) · [Verify](https://www.oracleinsight.xyz/verify)
- [x402 guide](https://www.oracleinsight.xyz/docs/x402) · [Current pricing](https://www.oracleinsight.xyz/pricing)

## License

See [LICENSE](LICENSE).
