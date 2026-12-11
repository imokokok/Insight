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
  options: {
    name?: string;
    description?: string;
    sideNames?: [string, string];
    yes?: [string, string];
    no?: [string, string];
    urls?: string[];
    depthLevels?: number;
  } = {}
): typeof fetch {
  return async (url, init) => {
    options.urls?.push(String(url));
    const request = JSON.parse(String(init?.body)) as { type: string; coin?: string };
    if (request.type === 'outcomeMeta') {
      return new Response(
        JSON.stringify({
          outcomes: [
            {
              ...metadata.outcomes[0],
              name: options.name ?? metadata.outcomes[0].name,
              description: options.description ?? metadata.outcomes[0].description,
              sideSpecs: (options.sideNames ?? ['Yes', 'No']).map((name) => ({ name })),
            },
          ],
        }),
        { status: 200 }
      );
    }
    const side =
      request.coin === '#70' ? (options.yes ?? ['0.39', '0.41']) : (options.no ?? ['0.57', '0.59']);
    const depthLevels = options.depthLevels ?? 1;
    return new Response(
      JSON.stringify({
        coin: request.coin,
        time: now,
        levels: [
          Array.from({ length: depthLevels }, (_, index) => ({
            px: (Number(side[0]) - index * 0.001).toFixed(3),
            sz: '20',
          })),
          Array.from({ length: depthLevels }, (_, index) => ({
            px: (Number(side[1]) + index * 0.001).toFixed(3),
            sz: '20',
          })),
        ],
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

  it('reads custom two-sided outcomes by actual side index and keeps them review-only', async () => {
    const result = await assessHyperliquidOutcomeGuard(
      { protocolId: 'hyperliquid-hip4-outcomes-testnet', outcomeId: 7, action: 'buy_side_0' },
      {
        fetcher: fetcher({
          sideNames: ['Team A', 'Team B'],
          name: 'template:eventBinary',
          description: 'class:eventBinary|event:championship',
        }),
        now: () => now,
      }
    );
    expect(result.verdict).toBe('CAUTION');
    expect(result.market).toMatchObject({
      sideNames: ['Team A', 'Team B'],
      supportedSettlementProfile: false,
      yesAssetId: null,
      noAssetId: null,
    });
    expect(result.quotes).toMatchObject({
      selectedSideIndex: 0,
      selectedSideName: 'Team A',
      selectedSideAsk: 0.41,
      selectedSideAssetId: 100_000_070,
      yesAsk: null,
      noAsk: null,
    });
    const preflight = await prepareHyperliquidOutcomeIoc(
      {
        ...orderInput(),
        guard: {
          protocolId: 'hyperliquid-hip4-outcomes-testnet',
          outcomeId: 7,
          action: 'buy_side_0',
        },
      },
      {
        fetcher: fetcher({
          sideNames: ['Team A', 'Team B'],
          name: 'template:eventBinary',
          description: 'class:eventBinary|event:championship',
        }),
        now: () => now,
      }
    );
    expect(preflight.verdict).toBe('BLOCK');
    expect(preflight.blockingReasons).toContain(
      'The settlement template is not in the reviewed profile.'
    );
  });

  it('prepares an exact sell IOC against the selected side bid', async () => {
    const urls: string[] = [];
    const result = await prepareHyperliquidOutcomeIoc(
      {
        ...orderInput({ limitPrice: '0.39', maxPriceImpactBps: 0 }),
        guard: {
          protocolId: 'hyperliquid-hip4-outcomes-testnet',
          outcomeId: 7,
          action: 'sell_yes',
        },
      },
      { fetcher: fetcher({ urls }), now: () => now }
    );

    expect(result.verdict).toBe('READY_TO_SIGN');
    expect(result.displayedBook).toMatchObject({
      selectedSideQuote: 0.39,
      marketableSide: 'bid',
      limitImpactBps: 0,
      depthAssessment: {
        levelsAssessed: 1,
        availableSize: '20',
        requestedSize: '1',
        fullyCoversRequestedSize: true,
        estimatedVwap: 0.39,
        estimatedImpactBps: 0,
      },
      visibleDepthCoversSize: true,
      fullDepthAssessed: false,
    });
    expect(result.unsignedExchangeEnvelope?.action.orders[0]).toMatchObject({
      a: 100_000_070,
      b: false,
      p: '0.39',
      s: '1',
    });
    expect(urls).toHaveLength(3);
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

  it('reads a template binaryPrice outcome from the selected mainnet endpoint and retains its TWAP rule', async () => {
    const urls: string[] = [];
    const result = await assessHyperliquidOutcomeGuard(
      { protocolId: 'hyperliquid-hip4-outcomes-mainnet', outcomeId: 7, action: 'buy_yes' },
      {
        fetcher: fetcher({
          name: 'template:binaryPrice',
          description:
            'perp:BTC|priceDescription:mark|seconds:3600|threshold:100000|time:20270101-0000',
          sideNames: ['template:Yes', 'template:No'],
          urls,
        }),
        now: () => now,
      }
    );

    expect(result.scope.network).toBe('hyperliquid:mainnet');
    expect(result.market).toMatchObject({
      templateClass: 'template:binaryPrice',
      underlying: 'BTC',
      expiry: '20270101-0000',
      targetPrice: 100000,
      settlementRule: 'perp_seconds_twap_ending_at_time',
      settlementSeconds: 3600,
      priceDescription: 'mark',
      yesAssetId: 100000070,
      noAssetId: 100000071,
    });
    expect(result.verdict).toBe('CAUTION');
    expect(new Set(urls)).toEqual(new Set(['https://api.hyperliquid.xyz/info']));
    expect(urls).toHaveLength(3);
  });

  it('supports recurring priceBucket outcomes only with an ordered threshold pair and index 0 through 2', async () => {
    const result = await assessHyperliquidOutcomeGuard(
      { protocolId: 'hyperliquid-hip4-outcomes-mainnet', outcomeId: 7, action: 'buy_yes' },
      {
        fetcher: fetcher({
          description:
            'class:priceBucket|underlying:BTC|expiry:20270101-0000|priceThresholds:60000,70000|index:1',
        }),
        now: () => now,
      }
    );

    expect(result.verdict).toBe('CAUTION');
    expect(result.market).toMatchObject({
      templateClass: 'priceBucket',
      settlementRule: 'perp_mark_at_expiry_bucket',
      bucketIndex: 1,
      priceThresholds: { lower: 60000, upper: 70000 },
      targetPrice: null,
    });

    const unsupported = await assessHyperliquidOutcomeGuard(
      { protocolId: 'hyperliquid-hip4-outcomes-mainnet', outcomeId: 7, action: 'buy_yes' },
      {
        fetcher: fetcher({
          description:
            'class:priceBucket|underlying:BTC|expiry:20270101-0000|priceThresholds:70000,60000|index:3',
        }),
        now: () => now,
      }
    );
    expect(unsupported.verdict).toBe('CAUTION');
    expect(unsupported.market.supportedSettlementProfile).toBe(false);
    expect(unsupported.quotes.source).toBe('hyperliquid-info-l2Book');
  });

  it('blocks an IOC when the bounded visible levels cannot cover its exact requested size', async () => {
    const result = await prepareHyperliquidOutcomeIoc(
      orderInput({ size: '21', maxNotionalUsd: 100, maxPriceImpactBps: 100 }),
      { fetcher: fetcher(), now: () => now }
    );
    expect(result.verdict).toBe('BLOCK');
    expect(result.displayedBook.depthAssessment).toMatchObject({
      availableSize: '20',
      fullyCoversRequestedSize: false,
    });
    expect(result.unsignedExchangeEnvelope).toBeNull();
  });

  it('caps book work at 20 levels and reports that the full API depth was not inspected', async () => {
    const result = await prepareHyperliquidOutcomeIoc(orderInput(), {
      fetcher: fetcher({ depthLevels: 21 }),
      now: () => now,
    });
    expect(result.verdict).toBe('READY_TO_SIGN');
    expect(result.guard.quotes.selectedSideDepth).toMatchObject({
      asks: expect.arrayContaining([expect.objectContaining({ price: '0.410', size: '20' })]),
      truncated: { asks: true },
    });
    expect(result.guard.quotes.selectedSideDepth?.asks).toHaveLength(20);
    expect(result.displayedBook).toMatchObject({
      visibleDepthCoversSize: true,
      fullDepthAssessed: false,
    });
  });
});
