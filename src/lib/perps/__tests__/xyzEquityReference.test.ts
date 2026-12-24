import { encodeFunctionResult, parseAbi } from 'viem';

import { fetchXyzBenchmark } from '../perpBenchmarks';
import { readXyzChainlinkReference, readXyzEquityReference } from '../xyzEquityReference';

const abi = parseAbi([
  'function description() view returns (string)',
  'function decimals() view returns (uint8)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
]);
const open = Date.parse('2026-12-23T15:30:00Z');

function rpcFixture(options: { chain?: number; description?: string; updatedAt?: number } = {}) {
  return jest.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const requests = JSON.parse(String(init?.body)) as Array<{ id: string }>;
    const updatedAt = BigInt(options.updatedAt ?? Math.floor(open / 1000) - 60);
    const results = requests.map(({ id }) => {
      if (id === 'chain')
        return { jsonrpc: '2.0', id, result: '0x' + (options.chain ?? 56).toString(16) };
      const result =
        id === 'description'
          ? encodeFunctionResult({
              abi,
              functionName: 'description',
              result: options.description ?? 'AAPL / USD',
            })
          : id === 'decimals'
            ? encodeFunctionResult({ abi, functionName: 'decimals', result: 8 })
            : encodeFunctionResult({
                abi,
                functionName: 'latestRoundData',
                result: [1n, 20_000_000_000n, updatedAt, updatedAt, 1n],
              });
      return { jsonrpc: '2.0', id, result };
    });
    const bytes = Uint8Array.from(Buffer.from(JSON.stringify(results)));
    let sent = false;
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: async () =>
            sent ? { done: true } : ((sent = true), { done: false, value: bytes }),
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

test('reads a pinned stock reference and compares only fresh regular-session prices', async () => {
  const result = await readXyzEquityReference('AAPL', 202, open, rpcFixture());
  expect(result).toMatchObject({
    asset: 'AAPL',
    chainId: 56,
    priceUsd: 200,
    status: 'fresh',
    deviationBps: 100,
    affectsVerdict: false,
  });
  const stale = await readXyzEquityReference(
    'AAPL',
    202,
    open,
    rpcFixture({ updatedAt: open / 1000 - 301 })
  );
  expect(stale).toMatchObject({ status: 'stale', deviationBps: null });
  const closed = await readXyzEquityReference('AAPL', 202, open + 8 * 3600_000, rpcFixture());
  expect(closed).toMatchObject({ status: 'session_closed', deviationBps: null });
});

test('rejects mismatched chains, descriptions and future rounds', async () => {
  expect(await readXyzChainlinkReference('AAPL', rpcFixture({ chain: 1 }), open)).toBeNull();
  expect(
    await readXyzChainlinkReference('AAPL', rpcFixture({ description: 'TSLA / USD' }), open)
  ).toBeNull();
  expect(
    await readXyzChainlinkReference('AAPL', rpcFixture({ updatedAt: open / 1000 + 1 }), open)
  ).toBeNull();
});

test('uses spot gold and refuses a Nasdaq substitute for the proprietary XYZ100 index', async () => {
  const gold = await fetchXyzBenchmark(
    'GOLD',
    rpcFixture({ chain: 1, description: 'XAU / USD' }),
    open
  );
  expect(gold).toMatchObject({
    provider: 'chainlink-aggregator:1:0x214ed9da11d2fbe465a6fc601a91e62ebec1a0d6',
    marketId: 'chainlink:evm:1:XAU/USD',
    sourceType: 'evm_rpc',
    price: 200,
  });
  const unused = jest.fn();
  expect(await fetchXyzBenchmark('XYZ100', unused as typeof fetch, open)).toBeNull();
  expect(unused).not.toHaveBeenCalled();
});
