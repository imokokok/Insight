import { RateLimitDurableObject } from './rateLimitDurableObject';

jest.mock(
  'cloudflare:workers',
  () => ({
    DurableObject: class {
      constructor(_state: unknown, _environment: unknown) {}
    },
  }),
  { virtual: true }
);

interface Counter {
  count: number;
  reset_time: number;
}

function makeState() {
  const counters = new Map<string, Counter>();
  let alarm: number | null = null;

  const sql = {
    exec: jest.fn((query: string, ...values: Array<string | number>) => {
      if (query.includes('INSERT INTO rate_limit_counters')) {
        const [keyHash, , expiredAt, , resetTime] = values as [
          string,
          number,
          number,
          number,
          number,
        ];
        const previous = counters.get(keyHash);
        const row =
          !previous || previous.reset_time < expiredAt
            ? { count: 1, reset_time: resetTime }
            : { count: previous.count + 1, reset_time: previous.reset_time };
        counters.set(keyHash, row);
        return { one: () => ({ ...row }) };
      }

      if (query.includes('DELETE FROM rate_limit_counters')) {
        const [cutoff] = values as [number];
        const expired = [...counters.entries()]
          .filter(([, row]) => row.reset_time < cutoff)
          .sort((left, right) => left[1].reset_time - right[1].reset_time)
          .slice(0, 1_000);
        for (const [key] of expired) counters.delete(key);
        return { one: () => ({}) };
      }

      if (query.includes('SELECT MIN(reset_time)')) {
        const resetTimes = [...counters.values()].map((row) => row.reset_time);
        return { one: () => ({ next_expiry: resetTimes.length ? Math.min(...resetTimes) : null }) };
      }

      return { one: () => ({}) };
    }),
  };
  const state = {
    storage: {
      sql,
      getAlarm: jest.fn(async () => alarm),
      setAlarm: jest.fn(async (next: number) => {
        alarm = next;
      }),
      deleteAlarm: jest.fn(async () => {
        alarm = null;
      }),
    },
  };

  return { state, counters, getAlarm: () => alarm };
}

describe('RateLimitDurableObject', () => {
  afterEach(() => jest.useRealTimers());

  it('increments atomically within the fixed window and resets after expiration', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:00:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, {});
    const key = 'a'.repeat(64);

    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 1,
      resetTime: Date.now() + 60_000,
    });
    jest.advanceTimersByTime(10_000);
    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 2,
      resetTime: Date.now() + 50_000,
    });
    jest.advanceTimersByTime(50_001);
    await expect(durableObject.increment(key, 60_000)).resolves.toEqual({
      count: 1,
      resetTime: Date.now() + 60_000,
    });
  });

  it('cleans expired keys in bounded batches and removes an empty alarm', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T06:00:00.000Z'));
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, {});

    await durableObject.increment('b'.repeat(64), 1_000);
    await durableObject.increment('c'.repeat(64), 10_000);
    jest.advanceTimersByTime(1_001);
    await durableObject.alarm();

    expect(fake.counters.has('b'.repeat(64))).toBe(false);
    expect(fake.counters.has('c'.repeat(64))).toBe(true);
    expect(fake.getAlarm()).toBe(Date.now() + 8_999);

    jest.advanceTimersByTime(9_000);
    await durableObject.alarm();
    expect(fake.counters.size).toBe(0);
    expect(fake.getAlarm()).toBeNull();
  });

  it('rejects malformed keys and out-of-range windows', async () => {
    const fake = makeState();
    const durableObject = new RateLimitDurableObject(fake.state as never, {});

    await expect(durableObject.increment('bad-key', 60_000)).rejects.toThrow(
      'Invalid rate-limit key hash'
    );
    await expect(durableObject.increment('d'.repeat(64), 0)).rejects.toThrow(
      'Invalid rate-limit window'
    );
  });
});
