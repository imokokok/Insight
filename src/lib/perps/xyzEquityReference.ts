import { decodeFunctionResult, encodeFunctionData, parseAbi } from 'viem';

import { usEquityCoreSession } from '../marketSessions/usEquityCoreSession.ts';

// Keep the RPC response bounded for both the web runtime and native Node imports.
async function readReferenceBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty reference response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error('Reference response exceeds its byte limit');
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const ABI = parseAbi([
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
]);

// Exact Chainlink deployments, verified against the directory and on-chain
// descriptions. The equity references are external spot cross-checks.
const FEEDS = {
  AAPL: [56, '0xb7Ed5bE7977d61E83534230f3256C021e0fae0B6'],
  AMZN: [56, '0x51d08ca89d3e8c12535BA8AEd33cDf2557ab5b2a'],
  TSLA: [56, '0xEEA2ae9c074E87596A85ABE698B2Afebc9B57893'],
  GOOGL: [56, '0xeDA73F8acb669274B15A977Cb0cdA57a84F18c2a'],
  NVDA: [56, '0xea5c2Cbb5cD57daC24E26180b19a929F3E9699B8'],
  COIN: [56, '0x2d1AB79D059e21aE519d88F978cAF39d74E31AEB'],
  XAU: [1, '0x214eD9Da11D2fbe465a6fc601a91E62EbEc1a0D6'],
  XAG: [1, '0x379589227b15F1a12195D3f2d90bBc9F31f95235'],
} as const;

export type XyzReferenceAsset = keyof typeof FEEDS;
export type XyzEquityAsset = Exclude<XyzReferenceAsset, 'XAU' | 'XAG'>;

const RPC: Record<1 | 56, readonly string[]> = {
  1: ['https://ethereum.publicnode.com', 'https://rpc.ankr.com/eth'],
  56: ['https://bsc-dataseed.binance.org', 'https://bsc.publicnode.com'],
};

export interface XyzChainlinkReference {
  asset: XyzReferenceAsset;
  chainId: 1 | 56;
  contractAddress: string;
  endpoint: string;
  priceUsd: number;
  observedAt: string;
  retrievedAt: string;
  rawPayload: string;
}

function resultFor(response: unknown, id: string): string {
  if (!Array.isArray(response)) throw new Error('Invalid RPC batch');
  const matches = response.filter((item) => item && typeof item === 'object' && item.id === id);
  const item = matches[0];
  if (
    matches.length !== 1 ||
    item.jsonrpc !== '2.0' ||
    item.error != null ||
    typeof item.result !== 'string' ||
    !/^0x[0-9a-f]+$/i.test(item.result)
  ) {
    throw new Error('Invalid RPC result');
  }
  return item.result;
}

/** Read one pinned feed in a bounded batch. Unavailable sources return null. */
export async function readXyzChainlinkReference(
  asset: XyzReferenceAsset,
  fetcher: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<XyzChainlinkReference | null> {
  if (!Object.hasOwn(FEEDS, asset) || !Number.isSafeInteger(nowMs)) return null;
  const [chainId, contractAddress] = FEEDS[asset];
  const methods = ['description', 'decimals', 'latestRoundData'] as const;
  const body = [
    { jsonrpc: '2.0', id: 'chain', method: 'eth_chainId', params: [] },
    ...methods.map((method) => ({
      jsonrpc: '2.0',
      id: method,
      method: 'eth_call',
      params: [
        { to: contractAddress, data: encodeFunctionData({ abi: ABI, functionName: method }) },
        'latest',
      ],
    })),
  ];
  for (const endpoint of RPC[chainId]) {
    try {
      const response = await fetcher(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
        cache: 'no-store',
      });
      if (!response.ok) continue;
      const bytes = await readReferenceBody(response, 4_096);
      const rawPayload = Buffer.from(bytes).toString('utf8');
      const data: unknown = JSON.parse(rawPayload);
      if (BigInt(resultFor(data, 'chain')) !== BigInt(chainId)) continue;
      const description = decodeFunctionResult({
        abi: ABI,
        functionName: 'description',
        data: resultFor(data, 'description') as `0x${string}`,
      });
      const decimals = decodeFunctionResult({
        abi: ABI,
        functionName: 'decimals',
        data: resultFor(data, 'decimals') as `0x${string}`,
      });
      const [roundId, answer, , updatedAt, answeredInRound] = decodeFunctionResult({
        abi: ABI,
        functionName: 'latestRoundData',
        data: resultFor(data, 'latestRoundData') as `0x${string}`,
      });
      if (
        description.toUpperCase() !== asset + ' / USD' ||
        decimals !== 8 ||
        roundId <= 0n ||
        answeredInRound < roundId ||
        answer <= 0n ||
        updatedAt <= 0n ||
        updatedAt > BigInt(Math.floor(nowMs / 1000))
      )
        continue;
      const priceUsd = Number(answer) / 10 ** decimals;
      const updatedMs = Number(updatedAt) * 1000;
      if (!Number.isFinite(priceUsd) || !Number.isSafeInteger(updatedMs)) continue;
      return {
        asset,
        chainId,
        contractAddress,
        endpoint,
        priceUsd,
        observedAt: new Date(updatedMs).toISOString(),
        retrievedAt: new Date(nowMs).toISOString(),
        rawPayload,
      };
    } catch {
      // Try the one reviewed fallback.
    }
  }
  return null;
}

/** Session-aware spot comparison for display. It does not change the guard verdict. */
export async function readXyzEquityReference(
  asset: XyzEquityAsset,
  oraclePrice: number | null,
  nowMs: number,
  fetcher: typeof fetch = fetch
) {
  const session = usEquityCoreSession(new Date(nowMs));
  const reference = await readXyzChainlinkReference(asset, fetcher, nowMs);
  if (!reference) return null;
  const ageSeconds = (nowMs - Date.parse(reference.observedAt)) / 1000;
  const maxAgeSeconds = 300;
  const status =
    session.status === 'unknown'
      ? 'session_unknown'
      : session.status === 'closed'
        ? 'session_closed'
        : ageSeconds > maxAgeSeconds
          ? 'stale'
          : 'fresh';
  const deviationBps =
    status === 'fresh' && oraclePrice !== null && Number.isFinite(oraclePrice) && oraclePrice > 0
      ? (Math.abs(oraclePrice - reference.priceUsd) / reference.priceUsd) * 10_000
      : null;
  return {
    ...reference,
    status,
    ageSeconds,
    maxAgeSeconds,
    session,
    deviationBps,
    purpose: 'external-spot-cross-check' as const,
    affectsVerdict: false as const,
  };
}
