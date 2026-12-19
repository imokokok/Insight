/**
 * Market-reference collector — the external truth layer.
 *
 * Fetches authorized market references for the eight-symbol USD universe below
 * every 15 minutes from GitHub Actions (`market-reference-collect.yml`),
 * writing one row per (symbol, exchange, snapshot_ts) into
 * `market_reference_snapshots` (migration 0038).
 *
 * Why this exists (see the data-strategy analysis):
 *  - Oracle-consensus labels cannot see manipulation when ALL providers move
 *    together. A CEX reference is a non-derived, independent source — the
 *    same "non-derived group" concept as the Watch independence gate — and
 *    oracle-vs-market divergence is the closest thing to a manipulation
 *    ground truth available without inside information.
 *  - This layer is evidence, not an oracle-verdict input: it never relaxes
 *    that verdict or enters the existing oracle attestation. It feeds (a) the
 *    training pipeline's `oracle_vs_market_deviation_pct` feature + Track-B
 *    label, (b) a Watch ADVISORY divergence reason, and (c) the separate
 *    decision-input assessment, which binds the hourly reference snapshot in
 *    its own signature.
 *
 * Standards compliance (from the partnership archives):
 *  - APS SOURCE discipline: `COLLECTOR_VERSION` is pinned to the repo commit
 *    that defines this file's behavior; regenerate must be byte-identical.
 *  - Headless price-integrity ladder: present → valid → fresh → positive,
 *    fail-closed. A symbol with zero successful exchanges yields only failed
 *    rows — never a stale or estimated price.
 *  - InterAI evidence model: each row is attributable (exchange, collector
 *    version, client-measured latency) so provenance is separable from
 *    applicability.
 *
 * Source coverage: Kraken provides direct-USD spot prices for the configured
 * symbols. GeckoTerminal and Jupiter Lite provide one batched reference each
 * for registered Solana SPL symbols in that set. Native SOL is priced by
 * Kraken. Cross-exchange consistency is computed by the
 * `market_reference_hourly` view, not asserted here.
 */

import {
  hasCustomerMarketReferenceRights,
  MARKET_REFERENCE_SOURCE_RIGHTS,
  type EvidenceRightsScope,
  type MarketReferenceSourceRights,
  type MarketReferenceDeliveryPolicy,
  type MarketReferenceVenue,
} from '@/lib/dataRights/evidenceRights';
import { createGeckoTerminalFetcher } from '@/lib/marketReference/geckoterminal';
import { createJupiterLiteFetcher } from '@/lib/marketReference/jupiter';
import { isSolanaDexPricedSymbol } from '@/lib/marketReference/solanaDexSources';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('MarketReference');

/** Bump when the fetch/row semantics change; pinned for reproducibility. */
export const COLLECTOR_VERSION = '1.11.0'; // 1.11.0: remove undocumented ADA, keep eight-symbol scope

/** Quote currency for all rows. */
export const MARKET_REFERENCE_QUOTE = 'USD';

/** Shared feed-health universe symbols (asset-level; CEX prices are not chain-scoped). */
export const MARKET_REFERENCE_SYMBOLS = [
  'BTC',
  'ETH',
  'WBTC',
  'USDC',
  'USDT',
  'SOL',
  'XRP',
  'HYPE',
] as const;

/** Core assets retain 15-minute coverage; demand-led additions run hourly. */
export const MARKET_REFERENCE_CORE_SYMBOLS = ['ETH', 'BTC', 'WBTC', 'USDC', 'USDT'] as const;

const KRAKEN_PAIRS: Record<string, string> = {
  // Canonical Kraken pair names — VERIFIED against the live API: Kraken
  // normalizes aliases and keys the Ticker response by the canonical name
  // (ETHUSD -> XETHZUSD, XBTUSD -> XXBTZUSD, USDTUSD -> USDTZUSD; USDCUSD
  // stays as-is). The request param AND the result lookup must both use these.
  ETH: 'XETHZUSD',
  BTC: 'XXBTZUSD',
  WBTC: 'WBTCUSD',
  USDC: 'USDCUSD',
  USDT: 'USDTZUSD',
  SOL: 'SOLUSD',
  XRP: 'XRPUSD',
  HYPE: 'HYPEUSD',
};

export interface ExchangeQuote {
  exchange: string;
  symbol: string;
  price: number | null;
  /** Source-side timestamp when the venue exposes or can independently verify it. */
  sourceObservedAt?: string | null;
  bid?: number | null;
  ask?: number | null;
  volume?: number | null;
  error?: string;
}

/** One persisted row per (symbol, exchange). */
export interface MarketReferenceRow {
  snapshot_ts: string;
  symbol: string;
  quote: string;
  exchange: string;
  ref_price: number | null;
  volume: number | null;
  bid: number | null;
  ask: number | null;
  bid_ask_spread_pct: number | null;
  data_age_seconds: number | null;
  /** Nullable source timestamp; present for venues with verifiable source time. */
  source_observed_at?: string | null;
  /** Rights classification applied before this row may be persisted or consumed. */
  rights_scope?: EvidenceRightsScope;
  /** Reviewed agreement reference for customer-eligible vendor data, never a credential. */
  rights_reference?: string | null;
  /** Whether the source permits raw delivery or only Insight-derived analytics. */
  delivery_policy?: MarketReferenceDeliveryPolicy;
  is_success: boolean;
  error_message: string | null;
  collector_version: string;
}

export interface MarketReferenceSummary {
  snapshot_ts: string;
  symbols: string[];
  rows: number;
  /** Symbols with ≥1 successful exchange quote. */
  covered: string[];
  /** Symbols with zero successful quotes (fail-closed). */
  uncovered: string[];
  /** Max pairwise cross-exchange deviation (%) across covered symbols. */
  maxCrossExchangeSpreadPct: number | null;
  /** Venues admitted for this run after the rights gate. */
  eligibleExchanges: MarketReferenceVenue[];
  collectionPurpose: MarketReferenceCollectionPurpose;
}

export type MarketReferenceCollectionPurpose = 'synthetic-test' | 'customer-facing';

export interface MarketReferenceDeps {
  /** Required to make the data-use boundary explicit at every call site. */
  purpose: MarketReferenceCollectionPurpose;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Optional bounded subset used by the free-tier cadence router. */
  symbols?: readonly string[];
  /** Reviewed source-rights register; defaults to the repository register. */
  sourceRights?: Readonly<Record<MarketReferenceVenue, MarketReferenceSourceRights>>;
}

/** Per-request timeout (ms) — abort a stalled exchange call, never hang a run. */
export const REQUEST_TIMEOUT_MS = 15_000;

type SpotFetcher = (
  symbol: string,
  fetchImpl: typeof fetch,
  now: () => number
) => Promise<ExchangeQuote>;

/** A per-run bound fetcher: one symbol in, one venue quote out. */
export type BoundSpotFetcher = (symbol: string) => Promise<ExchangeQuote>;

interface MarketReferenceAdapter {
  name: MarketReferenceVenue;
  fn?: SpotFetcher;
  supports?: (symbol: string) => boolean;
  bind?: (
    fetchImpl: typeof fetch,
    now: () => number,
    symbols: readonly string[]
  ) => BoundSpotFetcher;
}

/** Parse a string/unknown price from an exchange response; null if unusable. */
function parsePrice(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayValue(value: unknown, index: number): unknown {
  return Array.isArray(value) ? value[index] : undefined;
}

function requirePair(mapping: Record<string, string>, symbol: string, exchange: string): string {
  const pair = mapping[symbol];
  if (!pair) throw new Error(`${exchange} does not list ${symbol}/USD`);
  return pair;
}

function spreadPct(bid: number | null | undefined, ask: number | null | undefined): number | null {
  if (bid == null || ask == null || bid <= 0 || ask <= 0 || ask < bid) return null;
  const midpoint = (bid + ask) / 2;
  return midpoint > 0 ? ((ask - bid) / midpoint) * 100 : null;
}

async function fetchKrakenSpot(symbol: string, fetchImpl: typeof fetch): Promise<ExchangeQuote> {
  const pair = requirePair(KRAKEN_PAIRS, symbol, 'kraken');
  const url = `https://api.kraken.com/0/public/Ticker?pair=${pair}`;
  const r = await fetchImpl(url);
  if (!r.ok) throw new Error(`kraken ${r.status}`);
  // Kraken returns HTTP 200 with a non-empty `error` array on failures
  // (e.g. rate limits) — surface the real reason instead of a generic miss.
  const body = asRecord(await r.json());
  if (!body) throw new Error('kraken unexpected response shape');
  if (Array.isArray(body.error) && body.error.length > 0) {
    throw new Error(`kraken ${String(body.error[0])}`);
  }
  // Kraken normalizes aliases in response keys. Use the sole returned ticker
  // instead of coupling every newly supported asset to its canonical key.
  const result = asRecord(body.result);
  const ticker = Object.values(result ?? {})
    .map(asRecord)
    .find((value) => value !== null);
  if (!ticker) {
    throw new Error(`kraken unexpected response shape (pair ${pair} not in result)`);
  }
  return {
    exchange: 'kraken',
    symbol,
    price: parsePrice(arrayValue(ticker.c, 0)),
    ask: parsePrice(arrayValue(ticker.a, 0)),
    bid: parsePrice(arrayValue(ticker.b, 0)),
    volume: parsePrice(arrayValue(ticker.v, 1) ?? arrayValue(ticker.v, 0)),
  };
}

const ADAPTERS: MarketReferenceAdapter[] = [
  { name: 'kraken', fn: fetchKrakenSpot, supports: (symbol) => Boolean(KRAKEN_PAIRS[symbol]) },
  {
    name: 'geckoterminal',
    bind: createGeckoTerminalFetcher,
    supports: isSolanaDexPricedSymbol,
  },
  {
    name: 'jupiter',
    bind: createJupiterLiteFetcher,
    supports: isSolanaDexPricedSymbol,
  },
];

function adapterAdmitted(
  adapter: MarketReferenceAdapter,
  deps: MarketReferenceDeps,
  rights: Readonly<Record<MarketReferenceVenue, MarketReferenceSourceRights>>,
  now: number
): boolean {
  if (deps.purpose === 'customer-facing') {
    return hasCustomerMarketReferenceRights(rights[adapter.name], now);
  }
  // A synthetic run must inject its own fetch implementation. This keeps the
  // test mode from accidentally contacting a real vendor endpoint.
  return Boolean(deps.fetchImpl);
}

function rightsForCollection(
  purpose: MarketReferenceCollectionPurpose,
  venue: MarketReferenceVenue,
  rights: Readonly<Record<MarketReferenceVenue, MarketReferenceSourceRights>>
): Pick<MarketReferenceRow, 'rights_scope' | 'rights_reference' | 'delivery_policy'> {
  if (purpose === 'synthetic-test') {
    return {
      rights_scope: 'synthetic',
      rights_reference: null,
      delivery_policy: 'not-authorized',
    };
  }
  const sourceRights = rights[venue];
  return {
    rights_scope: purpose === 'customer-facing' ? 'vendor-licensed' : sourceRights.rightsScope,
    rights_reference: purpose === 'customer-facing' ? sourceRights.agreementReference : null,
    delivery_policy: purpose === 'customer-facing' ? sourceRights.deliveryPolicy : 'not-authorized',
  };
}

/**
 * Collect one pass: for every universe symbol, query all configured exchanges,
 * returning one row per (symbol, exchange). Each exchange failure is captured
 * as an explicit failed row (auditable) rather than silently skipped.
 * Client-measured latency is recorded per request as the freshness proxy.
 */
export async function collectMarketReference(
  snapshotTs: Date,
  deps: MarketReferenceDeps
): Promise<{ rows: MarketReferenceRow[]; summary: MarketReferenceSummary }> {
  const rawFetch = deps.fetchImpl ?? fetch;
  // Hard per-request timeout so a stalled exchange API cannot hang a 15-min
  // collection run (the workflow deadline is a backstop, not the first line).
  const fetchImpl = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await rawFetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };
  const now = deps.now ?? Date.now;
  const symbols = deps.symbols ? [...deps.symbols] : [...MARKET_REFERENCE_SYMBOLS];
  const allowedSymbols = new Set<string>(MARKET_REFERENCE_SYMBOLS);
  if (
    new Set(symbols).size !== symbols.length ||
    symbols.some((symbol) => !allowedSymbols.has(symbol))
  ) {
    throw new Error('Market-reference symbols must be unique members of the existing universe');
  }
  const snapshotIso = snapshotTs.toISOString();
  const rows: MarketReferenceRow[] = [];
  const sourceRights = deps.sourceRights ?? MARKET_REFERENCE_SOURCE_RIGHTS;
  const adapters = ADAPTERS.filter((adapter) =>
    adapterAdmitted(adapter, deps, sourceRights, now())
  ).map((adapter) => ({
    ...adapter,
    fetchQuote: adapter.bind
      ? adapter.bind(fetchImpl, now, symbols)
      : (symbol: string) => {
          if (!adapter.fn) throw new Error(`${adapter.name} adapter has no fetcher`);
          return adapter.fn(symbol, fetchImpl, now);
        },
  }));

  for (const symbol of symbols) {
    // Requests for each asset run concurrently. Assets remain sequential so a
    // full pass stays bounded at the free public APIs.
    const symbolRows = await Promise.all(
      adapters
        .filter(({ supports }) => !supports || supports(symbol))
        .map(async ({ name, fetchQuote }): Promise<MarketReferenceRow> => {
          const started = now();
          try {
            const quote = await fetchQuote(symbol);
            const latency = Math.round((now() - started) / 1000);
            const ok = quote.price !== null;
            return {
              snapshot_ts: snapshotIso,
              symbol,
              quote: MARKET_REFERENCE_QUOTE,
              exchange: quote.exchange,
              ref_price: quote.price,
              volume: quote.volume ?? null,
              bid: quote.bid ?? null,
              ask: quote.ask ?? null,
              bid_ask_spread_pct: spreadPct(quote.bid, quote.ask),
              data_age_seconds: latency,
              ...(quote.sourceObservedAt ? { source_observed_at: quote.sourceObservedAt } : {}),
              ...rightsForCollection(deps.purpose, name, sourceRights),
              is_success: ok,
              error_message: ok ? null : 'unusable price from exchange',
              collector_version: COLLECTOR_VERSION,
            };
          } catch (error) {
            const latency = Math.round((now() - started) / 1000);
            const message = error instanceof Error ? error.message : String(error);
            logger.warn('market reference fetch failed', {
              symbol,
              exchange: name,
              error: message,
            });
            return {
              snapshot_ts: snapshotIso,
              symbol,
              quote: MARKET_REFERENCE_QUOTE,
              exchange: name,
              ref_price: null,
              volume: null,
              bid: null,
              ask: null,
              bid_ask_spread_pct: null,
              data_age_seconds: latency,
              ...rightsForCollection(deps.purpose, name, sourceRights),
              is_success: false,
              error_message: message,
              collector_version: COLLECTOR_VERSION,
            };
          }
        })
    );
    rows.push(...symbolRows);
    const successes = symbolRows.filter((row) => row.is_success).length;
    if (successes === 0) {
      logger.warn('market reference uncovered symbol (fail-closed, no estimate written)', {
        symbol,
      });
    }
  }

  const covered = symbols.filter((s) => rows.some((r) => r.symbol === s && r.is_success));
  const uncovered = symbols.filter((s) => !covered.includes(s));

  // Cross-exchange consistency: max pairwise deviation over successful quotes.
  let maxCrossExchangeSpreadPct: number | null = null;
  for (const symbol of covered) {
    const prices = rows
      .filter((r) => r.symbol === symbol && r.is_success && r.ref_price !== null)
      .map((r) => r.ref_price as number);
    if (prices.length < 2) continue;
    const max = Math.max(...prices);
    const min = Math.min(...prices);
    if (max > 0) {
      const spread = ((max - min) / max) * 100;
      if (maxCrossExchangeSpreadPct === null || spread > maxCrossExchangeSpreadPct) {
        maxCrossExchangeSpreadPct = spread;
      }
    }
  }

  const summary: MarketReferenceSummary = {
    snapshot_ts: snapshotIso,
    symbols,
    rows: rows.length,
    covered,
    uncovered,
    maxCrossExchangeSpreadPct,
    eligibleExchanges: adapters.map((adapter) => adapter.name),
    collectionPurpose: deps.purpose,
  };
  logger.info('market reference collection complete', { ...summary });
  return { rows, summary };
}
