/**
 * Neon persistence for the settlement-evidence layer.
 *
 * Settlement reads and writes use Neon only. Schema provisioning is handled
 * separately; this runtime never creates or falls back to another database.
 */

import { createLogger } from '@/lib/utils/logger';

import { KRAKEN_CANDLE_INTERVAL_SECONDS, KRAKEN_CANDLE_VENUE } from './krakenCandles';
import {
  getSettlementMarketBinding,
  matchesSettlementPayload,
  matchesStoredSettlementBinding,
  SETTLEMENT_MARKET_BINDINGS,
} from './marketBindings';
import { getNeonSettlementReadSql, getNeonSettlementSql, toPgPlaceholders } from './neonClient';
import {
  SettlementEvidencePayloadSchema,
  type SettlementCandle,
  type SettlementCandleMeta,
  type SettlementEvidencePack,
  type SettlementEvidencePayload,
  type SettlementEvidenceGrade,
  type SettlementMarketWatchRow,
  type SettlementOutcome,
  type SettlementVenue,
} from './types';

const logger = createLogger('SettlementRepository');
let oracleConsensusUnavailableLogged = false;

interface RawWatchRow {
  market_slug: string;
  gamma_id: string;
  question: string;
  asset: string;
  window_seconds: number | string;
  window_start_ms: number | string;
  window_end_ms: number | string;
  settlement_venue: string;
  resolution_source_url: string | null;
  closed: number | string;
  declared_outcome: string | null;
  outcome_prices_json: string | null;
  rule_text?: string | null;
  outcomes_json?: string | null;
  first_seen_ms: number | string;
  updated_at_ms: number | string;
}

function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function mapWatchRow(row: RawWatchRow): SettlementMarketWatchRow {
  return {
    marketSlug: row.market_slug,
    gammaId: row.gamma_id,
    question: row.question,
    asset: row.asset,
    windowSeconds: toNumber(row.window_seconds) ?? 0,
    windowStartMs: toNumber(row.window_start_ms) ?? 0,
    windowEndMs: toNumber(row.window_end_ms) ?? 0,
    settlementVenue: row.settlement_venue as SettlementVenue,
    resolutionSourceUrl: row.resolution_source_url,
    closed: Number(row.closed) === 1,
    declaredOutcome: (row.declared_outcome as SettlementOutcome | null) ?? null,
    outcomePricesJson: row.outcome_prices_json,
    ruleText: row.rule_text ?? null,
    outcomesJson: row.outcomes_json ?? null,
    firstSeenMs: toNumber(row.first_seen_ms) ?? 0,
    updatedAtMs: toNumber(row.updated_at_ms) ?? 0,
  };
}

type SettlementWriteStatement = { sql: string; args: (string | number | null)[] };

export type SettlementWriteBackend = 'neon';
// Retained in the observer shape for compatibility; Neon-only writes never fall back.
export type SettlementWriteFallbackReason = null;
export type SettlementWriteFailureReason =
  | 'neon_unconfigured'
  | 'neon_configuration_error'
  | 'neon_write_error'
  | null;

export interface SettlementWriteMetric {
  writer: 'market_watch' | 'window_candles' | 'evidence_packs';
  backend: SettlementWriteBackend;
  fallback: false;
  fallbackReason: SettlementWriteFallbackReason;
  failureReason: SettlementWriteFailureReason;
  requestedRows: number;
  elapsedMs: number;
  success: boolean;
}

export type SettlementWriteObserver = (metric: SettlementWriteMetric) => void;

async function writeSettlementStatements(
  writer: SettlementWriteMetric['writer'],
  statements: SettlementWriteStatement[],
  observer?: SettlementWriteObserver
): Promise<void> {
  if (statements.length === 0) return;
  const startedAtMs = Date.now();
  let failureReason: SettlementWriteFailureReason = null;
  let success = false;

  try {
    let neonSql: ReturnType<typeof getNeonSettlementSql>;
    try {
      neonSql = getNeonSettlementSql();
    } catch (error) {
      failureReason = 'neon_configuration_error';
      throw error;
    }

    if (!neonSql) {
      failureReason = 'neon_unconfigured';
      throw new Error('NEON_SETTLEMENT_DATABASE_URL is required for settlement writes.');
    }

    try {
      // Keep one HTTP transaction per logical writer batch.
      await neonSql.transaction(
        statements.map((statement) =>
          neonSql.query(toPgPlaceholders(statement.sql), statement.args)
        )
      );
      success = true;
    } catch (error) {
      failureReason = 'neon_write_error';
      throw error;
    }
  } catch (error) {
    logger.warn('Neon settlement write failed; no fallback was attempted', {
      writer,
      failureReason,
    });
    throw error;
  } finally {
    if (observer) {
      try {
        observer({
          writer,
          backend: 'neon',
          fallback: false,
          fallbackReason: null,
          failureReason,
          requestedRows: statements.length,
          elapsedMs: Math.max(0, Date.now() - startedAtMs),
          success,
        });
      } catch {
        logger.warn('Settlement write metrics observer failed', { writer });
      }
    }
  }
}

type SettlementReadArgs = (string | number | null)[];

/**
 * Read settlement rows from Neon. The read gate and database configuration
 * are required; missing prerequisites fail closed instead of routing to
 * another database.
 */
async function readSettlementRows(
  sql: string,
  args: SettlementReadArgs
): Promise<Record<string, unknown>[]> {
  const neonSql = getNeonSettlementReadSql();
  if (!neonSql) {
    if (process.env.NEON_SETTLEMENT_READ_ENABLED !== 'true') {
      throw new Error('NEON_SETTLEMENT_READ_ENABLED must be true for settlement reads.');
    }
    throw new Error('NEON_SETTLEMENT_DATABASE_URL is required for settlement reads.');
  }
  return (await neonSql.query(toPgPlaceholders(sql), args)) as Record<string, unknown>[];
}

/**
 * Settlement table schemas are provisioned outside the runtime. Validate that
 * Neon is configured without issuing DDL or touching another database.
 */
export async function ensureSettlementEvidenceSchema(): Promise<void> {
  if (!getNeonSettlementSql()) {
    throw new Error('NEON_SETTLEMENT_DATABASE_URL is required for settlement evidence.');
  }
}

export async function upsertWatchMarkets(
  rows: SettlementMarketWatchRow[],
  onWriteMetrics?: SettlementWriteObserver
): Promise<number> {
  const approved = rows.filter(matchesStoredSettlementBinding);
  if (approved.length === 0) return 0;
  // first_seen_ms is preserved across updates by referencing the existing row.
  const statements: SettlementWriteStatement[] = approved.map((row) => ({
    sql: `INSERT INTO settlement_market_watch (
            market_slug, gamma_id, question, asset, window_seconds,
            window_start_ms, window_end_ms, settlement_venue, resolution_source_url,
            closed, declared_outcome, outcome_prices_json, first_seen_ms, updated_at_ms, rule_text, outcomes_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (market_slug) DO UPDATE SET
            gamma_id = excluded.gamma_id,
            question = excluded.question,
            asset = excluded.asset,
            window_seconds = excluded.window_seconds,
            window_start_ms = excluded.window_start_ms,
            window_end_ms = excluded.window_end_ms,
            settlement_venue = excluded.settlement_venue,
            resolution_source_url = excluded.resolution_source_url,
            closed = excluded.closed,
            declared_outcome = COALESCE(excluded.declared_outcome, settlement_market_watch.declared_outcome),
            outcome_prices_json = excluded.outcome_prices_json,
            rule_text = excluded.rule_text,
            outcomes_json = excluded.outcomes_json,
            updated_at_ms = excluded.updated_at_ms`,
    args: [
      row.marketSlug,
      row.gammaId,
      row.question,
      row.asset,
      row.windowSeconds,
      row.windowStartMs,
      row.windowEndMs,
      row.settlementVenue,
      row.resolutionSourceUrl,
      row.closed ? 1 : 0,
      row.declaredOutcome,
      row.outcomePricesJson,
      row.firstSeenMs,
      row.updatedAtMs,
      row.ruleText ?? null,
      row.outcomesJson ?? null,
    ],
  }));
  await writeSettlementStatements('market_watch', statements, onWriteMetrics);
  return approved.length;
}

/** Watched markets whose window ended within the lookback horizon — the
 *  candle-collection and evidence candidates. */
export async function listRecentlySettledWatchMarkets(
  nowMs: number,
  lookbackMs: number
): Promise<SettlementMarketWatchRow[]> {
  const slugs = SETTLEMENT_MARKET_BINDINGS.map((binding) => binding.slug);
  if (slugs.length === 0) return [];
  const rows = await readSettlementRows(
    `SELECT * FROM settlement_market_watch
          WHERE market_slug IN (${slugs.map(() => '?').join(', ')})
            AND window_end_ms >= ? AND window_end_ms <= ?
          ORDER BY window_end_ms ASC`,
    [...slugs, nowMs - lookbackMs, nowMs]
  );
  return rows
    .map((row) => mapWatchRow(row as unknown as RawWatchRow))
    .filter(matchesStoredSettlementBinding);
}

export async function getWatchMarket(slug: string): Promise<SettlementMarketWatchRow | null> {
  if (!getSettlementMarketBinding(slug)) return null;
  const rows = await readSettlementRows(
    'SELECT * FROM settlement_market_watch WHERE market_slug = ?',
    [slug]
  );
  if (rows.length === 0) return null;
  const row = mapWatchRow(rows[0] as unknown as RawWatchRow);
  return matchesStoredSettlementBinding(row) ? row : null;
}

export interface UpsertCandlesInput {
  marketSlug: string;
  meta: SettlementCandleMeta;
  candles: SettlementCandle[];
  nowMs: number;
  onWriteMetrics?: SettlementWriteObserver;
}

export async function upsertSettlementCandles({
  marketSlug,
  meta,
  candles,
  nowMs,
  onWriteMetrics,
}: UpsertCandlesInput): Promise<number> {
  if (candles.length === 0) return 0;
  const statements: SettlementWriteStatement[] = candles.map((candle) => ({
    sql: `INSERT INTO settlement_window_candles (
            market_slug, venue, interval_seconds, bucket_ts,
            open, high, low, close, volume,
            rights_scope, delivery_policy, collected_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (market_slug, venue, interval_seconds, bucket_ts) DO NOTHING`,
    args: [
      marketSlug,
      meta.venue,
      meta.intervalSeconds,
      candle.bucketTs,
      String(candle.open),
      String(candle.high),
      String(candle.low),
      String(candle.close),
      candle.volume === null ? null : String(candle.volume),
      meta.rightsScope,
      meta.deliveryPolicy,
      nowMs,
    ],
  }));
  await writeSettlementStatements('window_candles', statements, onWriteMetrics);
  return statements.length;
}

export async function getSettlementCandles(
  marketSlug: string,
  venue: string = KRAKEN_CANDLE_VENUE,
  intervalSeconds: number = KRAKEN_CANDLE_INTERVAL_SECONDS
): Promise<SettlementCandle[]> {
  const rows = await readSettlementRows(
    `SELECT bucket_ts, open, high, low, close, volume
          FROM settlement_window_candles
          WHERE market_slug = ? AND venue = ? AND interval_seconds = ?
          ORDER BY bucket_ts ASC`,
    [marketSlug, venue, intervalSeconds]
  );
  const candles: SettlementCandle[] = [];
  for (const row of rows) {
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const bucketTs = toNumber(row.bucket_ts as number);
    if (bucketTs === null || ![open, high, low, close].every(Number.isFinite)) continue;
    const volume = row.volume === null ? null : Number(row.volume);
    candles.push({
      bucketTs,
      open,
      high,
      low,
      close,
      volume: volume !== null && Number.isFinite(volume) ? volume : null,
    });
  }
  return candles;
}

export async function getCandleMeta(
  marketSlug: string
): Promise<{ rightsScope: string; deliveryPolicy: string; venue: string } | null> {
  const rows = await readSettlementRows(
    `SELECT venue, rights_scope, delivery_policy
          FROM settlement_window_candles WHERE market_slug = ? LIMIT 1`,
    [marketSlug]
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    venue: String(row.venue),
    rightsScope: String(row.rights_scope),
    deliveryPolicy: String(row.delivery_policy),
  };
}

export interface OracleConsensusObservation {
  slotMs: number;
  consensusPrice: number;
}

/**
 * Read oracle-consensus observations from Neon only when that source has been
 * explicitly migrated. Until then, forward-only mode returns no observations
 * and leaves the corresponding evidence fields null; it never reads legacy
 * Turso data. Configuration, gate, and query failures in Neon mode propagate.
 */
export async function getOracleConsensusObservations(
  asset: string,
  fromMs: number,
  toMs: number
): Promise<OracleConsensusObservation[]> {
  const sourceMode =
    process.env.NEON_SETTLEMENT_ORACLE_SOURCE_MODE?.trim() || 'forward-only-unavailable';
  if (sourceMode === 'forward-only-unavailable') {
    if (!oracleConsensusUnavailableLogged) {
      logger.warn('Oracle-consensus source is not migrated; evidence will omit oracle fields', {
        sourceMode,
      });
      oracleConsensusUnavailableLogged = true;
    }
    return [];
  }
  if (sourceMode !== 'neon') {
    throw new Error('NEON_SETTLEMENT_ORACLE_SOURCE_MODE must be neon or forward-only-unavailable.');
  }

  const rows = await readSettlementRows(
    'SELECT slot_ms, consensus_price_e8 FROM price_snapshots WHERE symbol = ? AND slot_ms >= ? AND slot_ms <= ? AND is_success = 1 AND consensus_price_e8 IS NOT NULL ORDER BY slot_ms ASC',
    [asset.toUpperCase(), fromMs, toMs]
  );
  const bySlot = new Map<number, number[]>();
  for (const row of rows) {
    const slotMs = toNumber(row.slot_ms as number);
    const price = Number(row.consensus_price_e8 as string);
    if (slotMs === null || !Number.isFinite(price) || price <= 0) continue;
    // consensus_price_e8 is stored scaled by 1e8.
    const list = bySlot.get(slotMs) ?? [];
    list.push(price / 1e8);
    bySlot.set(slotMs, list);
  }
  return [...bySlot.entries()]
    .map(([slotMs, prices]) => ({
      slotMs,
      consensusPrice: prices.sort((a, b) => a - b)[Math.floor(prices.length / 2)],
    }))
    .sort((a, b) => a.slotMs - b.slotMs);
}

export interface PersistEvidencePackInput {
  pack: SettlementEvidencePack;
  grade: SettlementEvidenceGrade;
  nowMs: number;
  onWriteMetrics?: SettlementWriteObserver;
}

export async function upsertEvidencePack({
  pack,
  grade,
  nowMs,
  onWriteMetrics,
}: PersistEvidencePackInput): Promise<void> {
  if (!matchesSettlementPayload(pack.payload) || !(await getWatchMarket(pack.payload.marketSlug))) {
    throw new Error('Settlement market is not bound');
  }
  const statement: SettlementWriteStatement = {
    sql: `INSERT INTO settlement_evidence_packs (
            market_slug, schema_version, canonical_payload, payload_hash,
            uid, attester, signature, grade, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (market_slug) DO UPDATE SET
            schema_version = excluded.schema_version,
            canonical_payload = excluded.canonical_payload,
            payload_hash = excluded.payload_hash,
            uid = excluded.uid,
            attester = excluded.attester,
            signature = excluded.signature,
            grade = excluded.grade,
            created_at_ms = excluded.created_at_ms`,
    args: [
      pack.payload.marketSlug,
      pack.payload.schemaVersion,
      JSON.stringify(pack.payload),
      pack.payloadHash,
      pack.attestation?.uid ?? null,
      pack.attestation?.attester ?? null,
      pack.attestation?.signature ?? null,
      grade,
      nowMs,
    ],
  };
  await writeSettlementStatements('evidence_packs', [statement], onWriteMetrics);
}

function mapStoredPack(row: Record<string, unknown>): SettlementEvidencePack & {
  grade: SettlementEvidenceGrade;
  createdAtMs: number;
} {
  const payload = SettlementEvidencePayloadSchema.parse(JSON.parse(String(row.canonical_payload)));
  return {
    payload,
    payloadHash: String(row.payload_hash),
    grade: String(row.grade) as SettlementEvidenceGrade,
    createdAtMs: toNumber(row.created_at_ms as number) ?? 0,
    attestation:
      row.uid && row.attester && row.signature
        ? {
            uid: String(row.uid),
            schemaVersion: 1,
            attester: String(row.attester),
            attesterLabel: 'Insight Settlement Evidence attester',
            signedAt: new Date(toNumber(row.created_at_ms as number) ?? 0).toISOString(),
            validForSeconds: 30 * 24 * 60 * 60,
            signature: String(row.signature),
            eip712: {
              domain: { name: 'Insight Settlement Evidence', version: '1', chainId: 1 },
              primaryType: 'SettlementEvidence',
            },
          }
        : null,
  };
}

export async function getEvidencePack(
  marketSlug: string
): Promise<
  (SettlementEvidencePack & { grade: SettlementEvidenceGrade; createdAtMs: number }) | null
> {
  if (!(await getWatchMarket(marketSlug))) return null;
  const rows = await readSettlementRows(
    'SELECT * FROM settlement_evidence_packs WHERE market_slug = ?',
    [marketSlug]
  );
  if (rows.length === 0) return null;
  try {
    const pack = mapStoredPack(rows[0]);
    return pack.payload.marketSlug === marketSlug && matchesSettlementPayload(pack.payload)
      ? pack
      : null;
  } catch (error) {
    logger.warn('Stored evidence pack failed schema validation', {
      marketSlug,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function listEvidencePacks(
  limit: number
): Promise<
  Array<SettlementEvidencePack & { grade: SettlementEvidenceGrade; createdAtMs: number }>
> {
  const slugs = SETTLEMENT_MARKET_BINDINGS.map((binding) => binding.slug);
  if (slugs.length === 0) return [];
  const rows = await readSettlementRows(
    `SELECT p.*, w.gamma_id AS watch_gamma_id, w.question AS watch_question,
            w.asset AS watch_asset, w.resolution_source_url AS watch_resolution_source_url,
            w.rule_text AS watch_rule_text, w.outcomes_json AS watch_outcomes_json
       FROM settlement_evidence_packs p
       JOIN settlement_market_watch w ON w.market_slug = p.market_slug
      WHERE p.market_slug IN (${slugs.map(() => '?').join(', ')})
      ORDER BY p.created_at_ms DESC LIMIT ?`,
    [...slugs, Math.min(Math.max(limit, 1), 100)]
  );
  const packs: Array<
    SettlementEvidencePack & { grade: SettlementEvidenceGrade; createdAtMs: number }
  > = [];
  for (const row of rows) {
    if (
      !matchesStoredSettlementBinding({
        marketSlug: String(row.market_slug),
        gammaId: String(row.watch_gamma_id),
        question: String(row.watch_question),
        asset: String(row.watch_asset),
        resolutionSourceUrl: row.watch_resolution_source_url as string | null,
        ruleText: row.watch_rule_text as string | null,
        outcomesJson: row.watch_outcomes_json as string | null,
      })
    )
      continue;
    try {
      const pack = mapStoredPack(row);
      if (pack.payload.marketSlug === row.market_slug && matchesSettlementPayload(pack.payload)) {
        packs.push(pack);
      }
    } catch (error) {
      logger.warn('Stored evidence pack failed schema validation', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return packs;
}

export interface EvidenceCandidate {
  row: SettlementMarketWatchRow;
  payload: SettlementEvidencePayload;
}

export async function listRecentEvidenceGrades(
  limit: number
): Promise<Array<{ marketSlug: string; grade: SettlementEvidenceGrade; createdAtMs: number }>> {
  const packs = await listEvidencePacks(limit);
  return packs.map((pack) => ({
    marketSlug: pack.payload.marketSlug,
    grade: pack.grade,
    createdAtMs: pack.createdAtMs,
  }));
}
