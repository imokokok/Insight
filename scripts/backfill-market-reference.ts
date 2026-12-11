/* eslint-disable no-console */
/**
 * Historical market-reference backfill (workflow_dispatch only).
 *
 * Pulls hourly Kraken OHLC candles for the current market-reference symbols
 * when Kraken remains eligible in the reviewed source-rights register, then
 * upserts successful rows into `market_reference_snapshots`. GeckoTerminal
 * and Jupiter remain live collector sources; this backfill only uses Kraken's
 * candle API.
 *
 * Hardening:
 *  - every request has a 15s AbortController timeout;
 *  - Kraken paging is capped at 12 pages with a cursor-advance guard;
 *  - rows are flushed per symbol (idempotent upsert) so partial progress
 *    survives a later failure;
 *  - a hard deadline fails fast with a visible error.
 *
 * Run locally:
 *   npx tsx --env-file=.env.local scripts/backfill-market-reference.ts
 *   npx tsx --env-file=.env.local scripts/backfill-market-reference.ts --days=30
 */
import {
  customerEligibleMarketReferenceVenues,
  MARKET_REFERENCE_VENUES,
  MARKET_REFERENCE_SOURCE_RIGHTS,
  type MarketReferenceVenue,
} from '@/lib/dataRights/evidenceRights';
import {
  MARKET_REFERENCE_QUOTE,
  MARKET_REFERENCE_SYMBOLS,
  type MarketReferenceRow,
} from '@/lib/marketReference/collector';
import { createServiceRoleClient } from '@/lib/supabase/server';

const COLLECTOR_VERSION = 'backfill-1.7.0';

const KRAKEN_PAIRS: Record<string, string> = {
  // Pair names mirror the active Kraken mappings in the live collector.
  ETH: 'XETHZUSD',
  BTC: 'XXBTZUSD',
  WBTC: 'WBTCUSD',
  USDC: 'USDCUSD',
  USDT: 'USDTZUSD',
  SOL: 'SOLUSD',
  ADA: 'ADAUSD',
  XRP: 'XRPUSD',
  HYPE: 'HYPEUSD',
};

/** Per-request timeout (ms) — abort a stalled call, never hang the run. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Hard deadline (ms): force-exit so the workflow fails fast, not at 20 min. */
const HARD_DEADLINE_MS = 11 * 60 * 1000;

function requireMarketReferenceAgreement(venue: MarketReferenceVenue): string {
  if (!MARKET_REFERENCE_VENUES.includes(venue)) {
    throw new Error(`Backfill venue is not active: ${venue}`);
  }
  const agreementReference = MARKET_REFERENCE_SOURCE_RIGHTS[venue].agreementReference;
  if (!agreementReference) throw new Error(`Backfill venue has no reviewed agreement: ${venue}`);
  return agreementReference;
}

interface Candle {
  time: Date;
  close: number;
  volume: number;
}

/** Fetch with a hard timeout so a stalled exchange API cannot hang the run. */
async function fetchWithTimeout(url: string, ms = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchKrakenOhlc(symbol: string, sinceEpoch: number): Promise<Candle[]> {
  const pair = KRAKEN_PAIRS[symbol];
  if (!pair) throw new Error(`kraken does not list ${symbol}/USD`);
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60&since=${sinceEpoch}`;
  const r = await fetchWithTimeout(url);
  if (!r.ok) throw new Error(`kraken ohlc ${r.status}`);
  const body = (await r.json()) as {
    error?: unknown[];
    result?: { last?: number | string; [key: string]: unknown };
  };
  if (Array.isArray(body.error) && body.error.length > 0) {
    throw new Error(`kraken ${String(body.error[0])}`);
  }
  const resultKey = Object.keys(body.result ?? {}).find((key) => key !== 'last');
  const list = (resultKey ? body.result?.[resultKey] : undefined) as
    | Array<[number, string, string, string, string, string, string, number]>
    | undefined;
  if (!list) throw new Error(`kraken unexpected response shape (pair ${pair} not in result)`);
  return (list ?? [])
    .filter(
      (c) => Array.isArray(c) && c.length >= 7 && Number.isFinite(Number(c[4])) && Number(c[4]) > 0
    )
    .map((c) => ({
      time: new Date(Number(c[0]) * 1000),
      close: Number(c[4]),
      volume: Number(c[6]),
    }));
}

async function backfillSymbol(
  symbol: string,
  days: number,
  rows: MarketReferenceRow[],
  customerVenues: ReadonlySet<MarketReferenceVenue>
): Promise<void> {
  if (!customerVenues.has('kraken')) {
    console.log(`[backfill] ${symbol}: kraken is not eligible; skipping`);
    return;
  }

  const now = new Date();
  const startAll = new Date(now.getTime() - days * 86400_000);
  let since = Math.floor(startAll.getTime() / 1000);
  for (let page = 0; page < 12; page++) {
    let candles: Candle[] = [];
    try {
      candles = await fetchKrakenOhlc(symbol, since);
    } catch (error) {
      console.warn(
        `[backfill] kraken ${symbol} since=${since} failed:`,
        error instanceof Error ? error.message : error
      );
      break;
    }
    console.log(`[backfill] kraken ${symbol} page ${page}: ${candles.length} candles`);
    if (candles.length === 0) break;
    for (const candle of candles) {
      rows.push({
        snapshot_ts: candle.time.toISOString(),
        symbol,
        quote: MARKET_REFERENCE_QUOTE,
        exchange: 'kraken',
        ref_price: candle.close,
        volume: candle.volume,
        bid: null,
        ask: null,
        bid_ask_spread_pct: null,
        data_age_seconds: null,
        rights_scope: 'vendor-licensed',
        rights_reference: requireMarketReferenceAgreement('kraken'),
        is_success: true,
        error_message: null,
        collector_version: COLLECTOR_VERSION,
      });
    }

    const newest = candles[candles.length - 1].time.getTime() / 1000;
    if (newest >= now.getTime() / 1000 - 3600) break;
    if (newest <= since) {
      console.warn(`[backfill] kraken ${symbol} cursor not advancing (since=${since}); aborting`);
      break;
    }
    since = Math.max(Number.isFinite(newest) ? newest : since + 1, since + 1);
  }

  console.log(
    `[backfill] ${symbol}: ${rows.filter((row) => row.symbol === symbol).length} rows so far`
  );
}

/** Upsert a batch; idempotent (ignoreDuplicates) so partial progress persists. */
async function flushRows(rows: MarketReferenceRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const supabase = createServiceRoleClient();
  const CHUNK = 2000;
  let inserted = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const { error } = await supabase.from('market_reference_snapshots').upsert(chunk, {
      onConflict: 'snapshot_ts,symbol,quote,exchange',
      ignoreDuplicates: true,
    });
    if (error) throw new Error(error.message);
    inserted += chunk.length;
  }
  return inserted;
}

async function main(): Promise<void> {
  const requestedDays =
    process.argv.find((a) => a.startsWith('--days='))?.split('=')[1] ??
    process.env.BACKFILL_DAYS ??
    '90';
  const days = Number(requestedDays);
  if (!Number.isSafeInteger(days) || days < 1 || days > 150) {
    throw new RangeError('Backfill days must be an integer from 1 to 150');
  }
  const customerVenues = new Set(customerEligibleMarketReferenceVenues());
  console.log(`[backfill] backfilling ${days} days of market reference…`);
  if (customerVenues.size === 0) {
    console.log(
      '[backfill] skipped: no reviewed vendor market-data agreement is registered; no CEX request or database write was made'
    );
    return;
  }
  let rows: MarketReferenceRow[] = [];
  let inserted = 0;
  for (const symbol of MARKET_REFERENCE_SYMBOLS) {
    await backfillSymbol(symbol, days, rows, customerVenues);
    inserted += await flushRows(rows);
    console.log(`[backfill] flushed ${rows.length} rows for ${symbol} (cumulative ${inserted})`);
    rows = [];
  }

  console.log(`[backfill] done: ${inserted} rows upserted (idempotent, retries safe)`);
  if (inserted === 0) {
    console.error('[backfill] nothing fetched — aborting without writing');
    process.exit(1);
  }
}

// Hard deadline: fail fast and loudly instead of riding the 20-min job timeout.
const deadlineTimer = setTimeout(() => {
  console.error(`[backfill] hard deadline (${HARD_DEADLINE_MS}ms) exceeded — forcing exit`);
  process.exit(1);
}, HARD_DEADLINE_MS);
deadlineTimer.unref?.();

main()
  .then(() => {
    clearTimeout(deadlineTimer);
    const graceTimer = setTimeout(() => process.exit(0), 2000);
    graceTimer.unref?.();
  })
  .catch((error) => {
    clearTimeout(deadlineTimer);
    console.error('[backfill] failed:', error);
    process.exit(1);
  });
