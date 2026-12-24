import { FeedReadMetrics, type FeedReadOutcome } from '../feedReadMetrics';

describe('FeedReadMetrics', () => {
  it('counts consumer outcomes and actual adapter loads independently', () => {
    const metrics = new FeedReadMetrics();
    metrics.recordRead('push_oracle', 'hit');
    metrics.recordRead('push_oracle', 'loaded');
    metrics.recordRead('push_oracle', 'error');
    metrics.recordAdapterLoad('push_oracle', 12.5, true);
    metrics.recordAdapterLoad('push_oracle', 7, false);
    expect(metrics.snapshot().push_oracle).toEqual({
      reads: { hit: 1, loaded: 1, coalesced: 0, deferred: 0, bypassed: 0, error: 1 },
      adapterLoads: 2,
      adapterErrors: 1,
      durationSamples: 2,
      totalDurationMs: 19.5,
      maxDurationMs: 12.5,
    });
  });

  it('groups unknown sources into a fixed bucket and ignores invalid outcomes', () => {
    const metrics = new FeedReadMetrics();
    metrics.recordRead('unbounded-user-input', 'deferred');
    metrics.recordRead('other', 'bypassed');
    metrics.recordRead('other', '__proto__' as FeedReadOutcome);
    expect(metrics.snapshot().unknown.reads).toEqual({
      hit: 0,
      loaded: 0,
      coalesced: 0,
      deferred: 1,
      bypassed: 1,
      error: 0,
    });
    expect(Object.keys(metrics.snapshot())).toHaveLength(6);
  });

  it('counts loads but excludes invalid duration measurements', () => {
    const metrics = new FeedReadMetrics();
    for (const duration of [NaN, Infinity, -1, 0])
      metrics.recordAdapterLoad('venue', duration, false);
    expect(metrics.snapshot().venue).toMatchObject({
      adapterLoads: 4,
      adapterErrors: 4,
      durationSamples: 1,
      totalDurationMs: 0,
      maxDurationMs: 0,
    });
  });

  it('returns detached snapshots and drains one interval at a time', () => {
    const metrics = new FeedReadMetrics();
    metrics.recordRead('dex_twap', 'hit');
    const snapshot = metrics.snapshot();
    snapshot.dex_twap.reads.hit = 999;
    const drained = metrics.drain();
    expect(drained.dex_twap.reads.hit).toBe(1);
    metrics.recordRead('dex_twap', 'loaded');
    expect(metrics.snapshot().dex_twap.reads).toMatchObject({ hit: 0, loaded: 1 });
    expect(drained.dex_twap.reads.loaded).toBe(0);
  });
});
