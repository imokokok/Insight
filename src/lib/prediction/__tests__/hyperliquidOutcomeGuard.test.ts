import {
  assessHyperliquidOutcomeGuard,
  HyperliquidOutcomeExactOrderInputSchema,
  prepareHyperliquidOutcomeIoc,
  type HyperliquidOutcomeExactOrderInput,
} from '../hyperliquidOutcomeGuard';

const now = Date.parse('2026-12-03T00:00:00.000Z');
const metadata = {
  outcomes: [
    {
      outcome: 7,
      name: 'BTC above target at expiry',
      description: 'class:priceBinary|underlying:BTC|expiry:20270101-0000|targetPrice:100000',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
    },
  ],
};

function fetcher(
  options: { description?: string; yes?: [string, string]; no?: [string, string] } = {}
): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { type: string; coin?: string };
    if (request.type === 'outcomeMeta') {
      return new Response(
        JSON.stringify({
          outcomes: [
            {
              ...metadata.outcomes[0],
              description: options.description ?? metadata.outcomes[0].description,
            },
          ],
        }),
        { status: 200 }
      );
    }
    const side =
      request.coin === '#70' ? (options.yes ?? ['0.39', '0.41']) : (options.no ?? ['0.57', '0.59']);
    return new Response(
      JSON.stringify({
        coin: request.coin,
        time: now,
        levels: [[{ px: side[0], sz: '20' }], [{ px: side[1], sz: '20' }]],
      }),
      { status: 200 }
    );
  };
}

const orderInput = (
  overrides: Partial<HyperliquidOutcomeExactOrderInput['order']> = {}
): HyperliquidOutcomeExactOrderInput => ({
  guard: { protocolId: 'hyperliquid-hip4-outcomes-testnet', outcomeId: 7, action: 'buy_yes' },
  order: {
    limitPrice: '0.41',
    size: '1',
    clientOrderId: `0x${'a'.repeat(32)}`,
    maxNotionalUsd: 1,
    maxPriceImpactBps: 100,
    expiresAfterSeconds: 30,
    ...overrides,
  },
});

describe('Hyperliquid HIP-4 outcome guard', () => {
  it('rejects decimal precision beyond PriorSeal’s canonical order format', () => {
    expect(
      HyperliquidOutcomeExactOrderInputSchema.safeParse(
        orderInput({ limitPrice: '0.4000000000000000011' })
      ).success
    ).toBe(false);
  });

  it('uses each side’s independent book and selects the requested outcome asset', async () => {
    const result = await assessHyperliquidOutcomeGuard(
      { protocolId: 'hyperliquid-hip4-outcomes-testnet', outcomeId: 7, action: 'buy_no' },
      { fetcher: fetcher(), now: () => now }
    );

    expect(result.verdict).toBe('CAUTION');
    expect(result.quotes).toMatchObject({
      yesAsk: 0.41,
      noAsk: 0.59,
      selectedSideAsk: 0.59,
      selectedSideAssetId: 100_000_071,
    });
    expect(result.quotes.noAsk).not.toBe(1 - result.quotes.yesBid!);
  });

  it('prepares an exact sell IOC against the selected side bid', async () => {
    const result = await prepareHyperliquidOutcomeIoc(
      {
        ...orderInput({ limitPrice: '0.39', maxPriceImpactBps: 0 }),
        guard: {
          protocolId: 'hyperliquid-hip4-outcomes-testnet',
          outcomeId: 7,
          action: 'sell_yes',
        },
      },
      { fetcher: fetcher(), now: () => now }
    );

    expect(result.verdict).toBe('READY_TO_SIGN');
    expect(result.displayedBook).toMatchObject({
      selectedSideQuote: 0.39,
      marketableSide: 'bid',
      limitImpactBps: 0,
      fullDepthAssessed: false,
    });
    expect(result.unsignedExchangeEnvelope?.action.orders[0]).toMatchObject({
      a: 100_000_070,
      b: false,
      p: '0.39',
      s: '1',
    });
  });

  it('fails closed when decimal multiplication exceeds the notional cap beyond Number precision', async () => {
    const result = await prepareHyperliquidOutcomeIoc(
      orderInput({
        limitPrice: '0.10000000000000001',
        size: '10000000000',
        maxNotionalUsd: 1_000_000_000,
        maxPriceImpactBps: 10_000,
      }),
      { fetcher: fetcher({ yes: ['0.09', '0.1'] }), now: () => now }
    );

    expect(result.verdict).toBe('BLOCK');
    expect(result.blockingReasons).toContain('IOC limit notional exceeds maxNotionalUsd.');
    expect(result.unsignedExchangeEnvelope).toBeNull();
  });

  it('rejects ambiguous duplicate machine-readable metadata keys', async () => {
    await expect(
      assessHyperliquidOutcomeGuard(
        { protocolId: 'hyperliquid-hip4-outcomes-testnet', outcomeId: 7, action: 'buy_yes' },
        {
          fetcher: fetcher({
            description:
              'class:priceBinary|class:eventBinary|underlying:BTC|expiry:20270101-0000|targetPrice:100000',
          }),
          now: () => now,
        }
      )
    ).rejects.toThrow('repeats class');
  });
});
