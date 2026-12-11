export const TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS = 30 * 86_400;
export const TELEGRAM_ASSESSMENT_HISTORY_MAX_PER_USER = 100;
export const TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE = 20;
export const TELEGRAM_ASSESSMENT_HISTORY_DEFAULT_PAGE_SIZE = 20;
export const TELEGRAM_ASSESSMENT_HISTORY_CLEANUP_BATCH_SIZE = 100;
export const TELEGRAM_ASSESSMENT_REMINDER_MAX_PER_USER = 5;
export const TELEGRAM_ASSESSMENT_REMINDER_MAX_RETAINED_PER_USER = 100;
export const TELEGRAM_ASSESSMENT_REMINDER_MAX_ATTEMPTS = 3;
export const TELEGRAM_ASSESSMENT_REMINDER_BATCH_SIZE = 5;
export const TELEGRAM_ASSESSMENT_REMINDER_RETRY_SECONDS = [60, 300] as const;
export const TELEGRAM_ASSESSMENT_REMINDER_MAX_AGE_SECONDS = 30 * 86_400;

export const TELEGRAM_START_SOURCES = [
  'share_base_lending',
  'share_hyperliquid_perps',
  'share_dex_swap',
  'share_prediction_market',
  'direct',
] as const;

export type TelegramStartSource = (typeof TELEGRAM_START_SOURCES)[number];
export type TelegramAssessmentHistoryScenario =
  | 'base_lending'
  | 'hyperliquid_perps'
  | 'dex_swap'
  | 'prediction_market';
export type TelegramAssessmentHistoryVerdict = 'ALLOW' | 'CAUTION' | 'BLOCK' | 'UNKNOWN';

export type TelegramAssessmentHistoryCursor = {
  createdAt: number;
  recordId: number;
};

export type TelegramAssessmentHistoryRecord = {
  recordId: number;
  scenario: TelegramAssessmentHistoryScenario;
  verdict: TelegramAssessmentHistoryVerdict;
  summary: string;
  receiptRef: string | null;
  createdAt: number;
  validUntil: number;
};

export type RecordTelegramAssessmentHistoryInput = {
  recordId: number;
  telegramUserId: number;
  scenario: TelegramAssessmentHistoryScenario;
  verdict: TelegramAssessmentHistoryVerdict;
  receiptRef: string | null;
  createdAt: number;
  validUntil: number;
  now: number;
};

export type ListTelegramAssessmentHistoryInput = {
  telegramUserId: number;
  now: number;
  limit?: number;
  before?: TelegramAssessmentHistoryCursor;
};

export type GetTelegramAssessmentHistoryInput = {
  telegramUserId: number;
  recordId: number;
  now: number;
};

export type ListTelegramAssessmentHistoryResult = {
  items: TelegramAssessmentHistoryRecord[];
  nextCursor: TelegramAssessmentHistoryCursor | null;
};

export type RecordTelegramStartAttributionInput = {
  updateId: number;
  telegramUserId: number;
  source: unknown;
  now: number;
  isPrivateChat: boolean;
};

export type RecordTelegramStartAttributionResult = {
  isFirstStart: boolean;
  source: TelegramStartSource;
};

export type TelegramAssessmentReminderItem = {
  reminderId: string;
  scenario: TelegramAssessmentHistoryScenario;
  locale: 'en' | 'zh';
  dueAt: number;
  attempts: number;
};

export type CreateTelegramAssessmentReminderInput = {
  reminderId: string;
  telegramUserId: number;
  scenario: TelegramAssessmentHistoryScenario;
  locale: 'en' | 'zh';
  dueAt: number;
  now: number;
};

export type ListTelegramAssessmentRemindersInput = {
  telegramUserId: number;
  now: number;
};

export type CancelTelegramAssessmentReminderInput = {
  reminderId: string;
  telegramUserId: number;
  now: number;
};

export type TelegramAssessmentReminderDelivery = TelegramAssessmentReminderItem & {
  telegramUserId: number;
};

export type TelegramAssessmentReminderNotification = {
  text: string;
  reply_markup: {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
};

type SqlValue = string | number | ArrayBuffer | null;
type SqlCursor<Row extends Record<string, SqlValue>> = { toArray(): Row[] };

/** The synchronous SQL subset exposed by SQLite-backed Durable Object storage. */
export interface TelegramAssessmentHistorySql {
  exec<Row extends Record<string, SqlValue>>(query: string, ...bindings: unknown[]): SqlCursor<Row>;
}

export function initializeTelegramAssessmentHistoryTables(sql: TelegramAssessmentHistorySql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS scenario_assessments (
    record_id INTEGER PRIMARY KEY,
    telegram_user_id TEXT NOT NULL,
    scenario TEXT NOT NULL,
    request_json TEXT NOT NULL,
    decision_json TEXT NOT NULL,
    valid_until INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    retention_expires_at INTEGER NOT NULL
  )`);
  sql.exec(
    'CREATE INDEX IF NOT EXISTS scenario_assessments_user_time ON scenario_assessments(telegram_user_id, created_at)'
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS scenario_assessments_expiry ON scenario_assessments(valid_until, retention_expires_at)'
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS scenario_assessments_retention ON scenario_assessments(retention_expires_at)'
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS telegram_start_attribution (
    update_id INTEGER PRIMARY KEY,
    telegram_user_id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL CHECK (source IN ('share_base_lending', 'share_hyperliquid_perps', 'share_dex_swap', 'share_prediction_market', 'direct')),
    created_at INTEGER NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS telegram_assessment_reminders (
    reminder_id TEXT PRIMARY KEY,
    telegram_user_id TEXT NOT NULL,
    scenario TEXT NOT NULL CHECK (scenario IN ('base_lending', 'hyperliquid_perps', 'dex_swap', 'prediction_market')),
    locale TEXT NOT NULL CHECK (locale IN ('en', 'zh')),
    due_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'DELIVERING', 'SENT', 'FAILED', 'CANCELLED')),
    next_attempt_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    retention_expires_at INTEGER NOT NULL
  )`);
  sql.exec(
    'CREATE INDEX IF NOT EXISTS telegram_assessment_reminders_user_active ON telegram_assessment_reminders(telegram_user_id, status, due_at, reminder_id)'
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS telegram_assessment_reminders_user_retention ON telegram_assessment_reminders(telegram_user_id, retention_expires_at)'
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS telegram_assessment_reminders_delivery ON telegram_assessment_reminders(status, next_attempt_at, due_at, reminder_id)'
  );
  sql.exec(
    'CREATE INDEX IF NOT EXISTS telegram_assessment_reminders_retention ON telegram_assessment_reminders(retention_expires_at)'
  );
}

type ScenarioAssessmentRow = {
  record_id: number;
  telegram_user_id: string;
  scenario: string;
  request_json: string;
  decision_json: string;
  valid_until: number;
  created_at: number;
  retention_expires_at: number;
};

const HISTORY_SCHEMA = 'insight.telegram-assessment-history.v1';
const START_SOURCE_SET = new Set<string>(TELEGRAM_START_SOURCES);
const SCENARIO_SET = new Set<string>([
  'base_lending',
  'hyperliquid_perps',
  'dex_swap',
  'prediction_market',
]);
const VERDICT_SET = new Set<string>(['ALLOW', 'CAUTION', 'BLOCK', 'UNKNOWN']);
const VERDICT_NUMBER: Record<TelegramAssessmentHistoryVerdict, number | null> = {
  ALLOW: 0,
  CAUTION: 1,
  BLOCK: 2,
  UNKNOWN: null,
};
const SCENARIO_LABEL: Record<TelegramAssessmentHistoryScenario, string> = {
  base_lending: '借贷',
  hyperliquid_perps: '永续合约',
  dex_swap: 'DEX 交易',
  prediction_market: '预测市场',
};
const SCENARIO_LABEL_EN: Record<TelegramAssessmentHistoryScenario, string> = {
  base_lending: 'lending',
  hyperliquid_perps: 'perpetuals',
  dex_swap: 'DEX swap',
  prediction_market: 'prediction market',
};
const MAX_RECEIPT_URL_LENGTH = 8_192;
const MAX_RECEIPT_VALUE_LENGTH = 4_096;
const SCENARIO_RECEIPT_SCHEMA = 'insight.telegram-scenario-share.v1';
const PREDICTION_RECEIPT_SCHEMA = 'insight.telegram-prediction-market-share.v1';
const PREDICTION_RECEIPT_FIELDS: Record<string, readonly string[]> = {
  kalshi_guard: [
    'assessmentHash',
    'protocolId',
    'marketTicker',
    'action',
    'verdict',
    'issuedAt',
    'validUntil',
    'schemaVersion',
  ],
  polymarket_guard: [
    'assessmentHash',
    'protocolId',
    'marketSlug',
    'action',
    'verdict',
    'issuedAt',
    'validUntil',
    'schemaVersion',
  ],
  polymarket_outcome: [
    'assessmentHash',
    'marketId',
    'outcome',
    'verdict',
    'issuedAt',
    'validUntil',
    'schemaVersion',
  ],
  hip4_outcome: [
    'assessmentHash',
    'protocolId',
    'outcomeId',
    'action',
    'verdict',
    'issuedAt',
    'validUntil',
    'schemaVersion',
  ],
  multi_outcome: [
    'assessmentHash',
    'venue',
    'network',
    'groupId',
    'verdict',
    'issuedAt',
    'validUntil',
    'schemaVersion',
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function isSafeIntegerAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function assertNow(value: unknown): asserts value is number {
  if (!isSafeIntegerAtLeast(value, 0)) throw new TypeError('Invalid assessment history time');
}

function assertUserId(value: unknown): asserts value is number {
  if (!isSafeIntegerAtLeast(value, 1))
    throw new TypeError('Invalid Telegram assessment history user');
}

function assertRecordId(value: unknown): asserts value is number {
  if (!isSafeIntegerAtLeast(value, 0))
    throw new TypeError('Invalid Telegram assessment history ID');
}

function isScenario(value: unknown): value is TelegramAssessmentHistoryScenario {
  return typeof value === 'string' && SCENARIO_SET.has(value);
}

function isVerdict(value: unknown): value is TelegramAssessmentHistoryVerdict {
  return typeof value === 'string' && VERDICT_SET.has(value);
}

function isHex(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && new RegExp(`^0x[\\da-f]{${bytes * 2}}$`, 'i').test(value);
}

function isTimestampPair(data: Record<string, unknown>, maxSeconds: number): boolean {
  return (
    isSafeIntegerAtLeast(data.issuedAt, 0) &&
    isSafeIntegerAtLeast(data.validUntil, 0) &&
    data.validUntil > data.issuedAt &&
    data.validUntil - data.issuedAt <= maxSeconds
  );
}

function decodeCompactReceipt(encoded: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isSafeCompactReceipt(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasSafeAttestationEnvelope(
  attestation: Record<string, unknown>,
  data: Record<string, unknown>
): boolean {
  return (
    hasExactKeys(attestation, ['type', 'schemaVersion', 'uid', 'attester', 'signature', 'data']) &&
    isHex(attestation.uid, 32) &&
    isHex(attestation.attester, 20) &&
    isHex(attestation.signature, 65) &&
    isHex(data.assessmentHash, 32) &&
    isSafeIntegerAtLeast(data.verdict, 0) &&
    [0, 1, 2].includes(Number(data.verdict))
  );
}

function isSafeScenarioReceipt(
  value: Record<string, unknown>,
  attestation: Record<string, unknown>,
  data: Record<string, unknown>
): boolean {
  return (
    hasExactKeys(value, ['schema', 'attestation']) &&
    attestation.type === 'TelegramScenarioAssessment' &&
    attestation.schemaVersion === 2 &&
    hasExactKeys(data, [
      'assessmentHash',
      'scenario',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ]) &&
    isScenario(data.scenario) &&
    data.schemaVersion === 2 &&
    isTimestampPair(data, TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS) &&
    Number(data.validUntil) - Number(data.issuedAt) ===
      TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS
  );
}

function isSafePredictionFamily(
  family: string,
  attestation: Record<string, unknown>,
  data: Record<string, unknown>
): boolean {
  switch (family) {
    case 'kalshi_guard':
      return (
        attestation.type === 'KalshiGuardDecision' &&
        data.protocolId === 'kalshi-prediction-mainnet' &&
        typeof data.marketTicker === 'string' &&
        /^[A-Za-z0-9._:-]{1,256}$/.test(data.marketTicker) &&
        ['buy_yes', 'buy_no'].includes(String(data.action))
      );
    case 'polymarket_guard':
      return (
        attestation.type === 'PolymarketGuardDecision' &&
        data.protocolId === 'polymarket-prediction-mainnet' &&
        typeof data.marketSlug === 'string' &&
        /^[a-z0-9][a-z0-9-]{0,199}$/i.test(data.marketSlug) &&
        ['buy_up', 'buy_down'].includes(String(data.action))
      );
    case 'polymarket_outcome':
      return (
        attestation.type === 'PolymarketMarketAssessment' &&
        typeof data.marketId === 'string' &&
        data.marketId.length > 0 &&
        data.marketId.length <= 256 &&
        typeof data.outcome === 'string' &&
        data.outcome.trim().length > 0 &&
        data.outcome.length <= 256
      );
    case 'hip4_outcome':
      return (
        attestation.type === 'HyperliquidOutcomeDecision' &&
        ['hyperliquid-hip4-outcomes-mainnet', 'hyperliquid-hip4-outcomes-testnet'].includes(
          String(data.protocolId)
        ) &&
        isSafeIntegerAtLeast(data.outcomeId, 0) &&
        ['buy_side_0', 'buy_side_1', 'sell_side_0', 'sell_side_1'].includes(String(data.action))
      );
    case 'multi_outcome':
      return (
        attestation.type === 'MultiOutcomeMarketAssessment' &&
        ['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(String(data.venue)) &&
        [
          'polygon-mainnet',
          'kalshi-mainnet',
          'hyperliquid-mainnet',
          'hyperliquid-testnet',
        ].includes(String(data.network)) &&
        typeof data.groupId === 'string' &&
        data.groupId.length > 0 &&
        data.groupId.length <= 256
      );
    default:
      return false;
  }
}

function isSafePredictionReceipt(
  value: Record<string, unknown>,
  attestation: Record<string, unknown>,
  data: Record<string, unknown>
): boolean {
  if (
    !hasExactKeys(value, ['schema', 'family', 'attestation']) ||
    typeof value.family !== 'string' ||
    !PREDICTION_RECEIPT_FIELDS[value.family] ||
    attestation.schemaVersion !== 1 ||
    data.schemaVersion !== 1 ||
    !hasExactKeys(data, PREDICTION_RECEIPT_FIELDS[value.family]) ||
    !isTimestampPair(data, 60) ||
    typeof attestation.type !== 'string' ||
    !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(attestation.type)
  )
    return false;
  return isSafePredictionFamily(value.family, attestation, data);
}

function isSafeCompactReceipt(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.attestation)) return false;
  const attestation = value.attestation;
  const data = isRecord(attestation.data) ? attestation.data : null;
  if (!data || !hasSafeAttestationEnvelope(attestation, data)) return false;
  if (value.schema === SCENARIO_RECEIPT_SCHEMA)
    return isSafeScenarioReceipt(value, attestation, data);
  if (value.schema === PREDICTION_RECEIPT_SCHEMA)
    return isSafePredictionReceipt(value, attestation, data);
  return false;
}

function normalizeStartSource(value: unknown): TelegramStartSource {
  return typeof value === 'string' && START_SOURCE_SET.has(value)
    ? (value as TelegramStartSource)
    : 'direct';
}

function safeReceiptReference(
  value: unknown,
  scenario: TelegramAssessmentHistoryScenario,
  verdict: TelegramAssessmentHistoryVerdict,
  validUntil: number
): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_RECEIPT_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.origin !== 'https://www.oracleinsight.xyz' ||
      url.pathname !== '/verify' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash
    )
      return null;
    const params = [...url.searchParams.keys()];
    const receiptValues = url.searchParams.getAll('telegramReceipt');
    const languages = url.searchParams.getAll('lang');
    if (
      params.some((key) => key !== 'telegramReceipt' && key !== 'lang') ||
      receiptValues.length !== 1 ||
      languages.length > 1 ||
      (languages.length === 1 && !['en', 'zh'].includes(languages[0] ?? ''))
    )
      return null;
    const encodedReceipt = receiptValues[0] ?? '';
    if (
      encodedReceipt.length < 1 ||
      encodedReceipt.length > MAX_RECEIPT_VALUE_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(encodedReceipt)
    )
      return null;
    const receipt = decodeCompactReceipt(encodedReceipt);
    const attestation = receipt && isRecord(receipt.attestation) ? receipt.attestation : null;
    const data = attestation && isRecord(attestation.data) ? attestation.data : null;
    if (!receipt || !data || data.verdict !== VERDICT_NUMBER[verdict]) return null;
    if (receipt.schema === SCENARIO_RECEIPT_SCHEMA) {
      if (
        scenario === 'prediction_market' ||
        data.scenario !== scenario ||
        data.validUntil !== validUntil
      )
        return null;
    } else if (scenario !== 'prediction_market' || data.validUntil !== validUntil) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function validateHistoryInput(value: unknown): RecordTelegramAssessmentHistoryInput {
  const keys = [
    'recordId',
    'telegramUserId',
    'scenario',
    'verdict',
    'receiptRef',
    'createdAt',
    'validUntil',
    'now',
  ] as const;
  if (!isRecord(value) || !hasExactKeys(value, keys))
    throw new TypeError('Invalid Telegram assessment history record');
  assertRecordId(value.recordId);
  assertUserId(value.telegramUserId);
  assertNow(value.createdAt);
  assertNow(value.validUntil);
  assertNow(value.now);
  if (
    !isScenario(value.scenario) ||
    !isVerdict(value.verdict) ||
    value.createdAt > value.now ||
    value.validUntil < value.createdAt ||
    value.createdAt > Number.MAX_SAFE_INTEGER - TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS ||
    value.createdAt + TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS <= value.now
  )
    throw new TypeError('Invalid Telegram assessment history record');
  const receiptRef = safeReceiptReference(
    value.receiptRef,
    value.scenario,
    value.verdict,
    value.validUntil
  );
  if (value.receiptRef !== null && receiptRef === null)
    throw new TypeError('Invalid Telegram assessment verification receipt reference');
  return {
    recordId: value.recordId,
    telegramUserId: value.telegramUserId,
    scenario: value.scenario,
    verdict: value.verdict,
    receiptRef,
    createdAt: value.createdAt,
    validUntil: value.validUntil,
    now: value.now,
  };
}

function isValidCursor(value: unknown): value is TelegramAssessmentHistoryCursor {
  return (
    isRecord(value) &&
    hasExactKeys(value, ['createdAt', 'recordId']) &&
    isSafeIntegerAtLeast(value.createdAt, 0) &&
    isSafeIntegerAtLeast(value.recordId, 0)
  );
}

function summaryFor(
  scenario: TelegramAssessmentHistoryScenario,
  verdict: TelegramAssessmentHistoryVerdict
): string {
  return `${SCENARIO_LABEL[scenario]}评估 · ${verdict}`;
}

function parseHistoryJson(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function historyRecordFromRow(row: ScenarioAssessmentRow): TelegramAssessmentHistoryRecord | null {
  if (!isScenario(row.scenario)) return null;
  const storedSummary = parseHistoryJson(row.request_json);
  const storedDecision = parseHistoryJson(row.decision_json);
  const verdict =
    storedSummary?.schema === HISTORY_SCHEMA &&
    storedDecision?.schema === HISTORY_SCHEMA &&
    storedSummary.scenario === row.scenario &&
    isVerdict(storedDecision.verdict)
      ? storedDecision.verdict
      : 'UNKNOWN';
  const receiptRef =
    storedDecision?.schema === HISTORY_SCHEMA
      ? safeReceiptReference(storedDecision.receiptRef, row.scenario, verdict, row.valid_until)
      : null;
  return {
    recordId: row.record_id,
    scenario: row.scenario,
    verdict,
    summary: summaryFor(row.scenario, verdict),
    receiptRef,
    createdAt: row.created_at,
    validUntil: row.valid_until,
  };
}

/** Store only the scenario label and signed verification receipt reference; never the request or report. */
export function recordTelegramAssessmentHistoryInSql(
  sql: TelegramAssessmentHistorySql,
  rawInput: unknown
): void {
  const input = validateHistoryInput(rawInput);
  const requestSummary = JSON.stringify({ schema: HISTORY_SCHEMA, scenario: input.scenario });
  const decisionSummary = JSON.stringify({
    schema: HISTORY_SCHEMA,
    verdict: input.verdict,
    receiptRef: input.receiptRef,
  });
  sql.exec(
    `INSERT INTO scenario_assessments
      (record_id, telegram_user_id, scenario, request_json, decision_json, valid_until, created_at, retention_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(record_id) DO NOTHING`,
    input.recordId,
    String(input.telegramUserId),
    input.scenario,
    requestSummary,
    decisionSummary,
    input.validUntil,
    input.createdAt,
    input.createdAt + TELEGRAM_ASSESSMENT_HISTORY_RETENTION_SECONDS
  );
  const owner = sql
    .exec<{
      telegram_user_id: string;
    }>(
      'SELECT telegram_user_id FROM scenario_assessments WHERE record_id = ? LIMIT 1',
      input.recordId
    )
    .toArray()[0]?.telegram_user_id;
  if (owner !== String(input.telegramUserId))
    throw new TypeError('Telegram assessment history ID is already in use');
  sql.exec(
    `DELETE FROM scenario_assessments
      WHERE record_id IN (
        SELECT record_id FROM scenario_assessments INDEXED BY scenario_assessments_user_time
        WHERE telegram_user_id = ?
        ORDER BY created_at DESC, record_id DESC
        LIMIT -1 OFFSET ?
      )`,
    String(input.telegramUserId),
    TELEGRAM_ASSESSMENT_HISTORY_MAX_PER_USER
  );
}

export function listTelegramAssessmentHistoryFromSql(
  sql: TelegramAssessmentHistorySql,
  value: ListTelegramAssessmentHistoryInput
): ListTelegramAssessmentHistoryResult {
  assertUserId(value.telegramUserId);
  assertNow(value.now);
  if (value.before !== undefined && !isValidCursor(value.before))
    throw new TypeError('Invalid Telegram assessment history cursor');
  if (value.limit !== undefined && !isSafeIntegerAtLeast(value.limit, 1))
    throw new TypeError('Invalid Telegram assessment history page size');
  const pageSize = Math.min(
    value.limit ?? TELEGRAM_ASSESSMENT_HISTORY_DEFAULT_PAGE_SIZE,
    TELEGRAM_ASSESSMENT_HISTORY_PAGE_SIZE
  );
  const before = value.before;
  const select = `SELECT record_id, telegram_user_id, scenario, request_json, decision_json, valid_until, created_at, retention_expires_at
    FROM scenario_assessments INDEXED BY scenario_assessments_user_time
    WHERE telegram_user_id = ? AND retention_expires_at > ?`;
  const rows = before
    ? sql
        .exec<ScenarioAssessmentRow>(
          `${select} AND (created_at < ? OR (created_at = ? AND record_id < ?))
            ORDER BY created_at DESC, record_id DESC LIMIT ?`,
          String(value.telegramUserId),
          value.now,
          before.createdAt,
          before.createdAt,
          before.recordId,
          pageSize + 1
        )
        .toArray()
    : sql
        .exec<ScenarioAssessmentRow>(
          `${select} ORDER BY created_at DESC, record_id DESC LIMIT ?`,
          String(value.telegramUserId),
          value.now,
          pageSize + 1
        )
        .toArray();
  const hasMore = rows.length > pageSize;
  const items = rows
    .slice(0, pageSize)
    .map(historyRecordFromRow)
    .filter((item): item is TelegramAssessmentHistoryRecord => item !== null);
  const last = items.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? { createdAt: last.createdAt, recordId: last.recordId } : null,
  };
}

export function getTelegramAssessmentHistoryFromSql(
  sql: TelegramAssessmentHistorySql,
  value: GetTelegramAssessmentHistoryInput
): TelegramAssessmentHistoryRecord | null {
  assertUserId(value.telegramUserId);
  assertRecordId(value.recordId);
  assertNow(value.now);
  const row = sql
    .exec<ScenarioAssessmentRow>(
      `SELECT record_id, telegram_user_id, scenario, request_json, decision_json, valid_until, created_at, retention_expires_at
        FROM scenario_assessments
        WHERE telegram_user_id = ? AND record_id = ? AND retention_expires_at > ?
        LIMIT 1`,
      String(value.telegramUserId),
      value.recordId,
      value.now
    )
    .toArray()[0];
  return row ? historyRecordFromRow(row) : null;
}

export function deleteExpiredTelegramAssessmentHistoryFromSql(
  sql: TelegramAssessmentHistorySql,
  now: number
): void {
  assertNow(now);
  sql.exec(
    `DELETE FROM scenario_assessments WHERE record_id IN (
      SELECT record_id FROM scenario_assessments INDEXED BY scenario_assessments_retention
      WHERE retention_expires_at <= ? ORDER BY retention_expires_at, record_id LIMIT ?
    )`,
    now,
    TELEGRAM_ASSESSMENT_HISTORY_CLEANUP_BATCH_SIZE
  );
}

function legacyUserHasActivity(
  sql: TelegramAssessmentHistorySql,
  telegramUserId: string,
  updateId: number,
  isPrivateChat: boolean
): boolean {
  if (
    isPrivateChat &&
    sql
      .exec<{
        update_id: number;
      }>(
        'SELECT update_id FROM updates WHERE update_id < ? ORDER BY update_id DESC LIMIT 1',
        updateId
      )
      .toArray().length > 0
  )
    return true;
  const indexedChecks: Array<[string, string]> = [
    ['user_preferences', 'telegram_user_id'],
    ['polymarket_trials', 'telegram_user_id'],
    ['scenario_assessments', 'telegram_user_id'],
    ['action_handoffs', 'telegram_user_id'],
  ];
  return indexedChecks.some(
    ([table, column]) =>
      sql
        .exec<{
          activity: string;
        }>(`SELECT ${column} AS activity FROM ${table} WHERE ${column} = ? LIMIT 1`, telegramUserId)
        .toArray().length > 0
  );
}

/** Persist only one allowlisted first-start source per Telegram user in this chat object. */
export function recordTelegramStartAttributionInSql(
  sql: TelegramAssessmentHistorySql,
  rawInput: unknown
): RecordTelegramStartAttributionResult {
  if (
    !isRecord(rawInput) ||
    !hasExactKeys(rawInput, ['updateId', 'telegramUserId', 'source', 'now', 'isPrivateChat']) ||
    !isSafeIntegerAtLeast(rawInput.updateId, 0) ||
    !isSafeIntegerAtLeast(rawInput.telegramUserId, 1) ||
    !isSafeIntegerAtLeast(rawInput.now, 0) ||
    typeof rawInput.isPrivateChat !== 'boolean'
  )
    throw new TypeError('Invalid Telegram start attribution');
  const input = rawInput as RecordTelegramStartAttributionInput;
  if (!input.isPrivateChat) return { isFirstStart: false, source: 'direct' };
  const userId = String(input.telegramUserId);
  const existing = sql
    .exec<{
      source: string;
    }>('SELECT source FROM telegram_start_attribution WHERE telegram_user_id = ? LIMIT 1', userId)
    .toArray()[0]?.source;
  if (existing !== undefined)
    return { isFirstStart: false, source: normalizeStartSource(existing) };

  const isLegacyUser = legacyUserHasActivity(sql, userId, input.updateId, input.isPrivateChat);
  const storedSource = isLegacyUser ? 'direct' : normalizeStartSource(input.source);
  sql.exec(
    'INSERT INTO telegram_start_attribution (update_id, telegram_user_id, source, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_user_id) DO NOTHING',
    input.updateId,
    userId,
    storedSource,
    input.now
  );
  const attribution = sql
    .exec<{
      update_id: number;
      source: string;
    }>(
      'SELECT update_id, source FROM telegram_start_attribution WHERE telegram_user_id = ? LIMIT 1',
      userId
    )
    .toArray()[0];
  if (!attribution) throw new TypeError('Unable to persist Telegram start attribution');
  if (attribution.update_id !== input.updateId || isLegacyUser)
    return { isFirstStart: false, source: normalizeStartSource(attribution.source) };
  return { isFirstStart: true, source: normalizeStartSource(attribution.source) };
}

function isSafeReminderId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(value);
}

function validateReminderCreateInput(value: unknown): CreateTelegramAssessmentReminderInput {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['reminderId', 'telegramUserId', 'scenario', 'locale', 'dueAt', 'now']) ||
    !isSafeReminderId(value.reminderId) ||
    !isSafeIntegerAtLeast(value.telegramUserId, 1) ||
    !isScenario(value.scenario) ||
    (value.locale !== 'en' && value.locale !== 'zh') ||
    !isSafeIntegerAtLeast(value.dueAt, 0) ||
    !isSafeIntegerAtLeast(value.now, 0)
  )
    throw new TypeError('Invalid Telegram assessment reminder');
  const delay = value.dueAt - value.now;
  if (
    (delay !== 86_400 && delay !== 7 * 86_400) ||
    value.now > Number.MAX_SAFE_INTEGER - TELEGRAM_ASSESSMENT_REMINDER_MAX_AGE_SECONDS
  )
    throw new TypeError('Telegram assessment reminder must be due in one or seven days');
  return value as unknown as CreateTelegramAssessmentReminderInput;
}

function validateReminderUser(value: unknown): asserts value is number {
  assertUserId(value);
}

/** Create a one-time reminder for exactly one or seven days from now. */
export function createTelegramAssessmentReminderInSql(
  sql: TelegramAssessmentHistorySql,
  rawInput: unknown
): { created: boolean } {
  const input = validateReminderCreateInput(rawInput);
  const existing = sql
    .exec<{
      reminder_id: string;
    }>(
      'SELECT reminder_id FROM telegram_assessment_reminders WHERE reminder_id = ? LIMIT 1',
      input.reminderId
    )
    .toArray()[0];
  if (existing) return { created: false };
  const retainedCount =
    sql
      .exec<{ total: number }>(
        `SELECT COUNT(*) AS total FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_user_retention
          WHERE telegram_user_id = ? AND retention_expires_at > ?`,
        String(input.telegramUserId),
        input.now
      )
      .toArray()[0]?.total ?? 0;
  if (retainedCount >= TELEGRAM_ASSESSMENT_REMINDER_MAX_RETAINED_PER_USER)
    return { created: false };
  const activeCount =
    sql
      .exec<{ total: number }>(
        `SELECT COUNT(*) AS total FROM telegram_assessment_reminders
          WHERE telegram_user_id = ? AND status IN ('PENDING', 'DELIVERING')
            AND retention_expires_at > ?`,
        String(input.telegramUserId),
        input.now
      )
      .toArray()[0]?.total ?? 0;
  if (activeCount >= TELEGRAM_ASSESSMENT_REMINDER_MAX_PER_USER) return { created: false };
  sql.exec(
    `INSERT INTO telegram_assessment_reminders
      (reminder_id, telegram_user_id, scenario, locale, due_at, attempts, status, next_attempt_at, created_at, retention_expires_at)
      VALUES (?, ?, ?, ?, ?, 0, 'PENDING', ?, ?, ?)`,
    input.reminderId,
    String(input.telegramUserId),
    input.scenario,
    input.locale,
    input.dueAt,
    input.dueAt,
    input.now,
    input.now + TELEGRAM_ASSESSMENT_REMINDER_MAX_AGE_SECONDS
  );
  return { created: true };
}

/** Return only active reminder fields, never Telegram IDs or internal state. */
export function listTelegramAssessmentRemindersFromSql(
  sql: TelegramAssessmentHistorySql,
  value: ListTelegramAssessmentRemindersInput
): { items: TelegramAssessmentReminderItem[] } {
  validateReminderUser(value.telegramUserId);
  assertNow(value.now);
  const rows = sql
    .exec<{
      reminder_id: string;
      scenario: string;
      locale: string;
      due_at: number;
      attempts: number;
    }>(
      `SELECT reminder_id, scenario, locale, due_at, attempts FROM telegram_assessment_reminders
        WHERE telegram_user_id = ? AND status IN ('PENDING', 'DELIVERING')
          AND retention_expires_at > ?
        ORDER BY due_at, reminder_id LIMIT ?`,
      String(value.telegramUserId),
      value.now,
      TELEGRAM_ASSESSMENT_REMINDER_MAX_PER_USER
    )
    .toArray();
  return {
    items: rows
      .filter(
        (row) =>
          isSafeReminderId(row.reminder_id) &&
          isScenario(row.scenario) &&
          (row.locale === 'en' || row.locale === 'zh') &&
          isSafeIntegerAtLeast(row.due_at, 0) &&
          isSafeIntegerAtLeast(row.attempts, 0)
      )
      .map((row) => ({
        reminderId: row.reminder_id,
        scenario: row.scenario as TelegramAssessmentHistoryScenario,
        locale: row.locale as 'en' | 'zh',
        dueAt: row.due_at,
        attempts: row.attempts,
      })),
  };
}

/** Cancel only this user's pending reminder; an in-flight or completed send cannot be revoked. */
export function cancelTelegramAssessmentReminderInSql(
  sql: TelegramAssessmentHistorySql,
  rawInput: unknown
): { cancelled: boolean } {
  if (
    !isRecord(rawInput) ||
    !hasExactKeys(rawInput, ['reminderId', 'telegramUserId', 'now']) ||
    !isSafeReminderId(rawInput.reminderId) ||
    !isSafeIntegerAtLeast(rawInput.telegramUserId, 1) ||
    !isSafeIntegerAtLeast(rawInput.now, 0)
  )
    throw new TypeError('Invalid Telegram assessment reminder cancellation');
  const input = rawInput as unknown as CancelTelegramAssessmentReminderInput;
  const pending = sql
    .exec<{ reminder_id: string }>(
      `SELECT reminder_id FROM telegram_assessment_reminders
        WHERE reminder_id = ? AND telegram_user_id = ? AND status = 'PENDING'
          AND retention_expires_at > ? LIMIT 1`,
      input.reminderId,
      String(input.telegramUserId),
      input.now
    )
    .toArray()[0];
  if (!pending) return { cancelled: false };
  sql.exec(
    `UPDATE telegram_assessment_reminders SET status = 'CANCELLED'
      WHERE reminder_id = ? AND telegram_user_id = ? AND status = 'PENDING'`,
    input.reminderId,
    String(input.telegramUserId)
  );
  return { cancelled: true };
}

/** Claim at most five due notifications and account for each bounded delivery attempt. */
export function claimDueTelegramAssessmentRemindersFromSql(
  sql: TelegramAssessmentHistorySql,
  now: number
): TelegramAssessmentReminderDelivery[] {
  assertNow(now);
  sql.exec(
    `UPDATE telegram_assessment_reminders SET status = 'FAILED'
      WHERE status = 'DELIVERING' AND next_attempt_at <= ? AND attempts >= ?`,
    now,
    TELEGRAM_ASSESSMENT_REMINDER_MAX_ATTEMPTS
  );
  const rows = sql
    .exec<{
      reminder_id: string;
      telegram_user_id: string;
      scenario: string;
      locale: string;
      due_at: number;
      attempts: number;
      status: string;
    }>(
      `SELECT reminder_id, telegram_user_id, scenario, locale, due_at, attempts, status
        FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_delivery
        WHERE status IN ('PENDING', 'DELIVERING') AND next_attempt_at <= ?
          AND due_at <= ? AND retention_expires_at > ? AND attempts < ?
        ORDER BY next_attempt_at, due_at, reminder_id LIMIT ?`,
      now,
      now,
      now,
      TELEGRAM_ASSESSMENT_REMINDER_MAX_ATTEMPTS,
      TELEGRAM_ASSESSMENT_REMINDER_BATCH_SIZE
    )
    .toArray();
  const deliveries: TelegramAssessmentReminderDelivery[] = [];
  for (const row of rows) {
    if (
      !isSafeReminderId(row.reminder_id) ||
      !isSafeIntegerAtLeast(Number(row.telegram_user_id), 1) ||
      !isScenario(row.scenario) ||
      (row.locale !== 'en' && row.locale !== 'zh') ||
      !isSafeIntegerAtLeast(row.due_at, 0) ||
      !isSafeIntegerAtLeast(row.attempts, 0) ||
      (row.status !== 'PENDING' && row.status !== 'DELIVERING')
    )
      continue;
    const attempts = row.attempts + 1;
    sql.exec(
      `UPDATE telegram_assessment_reminders
        SET status = 'DELIVERING', attempts = ?, next_attempt_at = ?
        WHERE reminder_id = ? AND status = ? AND attempts = ?`,
      attempts,
      now + 60,
      row.reminder_id,
      row.status,
      row.attempts
    );
    deliveries.push({
      reminderId: row.reminder_id,
      telegramUserId: Number(row.telegram_user_id),
      scenario: row.scenario,
      locale: row.locale,
      dueAt: row.due_at,
      attempts,
    });
  }
  return deliveries;
}

/** Complete a send or schedule one of the remaining bounded retries. */
export function finishTelegramAssessmentReminderAttemptInSql(
  sql: TelegramAssessmentHistorySql,
  value: {
    reminderId: string;
    attempts: number;
    now: number;
    sent: boolean;
  }
): void {
  if (
    !isRecord(value) ||
    !isSafeReminderId(value.reminderId) ||
    !isSafeIntegerAtLeast(value.attempts, 1) ||
    value.attempts > TELEGRAM_ASSESSMENT_REMINDER_MAX_ATTEMPTS ||
    !isSafeIntegerAtLeast(value.now, 0) ||
    typeof value.sent !== 'boolean'
  )
    throw new TypeError('Invalid Telegram assessment reminder delivery result');
  if (value.sent) {
    sql.exec(
      `UPDATE telegram_assessment_reminders SET status = 'SENT'
        WHERE reminder_id = ? AND status = 'DELIVERING' AND attempts = ?`,
      value.reminderId,
      value.attempts
    );
    return;
  }
  const retrySeconds = TELEGRAM_ASSESSMENT_REMINDER_RETRY_SECONDS[value.attempts - 1];
  if (retrySeconds === undefined) {
    sql.exec(
      `UPDATE telegram_assessment_reminders SET status = 'FAILED'
        WHERE reminder_id = ? AND status = 'DELIVERING' AND attempts = ?`,
      value.reminderId,
      value.attempts
    );
    return;
  }
  sql.exec(
    `UPDATE telegram_assessment_reminders
      SET status = 'PENDING', next_attempt_at = ?
      WHERE reminder_id = ? AND status = 'DELIVERING' AND attempts = ?`,
    value.now + retrySeconds,
    value.reminderId,
    value.attempts
  );
}

export function deleteExpiredTelegramAssessmentRemindersFromSql(
  sql: TelegramAssessmentHistorySql,
  now: number
): void {
  assertNow(now);
  sql.exec(
    `DELETE FROM telegram_assessment_reminders WHERE reminder_id IN (
      SELECT reminder_id FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_retention
      WHERE retention_expires_at <= ? ORDER BY retention_expires_at, reminder_id LIMIT ?
    )`,
    now,
    TELEGRAM_ASSESSMENT_REMINDER_BATCH_SIZE
  );
}

export function nextTelegramAssessmentReminderAlarmAtFromSql(
  sql: TelegramAssessmentHistorySql,
  now: number
): number | null {
  assertNow(now);
  const value = sql
    .exec<{ next_attempt_at: number | null }>(
      `SELECT MIN(next_attempt_at) AS next_attempt_at FROM telegram_assessment_reminders INDEXED BY telegram_assessment_reminders_delivery
        WHERE status IN ('PENDING', 'DELIVERING') AND retention_expires_at > ?`,
      now
    )
    .toArray()[0]?.next_attempt_at;
  return isSafeIntegerAtLeast(value, 0) ? value : null;
}

export function buildTelegramAssessmentReminderNotification(
  reminder: Pick<TelegramAssessmentReminderItem, 'reminderId' | 'scenario' | 'locale'>
): TelegramAssessmentReminderNotification {
  if (!isSafeReminderId(reminder.reminderId) || !isScenario(reminder.scenario))
    throw new TypeError('Invalid Telegram assessment reminder notification');
  if (reminder.locale !== 'en' && reminder.locale !== 'zh')
    throw new TypeError('Invalid Telegram assessment reminder locale');
  const sceneCallback =
    reminder.scenario === 'prediction_market'
      ? 'scenario:prediction'
      : `scene:${reminder.scenario}`;
  const scenarioLabel =
    reminder.locale === 'zh'
      ? SCENARIO_LABEL[reminder.scenario]
      : SCENARIO_LABEL_EN[reminder.scenario];
  return {
    text:
      reminder.locale === 'zh'
        ? `你设置的「${scenarioLabel}」提醒时间到了。你现在可以重新评估。本提醒不会自动评估，也不会扣费。`
        : `Your ${scenarioLabel} reminder is due. You can reassess now. This reminder will not run an assessment or incur charges.`,
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: reminder.locale === 'zh' ? '重新评估' : 'Reassess',
            callback_data: sceneCallback,
          },
          {
            text: reminder.locale === 'zh' ? '管理提醒' : 'Manage reminders',
            callback_data: 'account:reminders',
          },
        ],
      ],
    },
  };
}

export async function deliverTelegramAssessmentReminderToTelegram(
  sql: TelegramAssessmentHistorySql,
  reminder: TelegramAssessmentReminderDelivery,
  token: string | undefined
): Promise<void> {
  let sent = false;
  if (token) {
    try {
      const notification = buildTelegramAssessmentReminderNotification(reminder);
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: String(reminder.telegramUserId),
          ...notification,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const result: unknown = await response.json();
      sent = response.ok && isRecord(result) && result.ok === true;
    } catch {
      sent = false;
    }
  }
  finishTelegramAssessmentReminderAttemptInSql(sql, {
    reminderId: reminder.reminderId,
    attempts: reminder.attempts,
    now: Math.floor(Date.now() / 1_000),
    sent,
  });
}
