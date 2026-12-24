import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import { getFeedReadMetricsSnapshot, readPublicFeedPrice } from '../readPublicFeedPrice';

const now = 1_800_000_000_000;

function price(): PriceData {
  const publishTime = now / 1000 - 1;
  return {
    provider: OracleProvider.PYTH,
    chain: Blockchain.ETHEREUM,
    symbol: 'ETH/USD',
    price: 2000,
    timestamp: publishTime * 1000,
    publishTime,
    feedId: 'feed',
    dataSource: 'real',
    verification: {
      type: 'on-chain',
      contractAddress: 'feed',
      chainId: 1,
      explorerUrl: 'example',
      method: 'getPriceUnsafe(bytes32)+freshness-and-confidence-gates',
      sourceTimestamp: publishTime,
    },
  };
}

function request(version: string, load: () => Promise<PriceData>) {
  return {
    provider: OracleProvider.PYTH,
    chain: Blockchain.ETHEREUM,
    chainId: 1,
    feedSymbol: 'ETH/USD',
    feedAddress: 'feed',
    feedDecimals: 8,
    registryVersionHash: version,
    freshnessDeadlineMs: now + 60_000,
    load,
  };
}

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(now);
});
afterEach(() => jest.useRealTimers());

describe('public feed reads', () => {
  it('shares only the same registered identity and honors bypass and version changes', async () => {
    const load = jest.fn(async () => price());
    const first = request('version-a', load);
    await readPublicFeedPrice(first);
    await readPublicFeedPrice(first);
    expect(load).toHaveBeenCalledTimes(1);
    await readPublicFeedPrice({ ...first, bypass: true });
    await readPublicFeedPrice({ ...first, registryVersionHash: 'version-b' });
    await readPublicFeedPrice({ ...first, registryVersionHash: 'version-c' });
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('rejects an observation from a different registered identity', async () => {
    const load = jest.fn(async () => price());
    await expect(
      readPublicFeedPrice({ ...request('wrong-address', load), feedAddress: 'other' })
    ).rejects.toThrow('identity does not match');
    await expect(
      readPublicFeedPrice({ ...request('wrong-id', load), registeredSourceId: 'other' })
    ).rejects.toThrow('source ID does not match');
  });

  it('does not reuse unknown source time or expired registry snapshots', async () => {
    const load = jest.fn(async () => ({ ...price(), verification: undefined }));
    const input = request('unknown-time', load);
    await readPublicFeedPrice(input);
    await readPublicFeedPrice(input);
    expect(load).toHaveBeenCalledTimes(2);
    await expect(readPublicFeedPrice({ ...input, freshnessDeadlineMs: now })).rejects.toThrow(
      'snapshot expired'
    );
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('coalesces callers without letting one cancellation cancel the shared load', async () => {
    let finish!: (value: PriceData) => void;
    const load = jest.fn(
      () =>
        new Promise<PriceData>((resolve) => {
          finish = resolve;
        })
    );
    const controller = new AbortController();
    const input = request('cancel', load);
    const first = readPublicFeedPrice({ ...input, signal: controller.signal });
    const second = readPublicFeedPrice(input);
    await Promise.resolve();
    controller.abort();
    await expect(first).rejects.toThrow('aborted');
    finish(price());
    await expect(second).resolves.toMatchObject({ price: 2000 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('records real loads separately from hits and does not cache failures', async () => {
    const before = getFeedReadMetricsSnapshot().pull_oracle;
    const load = jest
      .fn<Promise<PriceData>, []>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(price());
    const input = request('metrics', load);
    await expect(readPublicFeedPrice(input)).rejects.toThrow('offline');
    await readPublicFeedPrice(input);
    await readPublicFeedPrice(input);
    const after = getFeedReadMetricsSnapshot().pull_oracle;
    expect(after.adapterLoads - before.adapterLoads).toBe(2);
    expect(after.adapterErrors - before.adapterErrors).toBe(1);
    expect(after.reads.hit - before.reads.hit).toBe(1);
  });
});
