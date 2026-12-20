import { assessMlModelFreshness, ML_MODEL_REVIEW_AGE_DAYS } from '../modelFreshness';

describe('assessMlModelFreshness', () => {
  const nowMs = Date.parse('2026-12-08T00:00:00.000Z');

  it('uses the existing 30-day review boundary', () => {
    const current = assessMlModelFreshness(
      new Date(nowMs - ML_MODEL_REVIEW_AGE_DAYS * 24 * 60 * 60 * 1_000).toISOString(),
      nowMs
    );
    const stale = assessMlModelFreshness(
      new Date(nowMs - (ML_MODEL_REVIEW_AGE_DAYS + 1) * 24 * 60 * 60 * 1_000).toISOString(),
      nowMs
    );

    expect(current).toEqual({ ageDays: 30, freshness: 'current', reviewAfterDays: 30 });
    expect(stale).toEqual({ ageDays: 31, freshness: 'stale', reviewAfterDays: 30 });
  });

  it.each([null, 'not-a-date', '2026-12-09T00:00:00.000Z'])(
    'reports unknown freshness for unavailable or invalid training time %s',
    (trainedAt) => {
      expect(assessMlModelFreshness(trainedAt, nowMs)).toEqual({
        ageDays: null,
        freshness: 'unknown',
        reviewAfterDays: 30,
      });
    }
  );
});
