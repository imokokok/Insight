import {
  HYPERLIQUID_HIP3_REVIEWED_MARKETS,
  hyperliquidHip3MarketProfile,
  isHyperliquidHip3ReviewedDex,
} from '../hyperliquidHip3Profiles';

describe('Hyperliquid HIP-3 reviewed market profiles', () => {
  it('limits assessment to the six reviewed XYZ equity perpetuals', () => {
    expect(Object.keys(HYPERLIQUID_HIP3_REVIEWED_MARKETS)).toEqual([
      'xyz:AAPL',
      'xyz:AMZN',
      'xyz:TSLA',
      'xyz:GOOGL',
      'xyz:NVDA',
      'xyz:COIN',
    ]);
    expect(hyperliquidHip3MarketProfile('XYZ', 'aapl')).toMatchObject({
      dex: 'xyz',
      coin: 'AAPL',
      maxLeverage: 3,
      collateralToken: 0,
    });
    expect(hyperliquidHip3MarketProfile('para', 'AAPL')).toBeNull();
    expect(hyperliquidHip3MarketProfile('xyz', 'MSFT')).toBeNull();
    expect(isHyperliquidHip3ReviewedDex('xyz')).toBe(true);
    expect(isHyperliquidHip3ReviewedDex('para')).toBe(false);
  });
});
