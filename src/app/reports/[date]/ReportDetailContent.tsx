'use client';

import { useState } from 'react';

import Link from 'next/link';

import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  BarChart3,
  Calendar,
  CheckCircle2,
  Globe,
  Grid3X3,
  Radio,
  Share2,
  Shield,
  ShieldAlert,
  TrendingDown,
  XCircle,
} from 'lucide-react';

import { EditorialWorkspaceHeader, EvidenceProcessRail } from '@/components/editorial';
import { ErrorBoundary } from '@/components/error-boundary';
import type { DailyReportData } from '@/lib/reports/reportService';

import {
  AssetTable,
  AssetTableInsight,
  CoverageMatrix,
  CoverageMatrixInsight,
  FailureBreakdown,
  FailureBreakdownInsight,
  ProviderRankingTable,
  ProviderRankingTableInsight,
} from './components/ReportDataTables';
import {
  HealthScoreGauge,
  NetworkHealthInsight,
  OracleHealthSummary,
  ProtocolLiquidationRiskPanel,
  ProtocolLiquidationRiskPanelInsight,
} from './components/ReportHealthPanel';
import {
  AnomalyBreakdown,
  AnomalyBreakdownInsight,
  DeviationEvents,
  DeviationEventsInsight,
  PreviousDayComparison,
  PreviousDayComparisonInsight,
  UnifiedRiskPanel,
  UnifiedRiskPanelInsight,
} from './components/ReportRiskPanels';
import {
  CollapsibleSummarySection,
  KeyTakeaways,
  MetricCard,
  SectionCard,
  StatusBadge,
} from './components/ReportShared';
import {
  AssetPerformancePreview,
  DeviationEventsPreview,
  FailureBreakdownPreview,
  LiquidationRiskPreview,
  ProviderPerformancePreview,
  RiskSummaryPreview,
} from './ReportDetailPreviews';

interface ReportDetailContentProps {
  initialReport: DailyReportData;
}

export default function ReportDetailContent({ initialReport }: ReportDetailContentProps) {
  const report = initialReport;
  const [copied, setCopied] = useState(false);

  const dateLabel = new Date(report.reportDate).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <ErrorBoundary level="page" componentName="ReportDetailContent">
      <div className="editorial-workspace evidence-workbench research-workbench daily-report-workbench min-h-screen">
        <div className="editorial-frame mx-auto max-w-[1440px] px-5 pb-20 pt-4 sm:px-8 lg:px-12 lg:pb-28">
          <EditorialWorkspaceHeader
            index="05.1"
            stage="Daily record"
            eyebrow={`${dateLabel} · ${report.reportTitle}`}
            title="Read the day as evidence, not noise."
            description={report.summary}
            evidence={['Network health', 'Deviation events', 'Coverage record']}
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href="/reports"
                  className="group inline-flex items-center gap-1.5 border border-slate-900/20 bg-white px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:border-blue-400 hover:text-blue-700"
                >
                  <ArrowLeft className="h-3.5 w-3.5 transition-transform group-hover:-translate-x-0.5" />
                  Report archive
                </Link>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-2 border border-slate-950 bg-slate-950 px-3 py-2 text-xs font-medium text-white transition-colors hover:border-blue-700 hover:bg-blue-700"
                >
                  {copied ? <CheckCircle2 className="h-4 w-4" /> : <Share2 className="h-4 w-4" />}
                  {copied ? 'Copied' : 'Share'}
                </button>
              </div>
            }
          />

          <EvidenceProcessRail
            label="Reading path"
            items={[
              { label: 'Read the condition', detail: 'Health · success · coverage' },
              { label: 'Inspect the events', detail: 'Deviation · anomaly · impact' },
              { label: 'Trace the evidence', detail: 'Provider · asset · failure' },
            ]}
          />

          <div className="workbench-section-heading mb-3 mt-7 flex flex-col gap-3 border-b border-slate-900/15 pb-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="editorial-index mb-1">01 — Daily position</p>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <Calendar className="h-3.5 w-3.5" />
                {dateLabel}
                <StatusBadge metrics={report.metrics} />
              </div>
            </div>
            <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
              30 minute snapshots
            </span>
          </div>

          {/* KPIs */}
          <div className="report-daily-metrics mb-7 grid grid-cols-2 border-y border-slate-900/15 lg:grid-cols-4">
            <MetricCard
              label="Success rate"
              value={`${report.metrics.overallSuccessRate.toFixed(1)}%`}
              subtext={`${report.metrics.successfulSnapshots.toLocaleString()} of ${report.metrics.totalSnapshots.toLocaleString()} snapshots`}
              icon={Shield}
              tone={
                report.metrics.overallSuccessRate >= 99
                  ? 'good'
                  : report.metrics.overallSuccessRate >= 95
                    ? 'neutral'
                    : 'warning'
              }
            />
            <MetricCard
              label="Avg deviation"
              value={`${report.metrics.avgDeviationPct.toFixed(3)}%`}
              subtext="Across all providers"
              icon={BarChart3}
              tone={
                report.metrics.avgDeviationPct < 0.2
                  ? 'good'
                  : report.metrics.avgDeviationPct < 0.5
                    ? 'neutral'
                    : 'warning'
              }
            />
            <MetricCard
              label="Anomalies"
              value={String(report.metrics.totalAnomalies)}
              subtext={`${report.metrics.criticalEvents} critical, ${report.metrics.highEvents} high`}
              icon={AlertTriangle}
              tone={
                report.metrics.totalAnomalies === 0
                  ? 'good'
                  : report.metrics.criticalEvents > 0
                    ? 'bad'
                    : 'warning'
              }
            />
            <MetricCard
              label="Active providers"
              value={String(report.metrics.activeProviders)}
              subtext={`${report.metrics.activeAssets} assets tracked`}
              icon={Globe}
              tone="neutral"
            />
          </div>

          {/* Key takeaways */}
          <div className="mb-10">
            <p className="report-section-heading editorial-index mb-3 border-b border-slate-900/15 pb-3">
              02 — Read the conclusions
            </p>
            <KeyTakeaways report={report} />
          </div>

          {/* Feedback overview */}
          <p className="report-section-heading editorial-index mb-3 border-b border-slate-900/15 pb-3">
            03 — Inspect the evidence
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
            <SectionCard title="Network health" icon={Shield}>
              <HealthScoreGauge report={report} />
              <OracleHealthSummary report={report} />
              <NetworkHealthInsight report={report} />
            </SectionCard>

            <SectionCard title="Anomaly breakdown" icon={AlertTriangle}>
              <AnomalyBreakdown report={report} />
              <AnomalyBreakdownInsight report={report} />
            </SectionCard>

            <SectionCard title="Day-over-day" icon={ArrowLeftRight}>
              <PreviousDayComparison comparison={report.previousDayComparison} />
              <PreviousDayComparisonInsight comparison={report.previousDayComparison} />
            </SectionCard>
          </div>

          {/* Unified risk summary */}
          <CollapsibleSummarySection
            title="Risk summary"
            icon={ShieldAlert}
            className="mb-6"
            summary={<RiskSummaryPreview report={report} />}
          >
            <UnifiedRiskPanel report={report} />
            <UnifiedRiskPanelInsight report={report} />
          </CollapsibleSummarySection>

          {/* Deviation events */}
          <CollapsibleSummarySection
            title="Deviation events"
            icon={AlertTriangle}
            className="mb-6"
            summary={<DeviationEventsPreview report={report} />}
          >
            <DeviationEvents report={report} />
            <DeviationEventsInsight report={report} />
          </CollapsibleSummarySection>

          {/* Lending liquidation stress test */}
          <CollapsibleSummarySection
            title="Lending liquidation stress test"
            icon={TrendingDown}
            className="mb-6"
            summary={<LiquidationRiskPreview risks={report.protocolLiquidationRisks ?? []} />}
          >
            <ProtocolLiquidationRiskPanel risks={report.protocolLiquidationRisks ?? []} />
            <ProtocolLiquidationRiskPanelInsight risks={report.protocolLiquidationRisks ?? []} />
          </CollapsibleSummarySection>

          {/* ML model health */}
          {report.metrics.mlModelHealth && (
            <CollapsibleSummarySection
              title="ML model health"
              icon={Shield}
              className="mb-6"
              summary={<MlModelHealthPreview health={report.metrics.mlModelHealth} />}
            >
              <MlModelHealthPanel health={report.metrics.mlModelHealth} />
            </CollapsibleSummarySection>
          )}

          {/* Detailed data tables with summary preview */}
          <CollapsibleSummarySection
            title="Provider performance"
            icon={Radio}
            className="mb-6"
            summary={<ProviderPerformancePreview rankings={report.providerRankings} />}
          >
            <ProviderRankingTable rankings={report.providerRankings} />
            <ProviderRankingTableInsight rankings={report.providerRankings} />
          </CollapsibleSummarySection>

          <CollapsibleSummarySection
            title="Asset performance"
            icon={BarChart3}
            className="mb-6"
            summary={<AssetPerformancePreview assets={report.topAssets} />}
          >
            <AssetTable assets={report.topAssets} />
            <AssetTableInsight assets={report.topAssets} />
          </CollapsibleSummarySection>

          <SectionCard title="Provider × asset coverage" icon={Grid3X3} className="mb-6">
            <CoverageMatrix matrix={report.coverageMatrix} />
            <CoverageMatrixInsight matrix={report.coverageMatrix} />
          </SectionCard>

          {report.failureBreakdown && report.failureBreakdown.length > 0 && (
            <CollapsibleSummarySection
              title="Failure breakdown"
              icon={XCircle}
              className="mb-6"
              summary={<FailureBreakdownPreview breakdown={report.failureBreakdown} />}
            >
              <FailureBreakdown breakdown={report.failureBreakdown} />
              <FailureBreakdownInsight breakdown={report.failureBreakdown} />
            </CollapsibleSummarySection>
          )}

          {/* Footer note */}
          <footer className="mt-10 pt-6 border-t border-gray-200">
            <p className="text-xs text-gray-500 leading-relaxed">
              Generated automatically by Insight from 30-minute cross-oracle snapshots collected
              throughout the day. Data is collected from public oracle feeds and may not represent
              full intraday price history. For current data, visit the{' '}
              <Link
                href="/price-insight"
                className="text-gray-900 underline hover:text-primary-600 transition-colors"
              >
                Price Insight dashboard
              </Link>
              .
            </p>
          </footer>
        </div>
      </div>
    </ErrorBoundary>
  );
}

function MlModelHealthPreview({
  health,
}: {
  health: NonNullable<DailyReportData['metrics']['mlModelHealth']>;
}) {
  if (!health.active) {
    return <span className="text-sm text-gray-500">Model inactive — rule-based signals only.</span>;
  }
  const horizons = health.horizons
    .filter((h) => h.verified)
    .map((h) => `${h.name} auc ${h.auc !== null ? h.auc.toFixed(3) : 'n/a'}`)
    .join(' · ');
  const realized = health.realized;
  return (
    <span className="text-sm text-gray-600">
      {horizons || 'no verified horizons'}
      {health.ageDays != null ? ` · model age ${health.ageDays}d` : ''}
      {health.freshness === 'unknown' ? ' · model age unknown' : ''}
      {realized && realized.labeled > 0
        ? ` · realized ${realized.auc !== null ? realized.auc.toFixed(3) : 'n/a'} on ${realized.labeled} labeled checks`
        : ''}
      {health.freshness === 'stale' ? ' · review needed' : ''}
    </span>
  );
}

function MlModelHealthPanel({
  health,
}: {
  health: NonNullable<DailyReportData['metrics']['mlModelHealth']>;
}) {
  const modelDot = !health.active
    ? 'bg-gray-300'
    : health.freshness === 'stale'
      ? 'bg-amber-500'
      : health.freshness === 'unknown'
        ? 'bg-gray-400'
        : 'bg-green-500';
  const modelLabel = !health.active
    ? 'Inactive'
    : health.freshness === 'stale'
      ? 'Active · review needed'
      : health.freshness === 'unknown'
        ? 'Active · age unknown'
        : 'Active';
  const hasRealizedSamples = (['1h', '6h'] as const).some(
    (name) => (health.realized?.byHorizon?.[name]?.labeled ?? 0) > 0
  );

  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center gap-2">
        <span className={`inline-block w-2 h-2 rounded-full ${modelDot}`} />
        <span className="font-medium text-gray-800">{modelLabel}</span>
        <span className="text-gray-500">
          {health.trainedAt
            ? `· trained ${health.trainedAt.slice(0, 10)}${health.ageDays != null ? ` (${health.ageDays} days ago)` : ''}`
            : ''}
        </span>
      </div>

      {health.freshness === 'stale' && (
        <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          The deployed model is older than the {health.reviewAfterDays ?? 30}-day review window.
          Newly collected data may not be reflected in these advisory scores yet.
        </p>
      )}

      {health.horizons.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500 border-b border-gray-200">
                <th className="py-2 pr-3 font-medium">Horizon</th>
                <th className="py-2 pr-3 font-medium">Verified</th>
                <th className="py-2 pr-3 font-medium">Train rows</th>
                <th className="py-2 pr-3 font-medium">Validation rows</th>
                <th className="py-2 pr-3 font-medium">Test rows</th>
                <th className="py-2 pr-3 font-medium">Test positives</th>
                <th className="py-2 pr-3 font-medium">Positive episodes</th>
                <th className="py-2 pr-3 font-medium">Market ref test rows</th>
                <th className="py-2 pr-3 font-medium">Market divergence positives</th>
                <th className="py-2 pr-3 font-medium">High cutoff</th>
                <th className="py-2 pr-3 font-medium">Test AUC</th>
                <th className="py-2 pr-3 font-medium">Precision @ high</th>
                <th className="py-2 pr-3 font-medium">Recall @ high</th>
              </tr>
            </thead>
            <tbody>
              {health.horizons.map((h) => (
                <tr key={h.name} className="border-b border-gray-100">
                  <td className="py-2 pr-3 font-medium text-gray-800">{h.name}</td>
                  <td className="py-2 pr-3 text-gray-600">{h.verified ? 'yes' : 'no'}</td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.trainSamples?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.validationSamples?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.testSamples?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.testPositives?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.testPositiveEpisodes?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.marketReferenceTestSamples?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.marketDivergenceTestPositives?.toLocaleString() ?? '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.highThreshold != null ? h.highThreshold.toFixed(3) : '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.auc !== null ? h.auc.toFixed(4) : '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.precision !== null ? h.precision.toFixed(4) : '—'}
                  </td>
                  <td className="py-2 pr-3 tabular-nums text-gray-600">
                    {h.recall !== null ? h.recall.toFixed(4) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="text-xs text-gray-500 leading-relaxed">
        {health.realized?.byHorizon && hasRealizedSamples ? (
          <div>
            <p>
              Realized closed-loop outcomes over the last{' '}
              {Math.round((health.realized.windowHours ?? 168) / 24)} days:
            </p>
            {(['1h', '6h'] as const).map((name) => {
              const horizon = health.realized?.byHorizon?.[name];
              return (
                <p key={name}>
                  {name}:{' '}
                  {horizon && horizon.labeled > 0
                    ? `${horizon.labeled.toLocaleString()} labeled checks, ${horizon.positives.toLocaleString()} abnormal outcomes, realized AUC ${horizon.auc !== null ? horizon.auc.toFixed(3) : 'n/a'}`
                    : 'no eligible labeled checks'}
                </p>
              );
            })}
          </div>
        ) : health.realized?.byHorizon ? (
          <p>
            No eligible checks with both a saved ML score and completed outcomes in the last 7 days.
            This is missing feedback data, not a zero-error model result; outcomes are backfilled
            after each 1h/6h window closes.
          </p>
        ) : health.realized && health.realized.labeled > 0 ? (
          <p>
            Realized closed-loop accuracy on labeled pre-trade checks (last 7 days):{' '}
            {health.realized.labeled.toLocaleString()} checks,{' '}
            {health.realized.positives.toLocaleString()} with abnormal outcomes, realized AUC{' '}
            {health.realized.auc !== null ? health.realized.auc.toFixed(3) : 'n/a'}. The score feeds
            display and audit only — it does not escalate verdicts or size positions.
          </p>
        ) : (
          <p>
            No eligible checks with both a saved ML score and completed outcomes in the last 7 days.
            This is missing feedback data, not a zero-error model result; outcomes are backfilled
            after each 1h/6h window closes. The ML score remains advisory and does not authorize
            transactions or size positions.
          </p>
        )}
        {health.realized?.byHorizon && (
          <p className="mt-2">
            Scores feed display and audit only — they do not authorize transactions, escalate
            verdicts, or size positions.
          </p>
        )}
      </div>
    </div>
  );
}
