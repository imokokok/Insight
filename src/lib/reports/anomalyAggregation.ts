import {
  listDailyReports,
  resolveDailyReportsWorkerBinding,
} from '@/lib/d1/dailyReportsRepository';

import { reportService } from './reportService';

import type { DailyReportData } from './types';

// Match listReports(days) ordering and count while bounding D1 reads to three
// pages. A short page is incomplete evidence for the requested result.
async function readAnomalyReportsFromD1(days: number): Promise<DailyReportData[]> {
  if (!Number.isSafeInteger(days) || days < 1 || days > 30) {
    throw new Error('Invalid anomaly report count');
  }
  const database = await resolveDailyReportsWorkerBinding();
  if (!database) throw new Error('D1 anomaly report binding unavailable');

  const reports: DailyReportData[] = [];
  let beforeDate: string | undefined;
  for (let page = 0; page < 3 && reports.length < days; page++) {
    const limit = Math.min(10, days - reports.length);
    const rows = await listDailyReports(database, limit, beforeDate);
    if (rows.length !== limit) throw new Error('Incomplete D1 anomaly report page');
    for (const row of rows) {
      if (beforeDate !== undefined && row.reportDate >= beforeDate) {
        throw new Error('D1 anomaly report cursor did not advance');
      }
      reports.push(row);
      beforeDate = row.reportDate;
    }
  }
  if (reports.length !== days) throw new Error('Incomplete D1 anomaly reports');
  return reports;
}

export interface AnomalyAggregationInput {
  days: number;
}

export interface AnomalyEventRecord extends Record<string, unknown> {
  reportDate: string;
}

export interface AnomalyImpactRecord extends Record<string, unknown> {
  reportDate: string;
}

export interface AnomalyReportSummary {
  reportDate: string;
  totalAnomalies: number;
  criticalEvents: number;
  highEvents: number;
}

export interface AnomalyAggregationResult {
  periodDays: number;
  dateRange: {
    start: string;
    end: string;
  };
  totalEvents: number;
  bySeverity: Record<string, number>;
  byProvider: Record<string, number>;
  byAsset: Record<string, number>;
  allEvents: AnomalyEventRecord[];
  allImpacts: AnomalyImpactRecord[];
  reports: AnomalyReportSummary[];
}

/**
 * Aggregate anomaly events across daily reports.
 * Shared between the v1/anomalies API route and the MCP get_anomalies tool.
 */
export async function aggregateAnomalies(
  input: AnomalyAggregationInput
): Promise<AnomalyAggregationResult> {
  const { days } = input;
  const reports =
    process.env.ANOMALY_REPORTS_READ_MODE === 'd1'
      ? await readAnomalyReportsFromD1(days)
      : await reportService.listReports(days);

  const bySeverity: Record<string, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  const byProvider: Record<string, number> = {};
  const byAsset: Record<string, number> = {};
  let totalEvents = 0;

  const allEvents: AnomalyEventRecord[] = [];
  const allImpacts: AnomalyImpactRecord[] = [];
  const reportSummaries: AnomalyReportSummary[] = [];

  for (const report of reports) {
    const summary = report.anomalySummary;
    totalEvents += summary.total;

    for (const [severity, count] of Object.entries(summary.bySeverity)) {
      bySeverity[severity] = (bySeverity[severity] ?? 0) + count;
    }
    for (const [provider, count] of Object.entries(summary.byProvider)) {
      byProvider[provider] = (byProvider[provider] ?? 0) + count;
    }
    for (const [asset, count] of Object.entries(summary.byAsset)) {
      byAsset[asset] = (byAsset[asset] ?? 0) + count;
    }

    for (const event of report.deviationEvents) {
      allEvents.push({ ...event, reportDate: report.reportDate });
    }
    for (const impact of report.riskImpacts) {
      allImpacts.push({ ...impact, reportDate: report.reportDate });
    }

    reportSummaries.push({
      reportDate: report.reportDate,
      totalAnomalies: summary.total,
      criticalEvents: summary.bySeverity.critical ?? 0,
      highEvents: summary.bySeverity.high ?? 0,
    });
  }

  return {
    periodDays: days,
    dateRange: {
      start: reports[reports.length - 1]?.reportDate,
      end: reports[0]?.reportDate,
    },
    totalEvents,
    bySeverity,
    byProvider,
    byAsset,
    allEvents,
    allImpacts,
    reports: reportSummaries,
  };
}
