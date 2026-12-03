# Hyperliquid HIP-3 and HIP-4

## HIP-3 builder-deployed perpetuals

`GET /api/v1/markets/dex/hyperliquid?dex=<dex>&coin=<coin>` resolves the builder DEX through `perpDexs`, reads that DEX's `metaAndAssetCtxs`, and returns its live top of book. The response includes the deployer and oracle updater when supplied, the qualified coin, HyperCore asset id plus the DEX and market indexes used to derive it, market leverage limit, mark/oracle values, funding, open interest, and book timestamp.

Every HIP-3 response is `REVIEW_REQUIRED`. A deployer defines and operates the market's oracle and contract specification, so the exchange-reported mark/oracle pair is not enough to produce a cross-oracle `ALLOW`. Add a DEX-and-market-specific reviewed profile before connecting a HIP-3 instrument to the existing Hyperliquid Perp Guard or exact-order attestation flow. The route never signs or submits an order.

The existing `/api/v1/markets/dex/hyperliquid?market=BTC|ETH|HYPE` and `/api/v1/safety/hyperliquid-perp-guard` remain scoped to reviewed first-DEX instruments.

## HIP-4 outcome markets

`GET /api/v1/safety/hyperliquid-outcome-guard?protocolId=hyperliquid-hip4-outcomes-testnet&outcomeId=<id>&action=buy_yes|buy_no|sell_yes|sell_no` reads `outcomeMeta` and both encoded side order books. Yes and No quotes come from their own books; the integration does not infer one side's executable price by subtracting the other side's quote from one. It currently supports only the machine-readable `priceBinary` template. It reports the selected side's venue quote and the underlying perp, target and UTC expiry; it does not claim that the quote is a true probability or resolve free-form event rules.

`POST` to the same route accepts `{ "guard": { "protocolId": "hyperliquid-hip4-outcomes-testnet", "outcomeId": 123, "action": "buy_yes" }, "order": { "limitPrice": "0.40", "size": "2", "clientOrderId": "0x<32 hex digits>", "maxNotionalUsd": 1, "maxPriceImpactBps": 100, "expiresAfterSeconds": 30 } }`. It returns an exact unsigned IOC exchange envelope only when the selected side's ask (buy) or bid (sell) is marketable within the caller's bounds. The check does not guarantee a fill or inspect full executable depth.

The official Info API currently documents `outcomeMeta` as testnet-only. HIP-4 preflight and PriorSeal execution therefore use `hyperliquid:testnet`; the integration does not advertise mainnet outcome trading as available. The user wallet signs and submits the returned action. Insight does not hold a wallet key or submit the order.

## Data provenance and references

Both paths read Hyperliquid's public Info API. Market and book fields are exchange-reported snapshots; Insight does not independently authenticate the responses or final settlement. See the official [HIP-3 specification](https://hyperliquid.gitbook.io/hyperliquid-docs/hyperliquid-improvement-proposals-hips/hip-3-builder-deployed-perpetuals), [HIP-4 overview](https://hyperliquid.gitbook.io/hyperliquid-docs/hyperliquid-improvement-proposals-hips/hip-4-outcome-markets), [perpetual Info endpoints](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals), and [asset id rules](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids).
