import type { DailyReportData } from '@/lib/reports/types';

import {
  listDailyReports,
  listDailyReportSummaries,
  readDailyReport,
  writeDailyReport,
} from '../dailyReportsRepository';

function report(reportDate: string): DailyReportData {
  return {
    reportDate,
    reportTitle: 'Daily report',
    summary: 'Summary',
    recommendations: [],
    metrics: {
      totalSnapshots: 1,
      successfulSnapshots: 1,
      failedSnapshots: 0,
      overallSuccessRate: 100,
      avgDeviationPct: 0,
      maxDeviationPct: 0,
      totalAnomalies: 0,
      criticalEvents: 0,
      highEvents: 0,
      avgLatencyMs: 0,
      activeProviders: 1,
      activeAssets: 1,
      activeHours: 1,
    },
    topAssets: [],
    providerRankings: [],
    deviationEvents: [],
    anomalySummary: {
      total: 0,
      bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
      byProvider: {},
      byAsset: {},
    },
    coverageMatrix: [],
    failureBreakdown: [],
    previousDayComparison: {
      reportAvailable: false,
      successRateChangePct: 0,
      avgDeviationChangePct: 0,
      anomalyChangePct: 0,
      failedSnapshotsChangePct: 0,
    },
    riskImpacts: [],
    protocolLiquidationRisks: [],
    stablecoinDepeg: [],
    wrappedAssetPeg: [],
  };
}

type Stored = { report_date: string; payload_json: string; summary_json: string };

function database() {
  const rows = new Map<string, Stored>();
  return {
    rows,
    prepare(sql: string) {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async run() {
          const [report_date, payload_json, summary_json] = params as string[];
          rows.set(report_date, { report_date, payload_json, summary_json });
          return { success: true };
        },
        async first() {
          return rows.get(params[0] as string) ?? null;
        },
        async all() {
          const before = params.length === 2 ? (params[0] as string) : undefined;
          const limit = params[params.length - 1] as number;
          const results = [...rows.values()]
            .filter((row) => !before || row.report_date < before)
            .sort((a, b) => b.report_date.localeCompare(a.report_date))
            .slice(0, limit)
            .map((row) =>
              sql.includes('summary_json') && !sql.includes('payload_json')
                ? { report_date: row.report_date, summary_json: row.summary_json }
                : { report_date: row.report_date, payload_json: row.payload_json }
            );
          return { success: true, results };
        },
      };
      return statement;
    },
  };
}

describe('daily report D1 storage', () => {
  it('stores and replaces reports by date and reads bounded pages', async () => {
    const db = database();
    await writeDailyReport(db, report('2026-12-19'));
    await writeDailyReport(db, report('2026-12-20'));
    await writeDailyReport(db, { ...report('2026-12-20'), summary: 'Updated' });
    expect(db.rows.size).toBe(2);
    expect((await readDailyReport(db, '2026-12-20'))?.summary).toBe('Updated');
    expect(await readDailyReport(db, '2026-12-18')).toBeNull();
    expect((await listDailyReports(db, 1)).map((row) => row.reportDate)).toEqual(['2026-12-20']);
    expect(
      (await listDailyReportSummaries(db, 1, '2026-12-20')).map((row) => row.reportDate)
    ).toEqual(['2026-12-19']);
  });

  it('rejects invalid dates, page sizes and corrupted stored reports', async () => {
    const db = database();
    await expect(readDailyReport(db, '2026-02-30')).rejects.toThrow();
    await expect(listDailyReports(db, 11)).rejects.toThrow();
    await writeDailyReport(db, report('2026-12-20'));
    db.rows.get('2026-12-20')!.payload_json = JSON.stringify(report('2026-12-19'));
    await expect(readDailyReport(db, '2026-12-20')).rejects.toThrow('date mismatch');
  });

  it('rejects repeated or out-of-order page dates', async () => {
    const db = database();
    await writeDailyReport(db, report('2026-12-20'));
    const row = db.rows.get('2026-12-20')!;
    const invalid = {
      prepare: () => ({
        bind() {
          return this;
        },
        async all() {
          return { success: true, results: [row, row] };
        },
      }),
    };
    await expect(listDailyReports(invalid as never, 2)).rejects.toThrow('page order');
  });
});
