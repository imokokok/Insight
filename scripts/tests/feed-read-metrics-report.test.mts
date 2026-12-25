import assert from 'node:assert/strict';
import test from 'node:test';
import { FeedReadMetrics } from '../../src/lib/oracles/feedReadMetrics.ts';
import { FeedReadReport } from '../feed-read-metrics-report.mts';

test('aggregates intervals and labels observed adapter loads', () => {
  const metrics = new FeedReadMetrics();
  metrics.recordRead('push_oracle', 'hit');
  metrics.recordRead('push_oracle', 'loaded');
  metrics.recordAdapterLoad('push_oracle', 12, true);
  const report = new FeedReadReport();
  assert.equal(report.add({ event: 'unrelated' }), false);
  assert.equal(
    report.add({
      event: 'feed_read_interval',
      at: '2026-12-25T02:00:00Z',
      metrics: metrics.drain(),
    }),
    true
  );
  metrics.recordRead('push_oracle', 'error');
  metrics.recordAdapterLoad('push_oracle', 8, false);
  report.add({ event: 'feed_read_interval', at: '2026-12-25T01:00:00Z', metrics: metrics.drain() });
  const result = report.result();
  assert.equal(result.observedEvents, 2);
  assert.equal(result.firstEventUtc, '2026-12-25T01:00:00.000Z');
  assert.deepEqual(result.sources.push_oracle, {
    reads: { hit: 1, loaded: 1, coalesced: 0, deferred: 0, bypassed: 0, error: 1 },
    adapterLoads: 2,
    adapterErrors: 1,
    durationSamples: 2,
    totalDurationMs: 20,
    maxDurationMs: 12,
    readsTotal: 3,
    adapterLoadsPerRead: 2 / 3,
    averageAdapterDurationMs: 10,
  });
});

test('rejects malformed events without changing totals', () => {
  const report = new FeedReadReport();
  const metrics = new FeedReadMetrics().snapshot();
  assert.throws(() => report.add({ event: 'feed_read_interval', at: 'invalid', metrics }));
  metrics.venue.adapterErrors = 1;
  assert.throws(() =>
    report.add({ event: 'feed_read_interval', at: '2026-12-25T00:00:00Z', metrics })
  );
  assert.equal(report.result().observedEvents, 0);
});
