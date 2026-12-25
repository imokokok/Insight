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

  it('verifies native source IDs for non-Chainlink/Pyth providers', async () => {
    const bandPrice: PriceData = {
      provider: OracleProvider.BAND,
      chain: Blockchain.BANDCHAIN,
      symbol: 'BTC/USD',
      price: 80_000,
      timestamp: now - 1000,
      feedId: 'CS:BTC-USD',
      dataSource: 'api',
      verification: {
        type: 'api',
        contractAddress: 'BandChain v3 REST',
        chainId: 0,
        explorerUrl: 'example',
        method: 'feeds.v1beta1.Prices',
      },
    };
    const load = jest.fn(async () => bandPrice);
    const input = {
      ...request('band-v1', load),
      provider: OracleProvider.BAND,
      chain: Blockchain.BANDCHAIN,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: 'CS:BTC-USD',
      registeredSourceId: 'CS:BTC-USD',
      registryVersionHash: null,
    };
    await expect(readPublicFeedPrice(input)).resolves.toMatchObject({ feedId: 'CS:BTC-USD' });
    await expect(
      readPublicFeedPrice({ ...input, registeredSourceId: 'CS:ETH-USD' })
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

  it('rejects stale first reads, shared reads and explicit bypasses without extending validity', async () => {
    const stale = price();
    stale.publishTime = now / 1000 - 15;
    stale.timestamp = stale.publishTime * 1000;
    stale.verification = { ...stale.verification!, sourceTimestamp: stale.publishTime };
    const load = jest.fn(async () => stale);
    const input = request('stale-first', load);
    const reads = await Promise.allSettled([
      readPublicFeedPrice(input),
      readPublicFeedPrice(input),
    ]);
    expect(reads.map((read) => read.status)).toEqual(['rejected', 'rejected']);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(readPublicFeedPrice(input)).rejects.toThrow('stale');
    expect(load).toHaveBeenCalledTimes(1);
    await expect(readPublicFeedPrice({ ...input, bypass: true })).rejects.toThrow('stale');
    expect(load).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(5_000);
    await expect(readPublicFeedPrice(input)).rejects.toThrow('stale');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('preserves source and observation times on reuse and marks unknown source time', async () => {
    const input = request(
      'observation-time',
      jest.fn(async () => price())
    );
    const first = await readPublicFeedPrice(input);
    jest.advanceTimersByTime(2_000);
    const reused = await readPublicFeedPrice(input);
    expect(reused.feedObservation).toEqual(first.feedObservation);
    expect(reused.feedObservation).toEqual({
      sourceType: 'pull_oracle',
      sourceUpdatedAtMs: now - 1_000,
      observedAtMs: now,
      status: 'fresh',
    });
    const unknown = await readPublicFeedPrice(
      request('observation-unknown', async () => ({ ...price(), verification: undefined }))
    );
    expect(unknown.feedObservation).toMatchObject({ sourceUpdatedAtMs: null, status: 'unknown' });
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

it('checks Chainlink source age without a catalog heartbeat and does not cache it', async () => {
  const value: PriceData = {
    ...price(),
    provider: OracleProvider.CHAINLINK,
    symbol: 'UNLISTED_TEST/USD',
    timestamp: now - 301_000,
    roundId: '1',
    answeredInRound: '1',
    verification: {
      type: 'on-chain',
      contractAddress: 'feed',
      chainId: 1,
      explorerUrl: 'example',
      method: 'latestRoundData',
      sourceTimestamp: (now - 301_000) / 1000,
    },
  };
  const load = jest.fn(async () => value);
  const input = {
    ...request('missing-heartbeat', load),
    provider: OracleProvider.CHAINLINK,
    feedSymbol: 'UNLISTED_TEST/USD',
  };
  await expect(readPublicFeedPrice(input)).rejects.toThrow('stale');
  value.timestamp = now - 1_000;
  value.verification = { ...value.verification!, sourceTimestamp: (now - 1_000) / 1000 };
  await readPublicFeedPrice(input);
  await readPublicFeedPrice(input);
  expect(load).toHaveBeenCalledTimes(3);
});

it('isolates target-block observations and rejects a mismatched or missing observation block', async () => {
  let observedBlock: number | undefined = 12_345;
  const load = jest.fn(async () => ({
    ...price(),
    ...(observedBlock !== undefined ? { blockNumber: observedBlock } : {}),
  }));
  const input = { ...request('block-v1', load), targetBlockNumber: 12_345 };
  const first = await readPublicFeedPrice(input);
  expect(first.blockNumber).toBe(12_345);
  await readPublicFeedPrice(input);
  expect(load).toHaveBeenCalledTimes(1);

  observedBlock = 12_346;
  await readPublicFeedPrice({ ...input, targetBlockNumber: 12_346 });
  expect(load).toHaveBeenCalledTimes(2);

  await expect(readPublicFeedPrice({ ...input, targetBlockNumber: 12_347 })).rejects.toThrow(
    'does not match target block'
  );
  observedBlock = undefined;
  await expect(readPublicFeedPrice({ ...input, targetBlockNumber: 12_348 })).rejects.toThrow(
    'does not match target block'
  );
});

it('emits bounded structured interval metrics when enabled', async () => {
  const previous = process.env.FEED_READ_METRICS_LOGGING;
  process.env.FEED_READ_METRICS_LOGGING = 'true';
  const output = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const input = request('logging-interval', async () => price());
    await readPublicFeedPrice(input);
    await readPublicFeedPrice(input);
    expect(output).toHaveBeenCalledTimes(1);
    const event = JSON.parse(String(output.mock.calls[0][0]));
    expect(event.event).toBe('feed_read_interval');
    expect(event.metrics.pull_oracle.adapterLoads).toBeGreaterThanOrEqual(1);
    jest.advanceTimersByTime(60_000);
    const updated = price();
    updated.publishTime = (now + 60_000) / 1000 - 1;
    updated.timestamp = now + 59_000;
    updated.verification = { ...updated.verification!, sourceTimestamp: updated.publishTime };
    await readPublicFeedPrice({
      ...input,
      freshnessDeadlineMs: now + 120_000,
      registryVersionHash: 'logging-next',
      bypass: true,
      load: async () => updated,
    });
    expect(output).toHaveBeenCalledTimes(2);
  } finally {
    if (previous === undefined) delete process.env.FEED_READ_METRICS_LOGGING;
    else process.env.FEED_READ_METRICS_LOGGING = previous;
    output.mockRestore();
  }
});
