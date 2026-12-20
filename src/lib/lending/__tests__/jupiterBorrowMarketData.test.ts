import { describeJupiterBorrowMarket, readJupiterBorrowMarket } from '../jupiterBorrowMarketData';

const collateralMint = 'So11111111111111111111111111111111111111112';
const debtMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const selection = { market: 'main' as const, vaultId: 1, collateralMint, debtMint };
const vault = {
  id: 1,
  address: 'nMzVs8GiXMVUENEwkev7JZfDcCENmz18ScheeVRdnb1',
  supplyToken: { address: collateralMint, chainId: 'solana', symbol: 'WSOL', decimals: 9 },
  borrowToken: { address: debtMint, chainId: 'solana', symbol: 'USDC', decimals: 6 },
  totalSupply: '1953931136795475',
  totalBorrow: '61778760293506',
  collateralFactor: '800',
  liquidationThreshold: '850',
  borrowRate: '471',
};

test('preserves vault units and asset roles', () => {
  expect(describeJupiterBorrowMarket([vault], selection)).toMatchObject({
    market: 'main',
    vaultId: 1,
    collateral: { address: collateralMint },
    debt: { address: debtMint },
    totalBorrowRaw: '61778760293506',
    collateralFactorRaw: '800',
    oracleTimestampRaw: null,
  });
  expect(() => describeJupiterBorrowMarket([vault, vault], selection)).toThrow('NOT_UNIQUE');
  expect(() =>
    describeJupiterBorrowMarket([vault], { ...selection, debtMint: collateralMint })
  ).toThrow('ASSET_MISMATCH');
  expect(() => describeJupiterBorrowMarket([{ ...vault, totalBorrow: '-1' }], selection)).toThrow();
});

test('requests the selected market without exposing the API key in results', async () => {
  const fetcher: typeof fetch = async (url, options) => {
    expect(String(url)).toContain('/borrow/vaults?market=main');
    expect(options?.headers).toEqual({ 'x-api-key': 'test-key' });
    let sent = false;
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: Buffer.from(JSON.stringify([vault])) };
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response;
  };
  const result = await readJupiterBorrowMarket(selection, 'test-key', fetcher);
  expect(result.vaultId).toBe(1);
  expect(JSON.stringify(result)).not.toContain('test-key');
  await expect(readJupiterBorrowMarket(selection, '', fetcher)).rejects.toThrow('API_KEY_REQUIRED');
});
