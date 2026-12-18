import { getCommoditySession } from './commoditySessions';

const date = (s: string) => new Date(s);
test('CME sessions use Chicago daylight saving time and daily breaks', () => {
  const winter = getCommoditySession('GOLD', date('2026-01-12T22:30:00Z'));
  expect(winter).toMatchObject({
    localDate: '2026-01-12',
    regularSession: 'closed',
    effectiveSession: 'unknown',
  });
  const summer = getCommoditySession('SILVER', date('2026-07-13T22:00:00Z'));
  expect(summer.regularSession).toBe('open');
  expect(getCommoditySession('CL', date('2026-07-13T21:30:00Z')).regularSession).toBe('closed');
  expect(getCommoditySession('CL', date('2026-07-18T12:00:00Z')).regularSession).toBe('closed');
});
test('ICE uses London local hours including Sunday opening', () => {
  expect(getCommoditySession('BRENTOIL', date('2026-07-12T22:00:00Z'))).toMatchObject({
    localDate: '2026-07-12',
    regularSession: 'open',
  });
  expect(getCommoditySession('BRENTOIL', date('2026-07-14T22:30:00Z')).regularSession).toBe(
    'closed'
  );
  expect(getCommoditySession('BRENTOIL', date('2026-01-13T12:00:00Z')).regularSession).toBe('open');
});
test('holiday and shortened sessions override regular hours only for covered dates', () => {
  const calendar = {
    source: 'exchange calendar',
    dates: {
      '2026-01-12': 'closed' as const,
      '2026-01-13': [[0, 600]] as const,
    },
  };
  expect(getCommoditySession('GOLD', date('2026-01-12T18:00:00Z'), calendar).effectiveSession).toBe(
    'closed'
  );
  expect(getCommoditySession('GOLD', date('2026-01-13T18:00:00Z'), calendar).effectiveSession).toBe(
    'closed'
  );
  expect(getCommoditySession('GOLD', date('2026-01-14T18:00:00Z'), calendar).effectiveSession).toBe(
    'unknown'
  );
  expect(
    getCommoditySession('CL', date('2026-01-14T18:00:00Z'), {
      source: 'exchange calendar',
      dates: { '2026-01-14': 'regular' },
    }).effectiveSession
  ).toBe('open');
});
test('rejects invalid time and overlapping calendar intervals', () => {
  expect(() => getCommoditySession('CL', new Date(NaN))).toThrow('INPUT_INVALID');
  expect(() =>
    getCommoditySession('CL', date('2026-01-14T18:00:00Z'), {
      source: 'exchange calendar',
      dates: {
        '2026-01-14': [
          [0, 600],
          [500, 800],
        ],
      },
    })
  ).toThrow('CALENDAR_INVALID');
});
