import assert from 'node:assert/strict';
import test from 'node:test';

import {
  reportQueries,
  summarize,
  windowStart,
  type QueryResult,
} from '../feed-acceptance-report.mts';

const now = Date.parse('2026-12-25T12:00:00Z');
const start = '2026-12-24T12:00:00.000Z';

test('bounds the reporting window and rejects invalid dates', () => {
  assert.equal(windowStart(undefined, now), start);
  assert.throws(() => windowStart('invalid', now));
  assert.throws(() => windowStart('2026-12-26T00:00:00Z', now));
  assert.throws(() => windowStart('2026-12-01T00:00:00Z', now));
  assert.throws(() => reportQueries("x' OR 1=1"));
});

test('reports bounded samples without inferring total counts', () => {
  const results: QueryResult[] = Array.from({ length: 7 }, () => ({
    success: true,
    results: [],
    meta: { rows_read: 2, rows_written: 0 },
  }));
  results[1].results = Array.from({ length: 101 }, (_, i) => ({ run_id: String(i) }));
  const report = summarize(results, start, now);
  assert.equal(report.receipts.published.truncated, true);
  assert.equal(report.receipts.published.countInReturnedRows, 100);
  assert.equal(report.registry, null);
  assert.ok(report.diagnostics.warnings.includes('Hourly snapshot is missing or delayed'));
  assert.equal(report.queryUsage[0].rowsWritten, 0);
  assert.throws(() => summarize(results.slice(1), start, now));
  assert.throws(() =>
    summarize([{ ...results[0], success: false }, ...results.slice(1)], start, now)
  );
});

test('flags delayed publications and low cadence samples without claiming population coverage', () => {
  const results: QueryResult[] = Array.from({ length: 7 }, () => ({ success: true, results: [] }));
  results[1].results = [{ scheduled_for_utc: start }];
  results[4].results = [{ snapshot_hour: '2026-12-25T11:00:00.000Z' }];
  results[6].results = [{ sample_count: 2 }];
  const report = summarize(results, start, now);
  assert.equal(report.diagnostics.latestPublicationAgeSeconds, 86400);
  assert.equal(report.diagnostics.latestSnapshotAgeSeconds, 3600);
  assert.deepEqual(report.diagnostics.warnings, [
    'No recent registry publication in window',
    'Cadence sample includes keys below 12 observations',
  ]);
});
