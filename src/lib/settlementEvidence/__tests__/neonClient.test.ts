/**
 * Neon settlement client configuration and read-path gating.
 *
 * Repository callers treat a disabled read gate or missing configuration as
 * an explicit failure; these helpers never select another database.
 */

import {
  getNeonSettlementReadSql,
  getNeonSettlementSql,
  readNeonSettlementConfig,
  resetNeonSettlementClientForTests,
  toPgPlaceholders,
} from '../neonClient';

jest.mock('@neondatabase/serverless', () => ({
  neon: jest.fn(() => ({ query: jest.fn(), transaction: jest.fn() })),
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

describe('readNeonSettlementConfig', () => {
  it('returns null when the database URL is missing or blank', () => {
    expect(readNeonSettlementConfig({})).toBeNull();
    expect(readNeonSettlementConfig({ NEON_SETTLEMENT_DATABASE_URL: '  ' })).toBeNull();
  });

  it('trims the configured database URL', () => {
    expect(
      readNeonSettlementConfig({
        NEON_SETTLEMENT_DATABASE_URL: '  postgres://u:p@ep.example.neon.tech/db  ',
      })
    ).toEqual({ connectionString: 'postgres://u:p@ep.example.neon.tech/db' });
  });
});

describe('getNeonSettlementSql', () => {
  it('returns null when Neon is not configured', () => {
    expect(getNeonSettlementSql({})).toBeNull();
  });

  it('returns a client when Neon is configured', () => {
    expect(
      getNeonSettlementSql({
        NEON_SETTLEMENT_DATABASE_URL: 'postgres://u:p@ep.example.aws.neon.tech/db',
      })
    ).not.toBeNull();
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
