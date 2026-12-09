# Insight Telegram Bot

This Cloudflare Worker provides Insight's Telegram account, credit, prediction-market, and read-only scenario flows.

## Data and billing ownership

- Telegram account linking, credit balance, usage, and assessment charging use Insight's existing `/api/telegram/*` service-authenticated APIs and canonical credit ledger.
- Pending confirmations, per-chat update deduplication, language preference, and expiring quote/source evidence state stay in the bot's existing Cloudflare Durable Object SQLite. Source evidence payloads are capped at 64 KiB each, at 100 records per chat, with a 30-day expiry; quote and selection rows keep their existing shorter TTLs. The bot does not create a second account or credit database.
- Prediction markets use one venue-first entry in Telegram. Users can paste a supported event or market link, or search events with `/market <venue> <terms>`; results distinguish single contracts, venue-declared exclusive groups, related markets, and unknown relationships. `/multi` remains a compatibility alias for exclusive-group search. The bot treats a contract's YES/NO sides as one binary market, and exposes a whole-group assessment only for Polymarket NegRisk, Kalshi events marked `mutually_exclusive`, and HIP-4 Questions. Related child markets are not assumed to be mutually exclusive. Venue context is stored for at most ten minutes in the existing per-chat Durable Object SQLite; search selections, one-use confirmations, and Kalshi cursor state keep their existing five-minute TTL. No second persistent market database is created.
- Scenario reports are returned directly to Telegram after signature verification. The bot does not persist duplicate report copies for action handoff.
- The old action-handoff and scenario-report tables remain only so their existing expiry housekeeping can finish for records already stored there. The Insight bot creates no new rows in those tables, and this migration does not delete or rewrite production records.

## Mini App

The read-only scenario form is served by Insight at `https://www.oracleinsight.xyz/telegram/scenarios` and sends validated form data to the bot with `Telegram.WebApp.sendData`.

## Multi-outcome markets

Choose Polymarket, Kalshi, or Hyperliquid HIP-4 in the prediction-market menu. Send an event or market URL to continue through the individual-contract flow, or enter keywords to search events. `/market polymarket <terms>`, `/market kalshi <terms>`, and `/market hip4 [--testnet] <terms>` are available directly. Search results are bounded and label their venue-provided relationship; only explicitly exclusive groups can be assessed together, while other events open a contract list. The bot confirms account balance and current assessment price, then waits for a one-use confirmation before reading assessment data. It verifies the signed assessment, trusted signer epoch, requested venue/group/network, evidence contract, and freshness before delivering the complete JSON evidence report. The output checks group semantics, candidate coverage, quote availability, and source quality; it does not forecast outcomes, decide settlement, or execute trades.

## Production deployment

The Insight production workflow deploys this Worker after the Insight web Worker and health checks. The deployed Worker name, Durable Object binding, and current Telegram webhook ingress are retained for continuity with existing Cloudflare secrets and DO state. Its source and release ownership now live in the Insight repository.
