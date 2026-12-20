import { readTursoPricePayloadCompactionPolicy, readTursoPriceRetentionPolicy } from '../client';
import { readTursoPriceProjectionMaxLagSeconds } from '../projectionConfig';

describe('Turso price client configuration', () => {
  it('uses the documented projection-lag default', () => {
    expect(readTursoPriceProjectionMaxLagSeconds({})).toBe(3_600);
  });

  it('accepts a bounded explicit projection-lag SLO', () => {
    expect(
      readTursoPriceProjectionMaxLagSeconds({ TURSO_PRICE_PROJECTION_MAX_LAG_SECONDS: '90' })
    ).toBe(90);
  });

  it.each(['0', '-1', '1.5', '86401', 'not-a-number'])('rejects invalid SLO %s', (value) => {
    expect(() =>
      readTursoPriceProjectionMaxLagSeconds({ TURSO_PRICE_PROJECTION_MAX_LAG_SECONDS: value })
    ).toThrow('Invalid TURSO_PRICE_PROJECTION_MAX_LAG_SECONDS');
  });

  it('defaults the high-resolution raw stream to thirty days', () => {
    expect(readTursoPriceRetentionPolicy({})).toEqual({ rawRetentionDays: 30 });
  });

  it('defaults to a 30-day ACKed payload compaction window and keeps it configurable', () => {
    expect(readTursoPricePayloadCompactionPolicy({})).toEqual({
      ackedPayloadRetentionDays: 30,
    });
    expect(
      readTursoPricePayloadCompactionPolicy({
        TURSO_PRICE_RAW_RETENTION_DAYS: '7',
        TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS: '30',
      })
    ).toEqual({ ackedPayloadRetentionDays: 30 });
  });

  it('accepts a shorter ACKed payload window', () => {
    expect(
      readTursoPricePayloadCompactionPolicy({
        TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS: '7',
      })
    ).toEqual({ ackedPayloadRetentionDays: 7 });
  });

  it.each(['0', '3651', 'abc'])('rejects ACKed payload window %s', (value) => {
    expect(() =>
      readTursoPricePayloadCompactionPolicy({ TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS: value })
    ).toThrow('Invalid TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS');
  });
});
