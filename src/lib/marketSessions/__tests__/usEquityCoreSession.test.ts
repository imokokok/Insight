import { lastUsEquityCoreClose, usEquityCoreSession } from '../usEquityCoreSession';

const session = (instant: string) => usEquityCoreSession(new Date(instant));

test('handles core boundaries and daylight saving time', () => {
  expect(session('2026-01-05T14:29:59Z')).toMatchObject({
    status: 'closed',
    reason: 'before-open',
    opensAt: '2026-01-05T14:30:00.000Z',
    closesAt: '2026-01-05T21:00:00.000Z',
  });
  expect(session('2026-03-09T13:30:00Z')).toMatchObject({
    status: 'open',
    opensAt: '2026-03-09T13:30:00.000Z',
    closesAt: '2026-03-09T20:00:00.000Z',
  });
  expect(session('2026-03-09T20:00:00Z')).toMatchObject({
    status: 'closed',
    reason: 'after-close',
  });
});

test('accounts for published holidays and early closes', () => {
  expect(session('2027-06-18T15:00:00Z')).toMatchObject({ status: 'closed', reason: 'holiday' });
  expect(session('2027-11-26T17:59:59Z')).toMatchObject({
    status: 'open',
    closesAt: '2027-11-26T18:00:00.000Z',
  });
  expect(session('2028-07-03T17:00:00Z')).toMatchObject({
    status: 'closed',
    reason: 'after-close',
  });
  expect(session('2028-01-03T15:00:00Z')).toMatchObject({ status: 'open' });
});

test('uses the New York date and reports unknown outside the published calendar', () => {
  expect(session('2026-01-01T01:00:00Z')).toMatchObject({ date: '2025-12-31', status: 'unknown' });
  expect(session('2026-01-04T16:00:00Z')).toMatchObject({ status: 'closed', reason: 'weekend' });
  expect(session('2029-01-03T16:00:00Z')).toMatchObject({ status: 'unknown' });
  expect(() => usEquityCoreSession(new Date(NaN))).toThrow('INVALID_SESSION_TIMESTAMP');
});

test('finds the last scheduled close across weekends, holidays and early closes', () => {
  const close = (instant: string) => lastUsEquityCoreClose(new Date(instant));
  expect(close('2026-03-09T19:59:59Z')).toBe('2026-03-06T21:00:00.000Z');
  expect(close('2026-03-09T20:00:00Z')).toBe('2026-03-09T20:00:00.000Z');
  expect(close('2027-11-28T16:00:00Z')).toBe('2027-11-26T18:00:00.000Z');
  expect(close('2027-06-18T16:00:00Z')).toBe('2027-06-17T20:00:00.000Z');
});

test('does not infer closes outside the published calendar', () => {
  expect(lastUsEquityCoreClose(new Date('2029-01-03T16:00:00Z'))).toBeNull();
  expect(lastUsEquityCoreClose(new Date('2026-01-01T16:00:00Z'))).toBeNull();
  expect(() => lastUsEquityCoreClose(new Date(NaN))).toThrow('INVALID_SESSION_TIMESTAMP');
});
