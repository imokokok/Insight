# Insight Telegram Bot

This Cloudflare Worker provides Insight's Telegram account, credit, prediction-market, and read-only scenario flows.

## Data and billing ownership

- Telegram account linking, credit balance, usage, and assessment charging use Insight's existing `/api/telegram/*` service-authenticated APIs and canonical credit ledger.
- Pending confirmations, per-chat update deduplication, language preference, and expiring quote/source evidence state stay in the bot's existing Cloudflare Durable Object SQLite. Source evidence payloads are capped at 64 KiB each, at 100 records per chat, with a 30-day expiry; quote and selection rows keep their existing shorter TTLs. The bot does not create a second account or credit database.
- Scenario reports are returned directly to Telegram after signature verification. The bot does not persist duplicate report copies for action handoff.
- The old action-handoff and scenario-report tables remain only so their existing expiry housekeeping can finish for records already stored there. The Insight bot creates no new rows in those tables, and this migration does not delete or rewrite production records.

## Mini App

The read-only scenario form is served by Insight at `https://www.oracleinsight.xyz/telegram/scenarios` and sends validated form data to the bot with `Telegram.WebApp.sendData`.

## Production deployment

The Insight production workflow deploys this Worker after the Insight web Worker and health checks. The deployed Worker name, Durable Object binding, and current Telegram webhook ingress are retained for continuity with existing Cloudflare secrets and DO state. Its source and release ownership now live in the Insight repository.
