/** @jest-environment node */
import { encodeFunctionResult } from 'viem';

import {
  PYTH_HYPEREVM_SPONSORED_FEEDS,
  PYTH_HYPEREVM_CHAIN_ID,
} from '@/lib/oracles/constants/pythHyperEvm';
import { PYTH_SOLANA_SPONSORED_FEEDS } from '@/lib/oracles/constants/pythSolana';

import {
  collectPythForwardOnlyFeedRegistryEvidence,
  resolveReviewedPythActiveMarketFeedKeys,
} from '../pythForwardOnlyFeedRegistrySource';

const GET_PRICE_UNSAFE_ABI = [
  {
    type: 'function',
    name: 'getPriceUnsafe',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [
      {
        name: 'price',
        type: 'tuple',
        components: [
          { name: 'price', type: 'int64' },
          { name: 'conf', type: 'uint64' },
          { name: 'expo', type: 'int32' },
          { name: 'publishTime', type: 'uint256' },
        ],
      },
    ],
  },
] as const;

function jsonResponse(payload: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let delivered = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map<string, string>(),
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true, value: undefined };
          delivered = true;
          return { done: false, value: bytes };
        },
        cancel: async () => undefined,
      }),
    },
  };
}

describe('resolveReviewedPythActiveMarketFeedKeys', () => {
  it('derives exact canonical feed keys for the reviewed Pyth alias set only', () => {
    const keys = resolveReviewedPythActiveMarketFeedKeys();
    const unique = new Set(keys);
    expect(unique.size).toBe(keys.length);
    expect(keys).toHaveLength(25);
    for (const key of keys) {
      expect(key).toMatch(
        /^pyth:(solana:mainnet-beta|hyperevm:999|ethereum:1|optimism:10|arbitrum:42161):(0x)?[a-f0-9]{64}$/
      );
    }
  });

  it('adds reviewed Pyth EVM Core feeds on Ethereum, Optimism and Arbitrum only', () => {
    const keys = new Set(resolveReviewedPythActiveMarketFeedKeys());
    expect(
      keys.has('pyth:ethereum:1:2a0e948f637a8c251d9f06055e72eb4b3880dd57848bbdb02993c8165d7df4ee')
    ).toBe(true);
    expect(
      keys.has('pyth:ethereum:1:c1da1b73d7f01e7ddd54b3766cf7fcd644395ad14f70aa706ec5384c59e76692')
    ).toBe(true);
    expect(
      keys.has('pyth:ethereum:1:6ec879b1e9963de5ee97e9c8710b742d6228252a5e2ca12d4ae81d7fe5ee8c5d')
    ).toBe(true);
    expect(
      keys.has('pyth:ethereum:1:daa58c6a3ce7d4b9c46c32a6e646012c17c4a2b24c08dd8c5e476118b855a7da')
    ).toBe(true);
    expect(
      keys.has('pyth:ethereum:1:77f0971af11cc8bac224917275c1bf55f2319ed5c654a1ca955c82fa2d297ea1')
    ).toBe(true);
    expect(
      keys.has('pyth:optimism:10:9db37f4d5654aad3e37e2e14ffd8d53265fb3026d1d8f91146539eebaa2ef45f')
    ).toBe(true);
    expect(
      keys.has('pyth:optimism:10:0f150eddafc98344c37f6ebe90fe303c12136436baf242f3c5ab412dbf91312c')
    ).toBe(true);
    expect(
      keys.has('pyth:optimism:10:4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b')
    ).toBe(true);
    expect(
      keys.has(
        'pyth:arbitrum:42161:4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b'
      )
    ).toBe(true);
  });

  it('matches every documented Solana and HyperEVM sponsored feed without inferring tickers', () => {
    const keys = new Set(resolveReviewedPythActiveMarketFeedKeys());
    const solanaAliases = new Set([
      'SOL/USD',
      'MSOL/USD',
      'USDC/USD',
      'USDT/USD',
      'JLP/USD',
      'JUPSOL/SOL.RR',
      'LBTC/USD',
      'JITOSOL/USD',
      'JITOSOL/SOL.RR',
      'MSOL/SOL.RR',
      'EURC/USD',
      'XAU/USD',
    ]);
    const hyperEvmIds = [
      '983b7cabc6fab548e15a5b05500da9b99c1682107b3e2ff289344116c10ac02c',
      '2837a61ae8165c018b0e406ac32b1527270e57b81f0069260afbef71b9cf8ffe',
      'cfc1303ea9f083b1b4f99e1369fb9d2611f3230d5ea33a6abf2f86071c089fdc',
      '4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b',
    ];

    for (const feed of PYTH_SOLANA_SPONSORED_FEEDS) {
      const expected = `pyth:solana:mainnet-beta:${feed.id.toLowerCase()}`;
      expect(keys.has(expected)).toBe(solanaAliases.has(feed.alias.toUpperCase()));
    }
    const hyperKeys = [...keys].filter((key) =>
      key.startsWith(`pyth:hyperevm:${PYTH_HYPEREVM_CHAIN_ID}:`)
    );
    expect(PYTH_HYPEREVM_SPONSORED_FEEDS).toHaveLength(hyperEvmIds.length);
    expect(new Set(hyperKeys.map((key) => key.split(':').at(-1)))).toEqual(new Set(hyperEvmIds));
  });
});

describe('collectPythForwardOnlyFeedRegistryEvidence', () => {
  it('reads a reviewed Pyth EVM Core feed with exact evidence bytes', async () => {
    const publishTime = Math.floor(Date.now() / 1000);
    const originalFetch = globalThis.fetch;
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Array<{
        id: string;
        method: string;
        params?: unknown[];
      }>;
      return jsonResponse(
        body.map((call) => {
          if (call.method === 'eth_chainId') {
            return { jsonrpc: '2.0', id: call.id, result: '0x1' };
          }
          const result = encodeFunctionResult({
            abi: GET_PRICE_UNSAFE_ABI,
            functionName: 'getPriceUnsafe',
            result: {
              price: 100_000_000n,
              conf: 1_000_000n,
              expo: -8,
              publishTime: BigInt(publishTime),
            },
          });
          return { jsonrpc: '2.0', id: call.id, result };
        })
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    try {
      const result = await collectPythForwardOnlyFeedRegistryEvidence({
        activeMarketFeedKeys: [
          'pyth:ethereum:1:2a0e948f637a8c251d9f06055e72eb4b3880dd57848bbdb02993c8165d7df4ee',
        ],
        nowMs: publishTime * 1000,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.activeRows).toHaveLength(1);
      expect(result.excludedCandidates).toHaveLength(0);
      expect(result.activeRows[0]?.projection).toMatchObject({
        provider: 'pyth',
        symbol: 'GHO/USD',
        chain_id: 1,
        address: '0x4305FB66699C3B2702D4d05CF36551390A4c69C6',
        is_active: true,
        source: 'pyth-evm-core-reviewed-registry',
      });
      expect(result.evidence.sourceIdentity).toContain('evm-core-1-10-42161');
      expect(result.evidence.candidateCount).toBe(1);
      expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
    } finally {
      Object.defineProperty(globalThis, 'fetch', { value: originalFetch, configurable: true });
    }
  });
});
