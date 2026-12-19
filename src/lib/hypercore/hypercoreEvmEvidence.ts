import { createPublicClient, http, toHex, type Hex } from 'viem';

/** HyperEVM production RPC and the documented L1 read precompile addresses. */
export const HYPERCORE_EVM_RPC = 'https://rpc.hyperliquid.xyz/evm';
export const HYPERCORE_CHAIN_ID = 999;
export const HYPERCORE_L1_READ = {
  markPx: '0x0000000000000000000000000000000000000806',
  oraclePx: '0x0000000000000000000000000000000000000807',
  spotPx: '0x0000000000000000000000000000000000000808',
  l1BlockNumber: '0x0000000000000000000000000000000000000809',
  spotInfo: '0x000000000000000000000000000000000000080b',
  tokenInfo: '0x000000000000000000000000000000000000080C',
  bbo: '0x000000000000000000000000000000000000080e',
  borrowLendReserveState: '0x0000000000000000000000000000000000000812',
} as const;

export const HYPERCORE_RESERVE_METHOD =
  'eth_call L1Read.borrowLendReserveState(uint64) at pinned HyperEVM block';
export const HYPERCORE_RESERVE_SCHEMA = 'hypercore-l1-borrow-lend-reserve-v1';

type DecodedReserve = {
  borrowYearlyRateBps: string;
  supplyYearlyRateBps: string;
  balanceRaw: string;
  utilizationBps: string;
  oraclePxRaw: string;
  ltvBps: string;
  totalSuppliedRaw: string;
  totalBorrowedRaw: string;
};

/** Decode BorrowLendReserveState's eight uint64 ABI words without losing precision. */
export function decodeHypercoreReserveState(result: Hex): DecodedReserve {
  const body = result.slice(2);
  if (body.length !== 8 * 64 || !/^[\da-fA-F]+$/.test(body)) {
    throw new Error('HYPERCORE_L1_READ_INVALID');
  }
  const words = Array.from({ length: 8 }, (_, index) =>
    BigInt(`0x${body.slice(index * 64, (index + 1) * 64)}`)
  );
  return {
    borrowYearlyRateBps: words[0]!.toString(),
    supplyYearlyRateBps: words[1]!.toString(),
    balanceRaw: words[2]!.toString(),
    utilizationBps: words[3]!.toString(),
    oraclePxRaw: words[4]!.toString(),
    ltvBps: words[5]!.toString(),
    totalSuppliedRaw: words[6]!.toString(),
    totalBorrowedRaw: words[7]!.toString(),
  };
}

/** Read HyperCore native reserve state from the production EVM precompile at one block. */
export async function readHypercoreReserveAtPinnedBlock(tokenIndex: number) {
  if (!Number.isSafeInteger(tokenIndex) || tokenIndex < 0) {
    throw new Error('HYPERCORE_TOKEN_INDEX_INVALID');
  }
  const client = createPublicClient({
    transport: http(HYPERCORE_EVM_RPC, { timeout: 8_000, retryCount: 0 }),
  });
  if ((await client.getChainId()) !== HYPERCORE_CHAIN_ID) {
    throw new Error('HYPERCORE_CHAIN_MISMATCH');
  }
  const block = await client.getBlock({ blockTag: 'latest' });
  if (!block.hash) throw new Error('HYPERCORE_BLOCK_HASH_MISSING');
  const callResult = await client.call({
    to: HYPERCORE_L1_READ.borrowLendReserveState,
    data: toHex(BigInt(tokenIndex), { size: 32 }),
    blockNumber: block.number,
  });
  if (!callResult) throw new Error('HYPERCORE_L1_READ_EMPTY');
  const result = callResult as unknown as Hex;
  return {
    chainId: HYPERCORE_CHAIN_ID,
    tokenIndex,
    precompile: HYPERCORE_L1_READ.borrowLendReserveState,
    method: HYPERCORE_RESERVE_METHOD,
    schemaVersion: HYPERCORE_RESERVE_SCHEMA,
    blockNumber: block.number.toString(),
    blockHash: block.hash,
    blockTimestamp: new Date(Number(block.timestamp) * 1_000).toISOString(),
    result,
    ...decodeHypercoreReserveState(result),
    retrievedAt: new Date().toISOString(),
  };
}
