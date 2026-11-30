/**
 * Neon settlement read-path gating (`getNeonSettlementReadSql`).
 *
 * Reads stay on Turso unless the read migration flag is explicitly enabled AND
 * a connection string is configured. The flag defaults off so a half-migrated
 * Neon table can never silently serve partial data.
 */

import {
  getNeonSettlementReadSql,
  resetNeonSettlementClientForTests,
  toPgPlaceholders,
} from '../neonClient';

jest.mock('@neondatabase/serverless', () => ({
  neon: jest.fn(() => ({ query: jest.fn() })),
}));

beforeEach(() => {
  resetNeonSettlementClientForTests();
});

describe('toPgPlaceholders', () => {
  it('rewrites positional ? placeholders in order', () => {
    expect(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2'
    );
  });
});

describe('getNeonSettlementReadSql', () => {
  it('returns null when the read flag is not set', () => {
    expect(getNeonSettlementReadSql({})).toBeNull();
  });

  it('returns null when the read flag is explicitly false', () => {
    expect(getNeonSettlementReadSql({ NEON_SETTLEMENT_READ_ENABLED: 'false' })).toBeNull();
  });

  it('returns null when the flag is on but no connection string is set', () => {
    expect(getNeonSettlementReadSql({ NEON_SETTLEMENT_READ_ENABLED: 'true' })).toBeNull();
  });

  it('returns a client when the flag is on and a connection string is set', () => {
    const client = getNeonSettlementReadSql({
      NEON_SETTLEMENT_READ_ENABLED: 'true',
      NEON_SETTLEMENT_DATABASE_URL: 'postgres://u:p@ep.example.aws.neon.tech/db',
    });
    expect(client).not.toBeNull();
  });
});
