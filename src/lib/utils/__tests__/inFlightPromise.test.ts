import { isCrossRequestPromiseError, runInFlight } from '../inFlightPromise';

const CROSS_REQUEST_MESSAGE =
  'This promise was created by a request that has since ended, so it can never settle.';

describe('runInFlight', () => {
  it('shares one in-flight promise per key and cleans up after settling', async () => {
    const map = new Map<string, Promise<number>>();
    let calls = 0;
    const start = () => {
      calls++;
      return Promise.resolve(7);
    };

    const first = runInFlight(map, 'k', start);
    const second = runInFlight(map, 'k', start);
    expect(map.has('k')).toBe(true);
    await expect(Promise.all([first, second])).resolves.toEqual([7, 7]);
    expect(calls).toBe(1);
    expect(map.has('k')).toBe(false);
  });

  it('evicts a promise stranded by an earlier request and starts fresh work', async () => {
    const map = new Map<string, Promise<number>>();
    map.set('k', Promise.reject(new Error(CROSS_REQUEST_MESSAGE)));
    let calls = 0;

    const value = await runInFlight(map, 'k', () => {
      calls++;
      return Promise.resolve(42);
    });

    expect(value).toBe(42);
    expect(calls).toBe(1);
    expect(map.has('k')).toBe(false);
  });

  it('propagates ordinary rejections without starting a second read', async () => {
    const map = new Map<string, Promise<number>>();
    let calls = 0;
    const start = () => {
      calls++;
      return Promise.reject(new Error('provider down'));
    };

    const first = runInFlight(map, 'k', start);
    await expect(first).rejects.toThrow('provider down');
    expect(calls).toBe(1);
    expect(map.has('k')).toBe(false);
  });

  it('recognizes only the Cloudflare cross-request promise error', () => {
    expect(isCrossRequestPromiseError(new Error(CROSS_REQUEST_MESSAGE))).toBe(true);
    expect(isCrossRequestPromiseError(new Error('provider down'))).toBe(false);
    expect(
      isCrossRequestPromiseError('promise was created by a request that has since ended')
    ).toBe(false);
  });
});
