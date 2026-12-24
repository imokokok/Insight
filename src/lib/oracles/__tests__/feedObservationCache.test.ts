import { FeedObservationCache, type FeedObservationRequest } from '../feedObservationCache';

type Price = { timestamp: number | null; price: number };

function request(load: () => Promise<Price>, key = 'eth'): FeedObservationRequest<Price> {
  return {
    key,
    sourceType: 'push_oracle',
    valueType: 'reference',
    ttlMs: 30_000,
    maxSourceAgeMs: 45_000,
    unchangedRecheckMs: 10_000,
    load,
    sourceUpdatedAtMs: (value) => value.timestamp,
  };
}

describe('bounded feed observation cache', () => {
  let now: number;
  beforeEach(() => {
    now = 100_000;
  });

  it('coalesces concurrent reads and reuses a fresh result', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now });
    const load = jest.fn(async () => ({ timestamp: 99_000, price: 10 }));
    const input = request(load);
    await Promise.all([cache.read(input), cache.read(input)]);
    now += 1_000;
    expect((await cache.read(input)).cacheStatus).toBe('hit');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('backs off unchanged sources without extending source validity', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now });
    const load = jest.fn(async () => ({ timestamp: 60_000, price: 10 }));
    const input = request(load);
    await cache.read(input);
    now = 106_000;
    const refreshed = await cache.read(input);
    expect(refreshed.decision.status).toBe('stale');
    expect(refreshed.nextCheckAtMs).toBe(116_000);
    now = 107_000;
    expect(await cache.read(input)).toMatchObject({
      cacheStatus: 'deferred',
      decision: { canReuse: false, status: 'stale' },
    });
    expect(load).toHaveBeenCalledTimes(2);
    now = 116_000;
    await cache.read(input);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('never caches unknown or future source timestamps', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now });
    const load = jest.fn(async () => ({ timestamp: null as number | null, price: 10 }));
    const input = request(load);
    expect((await cache.read(input)).decision.status).toBe('unknown');
    await cache.read(input);
    load.mockResolvedValue({ timestamp: now + 1, price: 10 });
    await cache.read(input);
    await cache.read(input);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('does not cache failures and releases pending capacity', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now, maxPending: 1 });
    const load = jest
      .fn<Promise<Price>, []>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ timestamp: now, price: 10 });
    await expect(cache.read(request(load))).rejects.toThrow('unavailable');
    expect((await cache.read(request(load))).cacheStatus).toBe('loaded');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('bounds entries with least recently used eviction', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now, maxEntries: 2 });
    const load = jest.fn(async () => ({ timestamp: now, price: 10 }));
    await cache.read(request(load, 'a'));
    await cache.read(request(load, 'b'));
    await cache.read(request(load, 'a'));
    await cache.read(request(load, 'c'));
    expect((await cache.read(request(load, 'a'))).cacheStatus).toBe('hit');
    expect((await cache.read(request(load, 'b'))).cacheStatus).toBe('loaded');
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('bounds pending loads and does not share signal-bound reads', async () => {
    const cache = new FeedObservationCache<Price>({ now: () => now, maxPending: 1 });
    let resolve!: (value: Price) => void;
    const load = jest.fn(
      () =>
        new Promise<Price>((r) => {
          resolve = r;
        })
    );
    const first = cache.read(request(load));
    const shared = cache.read(request(load));
    await expect(cache.read(request(load, 'other'))).rejects.toThrow('capacity');
    await expect(
      cache.read({ ...request(load), signal: new AbortController().signal })
    ).rejects.toThrow('capacity');
    await Promise.resolve();
    resolve({ timestamp: now, price: 10 });
    await Promise.all([first, shared]);
    expect(load).toHaveBeenCalledTimes(1);
    const separate = jest.fn(async () => ({ timestamp: now, price: 20 }));
    expect(
      (await cache.read({ ...request(separate), signal: new AbortController().signal })).cacheStatus
    ).toBe('bypassed');
    expect((await cache.read(request(separate))).value.price).toBe(10);
  });
});
