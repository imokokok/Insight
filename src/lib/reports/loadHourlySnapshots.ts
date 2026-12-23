import {
  readHourlySnapshotsFromD1,
  resolveHourlySnapshotsD1Database,
} from '@/lib/d1/hourlySnapshotsRepository';

import type { SnapshotRow } from './types';

/**
 * Read a report/backfill range in seven-day windows. This preserves complete
 * history for long maintenance jobs while preventing one request from
 * expanding months of compressed archive payload at once.
 */
export async function loadHourlySnapshotsForRange(
  startAt: string,
  endAt: string
): Promise<SnapshotRow[]> {
  // Forward-only D1 storage: reads come exclusively from the timeseries D1
  // database. The legacy Supabase archive and Turso branches were retired with
  // the legacy feed architecture (2026-12-23).
  const db = await resolveHourlySnapshotsD1Database();
  return readHourlySnapshotsFromD1(db, startAt, endAt);
}

