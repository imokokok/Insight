import { REVIEWED_CHAINLINK_RATE_FEEDS } from '../reviewedChainlinkRateFeedCatalog';
import {
  REVIEWED_CHAINLINK_BASE_SYMBOLS,
  REVIEWED_CHAINLINK_CHAIN_IDS,
  resolveReviewedChainlinkFeedSet,
  resolveReviewedChainlinkFeeds,
  resolveReviewedChainlinkRateFeeds,
} from '../reviewedFeedCatalog';

describe('resolveReviewedChainlinkFeeds', () => {
  it('resolves only reviewed reserve-plan prices and reference rates', () => {
    const feeds = resolveReviewedChainlinkFeeds();
    expect(feeds.length).toBeGreaterThan(0);
    const allowedChains = new Set<number>(REVIEWED_CHAINLINK_CHAIN_IDS);
    const allowedSymbols = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
    for (const feed of feeds) {
      expect(allowedChains.has(feed.chainId)).toBe(true);
      expect(allowedSymbols.has(feed.symbol)).toBe(true);
      if (feed.quoteType === 'reference-rate') {
        expect([
          '42161:EZETH:ETH',
          '8453:RSETH:ETH',
          '1:SOLVBTC:BTC',
          '56:SOLVBTC:BTC',
          '999:WSTHYPE:STHYPE',
          '999:BEHYPE:HYPE',
          '8453:WSTETH:STETH',
          '42161:WSTETH:STETH',
          '10:WSTETH:STETH',
          '56:WSTETH:STETH',
          '1:RSETH:ETH',
          '1:EZETH:ETH',
          '1:WEETH:ETH',
          '1:CBETH:ETH',
          '1:STETH:ETH',
          '1:LBTC:BTC',
          '1:RETH:ETH',
          '10:CBETH:ETH',
          '10:RETH:ETH',
          '10:WEETH:ETH',
          '56:LBTC:BTC',
          '56:EZETH:ETH',
          '137:MATICX:POL',
          '137:CBETH:ETH',
          '8453:RETH:ETH',
          '8453:EZETH:ETH',
          '8453:CBETH:ETH',
          '8453:WEETH:ETH',
          '8453:LBTC:BTC',
          '42161:RETH:ETH',
          '42161:CBETH:ETH',
          '42161:WEETH:ETH',
          '42161:RSETH:ETH',
          '42161:LBTC:BTC',
          '42161:TBTC:BTC',
        ]).toContain(`${feed.chainId}:${feed.symbol}:${feed.quote}`);
      } else {
        expect(feed.quote).toBe('USD');
      }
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

  it('pins the Robinhood Chain USDG deployment and its reviewed freshness bound', () => {
    expect(resolveReviewedChainlinkFeeds().filter((feed) => feed.chainId === 4663)).toEqual([
      expect.objectContaining({
        symbol: 'USDG',
        quote: 'USD',
        proxyAddress: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2',
        decimals: 8,
        heartbeat: 86_400,
        maxAgeSeconds: 86_400,
      }),
    ]);
  });

  it('marks the Ethereum wstETH calculated feed explicitly', () => {
    const feed = resolveReviewedChainlinkFeeds().find(
      (entry) => entry.chainId === 1 && entry.symbol === 'WSTETH'
    );
    expect(feed).toMatchObject({
      proxyAddress: '0x164b276057258d81941e97B0a900D4C7B358bCe0',
      expectedDescription: 'wstETH / USD Calculated',
      priceMethod: 'calculated',
    });
  });

  it('marks the Polygon MaticX calculated feed explicitly', () => {
    const feed = resolveReviewedChainlinkFeeds().find(
      (entry) => entry.chainId === 137 && entry.symbol === 'MATICX'
    );
    expect(feed).toMatchObject({
      proxyAddress: '0x5d37E4b374E6907de8Fc7fb33EE3b0af403C7403',
      expectedDescription: 'Calculated MaticX / USD',
      priceMethod: 'calculated',
    });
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
    expect(rates.length).toBeGreaterThanOrEqual(REVIEWED_CHAINLINK_RATE_FEEDS.length);
    expect(rates.length).toBeGreaterThan(0);
    const allowedChains = new Set<number>(REVIEWED_CHAINLINK_CHAIN_IDS);
    const naturalKeys = new Set<string>();
    for (const feed of rates) {
      expect(allowedChains.has(feed.chainId)).toBe(true);
      expect(feed.quote).not.toBe('USD');
      expect(feed.quoteType).toBe('exchange-rate');
      expect(feed.category).toBe('reference-rate');
      expect(
        (feed.expectedDescription ?? `${feed.symbol} / ${feed.quote}`).toUpperCase()
      ).not.toContain('USD');
      expect(feed.proxyAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(feed.decimals).toBeGreaterThan(0);
      const naturalKey = `${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
      expect(naturalKeys.has(naturalKey)).toBe(false);
      naturalKeys.add(naturalKey);
    }
    for (const entry of REVIEWED_CHAINLINK_RATE_FEEDS) {
      expect(naturalKeys.has(`${entry.chainId}:${entry.proxyAddress.toLowerCase()}`)).toBe(true);
    }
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
