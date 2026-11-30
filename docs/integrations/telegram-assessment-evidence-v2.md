# Telegram assessment evidence contract v2

## Purpose

The four Telegram assessment paths return a versioned evidence contract inside the signed assessment. Insight creates the contract; PriorSeal validates the schema, request binding, source references, and signature before displaying or retaining the report.

The contract distinguishes request inputs from collected observations. It does not turn user-entered values into observed account data.

## Contract fields

- `schema` and `version` identify `insight.telegram-assessment-evidence.v2`.
- `request` contains the normalized scenario and inputs; `requestHash` is Keccak-256 of canonical JSON for that exact object.
- `inputSources` labels each relevant input as `user_declared`, `user_selected`, or `reviewed_configuration`.
- `observations` records the provider, observation kind, collection time, source observation time when exposed, freshness when exposed, chain/block context when available, and linked oracle attestation identifiers.
- `accountState` distinguishes `not_read`, `public_read`, and `unavailable` for supported one-time public-address reads.
- `transactionAuthority` is always `none`.

`retrievedAt` is when Insight collected the response. `observedAt` is populated only when the upstream source exposes an observation timestamp. A missing source timestamp or freshness value stays `null`; it is never inferred from the assessment time.

## Current source coverage

| Scene      | User supplied or selected                                                                                                  | Live observations committed into the signed report                                                                        | Provenance limits                                                                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Polymarket | Market, outcome, or direction                                                                                              | Gamma market metadata; CLOB order-book snapshot where its timestamp/hash is supplied                                      | Gamma metadata has no upstream observation timestamp in the Telegram response; CLOB time is carried when present. No position reads or independent settlement recomputation.                               |
| Kalshi     | Market ticker and YES/NO side                                                                                              | Kalshi market, quotes, fees, and declared settlement-source metadata                                                      | Kalshi response currently supplies no independent settlement proof or source observation time.                                                                                                             |
| Lending    | Protocol, assets, action, post-action USD values, and any protocol-specific market references; optional public EVM address | Protocol risk parameters, Oracle Safety attestation references, chain-head window, and supported existing importer output | Contract reads are not pinned to one block. Only protocols with an existing importer can return account positions; failed/unsupported reads are marked unavailable. What-if values remain caller-declared. |
| Perpetuals | Venue/market, side, notional, and margin; optional Hyperliquid public address                                              | Venue market data and Oracle Safety attestation references; for Hyperliquid, public clearinghouse positions               | Account reads are currently limited to Hyperliquid. Other venues use caller-declared size and margin; venue data has provider-specific freshness semantics.                                                |
| DEX        | Reviewed route, direction, and input amount                                                                                | Quote, pool price-integrity data, source freshness, and chain block number/hash                                           | This evidence is a read-only quote snapshot; it is not a signed order, user-bound transaction, or settlement result.                                                                                       |

## Verification and failure behavior

The complete evidence contract is included in the assessment hash. The EIP-712 Telegram scenario attestation uses schema version `2`; PriorSeal still accepts schema version `1` only for compatibility with already-issued reports, and requires the v2 contract for every v2 report. A request-hash mismatch, malformed source row, invalid signature, untrusted signer, or missing contract is rejected before Telegram delivery.

An unavailable source is represented as `status: unavailable` only when the scenario can still produce a useful fail-closed result. A missing required source prevents the assessment from being issued. `ALLOW` remains a risk assessment and never grants transaction authority.

## Remaining account-state scope

Public account addresses are optional and read only for the current request; the assessment route does not persist the address or returned snapshot. Lending uses existing on-chain importers where configured, while Hyperliquid uses its public account endpoint. Unsupported or failed reads are reported as unavailable, and user-declared what-if amounts remain visibly separate. Account reads for other perpetual venues, DEX token balances, and Polymarket/Kalshi positions remain outside the current coverage.
