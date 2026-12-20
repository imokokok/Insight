import { z } from 'zod';

const ENDPOINT = 'https://api.jup.ag/lend/v1/borrow/vaults';
const publicKey = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const rawInteger = z.string().regex(/^\d{1,40}$/);
const market = z.enum(['main', 'ethena']);
const token = z.object({
  address: publicKey,
  chainId: z.literal('solana'),
  decimals: z.number().int().min(0).max(18),
  symbol: z.string().min(1).max(64),
  price: z
    .string()
    .regex(/^\d{1,20}(?:\.\d{1,20})?$/)
    .optional(),
});
const vault = z.object({
  id: z.number().int().positive().safe(),
  address: publicKey,
  supplyToken: token,
  borrowToken: token,
  totalSupply: rawInteger,
  totalBorrow: rawInteger,
  collateralFactor: rawInteger,
  liquidationThreshold: rawInteger,
  borrowRate: rawInteger,
  supplyRate: rawInteger.optional(),
  withdrawable: rawInteger.optional(),
  borrowable: rawInteger.optional(),
  oracleTimestamp: z.number().int().nonnegative().safe().optional(),
  totalPositions: z.number().int().nonnegative().safe().optional(),
});
const catalog = z.array(z.unknown()).max(1000);

export interface JupiterBorrowMarketSelection {
  market: z.infer<typeof market>;
  vaultId: number;
  collateralMint: string;
  debtMint: string;
}

function parseSelection(selection: JupiterBorrowMarketSelection) {
  return z
    .object({
      market,
      vaultId: z.number().int().positive().safe(),
      collateralMint: publicKey,
      debtMint: publicKey,
    })
    .parse(selection);
}

/** Preserve provider units and distinguish collateral from debt in a borrow vault. */
export function describeJupiterBorrowMarket(
  payload: unknown,
  selection: JupiterBorrowMarketSelection
) {
  const selected = parseSelection(selection);
  const matches = catalog
    .parse(payload)
    .filter(
      (row) => typeof row === 'object' && row !== null && 'id' in row && row.id === selected.vaultId
    );
  if (matches.length !== 1) throw new Error('JUPITER_BORROW_VAULT_NOT_UNIQUE');
  const data = vault.parse(matches[0]);
  if (
    data.supplyToken.address !== selected.collateralMint ||
    data.borrowToken.address !== selected.debtMint ||
    selected.collateralMint === selected.debtMint
  ) {
    throw new Error('JUPITER_BORROW_ASSET_MISMATCH');
  }
  return {
    market: selected.market,
    vaultId: data.id,
    vaultAddress: data.address,
    collateral: data.supplyToken,
    debt: data.borrowToken,
    totalSupplyRaw: data.totalSupply,
    totalBorrowRaw: data.totalBorrow,
    collateralFactorRaw: data.collateralFactor,
    liquidationThresholdRaw: data.liquidationThreshold,
    borrowRateRaw: data.borrowRate,
    supplyRateRaw: data.supplyRate ?? null,
    withdrawableRaw: data.withdrawable ?? null,
    borrowableRaw: data.borrowable ?? null,
    oracleTimestampRaw: data.oracleTimestamp ?? null,
    totalPositions: data.totalPositions ?? null,
    source: ENDPOINT,
  };
}

async function readBody(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('JUPITER_BORROW_HTTP_ERROR');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8_000_000) throw new Error('JUPITER_BORROW_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/** Read a single borrow vault from Jupiter's market catalog. */
export async function readJupiterBorrowMarket(
  selection: JupiterBorrowMarketSelection,
  apiKey: string,
  fetcher: typeof fetch = fetch
) {
  const selected = parseSelection(selection);
  if (!apiKey.trim()) throw new Error('JUPITER_BORROW_API_KEY_REQUIRED');
  const url = new URL(ENDPOINT);
  url.searchParams.set('market', selected.market);
  const response = await fetcher(url, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  return {
    ...describeJupiterBorrowMarket(await readBody(response), selected),
    retrievedAt: new Date().toISOString(),
  };
}
