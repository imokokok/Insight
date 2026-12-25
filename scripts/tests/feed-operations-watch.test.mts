import assert from 'node:assert/strict';
import test from 'node:test';
import { feedHealth } from '../feed-operations-watch.mts';

const now = Date.parse('2026-12-25T09:00:00Z');
function response(rows: unknown[]) {
  return { success: true, result: [{ success: true, results: rows }] };
}
test('checks publication and hourly snapshot ages independently', () => {
  const healthy = feedHealth(
    response([
      {
        published_at_ms: now - 60_000,
        source_cutoff_utc: '2026-12-25T08:59:00Z',
        snapshot_hour: '2026-12-25T08:00:00Z',
      },
    ]),
    now
  );
  assert.equal(healthy.status, 'healthy');
  const stale = feedHealth(
    response([
      {
        published_at_ms: now - 7_200_001,
        source_cutoff_utc: '2026-12-25T07:00:00Z',
        snapshot_hour: '2026-12-25T05:00:00Z',
      },
    ]),
    now
  );
  assert.equal(stale.registryStale, false);
  assert.equal(stale.snapshotStale, true);
  assert.equal(feedHealth(response([]), now).status, 'stale');
  assert.equal(
    feedHealth(response([{ published_at_ms: now - 7_201_000, snapshot_hour: null }]), now)
      .registryStale,
    true
  );
});
test('rejects failed, malformed and future observations', () => {
  for (const value of [
    null,
    {},
    { success: false },
    response([{ published_at_ms: now + 1, snapshot_hour: null }]),
    response([{ published_at_ms: now, snapshot_hour: 'invalid' }]),
  ])
    assert.throws(() => feedHealth(value, now));
});
