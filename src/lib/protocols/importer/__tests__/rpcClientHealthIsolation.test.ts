/** @jest-environment node */
import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';

import { getBlockNumber, readContract } from '../rpcClient';

const TO = '0x4200000000000000000000000000000000000006' as `0x${string}`;
const DATA = '0x313ce567' as `0x${string}`;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: null,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

describe('position-import RPC health isolation', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('does not let a failed endpoint on one invocation poison a later position-import/8453 read', async () => {
    const endpoints = CHAINLINK_RPC_CONFIG[8453]?.endpoints ?? [];
    expect(endpoints.length).toBeGreaterThan(1);
    const firstEndpoint = endpoints[0];

    const attempts: string[] = [];
    let poisoned = false;
    const spy = jest.fn(async (input: RequestInfo | URL) => {
      const endpoint = String(input);
      attempts.push(endpoint);
      if (!poisoned && endpoint === firstEndpoint) {
        poisoned = true;
        return jsonResponse({ message: 'upstream 503' }, 503);
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
    });
    global.fetch = spy as unknown as typeof fetch;

    // First invocation marks the first endpoint unhealthy on its own client.
    await expect(readContract(8453, TO, DATA)).resolves.toBe('0x64');
    expect(poisoned).toBe(true);

    // With a shared module-level client the next call would skip the first
    // endpoint (or fail with "All RPC endpoints failed for position-import/8453"
    // if every endpoint had been marked down in a previous request). A fresh
    // invocation-scoped client retries from index 0 and succeeds.
    attempts.length = 0;
    await expect(getBlockNumber(8453)).resolves.toBe(100n);
    expect(attempts[0]).toBe(firstEndpoint);
    expect(spy).toHaveBeenCalled();
  });

  it('fails with All RPC endpoints failed only when every endpoint actually fails in this invocation', async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({ message: 'upstream 503' }, 503)
    ) as unknown as typeof fetch;
    await expect(readContract(8453, TO, DATA)).rejects.toThrow('RPC call failed: 503');
  });
});
