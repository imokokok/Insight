import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildApiAuditCapacityReport, type ApiAuditCapacityReport } from './api-audit-capacity.mjs';
import { P4_STORAGE_TARGETS } from './backup-manifest.mjs';

export const BACKUP_SCOPES = [
  {
    provider: 'supabase-new',
    cadence: 'daily',
    objects: [
      'public.* business tables (enumerate from the live catalog before export)',
      'auth.users',
      'auth.identities',
      'auth.sessions',
      'auth.refresh_tokens',
      'auth.mfa_amr_claims',
      'auth.flow_state',
      'auth.one_time_tokens',
      'schema, indexes, functions, triggers, and grants required to restore the selected tables',
    ],
    destination: 'Existing Turso database archive (candidate; approval required)',
  },
  {
    provider: 'neon',
    cadence: 'daily',
    objects: [
      'public settlement-evidence tables (exact live table list must be captured with the P3 cutover manifest)',
      'schema, indexes, constraints, functions, and grants required to restore the selected tables',
    ],
    destination: 'Existing Turso database archive (candidate; approval required)',
  },
  {
    provider: 'turso-insight',
    cadence: 'weekly',
    objects: ['all tables and schema objects discovered by scripts/turso/dump-ops.ts'],
    destination: 'Existing Neon database archive (candidate; approval required)',
  },
  {
    provider: 'archive-b-snapshot-archives',
    cadence: 'one-time',
    objects: ['existing verified snapshot_archives export artifact; no recurring live transfer'],
    destination: 'Existing Turso database archive (candidate; approval required)',
  },
] as const;

export const RETENTION_REFERENCE = [
  {
    table: 'public.snapshot_archives',
    retentionDays: 90,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.price_snapshots',
    retentionDays: 120,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.hourly_price_snapshots',
    retentionDays: 120,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.market_reference_snapshots',
    retentionDays: 90,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.position_lifecycles',
    retentionDays: 180,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.oracle_watch_checks',
    retentionDays: 180,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.oracle_watch_windows',
    retentionDays: 180,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.execution_receipts',
    retentionDays: null,
    source:
      'supabase/migrations/0138_market_reference_retention_90.sql; permanent evidence boundary',
  },
  {
    table: 'public.reputation_history',
    retentionDays: 7,
    source: 'supabase/migrations/0004_functions.sql + migration 0138',
  },
  {
    table: 'public.api_key_usage',
    retentionDays: 90,
    source: 'supabase/migrations/0004_functions.sql cleanup_api_key_usage()',
  },
  {
    table: 'public.feed_health_snapshots',
    retentionDays: 60,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.manip_cost_pool_snapshots',
    retentionDays: 365,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.dex_market_swap_events',
    retentionDays: 35,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.pre_trade_checks',
    retentionDays: 180,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.coverage_slo_samples',
    retentionDays: 90,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'public.coverage_slo_samples_30m',
    retentionDays: 90,
    source: 'pending cadence-isolated rollout migration; legacy coverage history stays separate',
  },
  {
    table: 'public.cron_dispatch_runs',
    retentionDays: 30,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
  {
    table: 'cron.job_run_details',
    retentionDays: 30,
    source: 'supabase/migrations/0138_market_reference_retention_90.sql',
  },
] as const;

const REQUIRED_ENV = [
  'SUPABASE_NEW_DATABASE_URL',
  'NEON_DATABASE_URL',
  'NEON_API_AUDIT_DATABASE_URL',
  'NEON_TURSO_ARCHIVE_DATABASE_URL',
  'TURSO_OPS_DATABASE_URL',
  'TURSO_OPS_AUTH_TOKEN',
  'TURSO_BACKUP_WRITE_AUTH_TOKEN',
  'BACKUP_ENCRYPTION_KEY_B64',
] as const;

export interface MaintenancePlanReport {
  generatedAt: string;
  mode: 'report-only';
  status: 'blocked';
  blockers: string[];
  sourceCounts: 'unknown until a bounded source inventory is run';
  targetCounts: 'unknown until restore into an isolated target is verified';
  hashes: 'not measured; no artifact has been created or read';
  backupScopes: typeof BACKUP_SCOPES;
  storageTargets: typeof P4_STORAGE_TARGETS;
  apiAuditCapacity: ApiAuditCapacityReport;
  retentionReference: Array<{
    table: string;
    retentionDays: number | null;
    source: string;
    liveMapping: 'unverified';
    pendingDeleteCount:
      | 'unknown: no eligible-row scan was run'
      | 'not applicable: policy has no delete path';
  }>;
  acceptance: string[];
  resourceBounds: string[];
}

export function buildMaintenancePlanReport(
  env: NodeJS.ProcessEnv,
  now = new Date()
): MaintenancePlanReport {
  const missing = REQUIRED_ENV.filter((name) => {
    const presenceFlag = env[`MAINTENANCE_HAS_${name}`];
    if (presenceFlag !== undefined) return presenceFlag !== 'true';
    return !env[name];
  });
  const apiAuditCapacity = buildApiAuditCapacityReport(env, now);
  const blockers = [
    'Report-only phase: no database dump, database write, cleanup, or restore was executed.',
    'P3 production source and table manifest are not verified; only the new production Supabase project may be backed up.',
    'Source and restored-target row counts are unknown. A source-vs-restore count and primary-key-ordered content fingerprint is required per table.',
    'Artifact presence and SHA-256 are unknown. A later approved run must list the database manifest, read back every chunk, verify checksums, decrypt, and validate the archive in isolation.',
    'Retention targets are historical migration references only: live table mappings and eligible-row counts are unverified; no bounded retention inventory was run.',
    'The 90-day per-request audit retention is a proposal; the legacy raw api_key_usage schema has no confirmed TTL, and existing raw rows must remain until migration equivalence and restore acceptance.',
  ];
  if (env.MAINTENANCE_BACKUP_TOPOLOGY_APPROVED !== 'true') {
    blockers.push('Cross-database backup target map is a candidate and lacks explicit approval.');
  }
  if (env.MAINTENANCE_NEON_API_AUDIT_APPROVED !== 'true') {
    blockers.push('Neon per-request API audit retention lacks explicit approval.');
  }
  if (apiAuditCapacity.status !== 'within-budget') {
    blockers.push(
      'Neon per-request audit capacity is ' +
        apiAuditCapacity.status +
        ': ' +
        apiAuditCapacity.blockers.join(' ')
    );
  }
  if (missing.length > 0)
    blockers.push(`Missing required secrets or configuration: ${missing.join(', ')}.`);

  return {
    generatedAt: now.toISOString(),
    mode: 'report-only',
    status: 'blocked',
    blockers,
    sourceCounts: 'unknown until a bounded source inventory is run',
    targetCounts: 'unknown until restore into an isolated target is verified',
    hashes: 'not measured; no artifact has been created or read',
    backupScopes: BACKUP_SCOPES,
    storageTargets: P4_STORAGE_TARGETS,
    apiAuditCapacity,
    retentionReference: RETENTION_REFERENCE.map((entry) => ({
      ...entry,
      liveMapping: 'unverified' as const,
      pendingDeleteCount:
        entry.retentionDays === null
          ? ('not applicable: policy has no delete path' as const)
          : ('unknown: no eligible-row scan was run' as const),
    })),
    acceptance: [
      'Freeze the exact source project IDs and table manifest after P3 production cutover; exclude the retired Supabase project and its user data.',
      'Record per-table source row counts and primary-key-ordered content fingerprints; cap catalog enumeration and use indexed/keyset reads for row data.',
      'Compress before AES-256-GCM encryption; store the key outside the repository and use database-scoped least-privilege credentials.',
      'Record the source ID, generation, chunk count, byte length, ciphertext SHA-256, format version, and snapshot timestamp in the manifest.',
      'Read back all chunks, verify the full ciphertext SHA-256 before decrypting, restore to an isolated target, and compare every table count and fingerprint.',
      'Do not enable cleanup or mark backup acceptance passed until the one-week report-only review and isolated restore drill are approved.',
      'Do not delete legacy raw api_key_usage rows until event migration, per-event reconciliation, retention policy approval, and isolated restore validation pass.',
    ],
    resourceBounds: [
      'This report performs no database requests or writes and scans no business rows.',
      'The current Turso exporter streams bounded pages and validates a local replay; future runs must preserve its per-page row cap.',
      'PostgreSQL table inventory must be capped at 200 relations per schema; overflow is an error requiring a reviewed manifest update.',
      'Do not use whole-table COUNT(*) scans on unbounded production tables; derive counts during the backup stream or use a bounded indexed primary-key traversal.',
      'For a later retention preview, require an index-backed cutoff predicate, keyset pagination, a 250-row page size, a 10-second query timeout, and a 10,000-key per-table ceiling; report `>=10000 (truncated)` at the ceiling, never an exact count.',
      'Include Supabase and Neon egress, Neon CU-hours, Turso row usage, and database archive peak bytes in the usage review before enabling any scheduled write.',
      'Compute projection uses integer milli-CU-hours: month-to-date usage + forecast baseline consumption for the remaining current month + incremental audit and backup writes.',
      'Capacity status requires fresh (at most 26-hour-old) sourced observations for request volume, measured row bytes, provider usage, artifact bytes, incremental projections, and billing policy.',
    ],
  };
}

function renderMarkdown(report: MaintenancePlanReport): string {
  const rows = report.backupScopes.map(
    (scope) =>
      `| ${scope.provider} | ${scope.cadence} | ${scope.objects.join('<br>')} | ${scope.destination} |`
  );
  return [
    '# Database maintenance readiness',
    '',
    `- Generated: ${report.generatedAt}`,
    `- Mode: ${report.mode}`,
    `- Status: **${report.status.toUpperCase()}**`,
    '- Source row counts: unknown',
    '- Restored target row counts: unknown',
    '- Artifact SHA-256/object presence: not measured',
    '',
    '## Planned backup objects',
    '',
    '| Source | Cadence | Objects | Database target (candidate) |',
    '|---|---|---|---|',
    ...rows,
    '',
    '## Cross-database target map (candidate; approval required)',
    '',
    '| Source | Target | Data class | Cadence | Retention | Basis | Requires approval |',
    '|---|---|---|---|---:|---|---|',
    ...report.storageTargets.map(
      (target) =>
        `| ${target.source} | ${target.target} | ${target.kind} | ${target.cadence} | ${target.retentionDays} days | ${target.retentionBasis} | ${target.requiresApproval} |`
    ),
    '',
    '## Neon API audit capacity',
    '',
    `- Status: **${report.apiAuditCapacity.status}**`,
    `- Projected storage: ${report.apiAuditCapacity.projectedStorageBytes ?? 'unknown'} / ${report.apiAuditCapacity.storageLimitBytes ?? 'unknown'} bytes`,
    `- Projected compute: ${report.apiAuditCapacity.projectedCuMilliHours ?? 'unknown'} / ${report.apiAuditCapacity.cuMilliHoursLimit ?? 'unknown'} milli-CU-hours`,
    '- Compute projection includes month-to-date usage plus forecast baseline consumption for the remainder of this billing month and incremental audit/backup writes.',
    `- Projected egress: ${report.apiAuditCapacity.projectedEgressBytes ?? 'unknown'} / ${report.apiAuditCapacity.egressLimitBytes ?? 'unknown'} bytes`,
    `- 90-day request events: ${report.apiAuditCapacity.auditEvents90d ?? 'unknown'}`,
    `- Measured bytes per event: ${report.apiAuditCapacity.measuredBytesPerEvent ?? 'unknown'}`,
    `- Retained backup generations including rotation staging: ${report.apiAuditCapacity.retainedBackupGenerations ?? 'unknown'}`,
    `- Evidence sources: audit=${report.apiAuditCapacity.observation.auditSource ?? 'unknown'}; Neon=${report.apiAuditCapacity.observation.neonSource ?? 'unknown'}; backup=${report.apiAuditCapacity.observation.backupSource ?? 'unknown'}; projection=${report.apiAuditCapacity.observation.projectionSource ?? 'unknown'}; billing=${report.apiAuditCapacity.observation.costPolicySource ?? 'unknown'}`,
    ...report.apiAuditCapacity.blockers.map((blocker) => `- ${blocker}`),
    '',
    '## Retention reference (not a live table inventory)',
    '',
    '| Historical table reference | Policy | Live mapping | Pending-delete count | Source |',
    '|---|---:|---|---|---|',
    ...report.retentionReference.map(
      (entry) =>
        `| ${entry.table} | ${entry.retentionDays === null ? 'permanent / no delete' : `${entry.retentionDays} days`} | ${entry.liveMapping} | ${entry.pendingDeleteCount} | ${entry.source} |`
    ),
    '',
    '## Blockers',
    '',
    ...report.blockers.map((blocker) => `- ${blocker}`),
    '',
    '## Acceptance checks',
    '',
    ...report.acceptance.map((item) => `- ${item}`),
    '',
    '## Resource bounds',
    '',
    ...report.resourceBounds.map((item) => `- ${item}`),
    '',
  ].join('\n');
}

export function renderMaintenancePlan(
  report: MaintenancePlanReport,
  format: 'json' | 'markdown'
): string {
  return format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
}

async function main(): Promise<void> {
  const formatIndex = process.argv.indexOf('--format');
  const formatValue = formatIndex >= 0 ? process.argv[formatIndex + 1] : 'markdown';
  if (formatValue !== 'json' && formatValue !== 'markdown') {
    throw new Error('Usage: --format json|markdown');
  }
  const report = buildMaintenancePlanReport(process.env);
  process.stdout.write(renderMaintenancePlan(report, formatValue));
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(
      '[maintenance-plan] FAILED:',
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
