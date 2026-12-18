/**
 * Benchmark futures regular sessions. These do not establish the trading or
 * oracle hours of an xyz perpetual. Exchange holidays and exceptional notices
 * require a date-specific calendar entry from the caller.
 */
export const COMMODITY_BENCHMARKS = {
  GOLD: {
    benchmark: 'COMEX GC',
    timeZone: 'America/Chicago',
    source: 'https://www.cmegroup.com/markets/metals/precious/gold/specs',
  },
  SILVER: {
    benchmark: 'COMEX SI',
    timeZone: 'America/Chicago',
    source: 'https://www.cmegroup.com/markets/metals/precious/silver/specs',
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
