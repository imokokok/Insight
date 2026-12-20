import { getHyperliquidHip3MarketEvidence } from '../hyperliquidHip3Market';

const now = Date.parse('2026-12-03T00:00:00.000Z');
const dex = {
  name: 'test',
  fullName: 'Test DEX',
  deployer: `0x${'a'.repeat(40)}`,
  oracleUpdater: `0x${'b'.repeat(40)}`,
};

function fetcher(
  options: {
    marginTableId?: number;
    marginTables?: unknown;
    isDelisted?: boolean;
    bookUnavailable?: boolean;
  } = {}
): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { type: string; dex?: string; coin?: string };
    if (request.type === 'perpDexs')
      return new Response(JSON.stringify([null, dex]), { status: 200 });
    if (request.type === 'metaAndAssetCtxs')
      return new Response(
        JSON.stringify([
          {
            collateralToken: 0,
            universe: [
              {
                name: 'ABC',
                szDecimals: 2,
                maxLeverage: 5,
                marginTableId: options.marginTableId ?? 20,
                ...(options.isDelisted === undefined ? {} : { isDelisted: options.isDelisted }),
              },
            ],
            marginTables: options.marginTables ?? [],
          },
          [
            {
              markPx: '101',
              oraclePx: '100',
              funding: '0.001',
              openInterest: '12',
              dayNtlVlm: '345',
            },
          ],
        ]),
        { status: 200 }
      );
    if (options.bookUnavailable) return new Response('unavailable', { status: 503 });
    return new Response(
      JSON.stringify({
        coin: request.coin,
        time: now,
        levels: [
          [
            { px: '100', sz: '2' },
            { px: '99', sz: '4' },
          ],
          [
            { px: '101', sz: '3' },
            { px: '102', sz: '5' },
          ],
        ],
      }),
      { status: 200 }
    );
  };
}

describe('Hyperliquid HIP-3 market evidence', () => {
  it('resolves the builder DEX, market index, asset id and current book as review-required evidence', async () => {
    const result = await getHyperliquidHip3MarketEvidence({
      dex: 'test',
      coin: 'ABC',
      fetcher: fetcher(),
      now: () => now,
    });

    expect(result.status).toBe('REVIEW_REQUIRED');
    expect(result.dex).toMatchObject({ name: 'test', dexIndex: 1 });
    expect(result.market).toMatchObject({
      coin: 'ABC',
      qualifiedCoin: 'test:ABC',
      assetIndex: 110_000,
      marketIndex: 0,
      sizeDecimals: 2,
      maxLeverage: 5,
      marginTableId: 20,
      collateralToken: 0,
      isDelisted: false,
      tradingStatus: 'unverified',
      tradingStatusSource: 'hyperliquid-info-metaAndAssetCtxs',
      tradingStatusObservedAt: new Date(now).toISOString(),
      marginTiers: [{ lowerBoundUsd: 0, maxLeverage: 20 }],
      marginTierDetailsAvailable: true,
    });
    expect(result.book).toMatchObject({
      bestBid: 100,
      bestAsk: 101,
      depth: {
        maxLevelsAssessed: 20,
        bidLevelsAssessed: 2,
        askLevelsAssessed: 2,
        bidVisibleNotional: 596,
        askVisibleNotional: 813,
        bidTruncated: false,
        askTruncated: false,
      },
    });
  });

  it('surfaces the venue halt/delist status instead of treating it as missing evidence', async () => {
    await expect(
      getHyperliquidHip3MarketEvidence({
        dex: 'test',
        coin: 'ABC',
        fetcher: fetcher({ isDelisted: true, bookUnavailable: true }),
        now: () => now,
      })
    ).rejects.toMatchObject({
      tradingStatus: 'halted_or_delisted',
      tradingStatusObservedAt: new Date(now).toISOString(),
    });
  });

  it('resolves complete explicit margin tiers and rejects incomplete or malformed tables', async () => {
    const explicit = await getHyperliquidHip3MarketEvidence({
      dex: 'test',
      coin: 'ABC',
      fetcher: fetcher({
        marginTableId: 60,
        marginTables: [
          [
            60,
            {
              description: 'tiered',
              marginTiers: [
                { lowerBound: '0.0', maxLeverage: 10 },
                { lowerBound: '100000.0', maxLeverage: 4 },
              ],
            },
          ],
        ],
      }),
      now: () => now,
    });
    expect(explicit.market).toMatchObject({
      marginTiers: [
        { lowerBoundUsd: 0, maxLeverage: 10 },
        { lowerBoundUsd: 100_000, maxLeverage: 4 },
      ],
      marginTierDetailsAvailable: true,
    });

    for (const marginTables of [
      [],
      [[60, { description: 'invalid', marginTiers: [{ lowerBound: '1000', maxLeverage: 4 }] }]],
      [
        [
          60,
          {
            description: 'unordered',
            marginTiers: [
              { lowerBound: '0', maxLeverage: 4 },
              { lowerBound: '1000', maxLeverage: 5 },
            ],
          },
        ],
      ],
    ]) {
      const incomplete = await getHyperliquidHip3MarketEvidence({
        dex: 'test',
        coin: 'ABC',
        fetcher: fetcher({ marginTableId: 60, marginTables }),
        now: () => now,
      });
      expect(incomplete.market).toMatchObject({
        marginTiers: null,
        marginTierDetailsAvailable: false,
      });
      expect(incomplete.reviewRequirements).toContain(
        'The complete margin tier schedule could not be resolved from the venue metadata.'
      );
    }
  });

  it('fails closed when the DEX-qualified book does not match the requested market', async () => {
    const mismatch: typeof fetch = async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { type: string; coin?: string };
      if (request.type === 'perpDexs')
        return new Response(JSON.stringify([null, dex]), { status: 200 });
      if (request.type === 'metaAndAssetCtxs')
        return new Response(
          JSON.stringify([
            { collateralToken: 0, universe: [{ name: 'ABC', szDecimals: 2, maxLeverage: 5 }] },
            [
              {
                markPx: '101',
                oraclePx: '100',
                funding: '0.001',
                openInterest: '12',
                dayNtlVlm: '345',
              },
            ],
          ]),
          { status: 200 }
        );
      return new Response(
        JSON.stringify({
          coin: 'other:ABC',
          time: now,
          levels: [[{ px: '100', sz: '2' }], [{ px: '101', sz: '3' }]],
        }),
        { status: 200 }
      );
    };
    await expect(
      getHyperliquidHip3MarketEvidence({
        dex: 'test',
        coin: 'ABC',
        fetcher: mismatch,
        now: () => now,
      })
    ).rejects.toThrow('identity does not match');
  });

  it('fails closed when the exchange returns unsorted depth', async () => {
    const unsorted: typeof fetch = async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { type: string; coin?: string };
      if (request.type === 'perpDexs')
        return new Response(JSON.stringify([null, dex]), { status: 200 });
      if (request.type === 'metaAndAssetCtxs')
        return new Response(
          JSON.stringify([
            { collateralToken: 0, universe: [{ name: 'ABC', szDecimals: 2, maxLeverage: 5 }] },
            [
              {
                markPx: '101',
                oraclePx: '100',
                funding: '0.001',
                openInterest: '12',
                dayNtlVlm: '345',
              },
            ],
          ]),
          { status: 200 }
        );
      return new Response(
        JSON.stringify({
          coin: request.coin,
          time: now,
          levels: [
            [
              { px: '99', sz: '2' },
              { px: '100', sz: '3' },
            ],
            [{ px: '101', sz: '3' }],
          ],
        }),
        { status: 200 }
      );
    };
    await expect(
      getHyperliquidHip3MarketEvidence({
        dex: 'test',
        coin: 'ABC',
        fetcher: unsorted,
        now: () => now,
      })
    ).rejects.toThrow('not price ordered');
  });
});
