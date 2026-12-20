import type { Hex } from 'viem';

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
/** Reserve balance/supply words use 1e8 fixed point; oracle price words use 1e6. */
export const HYPERCORE_AMOUNT_SCALE = 100_000_000;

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

type RpcResponse<T> = {
  result?: T;
  error?: { message?: string };
};

type RpcBlock = {
  number?: string;
  hash?: string;
  timestamp?: string;
};

function hexWord(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}` as Hex;
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  let response: Response;
  try {
    response = await fetch(HYPERCORE_EVM_RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8_000),
      cache: 'no-store',
    });
  } catch {
    throw new Error('HYPERCORE_RPC_FETCH_FAILED');
  }
  if (!response.ok) throw new Error('HYPERCORE_RPC_HTTP_ERROR');
  const text = await response.text();
  if (text.length > 4_000_000) throw new Error('HYPERCORE_RPC_RESPONSE_TOO_LARGE');
  const body = JSON.parse(text) as RpcResponse<T>;
  if (body.error) {
    const message = String(body.error.message ?? '');
    if (/rate limit/i.test(message)) throw new Error('HYPERCORE_RPC_RATE_LIMITED');
    if (/timeout|timed out/i.test(message)) throw new Error('HYPERCORE_RPC_TIMEOUT');
    throw new Error('HYPERCORE_RPC_ERROR');
  }
  if (body.result === undefined || body.result === null) throw new Error('HYPERCORE_RPC_EMPTY');
  return body.result;
}

/** Read HyperCore native reserve state from the production EVM precompile at one block. */
export async function readHypercoreReserveAtPinnedBlock(tokenIndex: number) {
  if (!Number.isSafeInteger(tokenIndex) || tokenIndex < 0) {
    throw new Error('HYPERCORE_TOKEN_INDEX_INVALID');
  }
  const chainId = await rpc<string>('eth_chainId', []);
  if (!/^0x[\da-fA-F]+$/.test(chainId) || Number(BigInt(chainId)) !== HYPERCORE_CHAIN_ID) {
    throw new Error('HYPERCORE_CHAIN_MISMATCH');
  }
  const block = await rpc<RpcBlock>('eth_getBlockByNumber', ['latest', false]);
  if (
    !block.number ||
    !/^0x[\da-fA-F]+$/.test(block.number) ||
    !block.hash ||
    !/^0x[\da-fA-F]{64}$/.test(block.hash) ||
    !block.timestamp ||
    !/^0x[\da-fA-F]+$/.test(block.timestamp)
  ) {
    throw new Error('HYPERCORE_BLOCK_INVALID');
  }
  const callResult = await rpc<Hex>('eth_call', [
    {
      to: HYPERCORE_L1_READ.borrowLendReserveState,
      data: hexWord(BigInt(tokenIndex)),
    },
    block.number,
  ]);
  if (!/^0x[\da-fA-F]+$/.test(callResult)) throw new Error('HYPERCORE_L1_READ_INVALID');
  const result = callResult;
  return {
    chainId: HYPERCORE_CHAIN_ID,
    tokenIndex,
    precompile: HYPERCORE_L1_READ.borrowLendReserveState,
    method: HYPERCORE_RESERVE_METHOD,
    schemaVersion: HYPERCORE_RESERVE_SCHEMA,
    blockNumber: block.number,
    blockHash: block.hash,
    blockTimestamp: new Date(Number(BigInt(block.timestamp)) * 1_000).toISOString(),
    result,
    ...decodeHypercoreReserveState(result),
    retrievedAt: new Date().toISOString(),
  };
}
