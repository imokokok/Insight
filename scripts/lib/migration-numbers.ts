/**
 * Migration number guard.
 *
 * Two migrations sharing a numeric prefix cannot both be applied: Supabase
 * records `version` as the prefix, so the second one is either rejected or
 * silently skipped depending on the deploy path. This has collided twice
 * (0122 and 0129), so the check is automated instead of relying on whoever
 * picks the next number.
 *
 * A missing number is also a defect: it hides the fact that a migration was
 * written, merged or deployed under a different number, and it makes the
 * directory look denser than the applied history really is. Gaps are reported
 * with the numbers on both sides and every missing version, so an intentional
 * historical gap can be recorded explicitly instead of being re-discovered.
 *
 * The report must name every conflicting file and the repeated number; a
 * generic "duplicate migration" message is not actionable.
 */

export type DuplicateMigrationNumber = {
  /** The repeated four-digit or timestamp prefix. */
  number: string;
  /** Every file carrying that prefix, in directory order. */
  files: string[];
};

export type MigrationNumberGap = {
  /** The highest number before the gap, e.g. "0075". */
  after: string;
  /** The next existing number after the gap, e.g. "0077". */
  before: string;
  /** Every missing four-digit version between `after` and `before`. */
  missing: string[];
};

const NUMBERED_MIGRATION = /^(\d{4}|\d{14})_/;

/** Explicitly approved timestamp migrations recognized by repository ledger checks. */
export const APPROVED_TIMESTAMP_MIGRATIONS = [
  '20261128124037_telegram_readonly_scenarios.sql',
  '20261129124208_telegram_polymarket_source_evidence.sql',
  '20261130133506_telegram_kalshi_assessment.sql',
  '20261201155050_retire_supabase_market_reference_mirror.sql',
  '20261204080824_retire_monad_data_collection.sql',
  '20261204122001_position_monitor_poll_reservation.sql',
  '20261204152308_retire_oracle_watch_collection.sql',
  '20261206103658_p3_account_domain_baseline.sql',
  '20261206110852_p3_auth_user_profile_trigger.sql',
  '20261206112820_p3_restore_profile_timestamp_trigger_pause.sql',
  '20261206114941_p3_restore_profile_timestamp_trigger_resume.sql',
  '20261206174351_revoke_handle_new_user_execute.sql',
  '20261208162458_0159_collect_cadence_30m.sql',
  '20261209104501_credit_ledger_user_created_cursor_idx.sql',
  '20261209104708_telegram_link_challenges_user_created_idx.sql',
  '20261209192651_0160_s6_attempt_ledger.sql',
  '20261211112732_0161_s6_ledger_snapshot_integrity.sql',
  '20261211162149_0162_credit_ledger_wallet_acl_hardening.sql',
  '20261213230517_0163_p3_validate_credit_purchase_positive_constraints.sql',
  '20261213234811_0164_coverage_slo_30m_namespace.sql',
] as const;
const APPROVED_TIMESTAMP_MIGRATION_SET = new Set<string>(APPROVED_TIMESTAMP_MIGRATIONS);

export function parseMigrationVersion(file: string): string | null {
  return NUMBERED_MIGRATION.exec(file)?.[1] ?? null;
}

/** Reject new timestamp migrations while preserving duplicate/ledger recognition for history. */
export function findUnapprovedTimestampMigrations(files: string[]): string[] {
  return files.filter((file) => {
    const version = parseMigrationVersion(file);
    return version?.length === 14 && !APPROVED_TIMESTAMP_MIGRATION_SET.has(file);
  });
}

export function findDuplicateMigrationNumbers(files: string[]): DuplicateMigrationNumber[] {
  const byNumber = new Map<string, string[]>();
  for (const file of files) {
    const number = parseMigrationVersion(file);
    if (!number) continue;
    const existing = byNumber.get(number);
    if (existing) existing.push(file);
    else byNumber.set(number, [file]);
  }

  return [...byNumber.entries()]
    .filter(([, matches]) => matches.length > 1)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([number, matches]) => ({ number, files: matches }));
}

export function formatDuplicateMigrationNumbers(duplicates: DuplicateMigrationNumber[]): string {
  return duplicates
    .map(({ number, files }) => `Duplicate migration number ${number}: ${files.join(', ')}`)
    .join('\n');
}

/**
 * Odd numbers have no workflow meaning here, so a gap of "one past the highest
 * known number" is not detectable from the directory alone. This guard only
 * reports holes *inside* the existing range.
 */
export function findMigrationNumberGaps(files: string[]): MigrationNumberGap[] {
  const present = [
    ...new Set(
      files
        .map(parseMigrationVersion)
        .filter((number): number is string => number !== null && number.length === 4)
    ),
  ]
    .map(Number)
    .sort((left, right) => left - right);

  const gaps: MigrationNumberGap[] = [];
  for (let index = 0; index < present.length - 1; index += 1) {
    const after = present[index];
    const before = present[index + 1];
    const missing: string[] = [];
    for (let value = after + 1; value < before; value += 1) {
      missing.push(String(value).padStart(4, '0'));
    }
    if (missing.length > 0) {
      gaps.push({
        after: String(after).padStart(4, '0'),
        before: String(before).padStart(4, '0'),
        missing,
      });
    }
  }
  return gaps;
}

export function formatMigrationNumberGaps(gaps: MigrationNumberGap[]): string {
  return gaps
    .map(
      ({ after, before, missing }) =>
        `Missing migration number${missing.length > 1 ? 's' : ''} ${missing.join(', ')} between ${after} and ${before}`
    )
    .join('\n');
}
