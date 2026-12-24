/**
 * Conservative benchmark session windows. Metals use the CME calendar as a
 * conservative proxy for spot availability. These do not establish the trading or
 * oracle hours of an xyz perpetual. Exchange holidays and exceptional notices
 * require a date-specific calendar entry from the caller.
 */
export const COMMODITY_BENCHMARKS = {
  GOLD: {
    benchmark: 'XAU/USD spot',
    timeZone: 'America/Chicago',
    source: 'https://docs.chain.link/data-feeds/price-feeds/addresses?network=ethereum&search=XAU',
  },
  SILVER: {
    benchmark: 'XAG/USD spot',
    timeZone: 'America/Chicago',
    source: 'https://docs.chain.link/data-feeds/price-feeds/addresses?network=ethereum&search=XAG',
  },
  CL: {
    benchmark: 'NYMEX CL',
    timeZone: 'America/Chicago',
    source: 'https://www.cmegroup.com/markets/energy/crude-oil/light-sweet-crude/overview',
  },
  BRENTOIL: {
    benchmark: 'ICE Brent',
    timeZone: 'Europe/London',
    source: 'https://www.ice.com/products/219',
  },
} as const;

export type Commodity = keyof typeof COMMODITY_BENCHMARKS;
export type SessionInterval = readonly [startMinute: number, endMinute: number];
/** Entries are local exchange dates. Intervals are half-open and cannot cross midnight. */
export interface CommodityCalendar {
  source: string;
  dates: Readonly<Record<string, 'regular' | 'closed' | readonly SessionInterval[]>>;
}

function regularIntervals(symbol: Commodity, weekday: number): readonly SessionInterval[] {
  if (symbol === 'BRENTOIL') {
    if (weekday === 0) return [[1380, 1440]];
    if (weekday === 1) return [[0, 1380]];
    if (weekday >= 2 && weekday <= 5) return [[60, 1380]];
    return [];
  }
  if (weekday === 0) return [[1020, 1440]];
  if (weekday >= 1 && weekday <= 4)
    return [
      [0, 960],
      [1020, 1440],
    ];
  if (weekday === 5) return [[0, 960]];
  return [];
}

function localParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (key: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === key)?.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday') ?? '');
  const minute = Number(part('hour')) * 60 + Number(part('minute'));
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  if (weekday < 0 || !Number.isInteger(minute) || minute < 0 || minute >= 1440) {
    throw new Error('COMMODITY_LOCAL_TIME_UNAVAILABLE');
  }
  return { date, weekday, minute };
}

function contains(intervals: readonly SessionInterval[], minute: number) {
  let previousEnd = 0;
  for (const interval of intervals) {
    const [start, end] = interval;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < previousEnd ||
      start < 0 ||
      end > 1440 ||
      start >= end
    ) {
      throw new Error('COMMODITY_CALENDAR_INVALID');
    }
    previousEnd = end;
  }
  return intervals.some(([start, end]) => minute >= start && minute < end);
}

/**
 * Dated exchange holiday calendars for the benchmark futures. Dates come from
 * the CME Group Globex holiday schedule (2026–2027) and the UK bank holiday
 * schedule for ICE Brent. Early-close days are conservatively marked closed so
 * the session check never treats a shortened trading day as a full session.
 * Years without a published entry stay unknown and therefore fail closed.
 */
const CME_FULL_CLOSURES = {
  '2026': [
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-04-03',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2026-11-27',
    '2026-12-24',
    '2026-12-25',
  ],
  '2027': [
    '2027-01-01',
    '2027-01-18',
    '2027-02-15',
    '2027-03-26',
    '2027-05-31',
    '2027-06-18',
    '2027-07-05',
    '2027-09-06',
    '2027-11-24',
    '2027-11-25',
    '2027-12-24',
  ],
} as const;

const UK_BANK_HOLIDAYS = {
  '2026': [
    '2026-01-01',
    '2026-04-03',
    '2026-04-06',
    '2026-05-04',
    '2026-05-25',
    '2026-08-31',
    '2026-12-25',
    '2026-12-28',
  ],
  '2027': [
    '2027-01-01',
    '2027-03-26',
    '2027-03-29',
    '2027-05-03',
    '2027-05-31',
    '2027-08-30',
    '2027-12-27',
    '2027-12-28',
  ],
} as const;

function closureDates(symbol: Commodity, year: keyof typeof CME_FULL_CLOSURES) {
  return symbol === 'BRENTOIL' ? UK_BANK_HOLIDAYS[year] : CME_FULL_CLOSURES[year];
}

export const COMMODITY_CALENDAR_SOURCES = {
  CME: 'https://www.cmegroup.com/tools-information/holiday-calendar/',
  ICE: 'https://www.ice.com/holidays',
} as const;

/** Built-in dated holiday calendar; uncovered dates remain unknown. */
export function commodityHolidayCalendar(symbol: Commodity): CommodityCalendar {
  if (!Object.hasOwn(COMMODITY_BENCHMARKS, symbol)) {
    throw new Error('COMMODITY_SESSION_INPUT_INVALID');
  }
  const dates: Record<string, 'closed'> = {};
  for (const year of ['2026', '2027'] as const) {
    for (const date of closureDates(symbol, year)) dates[date] = 'closed';
  }
  return {
    source:
      symbol === 'BRENTOIL'
        ? `${COMMODITY_CALENDAR_SOURCES.ICE} (UK bank holidays, early closes marked closed)`
        : `${COMMODITY_CALENDAR_SOURCES.CME} (Globex holiday schedule, early closes marked closed)`,
    dates,
  };
}

/** Without a dated calendar entry, effective status remains unknown. */
export function getCommoditySession(
  symbol: Commodity,
  instant: Date,
  calendar?: CommodityCalendar
) {
  if (!Object.hasOwn(COMMODITY_BENCHMARKS, symbol) || !Number.isFinite(instant.getTime())) {
    throw new Error('COMMODITY_SESSION_INPUT_INVALID');
  }
  const spec = COMMODITY_BENCHMARKS[symbol];
  const local = localParts(instant, spec.timeZone);
  const regular = regularIntervals(symbol, local.weekday);
  const regularSession = contains(regular, local.minute) ? ('open' as const) : ('closed' as const);
  const entry = calendar?.dates[local.date];
  if (entry !== undefined && !calendar?.source.trim())
    throw new Error('COMMODITY_CALENDAR_INVALID');
  let effectiveSession: 'open' | 'closed' | 'unknown' = 'unknown';
  if (entry === 'regular') effectiveSession = regularSession;
  else if (entry === 'closed') effectiveSession = 'closed';
  else if (entry !== undefined)
    effectiveSession = contains(entry, local.minute) ? 'open' : 'closed';
  return {
    symbol,
    benchmark: spec.benchmark,
    timeZone: spec.timeZone,
    localDate: local.date,
    regularSession,
    effectiveSession,
    source: spec.source,
    calendarSource: entry === undefined ? null : calendar!.source,
  };
}
