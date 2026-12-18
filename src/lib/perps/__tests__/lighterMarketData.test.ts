import { ReadableStream } from 'node:stream/web';

import { readLighterPerpMarket } from '../lighterMarketData';

const market = {
  market_id: 1,
  symbol: 'BTC',
  market_type: 'perp',
  status: 'active',
  mark_price: '100',
  index_price: '99',
  open_interest: 12,
  default_initial_margin_fraction: 1000,
  maintenance_margin_fraction: 500,
  is_frozen: false,
};

function mockFetch(details: unknown, book: unknown): typeof fetch {
  return (async (url: URL | RequestInfo) => {
    const data = String(url).includes('orderBookDetails') ? details : book;
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(JSON.stringify(data)));
          controller.close();
        },
      }),
    } as unknown as Response;
  }) as typeof fetch;
}

const book = {
  code: 200,
  bids: [
    { price: '98', remaining_base_amount: '1' },
    { price: '97', remaining_base_amount: '2' },
  ],
  asks: [{ price: '102', remaining_base_amount: '1' }],
};

test('reads a selected perpetual and sorts its bounded book', async () => {
  const result = await readLighterPerpMarket(
    1,
    mockFetch({ code: 200, order_book_details: [market] }, book)
  );
  expect(result.symbol).toBe('BTC');
  expect(result.markPrice).toBe(100);
  expect(result.bids[0]?.price).toBe(98);
  expect(result.observedAt).toBeNull();
});

test('rejects mismatched, frozen and crossed markets', async () => {
  await expect(
    readLighterPerpMarket(2, mockFetch({ code: 200, order_book_details: [market] }, book))
  ).rejects.toThrow('NOT_FOUND');
  await expect(
    readLighterPerpMarket(
      1,
      mockFetch({ code: 200, order_book_details: [{ ...market, is_frozen: true }] }, book)
    )
  ).rejects.toThrow('INACTIVE');
  await expect(
    readLighterPerpMarket(
      1,
      mockFetch(
        { code: 200, order_book_details: [market] },
        {
          ...book,
          asks: [{ price: '90', remaining_base_amount: '1' }],
        }
      )
    )
  ).rejects.toThrow('BOOK_INVALID');
});
