# Kalshi data sources in Insight Telegram

Insight's Kalshi assessment checks venue market structure, candidate coverage,
quoted prices, quote freshness, and the availability of venue resolution rules.
It does not forecast event outcomes, verify Kalshi settlement independently,
or authorize or submit trades.

## Sources and behavior

- Single-market assessments read Kalshi market and supplemental metadata from
  the official REST API. When credentials are available, one authenticated
  WebSocket connection supplies a ticker-bound orderbook snapshot and Kalshi's
  source timestamp. The guard accepts source times within its five-second
  freshness window.
- Multi-outcome Kalshi assessments read the event, its declared candidate
  markets, and resolution metadata from the official REST API. When credentials
  are available, one authenticated WebSocket subscription requests snapshots
  for all candidates, up to the assessment's existing 101-market bound. The
  assessment accepts a group as fresh only when every candidate has a valid
  WebSocket source timestamp within the existing 30-second window.
- The Telegram evidence contract reports Kalshi REST metadata and WebSocket
  quote evidence separately. Group freshness uses the oldest candidate source
  time, so one missing timestamp leaves the group check at `CAUTION`.
- If credentials are absent, a subscription fails, a frame is invalid, a
  snapshot is missing, or a resource/time bound is exceeded, the REST assessment
  remains available and quote freshness stays `CAUTION`. REST retrieval time is
  never presented as quote-source time.

## Runtime bounds

Each Telegram event assessment adds at most one authenticated WebSocket
connection and one market-data subscription for up to 101 tickers. Connection
and snapshot waits are each capped at five seconds (three seconds by default),
each frame is capped at 64 KiB, aggregate stream data at 2,000,000 bytes, and
each orderbook side at 100 levels. The connection closes after the requested
snapshots arrive; there is no background collector, database write, polling
loop, retry, or persistent connection. Exceeding a bound falls back to REST
with the freshness caution intact.

## Production credentials

The Cloudflare Worker secret allowlist and GitHub deployment workflow support
these GitHub `Production` environment secrets:

- `KALSHI_API_KEY_ID`
- `KALSHI_PRIVATE_KEY_PEM`

Both must be configured for source-timestamped WebSocket quotes. The key is
used only to authenticate read-only market-data access. Create it with the
`read` scope only and do not grant `write` scopes. Kalshi's API documentation
says omitting scopes defaults to both `read` and `write`. The code does not
place orders or read a user's Kalshi account. Missing secrets do not prevent
deploys; they leave Telegram on the REST fallback and `CAUTION` behavior. See
[Kalshi API key documentation](https://docs.kalshi.com/getting_started/api_keys)
for key generation and scope details.

## Evidence boundary

Kalshi's WebSocket provides Kalshi-origin market data, not an independent
source. Rules and resolution metadata remain venue-declared. A successful quote
freshness check therefore says only that the candidate books had recent,
ticker-bound Kalshi timestamps when read; it does not establish the real-world
outcome, the correctness of settlement, or a trading recommendation.
