import { evaluateFeedFreshness, type FeedFreshnessInput } from '../feedFreshnessPolicy';

const base: FeedFreshnessInput = {
  nowMs: 100_000,
  observedAtMs: 100_000,
  sourceUpdatedAtMs: 60_000,
  ttlMs: 30_000,
  maxSourceAgeMs: 45_000,
  sourceType: 'push_oracle',
  valueType: 'reference',
};

describe('feed freshness', () => {
  it('bounds reuse by source age even when TTL is longer', () => {
    expect(evaluateFeedFreshness(base)).toMatchObject({
      status: 'fresh',
      sourceAgeMs: 40_000,
      reuseUntilMs: 105_000,
      canReuse: true,
    });
    expect(evaluateFeedFreshness({ ...base, nowMs: 105_000 })).toMatchObject({
      status: 'stale',
      canReuse: false,
      shouldCheck: true,
    });
  });
  it('does not extend validity when an unchanged source is checked again', () => {
    expect(
      evaluateFeedFreshness({
        ...base,
        nowMs: 106_000,
        nextCheckAtMs: 110_000,
      })
    ).toMatchObject({ status: 'stale', canReuse: false, shouldCheck: false });
    expect(
      evaluateFeedFreshness({
        ...base,
        nowMs: 110_000,
        nextCheckAtMs: 110_000,
      })
    ).toMatchObject({ canReuse: false, shouldCheck: true });
  });
  it('respects quote expiry and TTL independently', () => {
    expect(
      evaluateFeedFreshness({
        ...base,
        validUntilMs: 102_000,
        valueType: 'quote',
        sourceType: 'dex_spot',
        nowMs: 102_000,
      })
    ).toMatchObject({ status: 'stale', canReuse: false, reuseUntilMs: 102_000 });
    expect(
      evaluateFeedFreshness({
        ...base,
        maxSourceAgeMs: 90_000,
        nowMs: 130_000,
      })
    ).toMatchObject({ canReuse: false, reuseUntilMs: 130_000 });
  });
  it('keeps unknown time explicit and requires an opt-in for display reuse', () => {
    const unknown = { ...base, sourceUpdatedAtMs: null };
    expect(evaluateFeedFreshness(unknown)).toMatchObject({ status: 'unknown', canReuse: false });
    expect(evaluateFeedFreshness({ ...unknown, allowUnknownSourceTime: true })).toMatchObject({
      status: 'unknown',
      canReuse: true,
    });
  });
  it('never reuses future observations or source timestamps', () => {
    expect(
      evaluateFeedFreshness({ ...base, sourceUpdatedAtMs: 100_001, allowUnknownSourceTime: true })
    ).toMatchObject({ status: 'unknown', canReuse: false });
    expect(evaluateFeedFreshness({ ...base, nowMs: 99_999 })).toMatchObject({
      status: 'unknown',
      canReuse: false,
    });
  });
  it('rejects invalid times and supports zero TTL', () => {
    expect(() => evaluateFeedFreshness({ ...base, ttlMs: -1 })).toThrow();
    expect(() => evaluateFeedFreshness({ ...base, nowMs: NaN })).toThrow();
    expect(evaluateFeedFreshness({ ...base, ttlMs: 0 })).toMatchObject({ canReuse: false });
  });
});
