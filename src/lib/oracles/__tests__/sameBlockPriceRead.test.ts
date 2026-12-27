import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import { readPublicFeedPrice } from '../readPublicFeedPrice';
import { chainlinkOnChainService } from '../services/chainlinkOnChainService';

const FEED = '0x1111111111111111111111111111111111111111' as const;
const TARGET_BLOCK = 30_000_000;

function roundDataHex(roundId: bigint, updatedAtSeconds: bigint, answer = 3000_00000000n): string {
  const answeredInRound = roundId;
  const startedAt = updatedAtSeconds - 10n;
  return (
    '0x' +
    [roundId, answer, startedAt, updatedAtSeconds, answeredInRound]
      .map((value) => value.toString(16).padStart(64, '0'))
      .join('')
  );
}

describe('Chainlink on-chain blockTag reads (§88)', () => {
  const service = chainlinkOnChainService as unknown as {
    ethCall: (...args: unknown[]) => Promise<string>;
    getOrFetchMetadata: (...args: unknown[]) => Promise<unknown>;
    rpcClient: { rpcCallWithFallback: (...args: unknown[]) => Promise<unknown> };
  };
  const originalEthCall = service.ethCall;
  const originalGetMetadata = service.getOrFetchMetadata;
  const originalRpcCall = service.rpcClient.rpcCallWithFallback;

  afterEach(() => {
    service.ethCall = originalEthCall;
    service.getOrFetchMetadata = originalGetMetadata;
    service.rpcClient.rpcCallWithFallback = originalRpcCall;
  });

  function arrangeChainlink(roundUpdatedAtSeconds = 1_800_000_000n) {
    const ethCallArgs: unknown[][] = [];
    service.ethCall = async (...args: unknown[]) => {
      ethCallArgs.push(args);
      return roundDataHex(128849018891n, roundUpdatedAtSeconds);
    };
    service.getOrFetchMetadata = async () => ({
      decimals: 8,
      decimalsIsFallback: false,
      description: 'ETH / USD',
      version: 6n,
      phase: 2,
    });
    const rpcCalls: unknown[][] = [];
    service.rpcClient.rpcCallWithFallback = async (...args: unknown[]) => {
      rpcCalls.push(args);
      return {
        number: `0x${TARGET_BLOCK.toString(16)}`,
        timestamp: `0x${(1_800_000_005).toString(16)}`,
      };
    };
    return { ethCallArgs, rpcCalls };
  }

  it('passes blockTag to latestRoundData, verifies block header and returns blockNumber', async () => {
    const { ethCallArgs } = arrangeChainlink();
    const blockTag = `0x${TARGET_BLOCK.toString(16)}` as `0x${string}`;
    const result = await chainlinkOnChainService.getPrice(
      'ETH',
      1,
      undefined,
      FEED,
      true,
      blockTag
    );
    expect(result).not.toBeNull();
    expect(result!.blockNumber).toBe(TARGET_BLOCK);
    expect(ethCallArgs.length).toBeGreaterThan(0);
    expect(ethCallArgs[0]).toEqual(expect.arrayContaining([blockTag]));
    expect(ethCallArgs[0]![4]).toBe(blockTag);
  });

  it('preserves blockNumber through ChainlinkClient.validatePriceData for pinned reads', async () => {
    arrangeChainlink();
    chainlinkOnChainService.clearCache();
    const { ChainlinkClient } = await import('../clients/chainlink');
    const client = new ChainlinkClient();
    const blockTag = `0x${TARGET_BLOCK.toString(16)}` as `0x${string}`;
    const price = await client.getPrice('ETH', Blockchain.ETHEREUM, {
      signal: AbortSignal.timeout(10_000),
      freshObservation: true,
      registeredFeedAddress: FEED,
      blockTag,
    });
    expect(price.blockNumber).toBe(TARGET_BLOCK);
  });

  it('rejects a non-archival response whose round timestamp is newer than the target block', async () => {
    arrangeChainlink(1_800_000_050n);
    const blockTag = `0x${TARGET_BLOCK.toString(16)}` as `0x${string}`;
    await expect(
      chainlinkOnChainService.getPrice('ETH', 1, undefined, FEED, true, blockTag)
    ).rejects.toThrow(/exceeds target block timestamp|non-archival/i);
  });

  it('rejects a block header that does not match the requested block number', async () => {
    arrangeChainlink();
    // Earlier tests in this file verified a valid header for the same
    // (chain, block); mined headers are cached as immutable, so drop the
    // cache to exercise the mismatch path against the mocked RPC.
    chainlinkOnChainService.clearCache();
    service.rpcClient.rpcCallWithFallback = async () => ({
      number: '0x1',
      timestamp: `0x${(1_800_000_005).toString(16)}`,
    });
    const blockTag = `0x${TARGET_BLOCK.toString(16)}` as `0x${string}`;
    await expect(
      chainlinkOnChainService.getPrice('ETH', 1, undefined, FEED, true, blockTag)
    ).rejects.toThrow(/block header number does not match/i);
  });
});

describe('readPublicFeedPrice targetBlockNumber contract', () => {
  function chainlinkPriceAt(blockNumber: number | undefined): PriceData {
    const timestampMs = Date.now() - 5_000;
    return {
      provider: OracleProvider.CHAINLINK,
      chain: Blockchain.ETHEREUM,
      symbol: 'ETH/USD',
      price: 3000,
      timestamp: timestampMs,
      decimals: 8,
      roundId: '128849018891',
      answeredInRound: '128849018891',
      dataSource: 'real',
      blockNumber,
      verification: {
        type: 'on-chain',
        contractAddress: FEED,
        chainId: 1,
        explorerUrl: 'example',
        method: 'latestRoundData',
        sourceTimestamp: Math.floor(timestampMs / 1000),
      },
    } as PriceData;
  }

  it('rejects an adapter response whose blockNumber differs from targetBlockNumber', async () => {
    const req = {
      provider: OracleProvider.CHAINLINK,
      chain: Blockchain.ETHEREUM,
      chainId: 1,
      feedSymbol: 'ETH/USD',
      feedAddress: FEED,
      feedDecimals: 8,
      registeredSourceId: FEED,
      targetBlockNumber: TARGET_BLOCK,
      registryVersionHash: `test-version-${Date.now()}`,
      freshnessDeadlineMs: Date.now() + 60_000,
      load: async () => chainlinkPriceAt(TARGET_BLOCK - 5),
    };
    await expect(readPublicFeedPrice(req)).rejects.toThrow(
      'Feed observation block does not match target block'
    );
  });

  it('isolates pinned-block cache entries from unpinned entries', async () => {
    const load = async () => chainlinkPriceAt(TARGET_BLOCK);
    let loadCount = 0;
    const wrappedLoad = async () => {
      loadCount += 1;
      return load();
    };
    const base = {
      provider: OracleProvider.CHAINLINK,
      chain: Blockchain.ETHEREUM,
      chainId: 1,
      feedSymbol: 'ETH/USD',
      feedAddress: FEED,
      feedDecimals: 8,
      registeredSourceId: FEED,
      registryVersionHash: `cache-test-${Date.now()}`,
      freshnessDeadlineMs: Date.now() + 60_000,
      load: wrappedLoad,
    };
    await readPublicFeedPrice(base);
    await readPublicFeedPrice({ ...base, targetBlockNumber: TARGET_BLOCK });
    await readPublicFeedPrice({ ...base, targetBlockNumber: TARGET_BLOCK });
    // Second unpinned hit reuses; pinned hit with matching block reuses its own entry.
    expect(loadCount).toBeLessThanOrEqual(2);
    expect(loadCount).toBe(2);
  });
});
