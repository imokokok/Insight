const mockFrom = jest.fn();
jest.mock('@/lib/telegram/serviceAuth', () => ({
  isTelegramServiceRequest: async () => true,
  readTelegramJson: async () => ({ telegramUserId: '123' }),
  telegramUserIdSchema: () => true,
}));
jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: () => ({ from: (...args: unknown[]) => mockFrom(...args) }),
}));

function chain(result: unknown) {
  const q: Record<string, jest.Mock> = {};
  for (const name of ['select', 'eq', 'in', 'order']) q[name] = jest.fn(() => q);
  q.maybeSingle = jest.fn().mockResolvedValue(result);
  q.limit = jest.fn().mockResolvedValue(result);
  q.then = jest.fn((resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve));
  return q;
}

test('pairs recent charges with indexed refund keys', async () => {
  const link = chain({ data: { user_id: 'user-1' }, error: null });
  const charges = chain({
    data: [
      {
        created_at: '2026-12-29T10:00:00Z',
        delta: -20,
        metering_key: 'telegram:a',
        request_id: 'tg-a',
        meta: { verdict: 'CAUTION' },
      },
      {
        created_at: '2026-12-29T09:00:00Z',
        delta: -20,
        metering_key: 'telegram:b',
        request_id: 'tg-b',
        meta: {},
      },
    ],
    error: null,
  });
  const refunds = chain({ data: [{ metering_key: 'refund:telegram:a', delta: 20 }], error: null });
  mockFrom.mockReturnValueOnce(link).mockReturnValueOnce(charges).mockReturnValueOnce(refunds);
  const { POST } = await import('../route');
  const response = await POST(new Request('https://example.test'));
  expect(response.status).toBe(200);
  expect((await response.json()).assessments).toEqual([
    {
      assessedAt: '2026-12-29T10:00:00Z',
      chargedCredits: 20,
      refundedCredits: 20,
      requestId: 'tg-a',
      verdict: 'CAUTION',
    },
    {
      assessedAt: '2026-12-29T09:00:00Z',
      chargedCredits: 20,
      refundedCredits: 0,
      requestId: 'tg-b',
    },
  ]);
  expect(refunds.in).toHaveBeenCalledWith('metering_key', [
    'refund:telegram:a',
    'refund:telegram:b',
  ]);
});

test('does not report a net charge when refund lookup fails', async () => {
  const link = chain({ data: { user_id: 'user-1' }, error: null });
  const charges = chain({ data: [{ metering_key: 'telegram:a' }], error: null });
  const refunds = chain({ data: null, error: { message: 'unavailable' } });
  mockFrom.mockReturnValueOnce(link).mockReturnValueOnce(charges).mockReturnValueOnce(refunds);
  const { POST } = await import('../route');
  expect((await POST(new Request('https://example.test'))).status).toBe(503);
});
