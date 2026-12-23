/** @jest-environment node */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult } from 'viem';

import { rememberRpcMetadata } from '@/lib/oracles/utils/rpcMetadataCache';
import { Blockchain } from '@/types/oracle';

import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from '../../utils/multicall3';
import { api3NetworkService } from '../api3NetworkService';
import { chainlinkOnChainService } from '../chainlinkOnChainService';

jest.mock('@api3/contracts', () => ({
  computeCommunalApi3ReaderProxyV1Address: () => '0x' + 'cd'.repeat(20),
}));
jest.mock('../chainlinkDataSources', () => ({
  ...jest.requireActual('../chainlinkDataSources'),
  getChainlinkRPCConfig: () => ({ endpoints: ['https://rpc.invalid'], chainId: 1, name: 'test' }),
}));

let round: bigint;
let decimals: bigint;
const uint = (value: bigint) => encodeAbiParameters([{ type: 'uint256' }], [value]);
beforeEach(() => {
  saved = [];
  round = 100n;
  decimals = 8n;
  chainlinkOnChainService.clearCache();
  chainlinkOnChainService.resetEndpointHealth();
  global.fetch = jest.fn(async (_: unknown, options?: RequestInit) => {
    const request = JSON.parse(String(options?.body));
    const selector = request.params[0].data;
    const now = BigInt(Math.floor(Date.now() / 1000));
    let data: `0x${string}`;
    if (selector === '0x313ce567') data = uint(decimals);
    else if (selector === '0x7284e416')
      data = encodeAbiParameters([{ type: 'string' }], ['ETH / USD']);
    else if (selector === '0x54fd4d50') data = uint(4n);
    else if (selector === '0xfeaf968c')
      data = encodeAbiParameters(
        [
          { type: 'uint80' },
          { type: 'int256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint80' },
        ],
        [round, 3000n * 10n ** decimals, now, now, round]
      );
    else
      data = encodeAbiParameters(
        [{ type: 'int224' }, { type: 'uint32' }],
        [300000000000n, Number(now)]
      );
    return {
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: request.id, result: data }),
    } as Response;
  });
});

test('Chainlink cold read uses four calls, fresh-process reuse uses one and still reads a new oracle round', async () => {
  const address = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
  const first = await chainlinkOnChainService.getPrice('ETH', 1, undefined, address);
  expect(first?.price).toBe(3000);
  expect(global.fetch).toHaveBeenCalledTimes(4);
  // clearCache() also drops the process-local metadata cache, so simulate the
  // warm cache a long-lived process would have (the former Supabase preload is
  // retired; rememberRpcMetadata is the same writer the live path uses).
  chainlinkOnChainService.clearCache();
  rememberRpcMetadata(
    'chainlink',
    1,
    '0x' + 'ab'.repeat(20),
    { decimals: 8, description: 'ETH / USD', version: '4', phase: 0 }
  );
  (global.fetch as jest.Mock).mockClear();
  round = 101n;
  const second = await chainlinkOnChainService.getPrice('ETH', 1, undefined, address);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(second).toMatchObject({
    price: 3000,
    decimals: 8,
    description: 'ETH / USD',
    version: 4n,
    roundId: 101n,
    decimalsIsFallback: false,
  });
});

test('Chainlink snapshot Multicall combines independent feeds into one outer RPC call', async () => {
  const addressA = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
  const addressB = ('0x' + 'cd'.repeat(20)) as `0x${string}`;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const dataForSelector = (selector: string): `0x${string}` => {
    if (selector === '0x313ce567') return uint(8n);
    if (selector === '0x7284e416') return encodeAbiParameters([{ type: 'string' }], ['ETH / USD']);
    if (selector === '0x54fd4d50') return uint(4n);
    if (selector === '0xfeaf968c') {
      return encodeAbiParameters(
        [
          { type: 'uint80' },
          { type: 'int256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint80' },
        ],
        [round, 3000n * 10n ** 8n, now, now, round]
      );
    }
    throw new Error(`Unexpected selector ${selector}`);
  };
  global.fetch = jest.fn(async (_: unknown, options?: RequestInit) => {
    const request = JSON.parse(String(options?.body));
    expect(request.params[0].to.toLowerCase()).toBe(MULTICALL3_ADDRESS.toLowerCase());
    const decoded = decodeFunctionData({ abi: MULTICALL3_ABI, data: request.params[0].data });
    const calls = decoded.args?.[0] as readonly { callData: `0x${string}` }[];
    const data = encodeFunctionResult({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      result: calls.map((call) => ({
        success: true,
        returnData: dataForSelector(call.callData.slice(0, 10)),
      })),
    });
    return {
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: request.id, result: data }),
    } as Response;
  });

  const results = await chainlinkOnChainService.getSnapshotPricesBatch([
    { id: 'a', symbol: 'ETH', chainId: 1, feedAddressOverride: addressA },
    { id: 'b', symbol: 'BTC', chainId: 1, feedAddressOverride: addressB },
  ]);

  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(results).toEqual([
    expect.objectContaining({
      id: 'a',
      error: null,
      data: expect.objectContaining({ price: 3000 }),
    }),
    expect.objectContaining({
      id: 'b',
      error: null,
      data: expect.objectContaining({ price: 3000 }),
    }),
  ]);
});

test('API3 fresh-process reuse eliminates decimals calls and preserves live price and confidence', async () => {
  const first = await api3NetworkService.getPrice('ETH', Blockchain.ETHEREUM, undefined, 'ETH/USD');
  expect(first).toMatchObject({ price: 3000, confidence: 0.98, decimals: 8 });
  expect(global.fetch).toHaveBeenCalledTimes(2);
  (global.fetch as jest.Mock).mockClear();
  const second = await api3NetworkService.getPrice(
    'ETH',
    Blockchain.ETHEREUM,
    undefined,
    'ETH/USD'
  );
  expect(second).toMatchObject({ price: 3000, confidence: 0.98, decimals: 8 });
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('Chainlink aggregator phase change refreshes decimals before scaling the new round', async () => {
  const address = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
  await chainlinkOnChainService.getPrice('ETH', 1, undefined, address);
  chainlinkOnChainService.clearCache();
  rememberRpcMetadata(
    'chainlink',
    1,
    '0x' + 'ab'.repeat(20),
    { decimals: 8, description: 'ETH / USD', version: '4', phase: 0 }
  );
  (global.fetch as jest.Mock).mockClear();
  round = (2n << 64n) | 101n;
  decimals = 18n;
  const result = await chainlinkOnChainService.getPrice('ETH', 1, undefined, address);
  expect(result).toMatchObject({ price: 3000, decimals: 18, roundId: round });
  expect(global.fetch).toHaveBeenCalledTimes(4);
});

test('malformed decimals never become trusted cross-process metadata', async () => {
  (global.fetch as jest.Mock).mockImplementation(async (_: unknown, options?: RequestInit) => {
    const request = JSON.parse(String(options?.body));
    const data =
      request.params[0].data === '0x313ce567'
        ? '0x'
        : encodeAbiParameters(
            [{ type: 'int224' }, { type: 'uint32' }],
            [300000000000n, Math.floor(Date.now() / 1000)]
          );
    return { ok: true, json: async () => ({ result: data }) };
  });
  const result = await api3NetworkService.getPrice(
    'ETH',
    Blockchain.ETHEREUM,
    undefined,
    'ETH/USD'
  );
  expect(result?.confidence).toBe(0.45);
});
