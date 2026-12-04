/**
 * Product 24h cap tests.
 *
 * These pin the lifecycle cap and its HTTP/MCP refusal contract. Changing a limit
 * must be a deliberate edit here as well as in productLimits.ts.
 */

import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { createServiceRoleClient } from '@/lib/supabase/server';

import {
  assertOpenLifecycleSlot,
  consumePollRate,
  ProductLimitError,
  PRODUCT_24H_LIMITS,
  productLimitMessage,
} from '../productLimits';

jest.mock('@/lib/supabase/server', () => ({ createServiceRoleClient: jest.fn() }));
jest.mock('@/lib/api/middleware/rateLimitStore', () => ({
  rateLimitStore: { increment: jest.fn(), clear: jest.fn() },
}));

const mockCreateClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;
const mockIncrement = rateLimitStore.increment as jest.MockedFunction<
  typeof rateLimitStore.increment
>;

/** A count-only query stub: `.select().eq().eq().gt()` resolves the count. */
function mockCount(count: number | null, message?: string): void {
  const query = {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    gt: jest.fn().mockResolvedValue({ count, error: message ? { message } : null }),
  };
  mockCreateClient.mockReturnValue({
    from: jest.fn().mockReturnValue(query),
  } as unknown as ReturnType<typeof createServiceRoleClient>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockIncrement.mockResolvedValue({ count: 1, resetTime: Date.now() + 60_000 });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('PRODUCT_24H_LIMITS', () => {
  it('pins the public cap values', () => {
    expect(PRODUCT_24H_LIMITS).toEqual({
      maxOpenLifecyclesPerKey: 3,
      maxMonitorPollsPerMinute: 10,
      monitorPollRateWindowMs: 60_000,
    });
  });
});

describe('consumePollRate', () => {
  it('uses a bounded rolling-minute allowance and returns Retry-After when exhausted', async () => {
    const resetTime = Date.now() + 25_000;
    mockIncrement.mockResolvedValueOnce({ count: 11, resetTime });

    await expect(consumePollRate('key:key-1')).rejects.toMatchObject({
      scope: 'poll_rate',
      limit: 10,
      current: 11,
      retryAfterSeconds: 25,
      retryAfterBasis: 'rate_window',
    });
    expect(mockIncrement).toHaveBeenCalledWith('product:position-monitor:poll:key:key-1', 60_000);
  });
});

describe('assertOpenLifecycleSlot', () => {
  it('allows 2 open lifecycles and refuses the 3rd', async () => {
    mockCount(2);
    await expect(assertOpenLifecycleSlot('key-1')).resolves.toBeUndefined();

    mockCount(3);
    await expect(assertOpenLifecycleSlot('key-1')).rejects.toMatchObject({
      scope: 'open_lifecycles',
      limit: 3,
      current: 3,
      retryAfterBasis: 'recheck',
    });
  });
});

describe('productLimitMessage', () => {
  it('renders concurrency refusals without a retry delay', () => {
    const message = productLimitMessage(
      new ProductLimitError('open_lifecycles', 3, 3, null, 'recheck')
    );
    expect(message).toContain('open_lifecycles');
    expect(message).toContain('limit 3');
    expect(message).toContain('No Retry-After');
    expect(message).toContain('24h expiry');
    expect(message).not.toMatch(/Retry after \d+s/);
  });
});
