import {
  getHyperliquidHip3MarketCatalog,
  listHyperliquidHip3Dexes,
} from '../hyperliquidHip3Catalog';

const dexes = [
  null,
  { name: 'xyz', fullName: 'XYZ Markets', deployer: `0x${'1'.repeat(40)}`, oracleUpdater: null },
  { name: 'abc', fullName: 'ABC Markets' },
];

function fetcher(options: { misalign?: boolean; calls?: string[] } = {}): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { type: string; dex?: string };
    options.calls?.push(body.type);
    if (body.type === 'perpDexs') return new Response(JSON.stringify(dexes), { status: 200 });
    const universe = [
      {
        name: 'xyz:TSLA',
        szDecimals: 3,
        maxLeverage: 10,
        marginMode: 'strictIsolated',
        onlyIsolated: true,
        growthMode: 'enabled',
      },
      { name: 'xyz:NVDA', szDecimals: 3, maxLeverage: 10, marginMode: 'noCross', isDelisted: true },
    ];
    const contexts = [
      {
        markPx: '100',
        oraclePx: '99',
        funding: '-0.0001',
        openInterest: '10',
        dayNtlVlm: '200',
        impactPxs: ['99.9', '100.1'],
      },
      {
        markPx: '50',
        oraclePx: '50',
        funding: '0',
        openInterest: '0',
        dayNtlVlm: '0',
        impactPxs: null,
      },
    ];
    return new Response(
      JSON.stringify([
        { universe, marginTables: [] },
        options.misalign ? contexts.slice(0, 1) : contexts,
      ]),
      { status: 200 }
    );
  };
}

describe('Hyperliquid HIP-3 catalog', () => {
  it('lists only builder DEXes with one lightweight Info call', async () => {
    const calls: string[] = [];
    const result = await listHyperliquidHip3Dexes({ fetcher: fetcher({ calls }) });
    expect(calls).toEqual(['perpDexs']);
    expect(result.dexes).toHaveLength(2);
    expect(result.dexes[0]).toMatchObject({
      name: 'xyz',
      dexIndex: 1,
      assessmentAvailable: true,
      status: 'REVIEW_REQUIRED',
    });
  });

  it('pages aligned per-market contexts without reading individual books', async () => {
    const calls: string[] = [];
    const result = await getHyperliquidHip3MarketCatalog({
      dex: 'xyz',
      offset: 0,
      limit: 1,
      now: () => Date.parse('2026-12-04T00:00:00Z'),
      fetcher: fetcher({ calls }),
    });
    expect(calls).toEqual(['perpDexs', 'metaAndAssetCtxs']);
    expect(result.pagination).toMatchObject({ offset: 0, limit: 1, total: 2, hasMore: true });
    expect(result.markets[0]).toMatchObject({
      coin: 'TSLA',
      qualifiedCoin: 'xyz:TSLA',
      marketIndex: 0,
      assetIndex: 110_000,
      assessmentAvailable: true,
      assessmentOracleChainId: 56,
      onlyIsolated: true,
      marginMode: 'strictIsolated',
      markOracleDeviationBps: expect.any(Number),
      fundingRate: -0.0001,
      impactPrices: [99.9, 100.1],
      status: 'REVIEW_REQUIRED',
    });

    const page = await getHyperliquidHip3MarketCatalog({
      dex: 'xyz',
      offset: 1,
      limit: 1,
      now: () => Date.parse('2026-12-04T00:00:00Z'),
      fetcher: fetcher(),
    });
    expect(page.markets[0]).toMatchObject({
      coin: 'NVDA',
      assetIndex: 110_001,
      status: 'MARKET_DELISTED',
    });
  });

  it('fails closed when market metadata and context arrays do not align', async () => {
    await expect(
      getHyperliquidHip3MarketCatalog({
        dex: 'xyz',
        offset: 0,
        limit: 10,
        fetcher: fetcher({ misalign: true }),
      })
    ).rejects.toThrow('do not align');
  });
});
