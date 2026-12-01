export interface SettlementWatchRecord {
  market_slug: string;
  gamma_id: string;
  question: string;
  asset: string;
  window_seconds: number;
  window_start_ms: number;
  window_end_ms: number;
  settlement_venue: string;
  resolution_source_url: string | null;
  closed: boolean;
  declared_outcome: 'Up' | 'Down' | null;
  outcome_prices_json: string | null;
  first_seen_ms: number;
  updated_at_ms: number;
}

export interface SettlementCandleRecord {
  market_slug: string;
  venue: string;
  interval_seconds: number;
  bucket_ts: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string | null;
  rights_scope: string;
  delivery_policy: string;
  collected_at_ms: number;
}

export interface SettlementEvidencePackRecord {
  market_slug: string;
  schema_version: number;
  canonical_payload: string;
  payload_hash: string;
  uid: string | null;
  attester: string | null;
  signature: string | null;
  grade: 'consistent' | 'inconsistent' | 'insufficient_data';
  created_at_ms: number;
}

export interface ReconciliationConflict {
  key: string;
  reason: string;
}

export interface TableReconciliationPlan<Row> {
  tursoRows: number;
  neonRows: number;
  writeToTurso: Row[];
  writeToNeon: Row[];
  conflicts: ReconciliationConflict[];
}

export interface SettlementReconciliationInput {
  turso: {
    watches: SettlementWatchRecord[];
    candles: SettlementCandleRecord[];
    packs: SettlementEvidencePackRecord[];
  };
  neon: {
    watches: SettlementWatchRecord[];
    candles: SettlementCandleRecord[];
    packs: SettlementEvidencePackRecord[];
  };
}

export interface SettlementReconciliationPlan {
  watches: TableReconciliationPlan<SettlementWatchRecord>;
  candles: TableReconciliationPlan<SettlementCandleRecord>;
  packs: TableReconciliationPlan<SettlementEvidencePackRecord>;
}

interface MergeResult<Row> {
  merged: Row | null;
  conflict: string | null;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function planTable<Row>(
  tursoRows: Row[],
  neonRows: Row[],
  keyOf: (row: Row) => string,
  merge: (turso: Row | null, neon: Row | null) => MergeResult<Row>
): TableReconciliationPlan<Row> {
  const tursoByKey = new Map(tursoRows.map((row) => [keyOf(row), row]));
  const neonByKey = new Map(neonRows.map((row) => [keyOf(row), row]));
  const keys = [...new Set([...tursoByKey.keys(), ...neonByKey.keys()])].sort();
  const writeToTurso: Row[] = [];
  const writeToNeon: Row[] = [];
  const conflicts: ReconciliationConflict[] = [];

  for (const key of keys) {
    const tursoRow = tursoByKey.get(key) ?? null;
    const neonRow = neonByKey.get(key) ?? null;
    const result = merge(tursoRow, neonRow);
    if (result.conflict) {
      conflicts.push({ key, reason: result.conflict });
      continue;
    }
    if (!result.merged) continue;
    if (!tursoRow || !sameValue(tursoRow, result.merged)) writeToTurso.push(result.merged);
    if (!neonRow || !sameValue(neonRow, result.merged)) writeToNeon.push(result.merged);
  }

  return {
    tursoRows: tursoRows.length,
    neonRows: neonRows.length,
    writeToTurso,
    writeToNeon,
    conflicts,
  };
}

function mergeWatch(
  turso: SettlementWatchRecord | null,
  neon: SettlementWatchRecord | null
): MergeResult<SettlementWatchRecord> {
  if (!turso && !neon) return { merged: null, conflict: null };
  if (!turso || !neon) return { merged: turso ?? neon, conflict: null };

  const sameTimestamp = turso.updated_at_ms === neon.updated_at_ms;
  if (
    sameTimestamp &&
    !sameValue(
      [
        turso.gamma_id,
        turso.question,
        turso.asset,
        turso.window_seconds,
        turso.window_start_ms,
        turso.window_end_ms,
        turso.settlement_venue,
        turso.resolution_source_url,
        turso.closed,
        turso.outcome_prices_json,
      ],
      [
        neon.gamma_id,
        neon.question,
        neon.asset,
        neon.window_seconds,
        neon.window_start_ms,
        neon.window_end_ms,
        neon.settlement_venue,
        neon.resolution_source_url,
        neon.closed,
        neon.outcome_prices_json,
      ]
    )
  ) {
    return { merged: null, conflict: 'watch fields differ at the same updated_at_ms' };
  }
  if (
    sameTimestamp &&
    turso.declared_outcome &&
    neon.declared_outcome &&
    turso.declared_outcome !== neon.declared_outcome
  ) {
    return { merged: null, conflict: 'declared outcomes differ at the same updated_at_ms' };
  }

  const newest =
    turso.updated_at_ms > neon.updated_at_ms
      ? turso
      : neon.updated_at_ms > turso.updated_at_ms
        ? neon
        : turso;
  const older = newest === turso ? neon : turso;
  return {
    merged: {
      ...newest,
      first_seen_ms: Math.min(turso.first_seen_ms, neon.first_seen_ms),
      declared_outcome: newest.declared_outcome ?? older.declared_outcome,
    },
    conflict: null,
  };
}

function mergeCandle(
  turso: SettlementCandleRecord | null,
  neon: SettlementCandleRecord | null
): MergeResult<SettlementCandleRecord> {
  if (!turso && !neon) return { merged: null, conflict: null };
  if (!turso || !neon) return { merged: turso ?? neon, conflict: null };
  if (!sameValue(turso, neon)) {
    return { merged: null, conflict: 'immutable candle values differ for the same primary key' };
  }
  return { merged: turso, conflict: null };
}

function mergePack(
  turso: SettlementEvidencePackRecord | null,
  neon: SettlementEvidencePackRecord | null
): MergeResult<SettlementEvidencePackRecord> {
  if (!turso && !neon) return { merged: null, conflict: null };
  if (!turso || !neon) return { merged: turso ?? neon, conflict: null };
  const signedEvidenceExists = Boolean(turso.signature || neon.signature);
  if (signedEvidenceExists && !sameValue(turso, neon)) {
    return {
      merged: null,
      conflict: 'signed evidence pack rows differ; automatic overwrite is unsafe',
    };
  }
  if (turso.created_at_ms === neon.created_at_ms && !sameValue(turso, neon)) {
    return { merged: null, conflict: 'evidence pack contents differ at the same created_at_ms' };
  }
  return {
    merged: turso.created_at_ms > neon.created_at_ms ? turso : neon,
    conflict: null,
  };
}

export function planSettlementReconciliation(
  input: SettlementReconciliationInput
): SettlementReconciliationPlan {
  return {
    watches: planTable(
      input.turso.watches,
      input.neon.watches,
      (row) => row.market_slug,
      mergeWatch
    ),
    candles: planTable(
      input.turso.candles,
      input.neon.candles,
      (row) => JSON.stringify([row.market_slug, row.venue, row.interval_seconds, row.bucket_ts]),
      mergeCandle
    ),
    packs: planTable(input.turso.packs, input.neon.packs, (row) => row.market_slug, mergePack),
  };
}
