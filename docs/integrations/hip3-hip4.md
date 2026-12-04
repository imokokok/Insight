# Hyperliquid HIP-3 and HIP-4 integration

This integration gives Insight and PriorSeal complementary roles:

- **Insight** discovers markets, reads bounded venue context, applies pre-trade checks, and records a settlement cross-check.
- **PriorSeal** turns a caller's reviewed decision into an unsigned authorization intent and can bind the exact Insight assessment or settlement digest.

Neither product deploys a DEX or outcome market, holds user funds, signs exchange actions, or submits orders through these paths.

## HIP-3 builder-deployed perpetuals

`GET /api/v1/markets/dex/hyperliquid/catalog` lists builder-deployed perp DEXes with one `perpDexs` Info request. Add `dex`, `offset`, and `limit` to read a market page. Each page uses `perpDexs` plus one `metaAndAssetCtxs` request for that DEX. It does not fan out into per-market order-book requests.

The catalog includes market and asset indexes, leverage and isolation flags, delisting status, mark/oracle deviation, funding, open interest, volume, and impact prices when supplied. It does not certify the deployer's oracle. Each entry remains `REVIEW_REQUIRED` (or `MARKET_DELISTED`).

For a reviewed individual instrument, `GET /api/v1/markets/dex/hyperliquid?dex=<dex>&coin=<coin>` retains the fresh bounded L2 evidence path. It reads the DEX list, market context, and one selected book; it does not certify an oracle or guarantee execution.

PriorSeal's `buildHyperliquidPerpIocIntent` accepts the exact DEX index, market index, and optional `insightAssessment` digest. The helper checks that the asset id agrees with the market indexes and returns an unsigned, short-lived IOC intent.

## HIP-4 outcome markets

`GET /api/v1/markets/outcomes/hyperliquid?protocolId=...` returns a bounded outcome page and the selected network's template definitions. `search`, `offset`, and `limit` filter the page. The catalog uses `outcomeMeta` and `outcomeTemplates`; it does not request books.

The guard at `/api/v1/safety/hyperliquid-outcome-guard` supports recurring `priceBinary`, recurring `priceBucket`, and the `binaryPrice` template when their settlement fields validate. It reads outcome metadata and the Yes/No books from the explicitly selected network. Other templates, including event outcomes, remain blocked from execution preparation until their rule is reviewed. Venue quotes are prices, not calibrated real-world probabilities.

`GET /api/v1/safety/hyperliquid-outcome-settlement?protocolId=...&outcomeId=...` compares the venue's `settledOutcome` record with current `outcomeMeta`. It recomputes supported `priceBinary` and `priceBucket` payouts using the venue-reported settlement price and compares that result with `settleFraction`.

`RULE_CROSSCHECKED` means the same-venue price detail and payout are arithmetically consistent with the documented recurring price rule. It is not independent oracle verification. Mismatches are `MISMATCH`; unsupported event/template rules are `VENUE_REPORTED_ONLY`; an absent settlement record is `NOT_SETTLED`. Each assessment includes a canonical SHA-256 digest.

PriorSeal's `buildHyperliquidOutcomeIocIntent` can bind that digest with `insightSettlement`. The commitment binds the digest bytes to the intent; it does not authenticate the source, prove the assessment is true, or rerun Insight's verifier.

## Resource and trust boundaries

| Operation                      | Hyperliquid Info calls | Book requests | Meaning                                |
| ------------------------------ | ---------------------: | ------------: | -------------------------------------- |
| HIP-3 DEX directory            |                      1 |             0 | DEX discovery                          |
| HIP-3 market page              |                      2 |             0 | Paged market contexts                  |
| HIP-3 selected market evidence |                      3 |             1 | One market's context and bounded book  |
| HIP-4 outcome catalog          |                      2 |             0 | Outcomes and templates                 |
| HIP-4 selected-market guard    |                      3 |             2 | Metadata and both binary-side books    |
| HIP-4 settlement check         |                      2 |             0 | Venue settlement plus current metadata |

All endpoints are read-only. Info API responses are venue-reported data. HIP-3 deployers define and operate their market oracle; generic HIP-4 event outcomes need an explicit external resolution-source review before Insight can claim independent verification.
