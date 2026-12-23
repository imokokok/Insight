/* eslint-disable no-console */
/**
 * Direct Coverage SLO runner for GitHub Actions.
 *
 * Keeps the same response contract as /api/cron/coverage-slo while executing
 * on the scheduled runner instead of holding a Worker request open for the
 * sequential coverage probes. Reads and writes the D1 coverage SLO ledger;
 * requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.
 */
import { createRequestDeadline, RequestDeadlineExceededError } from '@/lib/utils/requestDeadline';
import { format } from 'node:util';

const COVERAGE_RUNNER_DEADLINE_MS = 225_000;
const MAX_PROVIDER_DIAGNOSTICS = 32;

function providerDiagnostics(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_PROVIDER_DIAGNOSTICS).flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.provider !== 'string' || row.provider.length === 0) return [];
    const ageSeconds =
      typeof row.ageSeconds === 'number' && Number.isFinite(row.ageSeconds) ? row.ageSeconds : null;
    return [
      {
        provider: row.provider.slice(0, 80),
        group: typeof row.group === 'string' ? row.group.slice(0, 80) : null,
        ageSeconds,
        reasons: Array.isArray(row.reasons)
          ? row.reasons
              .filter((reason): reason is string => typeof reason === 'string')
              .slice(0, 12)
              .map((reason) => reason.slice(0, 80))
          : [],
      },
    ];
  });
}

/**
 * The workflow parses stdout as one JSON document. Application modules emit
 * useful startup diagnostics through console methods while they are imported,
 * so isolate those diagnostics on stderr before loading them.
 */
function sendDiagnosticsToStderr(): void {
  const writeDiagnostic = (...args: unknown[]) => {
    process.stderr.write(`${format(...args)}\n`);
  };

  console.log = writeDiagnostic;
  console.info = writeDiagnostic;
  console.warn = writeDiagnostic;
  console.debug = writeDiagnostic;
}

async function main(): Promise<void> {
  sendDiagnosticsToStderr();
  const deadline = createRequestDeadline(
    undefined,
    COVERAGE_RUNNER_DEADLINE_MS,
    'Coverage collection deadline exceeded'
  );

  try {
    const [
      { installCoverageSloWorkerBindingResolver },
      { installFeedRegistryWorkerBindingResolver },
      { resolveInsightTimeseriesD1Database },
      { CoverageSloD1Http },
    ] = await Promise.all([
      import('@/lib/d1/coverageSloRepository'),
      import('@/lib/d1/feedRegistry'),
      import('@/lib/d1/insightTimeseriesD1'),
      import('./lib/coverageSloD1Http.mjs'),
    ]);
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
    const coverageDb = new CoverageSloD1Http(accountId, apiToken, deadline.signal);
    installCoverageSloWorkerBindingResolver(() => coverageDb);
    const timeseriesDb = await resolveInsightTimeseriesD1Database();
    installFeedRegistryWorkerBindingResolver(() => ({ withSession: () => timeseriesDb }));
    const { collectCoverageSlo, getCoverageAlertChanges, getCoverageSlo } =
      await import('@/lib/coverage/collector');
    const cadenceRaw = process.env.COVERAGE_SLOT_CADENCE_SECONDS ?? '1800';
    if (cadenceRaw !== '900' && cadenceRaw !== '1800') {
      throw new Error('COVERAGE_SLOT_CADENCE_INVALID');
    }
    const targets = await collectCoverageSlo({
      signal: deadline.signal,
      scheduledFor: process.env.CRON_SCHEDULED_FOR || undefined,
      cadenceSeconds: Number(cadenceRaw) as 900 | 1800,
    });
    const cadenceSeconds = Number(cadenceRaw) as 900 | 1800;
    const summary = await getCoverageSlo(24, { signal: deadline.signal, cadenceSeconds });
    const { newFailures, recoveries } = await getCoverageAlertChanges(targets, summary, {
      signal: deadline.signal,
      cadenceSeconds,
    });
    const alerts = summary.targets
      .filter(
        (target) =>
          ['MEASUREMENT_GAP', 'BELOW_OBJECTIVE'].includes(target.status) ||
          target.signedStatus === 'BELOW_OBJECTIVE'
      )
      .map((target) => ({
        asset: target.asset,
        chainId: target.chain_id,
        status: target.status,
        signedStatus: target.signedStatus,
        providerDiagnostics: providerDiagnostics(target.latest?.providers),
      }));
    const latestAlerts = summary.targets
      .filter(
        (target) => !target.latest || target.latest.status !== 'PASS' || !target.latest.signedReady
      )
      .map((target) => ({
        asset: target.asset,
        chainId: target.chain_id,
        status: target.latest?.status ?? 'MISSING',
        signedReady: target.latest?.signedReady ?? false,
        reasons: target.latest?.reasons ?? ['LATEST_SAMPLE_MISSING'],
        providerDiagnostics: providerDiagnostics(target.latest?.providers),
      }));

    process.stdout.write(
      `${JSON.stringify({ success: true, targets, alerts, latestAlerts, newFailures, recoveries })}\n`
    );
  } catch (error) {
    const code =
      deadline.didExpire() || error instanceof RequestDeadlineExceededError
        ? 'COVERAGE_COLLECTION_DEADLINE_EXCEEDED'
        : error instanceof Error && /^COVERAGE_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'COVERAGE_COLLECTION_FAILED';
    process.stdout.write(`${JSON.stringify({ success: false, error: code })}\n`);
    process.exitCode = 1;
  } finally {
    deadline.dispose();
  }
}

void main();
