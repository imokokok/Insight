#!/usr/bin/env node
/* eslint-disable no-console */
/**
 * Bounded, dry-run-first reconciliation for the three settlement tables.
 *
 * Read-only by default. Apply mode requires an explicit --apply and the
 * operator assertion --writers-paused. It never deletes rows or performs DDL.
 */
import { createHash } from 'node:crypto';

import { createClient } from '@libsql/client/web';
import { neon } from '@neondatabase/serverless';
import { z } from 'zod';

import { computePayloadHash } from '@/lib/settlementEvidence/engine';
import { toPgPlaceholders } from '@/lib/settlementEvidence/neonClient';
import {
  planSettlementReconciliation,
  type SettlementCandleRecord,
  type SettlementEvidencePackRecord,
  type SettlementWatchRecord,
  type SettlementReconciliationInput,
  type SettlementReconciliationPlan,
} from '@/lib/settlementEvidence/reconciliation';
import {
  SETTLEMENT_EVIDENCE_GRADES,
  SETTLEMENT_EVIDENCE_SCHEMA_VERSION,
  SETTLEMENT_VENUES,
  SettlementEvidencePayloadSchema,
} from '@/lib/settlementEvidence/types';

const DEFAULT_MAX_ROWS_PER_TABLE = 250;
const HARD_MAX_ROWS_PER_TABLE = 2_000;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_APPLY_STATEMENTS = 500;

const DatabaseInteger = z
  .union([z.number(), z.string()])
  .transform((value) => Number(value))
  .refine((value) => Number.isSafeInteger(value), 'expected a safe integer');

const DatabaseBoolean = z
  .union([z.boolean(), z.literal(0), z.literal(1), z.literal('0'), z.literal('1')])
  .transform((value) => value === true || value === 1 || value === '1');

const DatabaseDecimalText = z
  .union([z.string(), z.number()])
  .transform((value) => String(value))
  .refine((value) => Number.isFinite(Number(value)), 'expected a finite decimal');

const WatchRowSchema = z
  .object({
    market_slug: z.string().min(1),
    gamma_id: z.string().min(1),
    question: z.string(),
    asset: z.string().min(1),
    window_seconds: DatabaseInteger,
    window_start_ms: DatabaseInteger,
    window_end_ms: DatabaseInteger,
    settlement_venue: z.enum(SETTLEMENT_VENUES),
    resolution_source_url: z.string().nullable(),
    closed: DatabaseBoolean,
    declared_outcome: z.enum(['Up', 'Down']).nullable(),
    outcome_prices_json: z.string().nullable(),
    first_seen_ms: DatabaseInteger,
    updated_at_ms: DatabaseInteger,
  })
  .strict();

const CandleRowSchema = z
  .object({
    market_slug: z.string().min(1),
    venue: z.string().min(1),
    interval_seconds: DatabaseInteger,
    bucket_ts: DatabaseInteger,
    open: DatabaseDecimalText,
    high: DatabaseDecimalText,
    low: DatabaseDecimalText,
    close: DatabaseDecimalText,
    volume: DatabaseDecimalText.nullable(),
    rights_scope: z.string().min(1),
    delivery_policy: z.string().min(1),
    collected_at_ms: DatabaseInteger,
  })
  .strict();

const EvidencePackRowSchema = z
  .object({
    market_slug: z.string().min(1),
    schema_version: DatabaseInteger,
    canonical_payload: z.string().min(2),
    payload_hash: z.string().regex(/^[a-f0-9]{64}$/i),
    uid: z.string().nullable(),
    attester: z.string().nullable(),
    signature: z.string().nullable(),
    grade: z.enum(SETTLEMENT_EVIDENCE_GRADES),
    created_at_ms: DatabaseInteger,
  })
  .strict();

const SELECTS = [
  {
    key: 'watches',
    sql:
      'SELECT market_slug, gamma_id, question, asset, window_seconds, window_start_ms, ' +
      'window_end_ms, settlement_venue, resolution_source_url, closed, declared_outcome, ' +
      'outcome_prices_json, first_seen_ms, updated_at_ms ' +
      'FROM settlement_market_watch ORDER BY market_slug ASC LIMIT ?',
    schema: WatchRowSchema,
  },
  {
    key: 'candles',
    sql: 'SELECT * FROM settlement_window_candles ORDER BY market_slug ASC, venue ASC, interval_seconds ASC, bucket_ts ASC LIMIT ?',
    schema: CandleRowSchema,
  },
  {
    key: 'packs',
    sql: 'SELECT * FROM settlement_evidence_packs ORDER BY market_slug ASC LIMIT ?',
    schema: EvidencePackRowSchema,
  },
] as const;

interface Options {
  apply: boolean;
  writersPaused: boolean;
  maxRows: number;
}

function parseOptions(args: string[]): Options {
  let apply = false;
  let writersPaused = false;
  let maxRows = DEFAULT_MAX_ROWS_PER_TABLE;

  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node --env-file-if-exists=.env.local --import tsx scripts/reconcile-settlement-neon.mts [--apply --writers-paused] [--max-rows=N]'
      );
      console.log(
        'Default mode reads both stores and prints a bounded plan; it performs no writes.'
      );
      process.exit(0);
    }
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--writers-paused') {
      writersPaused = true;
      continue;
    }
    if (arg.startsWith('--max-rows=')) {
      maxRows = Number(arg.slice('--max-rows='.length));
      continue;
    }
    throw new Error('unknown argument: ' + arg);
  }

  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > HARD_MAX_ROWS_PER_TABLE) {
    throw new Error('max rows must be an integer from 1 to ' + HARD_MAX_ROWS_PER_TABLE);
  }
  if (apply && !writersPaused) {
    throw new Error(
      '--apply requires --writers-paused; pause settlement writers before reconciliation'
    );
  }
  return { apply, writersPaused, maxRows };
}

function parseRows<T>(table: string, values: unknown[], schema: z.ZodType<T>): T[] {
  return values.map((value, index) => {
    const result = schema.safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      const field = issue?.path.join('.') || 'row';
      throw new Error(table + ' row ' + index + ' failed validation at ' + field);
    }
    return result.data;
  });
}

function validateEvidencePayloads(rows: SettlementEvidencePackRecord[]): void {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.canonical_payload);
    } catch {
      throw new Error('evidence pack row ' + index + ' has invalid canonical_payload JSON');
    }
    const payload = SettlementEvidencePayloadSchema.safeParse(parsed);
    if (
      !payload.success ||
      payload.data.marketSlug !== row.market_slug ||
      payload.data.schemaVersion !== row.schema_version ||
      row.schema_version !== SETTLEMENT_EVIDENCE_SCHEMA_VERSION ||
      computePayloadHash(payload.data) !== row.payload_hash
    ) {
      throw new Error('evidence pack row ' + index + ' failed payload boundary validation');
    }
  }
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function digest(rows: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function allPlans(plan: SettlementReconciliationPlan) {
  return [
    ['settlement_market_watch', 'watches', plan.watches],
    ['settlement_window_candles', 'candles', plan.candles],
    ['settlement_evidence_packs', 'packs', plan.packs],
  ] as const;
}

function totalConflicts(plan: SettlementReconciliationPlan): number {
  return allPlans(plan).reduce((total, [, , table]) => total + table.conflicts.length, 0);
}

function plannedWrites(plan: SettlementReconciliationPlan): number {
  return allPlans(plan).reduce(
    (total, [, , table]) => total + table.writeToTurso.length + table.writeToNeon.length,
    0
  );
}

interface ReconciliationSnapshot extends SettlementReconciliationInput {
  maxRows: number;
  snapshot: SettlementReconciliationInput;
}

function sameSnapshot(
  left: SettlementReconciliationInput,
  right: SettlementReconciliationInput
): boolean {
  return (
    digest(left.turso.watches) === digest(right.turso.watches) &&
    digest(left.turso.candles) === digest(right.turso.candles) &&
    digest(left.turso.packs) === digest(right.turso.packs) &&
    digest(left.neon.watches) === digest(right.neon.watches) &&
    digest(left.neon.candles) === digest(right.neon.candles) &&
    digest(left.neon.packs) === digest(right.neon.packs)
  );
}

function reportPlan(
  input: ReconciliationSnapshot,
  plan: SettlementReconciliationPlan,
  mode: string
): void {
  console.log('mode=' + mode + ' rowCapPerStorePerTable=' + input.maxRows);
  for (const [name, key, table] of allPlans(plan)) {
    const tursoRows = table.tursoRows;
    const neonRows = table.neonRows;
    const sourceRows = input.snapshot.turso[key];
    const destinationRows = input.snapshot.neon[key];
    console.log(
      JSON.stringify({
        table: name,
        tursoRows,
        neonRows,
        tursoSha256: digest(sourceRows),
        neonSha256: digest(destinationRows),
        writeToTurso: table.writeToTurso.length,
        writeToNeon: table.writeToNeon.length,
        conflicts: table.conflicts.length,
      })
    );
    for (const conflict of table.conflicts) {
      console.error(JSON.stringify({ table: name, key: conflict.key, reason: conflict.reason }));
    }
  }
}

type WriteStatement = { sql: string; args: (string | number | null)[] };

function watchStatement(row: SettlementWatchRecord): WriteStatement {
  return {
    sql:
      'INSERT INTO settlement_market_watch (' +
      'market_slug, gamma_id, question, asset, window_seconds, window_start_ms, window_end_ms, ' +
      'settlement_venue, resolution_source_url, closed, declared_outcome, outcome_prices_json, ' +
      'first_seen_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (market_slug) DO UPDATE SET gamma_id = excluded.gamma_id, ' +
      'question = excluded.question, asset = excluded.asset, window_seconds = excluded.window_seconds, ' +
      'window_start_ms = excluded.window_start_ms, window_end_ms = excluded.window_end_ms, ' +
      'settlement_venue = excluded.settlement_venue, resolution_source_url = excluded.resolution_source_url, ' +
      'closed = excluded.closed, declared_outcome = excluded.declared_outcome, ' +
      'outcome_prices_json = excluded.outcome_prices_json, first_seen_ms = excluded.first_seen_ms, ' +
      'updated_at_ms = excluded.updated_at_ms ' +
      'WHERE excluded.updated_at_ms >= settlement_market_watch.updated_at_ms',
    args: [
      row.market_slug,
      row.gamma_id,
      row.question,
      row.asset,
      row.window_seconds,
      row.window_start_ms,
      row.window_end_ms,
      row.settlement_venue,
      row.resolution_source_url,
      row.closed ? 1 : 0,
      row.declared_outcome,
      row.outcome_prices_json,
      row.first_seen_ms,
      row.updated_at_ms,
    ],
  };
}

function candleStatement(row: SettlementCandleRecord): WriteStatement {
  return {
    sql:
      'INSERT INTO settlement_window_candles (' +
      'market_slug, venue, interval_seconds, bucket_ts, open, high, low, close, volume, ' +
      'rights_scope, delivery_policy, collected_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (market_slug, venue, interval_seconds, bucket_ts) DO NOTHING',
    args: [
      row.market_slug,
      row.venue,
      row.interval_seconds,
      row.bucket_ts,
      row.open,
      row.high,
      row.low,
      row.close,
      row.volume,
      row.rights_scope,
      row.delivery_policy,
      row.collected_at_ms,
    ],
  };
}

function packStatement(row: SettlementEvidencePackRecord): WriteStatement {
  return {
    sql:
      'INSERT INTO settlement_evidence_packs (' +
      'market_slug, schema_version, canonical_payload, payload_hash, uid, attester, signature, grade, created_at_ms) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (market_slug) DO UPDATE SET ' +
      'schema_version = excluded.schema_version, canonical_payload = excluded.canonical_payload, ' +
      'payload_hash = excluded.payload_hash, uid = excluded.uid, attester = excluded.attester, ' +
      'signature = excluded.signature, grade = excluded.grade, created_at_ms = excluded.created_at_ms ' +
      'WHERE excluded.created_at_ms > settlement_evidence_packs.created_at_ms',
    args: [
      row.market_slug,
      row.schema_version,
      row.canonical_payload,
      row.payload_hash,
      row.uid,
      row.attester,
      row.signature,
      row.grade,
      row.created_at_ms,
    ],
  };
}

function writesFor(plan: SettlementReconciliationPlan) {
  const toTurso = [
    ...plan.watches.writeToTurso.map(watchStatement),
    ...plan.candles.writeToTurso.map(candleStatement),
    ...plan.packs.writeToTurso.map(packStatement),
  ];
  const toNeon = [
    ...plan.watches.writeToNeon.map(watchStatement),
    ...plan.candles.writeToNeon.map(candleStatement),
    ...plan.packs.writeToNeon.map(packStatement),
  ];
  return { toTurso, toNeon };
}

async function readSnapshot(
  tursoClient: ReturnType<typeof createClient>,
  neonSql: ReturnType<typeof neon>,
  maxRows: number
): Promise<ReconciliationSnapshot> {
  const limit = maxRows + 1;
  const tursoStatements = SELECTS.map((statement) => [statement.sql, [limit]] as const);
  const neonQueries = SELECTS.map((statement) =>
    neonSql.query(toPgPlaceholders(statement.sql), [limit])
  );
  const [tursoResults, neonResults] = await Promise.all([
    tursoClient.batch(tursoStatements, 'read'),
    neonSql.transaction(neonQueries),
  ]);

  const turso = {
    watches: parseRows(
      'settlement_market_watch/Turso',
      tursoResults[0].rows as unknown[],
      WatchRowSchema
    ),
    candles: parseRows(
      'settlement_window_candles/Turso',
      tursoResults[1].rows as unknown[],
      CandleRowSchema
    ),
    packs: parseRows(
      'settlement_evidence_packs/Turso',
      tursoResults[2].rows as unknown[],
      EvidencePackRowSchema
    ),
  };
  const neon = {
    watches: parseRows('settlement_market_watch/Neon', neonResults[0] as unknown[], WatchRowSchema),
    candles: parseRows(
      'settlement_window_candles/Neon',
      neonResults[1] as unknown[],
      CandleRowSchema
    ),
    packs: parseRows(
      'settlement_evidence_packs/Neon',
      neonResults[2] as unknown[],
      EvidencePackRowSchema
    ),
  };

  for (const [name, rows] of [
    ['settlement_market_watch/Turso', turso.watches],
    ['settlement_window_candles/Turso', turso.candles],
    ['settlement_evidence_packs/Turso', turso.packs],
    ['settlement_market_watch/Neon', neon.watches],
    ['settlement_window_candles/Neon', neon.candles],
    ['settlement_evidence_packs/Neon', neon.packs],
  ] as const) {
    if (rows.length > maxRows) {
      throw new Error(name + ' exceeds the row cap of ' + maxRows + '; no writes were made');
    }
  }
  validateEvidencePayloads(turso.packs);
  validateEvidencePayloads(neon.packs);

  const snapshot = { turso, neon };
  if (bytesOf(snapshot) > MAX_SNAPSHOT_BYTES) {
    throw new Error('snapshot exceeds the 8 MiB safety cap; no writes were made');
  }
  return { ...snapshot, maxRows, snapshot };
}

async function applyPlan(
  tursoClient: ReturnType<typeof createClient>,
  neonSql: ReturnType<typeof neon>,
  plan: SettlementReconciliationPlan
): Promise<void> {
  const { toTurso, toNeon } = writesFor(plan);
  let tursoStatus = toTurso.length > 0 ? 'not attempted' : 'not needed';
  let neonStatus = toNeon.length > 0 ? 'not attempted' : 'not needed';
  try {
    if (toTurso.length > 0) {
      tursoStatus = 'in flight';
      await tursoClient.batch(
        toTurso.map((statement) => [statement.sql, statement.args] as const),
        'write'
      );
      tursoStatus = 'committed';
    }
    if (toNeon.length > 0) {
      neonStatus = 'in flight';
      await neonSql.transaction(
        toNeon.map((statement) => neonSql.query(toPgPlaceholders(statement.sql), statement.args))
      );
      neonStatus = 'committed';
    }
  } catch (error) {
    throw new Error(
      'apply interrupted; Turso=' +
        tursoStatus +
        ', Neon=' +
        neonStatus +
        '. A timed-out transaction may have committed. Keep writers paused, rerun dry-run, and inspect parity. Cause=' +
        (error instanceof Error ? error.name : 'unknown error')
    );
  }
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (options.apply && !options.writersPaused) {
    throw new Error('writer pause is required before apply');
  }

  const tursoUrl = process.env.TURSO_PRICE_DATABASE_URL?.trim();
  const tursoToken = process.env.TURSO_PRICE_AUTH_TOKEN?.trim();
  const neonUrl = process.env.NEON_SETTLEMENT_DATABASE_URL?.trim();
  if (!tursoUrl || !tursoToken || !neonUrl) {
    throw new Error(
      'requires TURSO_PRICE_DATABASE_URL, TURSO_PRICE_AUTH_TOKEN, and NEON_SETTLEMENT_DATABASE_URL'
    );
  }

  const tursoClient = createClient({ url: tursoUrl, authToken: tursoToken });
  const neonSql = neon(neonUrl);
  try {
    const input = await readSnapshot(tursoClient, neonSql, options.maxRows);
    const plan = planSettlementReconciliation(input);
    reportPlan(input, plan, options.apply ? 'apply' : 'dry-run');

    if (totalConflicts(plan) > 0) {
      throw new Error('conflicts found; no writes were made');
    }
    if (!options.apply) {
      console.log(
        'dry-run complete; planned row upserts=' + plannedWrites(plan) + '; no writes were made'
      );
      return;
    }
    if (plannedWrites(plan) === 0) {
      console.log('stores already match; no writes were needed');
      return;
    }
    if (plannedWrites(plan) > MAX_APPLY_STATEMENTS) {
      throw new Error(
        'planned writes exceed the apply limit of ' +
          MAX_APPLY_STATEMENTS +
          '; no writes were made; use the dry-run report to plan smaller operations'
      );
    }

    const beforeApply = await readSnapshot(tursoClient, neonSql, options.maxRows);
    const refreshedPlan = planSettlementReconciliation(beforeApply);
    if (!sameSnapshot(input.snapshot, beforeApply.snapshot) || totalConflicts(refreshedPlan) > 0) {
      throw new Error('stores changed after preflight; no writes were made; rerun the dry-run');
    }

    await applyPlan(tursoClient, neonSql, refreshedPlan);
    const afterApply = await readSnapshot(tursoClient, neonSql, options.maxRows);
    const verificationPlan = planSettlementReconciliation(afterApply);
    if (totalConflicts(verificationPlan) > 0 || plannedWrites(verificationPlan) > 0) {
      throw new Error('post-apply parity check failed; inspect both stores and rerun the dry-run');
    }
    reportPlan(afterApply, verificationPlan, 'verified');
    console.log('reconciliation verified; no rows were deleted');
  } finally {
    tursoClient.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    'settlement reconciliation failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exitCode = 1;
});
