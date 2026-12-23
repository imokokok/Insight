import { PriceFetchError, OracleClientError, UnsupportedSymbolError } from '@/lib/errors';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { type OracleFeed } from '@/lib/supabase/queries';
import { OracleProvider } from '@/types/oracle';
import { type Blockchain, type PriceData } from '@/types/oracle';

import { BLOCKCHAIN_TO_CHAIN_ID } from '../constants/chainMapping';
import { getActiveFeedsMap, matchesChainId } from '../utils/dynamicFeedResolver';
import { extractBaseSymbol, isUsdDenominatedFeedSymbol } from '../utils/oracleDataUtils';

function getOracleClient(provider: OracleProvider) {
  return getDefaultFactory().getClient(provider);
}

function getTargetChainId(chain: Blockchain | undefined, defaultChain: Blockchain): number {
  const targetChain = chain || defaultChain;
  return BLOCKCHAIN_TO_CHAIN_ID[targetChain] ?? 0;
}

// Quote assets whose units are treated as USD. A pair feed `BASE/QUOTE`
// reports how many QUOTE units one BASE is worth, so only a USD-equivalent
// QUOTE produces a USD price.
//
// Deliberately narrower than the TWAP pool-price derivation, which also
// accepts DAI/FRAX as USD (see `stablecoins` in twapOnChainService). A pool
// is a marginal price source and a DAI/FRAX quote is still ~USD; but a feed
// quoted in DAI/FRAX is itself a depeg-sensitive asset, and serving its price
// as USD would smuggle that depeg risk into a "USD" consensus feed. Keep the
// feed-matching set to the two near-frictionless USD stablecoins.
/**
 * Find the feed that prices `baseSymbol` in USD, or null when the provider
 * has no USD-denominated feed for it.
 *
 * Two passes so the answer never depends on row order:
 *   1. an exact symbol match (`USDC`, `HYPE`) — the canonical USD feed;
 *   2. a USD-denominated pair (`ETH/USDC`, `etrUSD_FUNDAMENTAL/USD`).
 *
 * Non-USD pairs are rejected even when their base matches. Accepting them
 * served FX and cross-asset ratios as USD prices: `extractBaseSymbol` reduces
 * `USDC/EUR` to `USDC`, and whichever feed happened to sort first won, so the
 * USDC price oscillated between 0.9999 and 0.863 and tripped the stablecoin
 * depeg gate at -13.7%. The same lottery would serve `WBTC/BTC` (~1.0) as the
 * price of WBTC (~100k) if that feed ever sorted first.
 *
 * Rejecting a non-USD pair does not make a symbol unsupported: the caller
 * falls back to the provider's curated symbol list and fetches the bare
 * symbol, which is the correct USD feed.
 */
function findUsdDenominatedFeed(
  feedsMap: Map<string, OracleFeed>,
  baseSymbol: string,
  chainId: number
): OracleFeed | null {
  // Preserve the DB-stored (possibly mixed-case) symbol so providers whose
  // API is case-sensitive (e.g. RedStone's `etrUSD_FUNDAMENTAL`) can be
  // fetched in their canonical casing instead of the uppercased base.
  //
  // Discovery can upsert both spellings of one feed (`XAUt` and `XAUT`).
  // RedStone's API rejects the upper-cased form with HTTP 500, so when both
  // are present the variant that still has lower-case letters must win.
  let upperCasedMatch: OracleFeed | null = null;
  for (const feed of feedsMap.values()) {
    if (feed.symbol.toUpperCase() !== baseSymbol || !matchesChainId(feed, chainId)) {
      continue;
    }
    if (feed.symbol !== feed.symbol.toUpperCase()) {
      return feed;
    }
    if (!upperCasedMatch) upperCasedMatch = feed;
  }
  if (upperCasedMatch) return upperCasedMatch;

  let upperCasedPair: OracleFeed | null = null;
  const pairPrefix = `${baseSymbol}/`;
  for (const feed of feedsMap.values()) {
    const upper = feed.symbol.toUpperCase();
    if (!upper.startsWith(pairPrefix) || !matchesChainId(feed, chainId)) {
      continue;
    }
    if (!isUsdDenominatedFeedSymbol(feed.symbol)) {
      continue;
    }
    if (feed.symbol !== feed.symbol.toUpperCase()) {
      return feed;
    }
    if (!upperCasedPair) upperCasedPair = feed;
  }

  return upperCasedPair;
}

async function checkSymbolActive(
  provider: OracleProvider,
  baseSymbol: string,
  chainId: number,
  targetChain: Blockchain,
  exactFeedSymbol?: string
): Promise<{ supported: boolean; activeFeeds: OracleFeed[]; matchedSymbol: string | null }> {
  const feedsMap = await getActiveFeedsMap(provider).catch(() => new Map<string, OracleFeed>());

  if (feedsMap.size === 0) {
    // Database has no active feeds for this provider.  Instead of blanket-
    // allowing every symbol (which produces many failed fetches), fall back
    // to the client-level isSymbolSupported() check which uses a curated
    // hardcoded list.  This keeps the system usable when the DB is empty
    // while still rejecting clearly unsupported symbols.
    const client = getOracleClient(provider);
    const supported = exactFeedSymbol
      ? extractBaseSymbol(exactFeedSymbol).toUpperCase() === baseSymbol &&
        isUsdDenominatedFeedSymbol(exactFeedSymbol)
      : client.isSymbolSupported(baseSymbol, targetChain);
    return {
      supported,
      activeFeeds: [],
      matchedSymbol: supported && exactFeedSymbol ? exactFeedSymbol : null,
    };
  }

  const activeFeeds = Array.from(feedsMap.values());

  // Snapshot collection already resolved a concrete registry row. Preserve
  // that identity instead of selecting another feed with the same base symbol;
  // otherwise one successful canonical feed can incorrectly mark sibling feeds
  // healthy and be counted more than once in the snapshot consensus.
  if (exactFeedSymbol) {
    const exactMatch = activeFeeds.find(
      (feed) =>
        feed.symbol === exactFeedSymbol &&
        matchesChainId(feed, chainId) &&
        extractBaseSymbol(feed.symbol).toUpperCase() === baseSymbol &&
        isUsdDenominatedFeedSymbol(feed.symbol)
    );
    if (!exactMatch) {
      return { supported: false, activeFeeds, matchedSymbol: null };
    }
    return { supported: true, activeFeeds: [], matchedSymbol: exactMatch.symbol };
  }

  // Preserve the DB-stored (possibly mixed-case) symbol so providers whose
  // API is case-sensitive (e.g. RedStone's `etrUSD_FUNDAMENTAL`) can be
  // fetched in their canonical casing instead of the uppercased base.
  const matchedSymbol = findUsdDenominatedFeed(feedsMap, baseSymbol, chainId)?.symbol ?? null;

  if (!matchedSymbol) {
    // No matching DB feed, but the client may still serve this symbol. The
    // active-feed table can be incomplete while discovery catches up (some
    // providers intentionally expose a wider curated list), so retain the
    // established fallback for normal API calls. Snapshot callers pass an
    // exactFeedSymbol above and therefore cannot bypass registry identity.
    const client = await getOracleClient(provider);
    if (client.isSymbolSupported(baseSymbol, targetChain)) {
      return { supported: true, activeFeeds: [], matchedSymbol: null };
    }
    return { supported: false, activeFeeds, matchedSymbol: null };
  }

  return { supported: true, activeFeeds: [], matchedSymbol };
}

function getSupportedSymbolsForError(
  activeFeeds: OracleFeed[],
  chainId: number,
  clientFallback: () => string[]
): string[] {
  if (activeFeeds.length > 0) {
    const symbols = new Set<string>();
    for (const feed of activeFeeds) {
      if (matchesChainId(feed, chainId)) {
        symbols.add(extractBaseSymbol(feed.symbol).toUpperCase());
      }
    }
    return Array.from(symbols).sort();
  }
  return clientFallback();
}

export async function fetchPriceWithDatabase(
  provider: OracleProvider,
  symbol: string,
  chain: Blockchain | undefined,
  forceRefresh: boolean = false,
  signal?: AbortSignal,
  exactFeedSymbol?: string
): Promise<PriceData> {
  // Oracle services expect the base asset symbol (e.g. "BTC"), while some UI
  // and API callers pass the full pair (e.g. "btc/usd"). Normalize once: derive
  // the base symbol and uppercase it so all downstream consumers (feed-registry
  // match) use a single canonical form. Callers forward the raw user-supplied
  // pair, which may arrive lowercase; the feed registry stores uppercase
  // symbols, so an un-normalized base symbol would be rejected as unsupported.
  const baseSymbol = extractBaseSymbol(symbol).toUpperCase();

  try {
    const client = await getOracleClient(provider);
    const targetChain = chain ?? client.getDefaultChain();
    const chainId = getTargetChainId(targetChain, client.getDefaultChain());

    // Reject unsupported symbols before attempting a live fetch. The active
    // feed list comes from the D1 feed registry (forward-only), so price APIs
    // follow the same supported-symbol set as the symbol list. Hard-coded
    // constants are used as a fallback when the registry is unreachable.
    const { supported, activeFeeds, matchedSymbol } = await checkSymbolActive(
      provider,
      baseSymbol,
      chainId,
      targetChain,
      exactFeedSymbol
    );
    if (!supported) {
      const supportedSymbols = getSupportedSymbolsForError(activeFeeds, chainId, () =>
        client.getSupportedSymbols()
      );
      throw UnsupportedSymbolError.create(baseSymbol, supportedSymbols, provider);
    }

    // RedStone's price API is case-sensitive: mixed-case symbols such as
    // `etrUSD_FUNDAMENTAL` / `CELO/EUR` return HTTP 500 when uppercased. Other
    // providers keep the uppercased base symbol.
    let fetchSymbol = baseSymbol;
    if (matchedSymbol && provider === OracleProvider.REDSTONE) {
      fetchSymbol = matchedSymbol;
    }

    if (
      forceRefresh &&
      'clearCache' in client &&
      typeof (client as { clearCache: () => void }).clearCache === 'function'
    ) {
      (client as { clearCache: () => void }).clearCache();
    }

    // Legacy Turso price-cache reads and Supabase feed-health writes are
    // retired: the canonical observation stream lives in D1 hourly snapshots,
    // and freshness/liveness are derived from the registry. A failed live
    // fetch now surfaces as an error instead of silently serving a frozen
    // legacy-store row.
    return await client.getPrice(fetchSymbol, targetChain, { signal });
  } catch (error) {
    if (
      error instanceof PriceFetchError ||
      error instanceof OracleClientError ||
      error instanceof UnsupportedSymbolError
    ) {
      throw error;
    }
    throw new PriceFetchError(
      `Failed to fetch price for ${baseSymbol} from ${provider}`,
      {
        provider,
        symbol: baseSymbol,
        chain,
        retryable: true,
      },
      error instanceof Error ? error : undefined
    );
  }
}

export async function fetchHistoricalPricesWithDatabase(
  provider: OracleProvider,
  symbol: string,
  chain: Blockchain | undefined,
  period: number,
  forceRefresh: boolean = false,
  signal?: AbortSignal
): Promise<PriceData[]> {
  // Normalize once: derive the base symbol and uppercase it so all downstream
  // consumers use a single canonical form. Callers forward the raw user-supplied
  // pair, which may arrive lowercase; the feed registry stores uppercase
  // symbols, so an un-normalized base symbol would be rejected as unsupported.
  const baseSymbol = extractBaseSymbol(symbol).toUpperCase();

  try {
    const client = await getOracleClient(provider);
    const targetChain = chain ?? client.getDefaultChain();
    const chainId = getTargetChainId(targetChain, client.getDefaultChain());

    const { supported, activeFeeds, matchedSymbol } = await checkSymbolActive(
      provider,
      baseSymbol,
      chainId,
      targetChain
    );
    if (!supported) {
      const supportedSymbols = getSupportedSymbolsForError(activeFeeds, chainId, () =>
        client.getSupportedSymbols()
      );
      throw UnsupportedSymbolError.create(baseSymbol, supportedSymbols, provider);
    }

    if (
      forceRefresh &&
      'clearCache' in client &&
      typeof (client as { clearCache: () => void }).clearCache === 'function'
    ) {
      (client as { clearCache: () => void }).clearCache();
    }

    // Preserve RedStone's canonical case-sensitive symbol for history as well.
    let fetchSymbol = baseSymbol;
    if (matchedSymbol && provider === OracleProvider.REDSTONE) {
      fetchSymbol = matchedSymbol;
    }

    // Legacy Turso price-history reads are retired; history is served live.
    const livePrices = await client.getHistoricalPrices(fetchSymbol, targetChain, period, {
      signal,
    });
    return livePrices;
  } catch (error) {
    if (
      error instanceof PriceFetchError ||
      error instanceof OracleClientError ||
      error instanceof UnsupportedSymbolError
    ) {
      throw error;
    }
    throw new PriceFetchError(
      `Failed to fetch historical prices for ${baseSymbol} from ${provider}`,
      {
        provider,
        symbol: baseSymbol,
        chain,
        timestamp: Date.now(),
        retryable: true,
      },
      error instanceof Error ? error : undefined
    );
  }
}
