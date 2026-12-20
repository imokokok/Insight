/**
 * Polymarket Gamma market discovery + price-contract parsing.
 *
 * The Gamma API is public and unauthenticated. A price contract is identified
 * by its own metadata, never by keyword trust in the title alone:
 *   - slug: the "updown" series encodes asset prefix, window length and the
 *     window-start epoch, e.g. `btc-updown-5m-1766162100` → BTC, 5 minutes,
 *     starting at unix 1766162100. This is the primary, machine-parseable
 *     source and is cross-checked against the endDate.
 *   - description / resolutionSource: name the declared settlement venue.
 *
 * The parser fails closed: a market whose window cannot be derived from the
 * slug is still watched (venue `unknown`, zero window) but never generates
 * evidence, because evidence without a machine-verified window is guesswork.
 */

import { createLogger } from '@/lib/utils/logger';

import { matchesGammaSettlementBinding, SETTLEMENT_MARKET_BINDINGS } from './marketBindings';

import type { SettlementMarketWatchRow, SettlementVenue, SettlementOutcome } from './types';

const logger = createLogger('SettlementPolymarket');

export const DEFAULT_GAMMA_BASE_URL = 'https://gamma-api.polymarket.com';

/** Raw Gamma market fields the collector consumes. Tolerant on purpose — the
 *  API adds fields freely and omits nullable ones. */
export interface GammaMarket {
  id: string;
  question: string;
  slug: string;
  description?: string | null;
  resolutionSource?: string | null;
  endDate?: string | null;
  closed?: boolean | null;
  active?: boolean | null;
  outcomes?: string | null; // JSON-encoded string array
  outcomePrices?: string | null; // JSON-encoded string array
  /** Gamma's ordered CLOB asset IDs; v1 markets expose token IDs and v2 markets position IDs. */
  clobTokenIds?: string | null; // JSON-encoded string array
}

export interface ParsedPriceContract {
  asset: string;
  windowSeconds: number;
  windowStartMs: number;
}

/** Asset prefixes observed in the `*-updown-*` slug series. Extend as new
 *  series appear; an unknown prefix still records the market with a null
 *  asset so the gap stays visible instead of silently misclassifying. */
const SLUG_ASSET_PREFIXES: Record<string, string> = {
  btc: 'BTC',
  eth: 'ETH',
  sol: 'SOL',
  xrp: 'XRP',
  doge: 'DOGE',
  ada: 'ADA',
  link: 'LINK',
  bnb: 'BNB',
  bch: 'BCH',
  ltc: 'LTC',
  avax: 'AVAX',
  hb: 'HYPE',
};

// Collection scope is narrower than the general slug parser. This is an
// asset filter only; individual market IDs and resolution rules still need
// their own reviewed binding.
const SETTLEMENT_FEED_PREFIXES = new Set([
  'btc',
  'eth',
  'sol',
  'xrp',
  'doge',
  'link',
  'bnb',
  'ltc',
  'hb',
]);

/** e.g. `btc-updown-5m-1766162100` */
const UPDOWN_SLUG_PATTERN = /^([a-z0-9]+)-updown-(\d+)m-(\d{10,})$/;

export function parseUpdownSlug(slug: string): ParsedPriceContract | null {
  const match = UPDOWN_SLUG_PATTERN.exec(slug.trim().toLowerCase());
  if (!match) return null;
  const [, prefix, minutes, start] = match;
  const windowSeconds = Number(minutes) * 60;
  const windowStartSec = Number(start);
  if (
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < 60 ||
    !Number.isSafeInteger(windowStartSec)
  ) {
    return null;
  }
  return {
    asset: SLUG_ASSET_PREFIXES[prefix] ?? prefix.toUpperCase(),
    windowSeconds,
    windowStartMs: windowStartSec * 1000,
  };
}

/** Check a stored market against the same scope used for new watch rows. */
export function isDocumentedSettlementMarket(slug: string, asset: string): boolean {
  const parsed = parseUpdownSlug(slug);
  const prefix = slug.trim().toLowerCase().split('-', 1)[0];
  if (!parsed || !prefix || !SETTLEMENT_FEED_PREFIXES.has(prefix)) return false;
  const expectedAsset = SLUG_ASSET_PREFIXES[prefix] ?? prefix.toUpperCase();
  return asset.trim().toUpperCase() === expectedAsset;
}

/** Classify the DECLARED settlement venue from the market's own metadata. */
export function classifySettlementVenue(
  description: string | null | undefined,
  resolutionSource: string | null | undefined
): SettlementVenue {
  const haystack = `${resolutionSource ?? ''} ${description ?? ''}`.toLowerCase();
  if (/data\.chain\.link\/streams/.test(haystack)) return 'chainlink-stream';
  if (/binance/.test(haystack)) return 'binance';
  return 'unknown';
}

/** Extract the declared outcome from resolved outcomePrices, e.g.
 *  outcomes `["Up","Down"]` + outcomePrices `["1","0"]` → `Up`. Returns null
 *  while the market is unresolved or the arrays are malformed. */
export function parseDeclaredOutcome(
  outcomes: string | null | undefined,
  outcomePrices: string | null | undefined
): SettlementOutcome | null {
  if (!outcomes || !outcomePrices) return null;
  let outcomeList: unknown;
  let priceList: unknown;
  try {
    outcomeList = JSON.parse(outcomes);
    priceList = JSON.parse(outcomePrices);
  } catch {
    return null;
  }
  if (!Array.isArray(outcomeList) || !Array.isArray(priceList)) return null;
  if (outcomeList.length !== 2 || priceList.length !== 2) return null;
  const upIndex = outcomeList.findIndex((o) => typeof o === 'string' && o.toLowerCase() === 'up');
  if (upIndex === -1) return null;
  const downIndex = outcomeList.findIndex(
    (o) => typeof o === 'string' && o.toLowerCase() === 'down'
  );
  if (downIndex === -1 || downIndex === upIndex) return null;
  const upPrice = Number(priceList[upIndex]);
  const downPrice = Number(priceList[downIndex]);
  if (!Number.isFinite(upPrice) || !Number.isFinite(downPrice)) return null;
  // A resolved binary market settles at 1/0. Require a clear margin so a
  // mid-trade snapshot (0.52/0.48) is never read as a declared outcome.
  if (upPrice >= 0.99 && downPrice <= 0.01) return 'Up';
  if (downPrice >= 0.99 && upPrice <= 0.01) return 'Down';
  return null;
}

export interface BuildWatchRowInput {
  market: GammaMarket;
  nowMs: number;
}

/** Build a watch row from a raw Gamma market. Returns null when the market is
 *  not a price contract we can identify at all. */
export function buildWatchRow({
  market,
  nowMs,
}: BuildWatchRowInput): SettlementMarketWatchRow | null {
  const parsed = parseUpdownSlug(market.slug);
  const venue = classifySettlementVenue(market.description, market.resolutionSource);
  if (!parsed) {
    // Not a machine-parseable price contract. Record nothing — the collector's
    // fetch filter already narrows to the updown series, so this is expected.
    return null;
  }
  if (!isDocumentedSettlementMarket(market.slug, parsed.asset)) return null;
  if (!matchesGammaSettlementBinding(market, parsed.asset)) return null;
  // When Gamma supplies an end date, it must agree with the slug window.
  // An absent date leaves the machine-readable slug as the window source.
  const windowEndMs = parsed.windowStartMs + parsed.windowSeconds * 1000;
  if (market.endDate !== null && market.endDate !== undefined) {
    const endDateMs = typeof market.endDate === 'string' ? Date.parse(market.endDate) : NaN;
    if (!Number.isFinite(endDateMs) || Math.abs(endDateMs - windowEndMs) >= 120_000) {
      logger.warn('Gamma endDate disagrees with slug window; skipping market', {
        slug: market.slug,
        endDateMs,
        expectedEndMs: windowEndMs,
      });
      return null;
    }
  }
  return {
    marketSlug: market.slug,
    gammaId: String(market.id),
    question: market.question,
    asset: parsed.asset ?? 'UNKNOWN',
    windowSeconds: parsed.windowSeconds,
    windowStartMs: parsed.windowStartMs,
    windowEndMs,
    settlementVenue: venue,
    resolutionSourceUrl: market.resolutionSource?.trim() || null,
    closed: market.closed === true,
    declaredOutcome: parseDeclaredOutcome(market.outcomes, market.outcomePrices),
    outcomePricesJson: market.outcomePrices ?? null,
    ruleText: market.description ?? null,
    outcomesJson: JSON.stringify(
      (JSON.parse(market.outcomes!) as string[]).map((name, index) => ({
        name,
        id: (JSON.parse(market.clobTokenIds!) as string[])[index],
      }))
    ),
    firstSeenMs: nowMs,
    updatedAtMs: nowMs,
  };
}

function isGammaMarket(value: unknown): value is GammaMarket {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const market = value as Record<string, unknown>;
  if (
    typeof market.id !== 'string' ||
    typeof market.slug !== 'string' ||
    typeof market.question !== 'string'
  ) {
    return false;
  }
  const strings = [
    'description',
    'resolutionSource',
    'endDate',
    'outcomes',
    'outcomePrices',
    'clobTokenIds',
  ];
  const booleans = ['closed', 'active'];
  return (
    strings.every((key) => market[key] == null || typeof market[key] === 'string') &&
    booleans.every((key) => market[key] == null || typeof market[key] === 'boolean')
  );
}

async function fetchGammaPage(
  baseUrl: string,
  params: URLSearchParams,
  timeoutMs: number
): Promise<{ markets: GammaMarket[]; count: number }> {
  const response = await fetch(`${baseUrl}/markets?${params.toString()}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Gamma API ${response.status} for ${params.get('closed') ?? 'open'} markets`);
  }
  const body: unknown = await response.json();
  if (!Array.isArray(body)) {
    throw new Error('Gamma API returned an invalid market page');
  }
  const markets = body.filter(isGammaMarket);
  if (markets.length !== body.length) {
    logger.warn('Skipped incomplete Gamma market rows', { skipped: body.length - markets.length });
  }
  return { markets, count: body.length };
}

export interface GammaFetchSummary {
  openSeen: number;
  closedSeen: number;
}

/** Refresh recent price contracts within the existing settlement lookback. */
export async function fetchPriceContractMarkets(options?: {
  baseUrl?: string;
  openPages?: number;
  closedPages?: number;
  pageSize?: number;
  timeoutMs?: number;
}): Promise<{ markets: GammaMarket[]; summary: GammaFetchSummary }> {
  if (SETTLEMENT_MARKET_BINDINGS.length === 0) {
    return { markets: [], summary: { openSeen: 0, closedSeen: 0 } };
  }
  const baseUrl = options?.baseUrl?.trim() || DEFAULT_GAMMA_BASE_URL;
  const pageSize = options?.pageSize ?? 100;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const openPages = options?.openPages ?? 2;
  const closedPages = options?.closedPages ?? 2;
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100 ||
    !Number.isInteger(openPages) ||
    openPages < 0 ||
    openPages > 2 ||
    !Number.isInteger(closedPages) ||
    closedPages < 0 ||
    closedPages > 2
  ) {
    throw new Error('Invalid Gamma pagination limits');
  }

  const nowMs = Date.now();
  const hourMs = 60 * 60 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const markets = new Map<string, GammaMarket>();
  let openSeen = 0;
  let closedSeen = 0;

  // Open markets may end soon or remain unresolved within the stale-watch horizon.
  for (let page = 0; page < openPages; page += 1) {
    const params = new URLSearchParams({
      closed: 'false',
      active: 'true',
      archived: 'false',
      end_date_min: iso(nowMs - 12 * hourMs),
      end_date_max: iso(nowMs + hourMs),
      order: 'endDate',
      ascending: 'false',
      limit: String(pageSize),
      offset: String(page * pageSize),
    });
    const { markets: pageMarkets, count } = await fetchGammaPage(baseUrl, params, timeoutMs);
    openSeen += count;
    for (const market of pageMarkets) {
      const parsed = parseUpdownSlug(market.slug);
      if (parsed && matchesGammaSettlementBinding(market, parsed.asset))
        markets.set(market.slug, market);
    }
    if (count < pageSize) break;
    if (page === openPages - 1) logger.warn('Gamma open market page cap reached');
  }

  // Closed markets must still be within the candle collection horizon.
  for (let page = 0; page < closedPages; page += 1) {
    const params = new URLSearchParams({
      closed: 'true',
      end_date_min: iso(nowMs - 11 * hourMs),
      end_date_max: iso(nowMs),
      order: 'endDate',
      ascending: 'false',
      limit: String(pageSize),
      offset: String(page * pageSize),
    });
    const { markets: pageMarkets, count } = await fetchGammaPage(baseUrl, params, timeoutMs);
    closedSeen += count;
    for (const market of pageMarkets) {
      const parsed = parseUpdownSlug(market.slug);
      if (parsed && matchesGammaSettlementBinding(market, parsed.asset))
        markets.set(market.slug, market);
    }
    if (count < pageSize) break;
    if (page === closedPages - 1) logger.warn('Gamma closed market page cap reached');
  }

  logger.info('Gamma price-contract fetch complete', {
    openSeen,
    closedSeen,
    priceContracts: markets.size,
  });
  return { markets: [...markets.values()], summary: { openSeen, closedSeen } };
}

/** A price contract is recognized by the machine-parseable updown slug series
 *  OR by an explicit price-resolution description. The slug remains the only
 *  path to an evidence-eligible window. */
export function isPriceContract(market: GammaMarket): boolean {
  if (parseUpdownSlug(market.slug)) return true;
  const text = `${market.question ?? ''} ${market.description ?? ''}`.toLowerCase();
  return /up or down/.test(text) && /resolution source/.test(text);
}
