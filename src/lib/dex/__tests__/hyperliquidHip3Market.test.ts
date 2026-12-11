import { getHyperliquidHip3MarketEvidence } from '../hyperliquidHip3Market';

const now = Date.parse('2026-12-03T00:00:00.000Z');
const dex = {
  name: 'test',
  fullName: 'Test DEX',
  deployer: `0x${'a'.repeat(40)}`,
  oracleUpdater: `0x${'b'.repeat(40)}`,
};

function fetcher(): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { type: string; dex?: string; coin?: string };
    if (request.type === 'perpDexs')
      return new Response(JSON.stringify([null, dex]), { status: 200 });
    if (request.type === 'metaAndAssetCtxs')
      return new Response(
        JSON.stringify([
          {
            collateralToken: 0,
            universe: [{ name: 'ABC', szDecimals: 2, maxLeverage: 5, marginTableId: 20 }],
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
      marginTierDetailsAvailable: false,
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
