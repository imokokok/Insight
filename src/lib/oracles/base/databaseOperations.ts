import { PriceFetchError, OracleClientError, UnsupportedSymbolError } from '@/lib/errors';
import { getDefaultFactory } from '@/lib/oracles/factory';
import { type OracleFeed } from '@/lib/supabase/queries';
import { OracleProvider } from '@/types/oracle';
import { type Blockchain, type PriceData } from '@/types/oracle';

import { BLOCKCHAIN_TO_CHAIN_ID } from '../constants/chainMapping';
import { readPublicFeedPrice } from '../readPublicFeedPrice';
import { getActiveFeedsMapWithVersion, matchesChainId } from '../utils/dynamicFeedResolver';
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
/**
 * Pick the most specific matching Registry row when both a chain-agnostic
 * row (`chain_id = 0`, e.g. Supra DORA / RedStone) and an exact-chain row
 * exist for the same symbol. An exact-chain row is authoritative for that
 * chain; mixed-case symbols still win within the same specificity because
 * providers such as RedStone are case-sensitive.
 */
function preferFeedMatch(
  candidate: OracleFeed,
  current: OracleFeed | null,
  chainId: number
): boolean {
  if (!current) return true;
  const candidateSpecific = candidate.chain_id === chainId;
  const currentSpecific = current.chain_id === chainId;
  if (candidateSpecific !== currentSpecific) return candidateSpecific;
  const candidateCanonical = candidate.symbol !== candidate.symbol.toUpperCase();
  const currentCanonical = current.symbol !== current.symbol.toUpperCase();
  return candidateCanonical && !currentCanonical;
}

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
  let exactMatch: OracleFeed | null = null;
  for (const feed of feedsMap.values()) {
    if (feed.symbol.toUpperCase() !== baseSymbol || !matchesChainId(feed, chainId)) {
      continue;
    }
    if (preferFeedMatch(feed, exactMatch, chainId)) exactMatch = feed;
  }
  if (exactMatch) return exactMatch;

  let pairMatch: OracleFeed | null = null;
  const pairPrefix = `${baseSymbol}/`;
  for (const feed of feedsMap.values()) {
    const upper = feed.symbol.toUpperCase();
    if (!upper.startsWith(pairPrefix) || !matchesChainId(feed, chainId)) {
      continue;
    }
    if (!isUsdDenominatedFeedSymbol(feed.symbol)) {
      continue;
    }
    if (preferFeedMatch(feed, pairMatch, chainId)) pairMatch = feed;
  }

  return pairMatch;
}

/** Native source ID from the Registry row, used to verify adapter responses. */
function registeredNativeSourceId(feed: OracleFeed): string | undefined {
  const metadata = feed.metadata;
  if (feed.provider === 'dia') {
    const blockchain = metadata?.blockchain;
    if (typeof blockchain === 'string' && blockchain && feed.address) {
      return `${blockchain}:${feed.address}`;
    }
  }
  if (!metadata) return undefined;
  for (const key of [
    'signalId',
    'feedId',
    'feedHash',
    'contractId',
    'pairIndex',
    'dapiName',
    'aggregatorAddress',
    'contractAddress',
  ] as const) {
    const value = metadata[key];
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

async function checkSymbolActive(
  provider: OracleProvider,
  baseSymbol: string,
  chainId: number,
  exactFeedSymbol?: string
): Promise<{
  supported: boolean;
  activeFeeds: OracleFeed[];
  matchedSymbol: string | null;
  matchedFeed: OracleFeed | null;
  registryVersionHash: string | null;
  freshnessDeadlineMs: number | null;
}> {
  const registry = await getActiveFeedsMapWithVersion(provider);
  const activeFeeds = Array.from(registry.feeds.values());
  const matchedFeed = exactFeedSymbol
    ? activeFeeds.reduce<OracleFeed | null>((best, feed) => {
        if (
          feed.symbol !== exactFeedSymbol ||
          !matchesChainId(feed, chainId) ||
          extractBaseSymbol(feed.symbol).toUpperCase() !== baseSymbol ||
          !isUsdDenominatedFeedSymbol(feed.symbol)
        ) {
          return best;
        }
        return preferFeedMatch(feed, best, chainId) ? feed : best;
      }, null)
    : findUsdDenominatedFeed(registry.feeds, baseSymbol, chainId);
  return {
    supported: matchedFeed !== null,
    activeFeeds,
    matchedSymbol: matchedFeed?.symbol ?? null,
    matchedFeed,
    registryVersionHash: registry.registryVersionHash,
    freshnessDeadlineMs: registry.freshnessDeadlineMs,
  };
}

function getSupportedSymbolsForError(activeFeeds: OracleFeed[], chainId: number): string[] {
  const symbols = new Set<string>();
  for (const feed of activeFeeds) {
    if (matchesChainId(feed, chainId)) symbols.add(extractBaseSymbol(feed.symbol).toUpperCase());
  }
  return Array.from(symbols).sort();
}

export async function fetchPriceWithDatabase(
  provider: OracleProvider,
  symbol: string,
  chain: Blockchain | undefined,
  forceRefresh: boolean = false,
  signal?: AbortSignal,
  exactFeedSymbol?: string,
  targetBlockNumber?: number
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
    // follow the same supported-symbol set as the symbol list.
    // Unregistered sources remain unavailable if the registry cannot be read.
    const {
      supported,
      activeFeeds,
      matchedSymbol,
      matchedFeed,
      registryVersionHash,
      freshnessDeadlineMs,
    } = await checkSymbolActive(provider, baseSymbol, chainId, exactFeedSymbol);
    if (!supported) {
      const supportedSymbols = getSupportedSymbolsForError(activeFeeds, chainId);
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
    const price = await readPublicFeedPrice({
      provider,
      chain: targetChain,
      chainId,
      feedSymbol: matchedSymbol!,
      feedAddress: matchedFeed!.address,
      feedDecimals: matchedFeed!.decimals,
      registeredSourceId: registeredNativeSourceId(matchedFeed!),
      registeredMetadata: matchedFeed!.metadata,
      targetBlockNumber,
      registryVersionHash,
      freshnessDeadlineMs,
      bypass: forceRefresh,
      signal,
      load: (loadSignal) =>
        client.getPrice(fetchSymbol, targetChain, {
          signal: loadSignal,
          freshObservation: true,
          ...(provider === OracleProvider.CHAINLINK && targetChain !== 'solana'
            ? {
                registeredFeedAddress: matchedFeed!.address,
                ...(targetBlockNumber !== undefined
                  ? { blockTag: `0x${targetBlockNumber.toString(16)}` as `0x${string}` }
                  : {}),
              }
            : {}),
        }),
    });
    // Calculated and reference-rate feeds can describe a protocol valuation
    // without supplying an independent market-price vote.
    const metadata = matchedFeed!.metadata;
    if (
      metadata?.countsAsIndependentPrice === false ||
      metadata?.quoteType === 'calculated-price' ||
      metadata?.quoteType === 'reference-rate' ||
      metadata?.quoteType === 'exchange-rate'
    ) {
      return { ...price, countsTowardOracleQuorum: false };
    }
    return price;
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
      chainId
    );
    if (!supported) {
      const supportedSymbols = getSupportedSymbolsForError(activeFeeds, chainId);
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
