import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';

import { compareMigrationLedger } from '../lib/migration-drift';
import {
  findUnapprovedTimestampMigrations,
  findDuplicateMigrationNumbers,
  findMigrationNumberGaps,
  APPROVED_TIMESTAMP_MIGRATIONS,
  formatDuplicateMigrationNumbers,
  formatMigrationNumberGaps,
  parseMigrationVersion,
} from '../lib/migration-numbers';

// The only hole in the committed history. 0076 was never committed; it is not a
// template for skipping numbers. Any new gap must fail this test and be either
// filled with the real migration or recorded here with a reason.
const KNOWN_GAPS = [
  {
    after: '0075',
    before: '0077',
    missing: ['0076'],
  },
];

test('the report names each conflicting file and the repeated number', () => {
  const duplicates = findDuplicateMigrationNumbers([
    '0122_acquisition_source_allowlist.sql',
    '0129_billing_schema_audit.sql',
    '0129_product_24h_concurrency_caps.sql',
    '0130_next.sql',
    'README.md',
  ]);

  assert.deepEqual(duplicates, [
    {
      number: '0129',
      files: ['0129_billing_schema_audit.sql', '0129_product_24h_concurrency_caps.sql'],
    },
  ]);
  assert.equal(
    formatDuplicateMigrationNumbers(duplicates),
    'Duplicate migration number 0129: 0129_billing_schema_audit.sql, 0129_product_24h_concurrency_caps.sql'
  );
});

test('unique numbers and unnumbered files pass', () => {
  assert.deepEqual(
    findDuplicateMigrationNumbers(['0128_waiver_comment.sql', '0129_audit.sql', 'notes.sql']),
    []
  );
  assert.equal(formatDuplicateMigrationNumbers([]), '');
});

test('migration version parser preserves four-digit and timestamp prefixes', () => {
  assert.equal(parseMigrationVersion('0078_snapshot_archive.sql'), '0078');
  assert.equal(parseMigrationVersion('20261206103658_p3_baseline.sql'), '20261206103658');
  assert.equal(parseMigrationVersion('notes.sql'), null);
  assert.equal(parseMigrationVersion('12345_not_a_version.sql'), null);
});

test('approved timestamp migrations remain recognized for ledger and duplicate checks', () => {
  const file = '20261206103658_p3_account_domain_baseline.sql';
  const forwardValidation =
    '20261213230517_0163_p3_validate_credit_purchase_positive_constraints.sql';
  const coverageCadence = '20261213234811_0164_coverage_slo_30m_namespace.sql';
  const version = parseMigrationVersion(file);
  assert.equal(version, '20261206103658');
  assert.deepEqual(findUnapprovedTimestampMigrations([forwardValidation, coverageCadence]), []);
  assert.deepEqual(findUnapprovedTimestampMigrations([...APPROVED_TIMESTAMP_MIGRATIONS]), []);
  assert.deepEqual(findDuplicateMigrationNumbers([file, '20261206103658_duplicate.sql']), [
    {
      number: '20261206103658',
      files: [file, '20261206103658_duplicate.sql'],
    },
  ]);

  const drift = compareMigrationLedger(
    [file],
    [{ version: '20261206103658', name: 'p3_account_domain_baseline' }]
  );
  assert.deepEqual(drift, {
    repositoryVersions: ['20261206103658'],
    ledgerVersions: ['20261206103658'],
    aheadInLedger: [],
    behindInLedger: [],
    nameMismatches: [],
  });

  const s6SnapshotIntegrity = '20261211112732_0161_s6_ledger_snapshot_integrity.sql';
  assert.ok(APPROVED_TIMESTAMP_MIGRATIONS.includes(s6SnapshotIntegrity));
  assert.deepEqual(findUnapprovedTimestampMigrations([s6SnapshotIntegrity]), []);
  const creditAclRepair = '20261211162149_0162_credit_ledger_wallet_acl_hardening.sql';
  assert.ok(APPROVED_TIMESTAMP_MIGRATIONS.includes(creditAclRepair));
  assert.deepEqual(findUnapprovedTimestampMigrations([creditAclRepair]), []);
});

test('rejects timestamp migrations that are not explicitly approved', () => {
  const newMigration = '20261208123000_new_timestamp_track.sql';
  assert.deepEqual(findUnapprovedTimestampMigrations([newMigration]), [newMigration]);
});

test('timestamp migration versions are checked for duplicates without joining the four-digit gap sequence', () => {
  const files = [
    '0157_legacy.sql',
    '20261206103658_p3_account_domain_baseline.sql',
    '20261206103658_duplicate.sql',
  ];

  assert.deepEqual(findDuplicateMigrationNumbers(files), [
    {
      number: '20261206103658',
      files: ['20261206103658_p3_account_domain_baseline.sql', '20261206103658_duplicate.sql'],
    },
  ]);
  assert.deepEqual(findMigrationNumberGaps(files), []);
});

test('a hole between two existing numbers names every missing version', () => {
  const gaps = findMigrationNumberGaps([
    '0130_product_24h_concurrency_caps.sql',
    '0132_oracle_watch_window_terms.sql',
    '0135_archive_guard_alignment.sql',
  ]);

  assert.deepEqual(gaps, [
    { after: '0130', before: '0132', missing: ['0131'] },
    { after: '0132', before: '0135', missing: ['0133', '0134'] },
  ]);
  assert.equal(
    formatMigrationNumberGaps(gaps),
    [
      'Missing migration number 0131 between 0130 and 0132',
      'Missing migration numbers 0133, 0134 between 0132 and 0135',
    ].join('\n')
  );
});

test('a contiguous sequence and unnumbered files have no gaps', () => {
  assert.deepEqual(
    findMigrationNumberGaps(['0130_a.sql', '0131_b.sql', '0132_c.sql', 'notes.sql']),
    []
  );
  assert.equal(formatMigrationNumberGaps([]), '');
});

test('supabase/migrations has no duplicate numeric prefix and only the recorded gap', async () => {
  const files = (
    await Promise.all(
      ['../../supabase/migrations/', '../../supabase-new/migrations/'].map(async (directory) => {
        try {
          return await readdir(new URL(directory, import.meta.url));
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            (error as NodeJS.ErrnoException).code === 'ENOENT'
          ) {
            return [];
          }
          throw error;
        }
      })
    )
  ).flat();
  const duplicates = findDuplicateMigrationNumbers(files);
  assert.equal(duplicates.length, 0, formatDuplicateMigrationNumbers(duplicates));
  const unapprovedTimestamps = findUnapprovedTimestampMigrations(files);
  assert.deepEqual(unapprovedTimestamps, []);

  const gaps = findMigrationNumberGaps(files);
  assert.deepEqual(
    gaps,
    KNOWN_GAPS,
    [
      formatMigrationNumberGaps(gaps),
      'A new gap must be filled with the real migration, or documented in KNOWN_GAPS',
      'in scripts/tests/migration-numbers.test.mts and docs/operations/migration-ledger.md.',
    ].join('\n')
  );
});
