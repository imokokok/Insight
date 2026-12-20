/**
 * NYSE core cash session calendar used as a reference for US equity/index
 * underlyings. It excludes extended hours, unscheduled closures and venue-specific
 * index publication hours. Dates are from the NYSE 2026–2028 calendar:
 * https://www.nyse.com/trade/hours-calendars
 */
const HOLIDAYS: Readonly<Record<string, readonly string[]>> = {
  '2026': [
    '01-01',
    '01-19',
    '02-16',
    '04-03',
    '05-25',
    '06-19',
    '07-03',
    '09-07',
    '11-26',
    '12-25',
  ],
  '2027': [
    '01-01',
    '01-18',
    '02-15',
    '03-26',
    '05-31',
    '06-18',
    '07-05',
    '09-06',
    '11-25',
    '12-24',
  ],
  '2028': ['01-17', '02-21', '04-14', '05-29', '06-19', '07-04', '09-04', '11-23', '12-25'],
};

const EARLY_CLOSES = new Set([
  '2026-11-27',
  '2026-12-24',
  '2027-11-26',
  '2028-07-03',
  '2028-11-24',
]);

const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function localParts(timestamp: number) {
  const parts = Object.fromEntries(
    formatter.formatToParts(timestamp).map((part) => [part.type, part.value])
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function localTimeToUtc(year: number, month: number, day: number, hour: number, minute: number) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  // Core session boundaries occur away from DST transition hours.
  for (let i = 0; i < 2; i++) {
    const p = localParts(guess);
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += target - represented;
  }
  return guess;
}

/** Classify the scheduled NYSE core session at an instant. */
export function usEquityCoreSession(at: Date) {
  const timestamp = at.getTime();
  if (!Number.isFinite(timestamp)) throw new Error('INVALID_SESSION_TIMESTAMP');
  const p = localParts(timestamp);
  const date =
    String(p.year).padStart(4, '0') +
    '-' +
    String(p.month).padStart(2, '0') +
    '-' +
    String(p.day).padStart(2, '0');
  const base = { calendar: 'NYSE_CORE' as const, timeZone: 'America/New_York' as const, date };
  const holidays = HOLIDAYS[String(p.year)];
  if (!holidays) {
    return {
      ...base,
      status: 'unknown' as const,
      reason: 'calendar-unavailable' as const,
      opensAt: null,
      closesAt: null,
    };
  }
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  if (weekday === 0 || weekday === 6 || holidays.includes(date.slice(5))) {
    return {
      ...base,
      status: 'closed' as const,
      reason: weekday === 0 || weekday === 6 ? ('weekend' as const) : ('holiday' as const),
      opensAt: null,
      closesAt: null,
    };
  }
  const opens = localTimeToUtc(p.year, p.month, p.day, 9, 30);
  const closes = localTimeToUtc(p.year, p.month, p.day, EARLY_CLOSES.has(date) ? 13 : 16, 0);
  return {
    ...base,
    status: timestamp >= opens && timestamp < closes ? ('open' as const) : ('closed' as const),
    reason:
      timestamp < opens
        ? ('before-open' as const)
        : timestamp >= closes
          ? ('after-close' as const)
          : null,
    opensAt: new Date(opens).toISOString(),
    closesAt: new Date(closes).toISOString(),
  };
}

/**
 * Return the last scheduled core close at or before the instant.
 * This calendar lookup does not establish that a price was published at that close.
 * Unknown calendar years and the bounded search horizon return null.
 */
export function lastUsEquityCoreClose(at: Date): string | null {
  const timestamp = at.getTime();
  if (!Number.isFinite(timestamp)) throw new Error('INVALID_SESSION_TIMESTAMP');

  const today = usEquityCoreSession(at);
  if (today.status === 'unknown') return null;
  if (today.closesAt && Date.parse(today.closesAt) <= timestamp) return today.closesAt;

  // Noon UTC is on the same New York calendar date throughout the year.
  const day = Date.parse(today.date + 'T12:00:00Z');
  for (let offset = 1; offset <= 14; offset++) {
    const previous = usEquityCoreSession(new Date(day - offset * 86_400_000));
    if (previous.status === 'unknown') return null;
    if (previous.closesAt) return previous.closesAt;
  }
  return null;
}
