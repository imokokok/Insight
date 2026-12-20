import { ReadableStream } from 'node:stream/web';

import { readJupiterLendEarnMarket } from '../jupiterLendMarketData';

const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const token = {
  id: 1,
  address: 'So11111111111111111111111111111111111111112',
  assetAddress: mint,
  decimals: 6,
  asset: { address: mint, decimals: 6 },
  totalAssets: '12000000',
  totalSupply: '11000000',
  convertToAssets: '1.09',
  supplyRate: '0.025',
  rewardsRate: '0.035',
  totalRate: '0.06',
  liquiditySupplyData: { supply: '12000000', withdrawable: '5000000', lastUpdateTimestamp: '1234' },
};

function response(data: unknown): typeof fetch {
  return (async () =>
    ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(JSON.stringify(data)));
          controller.close();
        },
      }),
    }) as unknown as Response) as typeof fetch;
}

test('reads the matching provider-reported Earn market without converting raw amounts', async () => {
  const result = await readJupiterLendEarnMarket(mint, 'test-key', response([token]));
  expect(result.totalAssetsRaw).toBe('12000000');
  expect(result.evidenceStatus).toBe('SOURCE_REPORTED');
  expect(result.assetMint).toBe(mint);
});

test('rejects ambiguous and mismatched asset records', async () => {
  await expect(
    readJupiterLendEarnMarket(mint, 'test-key', response([token, token]))
  ).rejects.toThrow('MARKET_NOT_UNIQUE');
  await expect(
    readJupiterLendEarnMarket(
      mint,
      'test-key',
      response([{ ...token, asset: { ...token.asset, address: token.address } }])
    )
  ).rejects.toThrow('ASSET_MISMATCH');
});

test('requires a key before making requests', async () => {
  const fetcher = jest.fn();
  await expect(readJupiterLendEarnMarket(mint, '', fetcher)).rejects.toThrow('KEY_REQUIRED');
  expect(fetcher).not.toHaveBeenCalled();
});
