import { z } from 'zod';

// Jupiter Lend Earn catalog, documented at developers.jup.ag/docs/api-reference/lend/earn/tokens.
const ENDPOINT = 'https://api.jup.ag/lend/v1/earn/tokens';
const MINT = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const INTEGER = z.string().regex(/^\d{1,40}$/);
const DECIMAL = z.string().regex(/^\d{1,20}(?:\.\d{1,20})?$/);
const Token = z.object({
  id: z.number().int().positive(),
  address: MINT,
  assetAddress: MINT,
  decimals: z.number().int().min(0).max(18),
  asset: z.object({ address: MINT, decimals: z.number().int().min(0).max(18) }),
  totalAssets: INTEGER,
  totalSupply: INTEGER,
  convertToAssets: DECIMAL,
  supplyRate: DECIMAL,
  rewardsRate: DECIMAL,
  totalRate: DECIMAL,
  liquiditySupplyData: z.object({
    supply: INTEGER,
    withdrawable: INTEGER,
    lastUpdateTimestamp: INTEGER,
  }),
});
const Catalog = z.array(Token).max(1000);

async function readCatalogBody(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('JUPITER_LEND_HTTP_ERROR');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2_000_000) throw new Error('JUPITER_LEND_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/** Provider-reported Earn data for a single underlying mint. Rates retain API units. */
export async function readJupiterLendEarnMarket(
  assetMint: string,
  apiKey: string,
  fetcher: typeof fetch = fetch
) {
  MINT.parse(assetMint);
  if (!apiKey.trim()) throw new Error('JUPITER_LEND_API_KEY_REQUIRED');
  const response = await fetcher(ENDPOINT, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(8_000),
    cache: 'no-store',
  });
  const catalog = Catalog.parse(await readCatalogBody(response));
  const matches = catalog.filter((token) => token.assetAddress === assetMint);
  if (matches.length !== 1) throw new Error('JUPITER_LEND_MARKET_NOT_UNIQUE');
  const token = matches[0]!;
  if (token.asset.address !== assetMint) throw new Error('JUPITER_LEND_ASSET_MISMATCH');
  return {
    marketId: token.id,
    shareMint: token.address,
    assetMint,
    assetDecimals: token.asset.decimals,
    shareDecimals: token.decimals,
    totalAssetsRaw: token.totalAssets,
    totalSupplyRaw: token.totalSupply,
    convertToAssets: token.convertToAssets,
    supplyRate: token.supplyRate,
    rewardsRate: token.rewardsRate,
    totalRate: token.totalRate,
    liquiditySupplyRaw: token.liquiditySupplyData.supply,
    withdrawableRaw: token.liquiditySupplyData.withdrawable,
    reserveLastUpdateTimestamp: token.liquiditySupplyData.lastUpdateTimestamp,
    retrievedAt: new Date().toISOString(),
    source: ENDPOINT,
    evidenceStatus: 'SOURCE_REPORTED' as const,
  };
}
