# Insight Telegram Bot

This Cloudflare Worker provides Insight's Telegram account, credit, prediction-market, and read-only scenario flows.

## Data and billing ownership

- Telegram account linking, credit balance, usage, and assessment charging use Insight's existing `/api/telegram/*` service-authenticated APIs and canonical credit ledger.
- Pending confirmations, per-chat update deduplication, language preference, and expiring quote/source evidence state stay in the bot's existing Cloudflare Durable Object SQLite. Source evidence payloads are capped at 64 KiB each, at 100 records per chat, with a 30-day expiry; quote and selection rows keep their existing shorter TTLs. The bot does not create a second account or credit database.
- Prediction markets use one venue-first entry in Telegram. Polymarket and Kalshi support direct market or event links; all three venues can be searched with `/market <venue> <terms>`. Results distinguish single contracts, venue-declared exclusive groups, related markets, and unknown relationships. `/multi` remains a compatibility alias for exclusive-group search. Polymarket NegRisk groups, Kalshi events marked `mutually_exclusive`, and HIP-4 Questions can be assessed as whole groups; related child markets are never assumed to be mutually exclusive. Venue context is stored for at most ten minutes in the existing per-chat Durable Object SQLite; search selections, one-use confirmations, and Kalshi cursor state keep their existing short TTLs. No second persistent market database is created.
- Scenario reports are returned directly to Telegram after signature verification. The bot does not persist duplicate report copies for action handoff.
- The old action-handoff and scenario-report tables remain only so their existing expiry housekeeping can finish for records already stored there. The Insight bot creates no new rows in those tables, and this migration does not delete or rewrite production records.

## Mini App

The read-only scenario form is served by Insight at `https://www.oracleinsight.xyz/telegram/scenarios` and sends validated form data to the bot with `Telegram.WebApp.sendData`.

## Perpetual assessments

The `/perp` shortcut covers the reviewed Hyperliquid main-dex BTC/ETH markets. The Mini App also supports Synthetix on Base, Aster on BNB Chain, and a bounded Hyperliquid HIP-3 profile for XYZ AAPL, AMZN, TSLA, GOOGL, NVDA, and COIN. HIP-3 requires USDC collateral, checks BNB Chain oracle coverage, caps reviewed leverage at 3x and notional at $250,000, and discloses live mark/oracle deviation, funding, spread, and visible order-book depth. Funding, open interest, and turnover are context only. The current Info response does not expose a complete verified HIP-3 margin tier schedule, so eligible HIP-3 assessments include at least CAUTION. A deployer halt flag is not independently available; delisted markets and stale or empty books fail closed, but the user must verify operating status. Other HIP-3 markets remain visible in the discovery API but are not eligible for Telegram risk assessment. An optional account read is bound to the selected DEX and starts only after the user confirms; the address is not retained in the quote. The bot does not create or submit orders.

## Multi-outcome markets

Choose Polymarket, Kalshi, or Hyperliquid HIP-4 from the same prediction-market menu. Polymarket and Kalshi accept supported market or event links; HIP-4 is entered by searching with `/market hip4 [--testnet] <terms>` or by selecting an outcome with `/hip4 <outcomeId> [--testnet]`. HIP-4 search returns venue-declared Question groups and standalone outcomes. A Question can be assessed as an exclusive group or expanded into a paged list of individual outcome contracts. For an individual outcome, the bot reads the actual two side names from HIP-4 metadata, then shows the selected side's live L2 bid/ask/mid, observation time, account balance, and assessment price before a short-lived, one-use confirmation. After confirmation, Insight refreshes the books and validates the signed assessment, trusted signer, outcome, side, network, evidence contract, and freshness before delivery. Unknown settlement templates remain visibly cautioned and cannot produce a signable execution preflight. The bot never assumes HIP-4 sides are named YES/NO, forecasts outcomes, decides settlement, connects a wallet, or places trades.

## Production deployment

The Insight production workflow deploys this Worker after the Insight web Worker and health checks. The deployed Worker name, Durable Object binding, and current Telegram webhook ingress are retained for continuity with existing Cloudflare secrets and DO state. Its source and release ownership now live in the Insight repository.
