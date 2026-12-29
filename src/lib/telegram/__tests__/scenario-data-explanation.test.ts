import { resolveMarketConfig } from '../market-config';
import {
  buildScenarioDataExplanation,
  formatScenarioDataExplanation,
  SCENARIO_DATA_EXPLANATION_SCHEMA,
} from '../scenario-data-explanation';

const PERP_CONFIG = resolveMarketConfig('hyperliquid_perps', {
  protocolId: 'hyperliquid-perps-mainnet',
});
const DEX_CONFIG = resolveMarketConfig('dex_swap', {
  profileId: 'base-aerodrome-slipstream-usdc-weth',
});

describe('per-scenario market data explanation', () => {
  it('reports the venue market data and the consensus deviation for a perpetual', () => {
    const explanation = buildScenarioDataExplanation({
      scenario: 'hyperliquid_perps',
      assessment: {
        scope: { marketId: 'hyperliquid-perps-mainnet:ETH' },
        venue: {
          markPrice: 2000.5,
          indexPrice: 1998.25,
          bestBid: 1999.9,
          bestAsk: 2000.6,
          spreadBps: 3.5,
          openInterest: 1_234.5,
          sourceFreshnessSeconds: 4,
          consensusVenueDeviationPct: 0.11,
        },
      },
      marketConfig: PERP_CONFIG,
    });

    expect(explanation.schema).toBe(SCENARIO_DATA_EXPLANATION_SCHEMA);
    expect(explanation.marketData.title).toBe('场所市场数据');
    const byField = new Map(explanation.marketData.items.map((row) => [row.field, row]));
    expect(byField.get('market_id')?.value).toBe('hyperliquid-perps-mainnet:ETH');
    expect(byField.get('mark_price')?.value).toBe('2000.50');
    expect(byField.get('spread_bps')?.value).toBe('3.5000');
    expect(byField.get('consensus_venue_deviation_pct')?.value).toBe('0.110000');
    expect(explanation.priceDeviation.deviationPct).toBeCloseTo(0.11, 6);
    // The deviation is reported on its own, not folded into the evidence verdict.
    expect(explanation.scope.productScope).toBe('guarded_assessment');
    expect(explanation.scope.noteEn).toMatch(
      /neither constructs, authorizes nor submits an order/i
    );
  });

  it('reports the pool quote and the quote-only scope for a DEX review', () => {
    const explanation = buildScenarioDataExplanation({
      scenario: 'dex_swap',
      assessment: {
        market: { pool: '0xpool' },
        quote: {
          amountIn: 1000,
          estimatedAmountOut: 990.5,
          minimumAmountOut: 985.2,
          priceImpactPct: 0.12,
          priceImpactBps: 12,
          route: ['aerodrome-pool'],
        },
      },
      marketConfig: DEX_CONFIG,
    });

    expect(explanation.marketData.title).toBe('池报价数据');
    const byField = new Map(explanation.marketData.items.map((row) => [row.field, row]));
    expect(byField.get('amount_in')?.value).toBe('1000.00');
    expect(byField.get('minimum_amount_out')?.value).toBe('985.2000');
    expect(byField.get('price_impact_pct')?.value).toBe('0.120000');
    expect(explanation.scope.productScope).toBe('quote_only');
    expect(explanation.scope.noteEn).toMatch(/does not authorize a trade/i);
    expect(explanation.scope.noteZh).toContain('仅报价范围');
  });

  it('does not invent a deviation when the venue did not report one', () => {
    const explanation = buildScenarioDataExplanation({
      scenario: 'hyperliquid_perps',
      assessment: { venue: { markPrice: 2000 } },
      marketConfig: PERP_CONFIG,
    });

    expect(explanation.priceDeviation.deviationPct).toBeNull();
    expect(explanation.priceDeviation.exceeded).toBeNull();
    const byField = new Map(explanation.marketData.items.map((row) => [row.field, row]));
    expect(byField.get('consensus_venue_deviation_pct')?.value).toBeNull();
  });

  it('renders one bounded line that keeps both the numbers and the scope', () => {
    const explanation = buildScenarioDataExplanation({
      scenario: 'hyperliquid_perps',
      assessment: {
        scope: { marketId: 'hyperliquid-perps-mainnet:ETH' },
        venue: { markPrice: 2000.5, consensusVenueDeviationPct: 0.11 },
      },
      marketConfig: PERP_CONFIG,
    });

    const line = formatScenarioDataExplanation(explanation, 'zh');
    expect(line).toBeTruthy();
    expect(line?.length).toBeLessThanOrEqual(420);
    expect(line).not.toContain('\n');
    expect(line).toContain('场所市场数据');
    expect(line).toContain('不构造');
  });
});
