# Insight Telegram Bot

This Cloudflare Worker provides Insight's Telegram account, credit, prediction-market, and read-only scenario flows.

## Data and billing ownership

- Telegram account linking, credit balance, usage, and assessment charging use Insight's existing `/api/telegram/*` service-authenticated APIs and canonical credit ledger.
- Pending confirmations, per-chat update deduplication, language preference, and expiring quote/source evidence state stay in the bot's existing Cloudflare Durable Object SQLite. Source evidence payloads are capped at 64 KiB each, at 100 records per chat, with a 30-day expiry; quote and selection rows keep their existing shorter TTLs. The bot does not create a second account or credit database.
- Multi-outcome market discovery and assessment use the existing signed Telegram APIs. `/multi` searches Polymarket NegRisk groups, mutually exclusive Kalshi events, and Hyperliquid HIP-4 questions (mainnet or testnet); selection, one-use confirmation, and Kalshi cursor state reuse the per-chat Durable Object SQLite with a five-minute TTL. The final assessment is fetched only after confirmation, verified against the trusted key registry, and returned as a signed JSON report. Credits use the existing account balance and canonical ledger; the bot does not persist a duplicate market or assessment database.
- Scenario reports are returned directly to Telegram after signature verification. The bot does not persist duplicate report copies for action handoff.
- The old action-handoff and scenario-report tables remain only so their existing expiry housekeeping can finish for records already stored there. The Insight bot creates no new rows in those tables, and this migration does not delete or rewrite production records.

## Mini App

The read-only scenario form is served by Insight at `https://www.oracleinsight.xyz/telegram/scenarios` and sends validated form data to the bot with `Telegram.WebApp.sendData`.

## Multi-outcome markets

Use `/multi polymarket <terms>`, `/multi kalshi <terms>`, or `/multi hip4 [--testnet] <terms>`. The bot presents a bounded list of candidate outcome groups, confirms the account balance and current assessment price, then waits for a one-use confirmation before reading assessment data. It verifies the signed assessment, trusted signer epoch, requested venue/group/network, evidence contract, and freshness before delivering the complete JSON evidence report. The output checks group semantics, candidate coverage, quote availability, and source quality; it does not forecast outcomes, decide settlement, or execute trades.

## Production deployment

The Insight production workflow deploys this Worker after the Insight web Worker and health checks. The deployed Worker name, Durable Object binding, and current Telegram webhook ingress are retained for continuity with existing Cloudflare secrets and DO state. Its source and release ownership now live in the Insight repository.
