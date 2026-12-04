import { webcrypto } from 'node:crypto';

import { verifyHyperliquidOutcomeSettlement } from '../hyperliquidOutcomeSettlement';

const now = Date.parse('2026-12-04T00:00:00Z');

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
}

function fetcher(
  options: {
    description?: string;
    settlementDescription?: string;
    settleFraction?: string;
    details?: string;
    unsettled?: boolean;
  } = {}
): typeof fetch {
  const description =
    options.description ??
    'class:priceBinary|underlying:BTC|expiry:20270101-0000|targetPrice:100000';
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { type: string; outcome?: number };
    if (body.type === 'outcomeMeta') {
      return new Response(
        JSON.stringify({
          outcomes: [
            {
              outcome: 7,
              name: 'Recurring',
              description,
              sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (options.unsettled) return new Response('null', { status: 200 });
    return new Response(
      JSON.stringify({
        spec: {
          outcome: 7,
          name: 'Recurring',
          description: options.settlementDescription ?? description,
          sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
          quoteToken: 'USDC',
        },
        settleFraction: options.settleFraction ?? '1.0',
        details: options.details ?? 'price:100000.1',
      }),
      { status: 200 }
    );
  };
}

describe('Hyperliquid HIP-4 settlement cross-check', () => {
  it('recomputes a recurring priceBinary payout and labels the source as same-venue', async () => {
    const result = await verifyHyperliquidOutcomeSettlement({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      outcomeId: 7,
      now: () => now,
      fetcher: fetcher(),
    });
    expect(result).toMatchObject({
      status: 'RULE_CROSSCHECKED',
      independence: 'same_venue',
      metadataMatched: true,
      ruleCheck: { expectedYesFraction: '1', observedYesFraction: '1.0', price: '100000.1' },
      digest: { algorithm: 'sha256' },
    });
    expect(result.digest.digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(result.caveats[0]).toMatch(/not independent/);
  });

  it('flags a settlement fraction that contradicts the documented recurring rule', async () => {
    const result = await verifyHyperliquidOutcomeSettlement({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      outcomeId: 7,
      now: () => now,
      fetcher: fetcher({ settleFraction: '0', details: 'price:100000.1' }),
    });
    expect(result.status).toBe('MISMATCH');
  });

  it('applies exact priceBucket boundaries and leaves event rules venue-reported only', async () => {
    const bucket =
      'class:priceBucket|underlying:BTC|expiry:20270101-0000|priceThresholds:60000,70000|index:2';
    const crossChecked = await verifyHyperliquidOutcomeSettlement({
      protocolId: 'hyperliquid-hip4-outcomes-testnet',
      outcomeId: 7,
      now: () => now,
      fetcher: fetcher({ description: bucket, details: 'price:70000', settleFraction: '1' }),
    });
    expect(crossChecked.status).toBe('RULE_CROSSCHECKED');

    const event = await verifyHyperliquidOutcomeSettlement({
      protocolId: 'hyperliquid-hip4-outcomes-testnet',
      outcomeId: 7,
      now: () => now,
      fetcher: fetcher({
        description: 'institution:Federal Reserve|decisionLabel:December',
        settlementDescription: 'institution:Federal Reserve|decisionLabel:December',
        details: 'source:official',
      }),
    });
    expect(event.status).toBe('VENUE_REPORTED_ONLY');
    expect(event.independence).toBe('same_venue');
  });

  it('represents an outcome with no settlement record as NOT_SETTLED', async () => {
    const result = await verifyHyperliquidOutcomeSettlement({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      outcomeId: 7,
      now: () => now,
      fetcher: fetcher({ unsettled: true }),
    });
    expect(result.status).toBe('NOT_SETTLED');
    expect(result.digest.algorithm).toBe('sha256');
  });
});
