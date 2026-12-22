import {
  listDailyReports,
  listDailyReportSummaries,
  readDailyReport,
  resolveDailyReportsD1Database,
  writeDailyReport,
} from '@/lib/d1/dailyReportsRepository';
import {
  resolveHourlySnapshotsD1Database,
  upsertHourlySnapshotsToD1,
} from '@/lib/d1/hourlySnapshotsRepository';
import { OracleProvider } from '@/types/oracle/enums';

import { reportService } from '../reportService';

import type { DailyReportData, ReportSummary } from '../types';

jest.mock('@/lib/d1/dailyReportsRepository');
jest.mock('@/lib/d1/hourlySnapshotsRepository');

describe('daily report D1 routing', () => {
  const previous = process.env.DAILY_REPORTS_STORAGE;
  afterEach(() => {
    if (previous === undefined) delete process.env.DAILY_REPORTS_STORAGE;
    else process.env.DAILY_REPORTS_STORAGE = previous;
    jest.resetAllMocks();
  });

  it('uses D1 for writes and date reads when enabled', async () => {
    process.env.DAILY_REPORTS_STORAGE = 'd1';
    const db = { prepare: jest.fn() };
    jest.mocked(resolveDailyReportsD1Database).mockResolvedValue(db as never);
    const report = { reportDate: '2026-12-20' } as DailyReportData;
    jest.mocked(readDailyReport).mockResolvedValue(report);
    await reportService.persistReport(report);
    expect(writeDailyReport).toHaveBeenCalledWith(db, report);
    expect(await reportService.getReportByDate(report.reportDate)).toBe(report);
    expect(readDailyReport).toHaveBeenCalledWith(db, report.reportDate);
  });

  it('preserves offset pagination using date cursors', async () => {
    process.env.DAILY_REPORTS_STORAGE = 'd1';
    jest.mocked(resolveDailyReportsD1Database).mockResolvedValue({ prepare: jest.fn() } as never);
    const rows = Array.from({ length: 25 }, (_, i) => ({
      reportDate: `2026-12-${String(25 - i).padStart(2, '0')}`,
    }));
    jest
      .mocked(listDailyReports)
      .mockImplementation(
        async (_db, limit, before) =>
          rows
            .filter((row) => !before || row.reportDate < before)
            .slice(0, limit) as DailyReportData[]
      );
    jest
      .mocked(listDailyReportSummaries)
      .mockImplementation(
        async (_db, limit, before) =>
          rows
            .filter((row) => !before || row.reportDate < before)
            .slice(0, limit) as ReportSummary[]
      );
    const page = await reportService.listReports(12, 4);
    expect(page.map((row) => row.reportDate)).toEqual(
      rows.slice(4, 16).map((row) => row.reportDate)
    );
    expect(listDailyReports).toHaveBeenCalledTimes(2);
    expect(await reportService.listReportSummaries(3, 2)).toHaveLength(3);
  });

  it('routes hourly snapshot evidence writes to D1 when enabled', async () => {
    process.env.HOURLY_SNAPSHOTS_STORAGE = 'd1';
    const db = { prepare: jest.fn() };
    jest.mocked(resolveHourlySnapshotsD1Database).mockResolvedValue(db as never);
    jest.mocked(upsertHourlySnapshotsToD1).mockResolvedValue(1);
    const written = await reportService.upsertHourlySnapshots([
      {
        snapshotHour: new Date('2026-12-22T00:00:00.000Z'),
        provider: OracleProvider.Chainlink,
        symbol: 'ETH',
        chainId: 1,
        price: 3000,
        isSuccess: true,
      },
    ]);
    expect(written).toBe(1);
    expect(upsertHourlySnapshotsToD1).toHaveBeenCalledWith(
      db,
      expect.arrayContaining([
        expect.objectContaining({
          snapshot_hour: '2026-12-22T00:00:00.000Z',
          provider: OracleProvider.Chainlink,
          symbol: 'ETH',
          is_success: true,
        }),
      ])
    );
  });

  it('fails without D1 credentials instead of falling back to the old store', async () => {
    process.env.DAILY_REPORTS_STORAGE = 'd1';
    jest
      .mocked(resolveDailyReportsD1Database)
      .mockRejectedValue(new Error('DAILY_REPORTS_D1_HTTP_CONFIGURATION_MISSING'));
    await expect(reportService.getReportByDate('2026-12-20')).rejects.toThrow(
      'DAILY_REPORTS_D1_HTTP_CONFIGURATION_MISSING'
    );
  });
});
