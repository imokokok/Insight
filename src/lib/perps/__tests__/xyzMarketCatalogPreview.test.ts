import { parseXyzCatalogPreview, previewXyzCatalog } from '../xyzMarketCatalogPreview';

const context = { markPx: '100', oraclePx: '101', dayNtlVlm: '1000', openInterest: '12' };
const payload = [
  { universe: [{ name: 'xyz:SP500' }, { name: 'xyz:BRENTOIL', isDelisted: true }] },
  [context, { ...context, markPx: '90' }],
];

test('reports listed, delisted and absent markets without treating venue prices as independent', () => {
  expect(parseXyzCatalogPreview(payload, ['SP500', 'BRENTOIL', 'XYZ100'])).toEqual([
    {
      symbol: 'SP500',
      status: 'listed',
      market: 'xyz:SP500',
      catalogIndex: 0,
      markPrice: '100',
      venueOraclePrice: '101',
      volume24hUsd: '1000',
      openInterestBase: '12',
    },
    {
      symbol: 'BRENTOIL',
      status: 'delisted',
      market: 'xyz:BRENTOIL',
      catalogIndex: 1,
      markPrice: '90',
      venueOraclePrice: '101',
      volume24hUsd: '1000',
      openInterestBase: '12',
    },
    { symbol: 'XYZ100', status: 'not-listed' },
  ]);
});

test('rejects inconsistent and duplicate catalog entries', () => {
  expect(() => parseXyzCatalogPreview([payload[0], []], ['SP500'])).toThrow('LENGTH_MISMATCH');
  expect(() =>
    parseXyzCatalogPreview(
      [{ universe: [{ name: 'xyz:SP500' }, { name: 'xyz:SP500' }] }, [context, context]],
      ['SP500']
    )
  ).toThrow('MARKET_AMBIGUOUS');
});

test('requests the xyz catalog once and preserves retrieval time', async () => {
  const fetcher: typeof fetch = async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({ type: 'metaAndAssetCtxs', dex: 'xyz' });
    return { ok: true, text: async () => JSON.stringify(payload) } as unknown as Response;
  };
  await expect(previewXyzCatalog(['SP500'], fetcher)).resolves.toMatchObject({
    source: 'hyperliquid-xyz',
    observedAt: null,
    retrievedAt: expect.any(String),
    markets: [{ symbol: 'SP500', status: 'listed' }],
  });
});
