import {
  REVIEWED_CHAINLINK_BASE_SYMBOLS,
  REVIEWED_CHAINLINK_CHAIN_IDS,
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
});
