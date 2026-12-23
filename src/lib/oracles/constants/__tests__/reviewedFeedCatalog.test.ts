import {
  REVIEWED_CHAINLINK_RATE_FEEDS,
  resolveReviewedChainlinkRateFeeds,
} from '../reviewedChainlinkRateFeedCatalog';
import {
  REVIEWED_CHAINLINK_BASE_SYMBOLS,
  REVIEWED_CHAINLINK_CHAIN_IDS,
  resolveReviewedChainlinkFeedSet,
  resolveReviewedChainlinkFeeds,
} from '../reviewedFeedCatalog';

describe('resolveReviewedChainlinkFeeds', () => {
  it('resolves only exact reserve-plan USD feeds from the committed catalog', () => {
    const feeds = resolveReviewedChainlinkFeeds();
    expect(feeds.length).toBeGreaterThan(0);
    const allowedChains = new Set<number>(REVIEWED_CHAINLINK_CHAIN_IDS);
    const allowedSymbols = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
    for (const feed of feeds) {
      expect(allowedChains.has(feed.chainId)).toBe(true);
      expect(allowedSymbols.has(feed.symbol)).toBe(true);
      expect(feed.quote).toBe('USD');
      expect(feed.proxyAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(feed.decimals).toBeGreaterThan(0);
    }
  });

  it('excludes out-of-plan tickers while allowing reviewed cross-chain USD feeds', () => {
    const feeds = resolveReviewedChainlinkFeeds();
    const symbols = new Set(feeds.map((feed) => feed.symbol));
    for (const outOfPlan of ['ADA', 'AVAX', 'BCH', 'COMP', 'CRV', 'MKR', 'SNX']) {
      expect(symbols.has(outOfPlan)).toBe(false);
    }
    for (const chainId of [10, 43114]) {
      expect(feeds.some((feed) => feed.chainId === chainId && feed.symbol === 'BTC')).toBe(true);
    }
  });

  it('pins core reserve-plan assets on Ethereum and Base', () => {
    const feeds = resolveReviewedChainlinkFeeds();
    for (const chainId of [1, 8453]) {
      for (const symbol of ['BTC', 'ETH', 'USDC', 'USDT']) {
        expect(feeds.some((feed) => feed.chainId === chainId && feed.symbol === symbol)).toBe(true);
      }
    }
    expect(feeds.some((feed) => feed.chainId === 999 && feed.symbol === 'HYPE')).toBe(true);
  });

  it('pins non-USD exchange-rate feeds without projecting them as USD prices', () => {
    const rates = resolveReviewedChainlinkRateFeeds();
    expect(rates.length).toBe(REVIEWED_CHAINLINK_RATE_FEEDS.length);
    expect(rates.length).toBeGreaterThan(0);
    const allowedChains = new Set<number>(REVIEWED_CHAINLINK_CHAIN_IDS);
    const naturalKeys = new Set<string>();
    for (const feed of rates) {
      expect(allowedChains.has(feed.chainId)).toBe(true);
      expect(feed.quote).not.toBe('USD');
      expect(feed.quoteType).toBe('exchange-rate');
      expect(feed.category).toBe('reference-rate');
      expect(feed.expectedDescription?.toUpperCase()).not.toContain('USD');
      expect(feed.proxyAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(feed.decimals).toBeGreaterThan(0);
      const naturalKey = `${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
      expect(naturalKeys.has(naturalKey)).toBe(false);
      naturalKeys.add(naturalKey);
    }
    const pairs = new Set(rates.map((feed) => `${feed.chainId}:${feed.symbol}/${feed.quote}`));
    expect(pairs.size).toBe(rates.length);
  });

  it('covers the reserve-plan wrapped and LST rate gaps across reviewed chains', () => {
    const rates = resolveReviewedChainlinkRateFeeds();
    const has = (chainId: number, pair: string) =>
      rates.some((feed) => feed.chainId === chainId && `${feed.symbol}/${feed.quote}` === pair);
    expect(has(1, 'RSETH/ETH')).toBe(true);
    expect(has(1, 'EZETH/ETH')).toBe(true);
    expect(has(8453, 'RSETH/ETH')).toBe(true);
    expect(has(42161, 'SOLVBTC/BTC')).toBe(true);
    expect(has(1, 'SOLVBTC/BTC')).toBe(true);
    expect(has(42161, 'TBTC/BTC')).toBe(true);
    expect(has(1, 'LBTC/BTC')).toBe(true);
    expect(has(999, 'WSTHYPE/STHYPE')).toBe(true);
    expect(has(999, 'BEHYPE/HYPE')).toBe(true);
    expect(has(8453, 'JITOSOL/SOL')).toBe(true);
    expect(has(10, 'WSTETH/STETH')).toBe(true);
  });

  it('keeps the complete feed set equal to USD feeds plus rate feeds', () => {
    const usd = resolveReviewedChainlinkFeeds();
    const rates = resolveReviewedChainlinkRateFeeds();
    const all = resolveReviewedChainlinkFeedSet();
    expect(all).toHaveLength(usd.length + rates.length);
    expect(all.filter((feed) => feed.quoteType === 'price')).toHaveLength(usd.length);
    expect(all.filter((feed) => feed.quoteType === 'exchange-rate')).toHaveLength(rates.length);
  });
});
