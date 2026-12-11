import { DurableObject } from 'cloudflare:workers';

import {
  COLD_START_MARKET_RESERVE_MS,
  LATENCY_SAMPLE_MINIMUM,
  latencyReserveMs,
  MAX_FIVE_MINUTE_MARKET_RESERVE_MS,
} from './assessment-window.js';
import {
  deleteExpiredTelegramAssessmentHistoryFromSql,
  deleteExpiredTelegramAssessmentRemindersFromSql,
  claimDueTelegramAssessmentRemindersFromSql,
  initializeTelegramAssessmentHistoryTables,
  cancelTelegramAssessmentReminderInSql,
  createTelegramAssessmentReminderInSql,
  deliverTelegramAssessmentReminderToTelegram,
  getTelegramAssessmentHistoryFromSql,
  listTelegramAssessmentHistoryFromSql,
  listTelegramAssessmentRemindersFromSql,
  nextTelegramAssessmentReminderAlarmAtFromSql,
  recordTelegramAssessmentHistoryInSql,
  recordTelegramStartAttributionInSql,
  type GetTelegramAssessmentHistoryInput,
  type ListTelegramAssessmentHistoryInput,
  type ListTelegramAssessmentRemindersInput,
  type CreateTelegramAssessmentReminderInput,
  type CancelTelegramAssessmentReminderInput,
  type TelegramAssessmentReminderItem,
  type RecordTelegramAssessmentHistoryInput,
  type RecordTelegramStartAttributionInput,
} from './telegram-assessment-history.ts';
import { decideUpdateReservation } from './update-reservation.js';

type CheckCommand = 'check' | 'other';
type Reservation = 'reserved' | 'duplicate' | 'in_progress' | 'rate_limited';
type ScenarioRequestValue = string | number | boolean | null;
type ScenarioRequest = { scenario: string; input: Record<string, ScenarioRequestValue> };
type MultiOutcomeVenue = 'polymarket' | 'kalshi' | 'hyperliquid_hip4';
type MultiOutcomeNetwork = 'mainnet' | 'testnet';
type PredictionMarketVenue = MultiOutcomeVenue;
type PredictionMarketRelationship =
  | 'single_market'
  | 'mutually_exclusive'
  | 'related_markets'
  | 'unknown';
type PredictionMarketEventSelectionInput = {
  token: string;
  venue: PredictionMarketVenue;
  network: MultiOutcomeNetwork;
  eventId: string;
  title: string;
  relationship: PredictionMarketRelationship;
  candidateCount: number | null;
  expiresAt: number;
};
type MultiOutcomeSelectionInput = {
  token: string;
  venue: MultiOutcomeVenue;
  network: MultiOutcomeNetwork;
  groupId: string;
  title: string;
  candidateCount: number | null;
  expiresAt: number;
};
const EVIDENCE_RETENTION_SECONDS = 30 * 86_400;
const MAX_SOURCE_EVIDENCE_RECORDS = 100;
const EVENT_MARKET_PAGE_SIZE = 8;
type EventMarketOption = { id: string; slug: string; question: string; label: string };
type EventMarketVenue = 'polymarket' | 'kalshi';
export const SPONSORED_TRIAL_MONTHLY_CREDIT_CAP = 200;
export const MAX_SCENARIO_REQUESTS_PER_HOUR = 60;
export const MAX_SCENARIO_REQUESTS_PER_DAY = 500;

function validEventSelectionId(venue: EventMarketVenue, value: string): boolean {
  return venue === 'polymarket'
    ? /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(value)
    : /^[A-Za-z0-9._:-]{1,256}$/.test(value);
}

function validEventMarketOption(
  value: unknown,
  venue: EventMarketVenue
): value is EventMarketOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== 'string' ||
    typeof item.slug !== 'string' ||
    typeof item.question !== 'string' ||
    !item.question.trim() ||
    item.question.length > 2_000 ||
    typeof item.label !== 'string' ||
    !item.label.trim() ||
    item.label.length > 240
  )
    return false;
  return venue === 'polymarket'
    ? /^[0-9]{1,100}$/.test(item.id as string) &&
        /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(item.slug as string)
    : /^[A-Z0-9][A-Z0-9._:-]{0,255}$/.test(item.id as string) && item.slug === item.id;
}

/** Per-chat durable update deduplication and rolling usage limits. */
export class TelegramBotState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS updates (
          update_id INTEGER PRIMARY KEY,
          created_at INTEGER NOT NULL,
          completed INTEGER NOT NULL DEFAULT 0
        )
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS checks (
          update_id INTEGER PRIMARY KEY,
          requested_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS checks_requested_at ON checks(requested_at)'
      );
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS source_evidence (
          update_id INTEGER PRIMARY KEY,
          market_id TEXT NOT NULL,
          collected_at TEXT NOT NULL,
          evidence_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          recorded_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS source_evidence_expires_at ON source_evidence(expires_at)'
      );
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS lending_assessments (id INTEGER PRIMARY KEY AUTOINCREMENT, requested_at INTEGER NOT NULL)'
      );
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS lending_assessments_requested_at ON lending_assessments(requested_at)'
      );
      ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS swap_settlements (id INTEGER PRIMARY KEY AUTOINCREMENT, requested_at INTEGER NOT NULL)'
      );
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS swap_settlements_requested_at ON swap_settlements(requested_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS polymarket_trials (
        telegram_user_id TEXT PRIMARY KEY,
        update_id INTEGER NOT NULL,
        requested_at INTEGER NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS assessment_quotes (
        token TEXT PRIMARY KEY,
        telegram_user_id TEXT NOT NULL,
        market_slug TEXT NOT NULL,
        side TEXT NOT NULL,
        quoted_cost INTEGER NOT NULL,
        reference_price REAL NOT NULL,
        tick_size REAL NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS assessment_quotes_expiry ON assessment_quotes(expires_at)'
      );
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS multi_outcome_selections (token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, venue TEXT NOT NULL CHECK (venue IN ('polymarket', 'kalshi', 'hyperliquid_hip4')), network TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')), group_id TEXT NOT NULL, title TEXT NOT NULL, candidate_count INTEGER, stage TEXT NOT NULL CHECK (stage IN ('selection', 'quoted', 'consumed', 'page')), quoted_cost INTEGER, expires_at INTEGER NOT NULL)"
      );
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS multi_outcome_selections_expiry ON multi_outcome_selections(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS market_selections (
        token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, market_id TEXT NOT NULL,
        market_slug TEXT NOT NULL, question TEXT NOT NULL, outcomes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS market_selections_expiry ON market_selections(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS kalshi_market_selections (
        token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, market_ticker TEXT NOT NULL,
        title TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS kalshi_market_selections_expiry ON kalshi_market_selections(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS event_market_selections (
        token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, event_slug TEXT NOT NULL,
        event_title TEXT NOT NULL, markets_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
        venue TEXT NOT NULL DEFAULT 'polymarket' CHECK (venue IN ('polymarket', 'kalshi')),
        consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS event_market_selections_expiry ON event_market_selections(expires_at)'
      );
      const eventMarketColumns = ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(event_market_selections)')
        .toArray();
      if (!eventMarketColumns.some((column) => column.name === 'venue')) {
        ctx.storage.sql.exec(
          "ALTER TABLE event_market_selections ADD COLUMN venue TEXT NOT NULL DEFAULT 'polymarket' CHECK (venue IN ('polymarket', 'kalshi'))"
        );
      }
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS prediction_market_event_selections (
        token TEXT PRIMARY KEY,
        telegram_user_id TEXT NOT NULL,
        venue TEXT NOT NULL CHECK (venue IN ('polymarket', 'kalshi', 'hyperliquid_hip4')),
        network TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
        event_id TEXT NOT NULL,
        title TEXT NOT NULL,
        relationship TEXT NOT NULL CHECK (relationship IN ('single_market', 'mutually_exclusive', 'related_markets', 'unknown')),
        candidate_count INTEGER,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS prediction_market_event_selections_expiry ON prediction_market_event_selections(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS prediction_market_search_context (
        telegram_user_id TEXT PRIMARY KEY,
        venue TEXT NOT NULL CHECK (venue IN ('polymarket', 'kalshi', 'hyperliquid_hip4')),
        network TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
        expires_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS prediction_market_search_context_expiry ON prediction_market_search_context(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS scenario_quotes (
        token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, scenario TEXT NOT NULL,
        request_json TEXT NOT NULL, quoted_cost INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS scenario_quotes_expiry ON scenario_quotes(expires_at)'
      );
      ctx.storage.sql.exec(
        `DELETE FROM scenario_quotes WHERE request_json LIKE '%"accountAddress"%'`
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS evidence_quotes (
        token TEXT PRIMARY KEY, telegram_user_id TEXT NOT NULL, market_id TEXT NOT NULL,
        quoted_cost INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS evidence_quotes_expiry ON evidence_quotes(expires_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS user_preferences (
        telegram_user_id TEXT PRIMARY KEY, locale TEXT NOT NULL CHECK (locale IN ('en', 'zh'))
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS polymarket_latency_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        duration_ms INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS polymarket_latency_recorded_at ON polymarket_latency_samples(recorded_at)'
      );
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS sponsored_trial_budget (
        month TEXT NOT NULL,
        update_id INTEGER NOT NULL,
        credits INTEGER NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        reserved_at INTEGER NOT NULL,
        PRIMARY KEY(month, update_id)
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS action_handoffs (
        request_id TEXT PRIMARY KEY,
        telegram_user_id TEXT NOT NULL,
        token TEXT UNIQUE,
        request_json TEXT,
        request_hash TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        insight_assessment_json TEXT,
        status TEXT NOT NULL,
        authorization_id TEXT,
        tx_hash TEXT,
        chain_id INTEGER,
        observation_status TEXT,
        observation_job_id TEXT,
        receipt_id TEXT,
        receipt_outcome TEXT,
        verification_scope TEXT,
        verification_code TEXT,
        notification_delivered INTEGER NOT NULL DEFAULT 0,
        receipt_delivered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        link_expires_at INTEGER NOT NULL,
        retention_expires_at INTEGER NOT NULL
      )`);
      initializeTelegramAssessmentHistoryTables(ctx.storage.sql);
      const actionColumns = ctx.storage.sql
        .exec<{ name: string }>('PRAGMA table_info(action_handoffs)')
        .toArray();
      if (!actionColumns.some((column) => column.name === 'notification_delivered')) {
        ctx.storage.sql.exec(
          'ALTER TABLE action_handoffs ADD COLUMN notification_delivered INTEGER NOT NULL DEFAULT 0'
        );
      }
      if (!actionColumns.some((column) => column.name === 'insight_assessment_json')) {
        ctx.storage.sql.exec('ALTER TABLE action_handoffs ADD COLUMN insight_assessment_json TEXT');
      }
      ctx.storage.sql.exec(
        "UPDATE action_handoffs SET status='RECEIPT_VERIFIED' WHERE status='VERIFIED'"
      );
      ctx.storage.sql.exec(
        "UPDATE action_handoffs SET chain_id=CAST(json_extract(request_json, '$.transaction.chainId') AS INTEGER) WHERE chain_id IS NULL AND request_json IS NOT NULL"
      );
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS action_handoffs_user_status ON action_handoffs(telegram_user_id, status)'
      );
      ctx.storage.sql.exec(
        'CREATE INDEX IF NOT EXISTS action_handoffs_expiry ON action_handoffs(expires_at, retention_expires_at)'
      );
      const nextExpiry = ctx.storage.sql
        .exec<{
          expires_at: number;
        }>(
          "SELECT MIN(expires_at) AS expires_at FROM (SELECT expires_at FROM source_evidence UNION ALL SELECT expires_at FROM scenario_quotes UNION ALL SELECT expires_at FROM assessment_quotes UNION ALL SELECT expires_at FROM multi_outcome_selections UNION ALL SELECT expires_at FROM prediction_market_search_context UNION ALL SELECT expires_at FROM prediction_market_event_selections UNION ALL SELECT expires_at FROM event_market_selections UNION ALL SELECT link_expires_at AS expires_at FROM action_handoffs WHERE token IS NOT NULL UNION ALL SELECT retention_expires_at AS expires_at FROM action_handoffs UNION ALL SELECT retention_expires_at AS expires_at FROM scenario_assessments UNION ALL SELECT retention_expires_at AS expires_at FROM telegram_assessment_reminders UNION ALL SELECT next_attempt_at AS expires_at FROM telegram_assessment_reminders WHERE status IN ('PENDING', 'DELIVERING'))"
        )
        .toArray()[0]?.expires_at;
      if (typeof nextExpiry === 'number') await ctx.storage.setAlarm(nextExpiry * 1000);
    });
  }

  reserveUpdate(updateId: number, now: number, command: CheckCommand): Reservation {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM updates WHERE created_at < ?', now - 86_400);
    sql.exec('DELETE FROM checks WHERE requested_at < ?', now - 86_400);
    const existing = sql
      .exec<{
        update_id: number;
        created_at: number;
        completed: number;
      }>(
        'SELECT update_id, created_at, completed FROM updates WHERE update_id = ? LIMIT 1',
        updateId
      )
      .toArray();
    const prior = existing[0];
    const decision = decideUpdateReservation(
      prior ? { createdAt: prior.created_at, completed: prior.completed } : null,
      now
    );
    if (decision === 'duplicate') return 'duplicate';
    if (decision === 'in_progress') return 'in_progress';
    if (prior) {
      sql.exec('DELETE FROM checks WHERE update_id = ?', updateId);
      sql.exec('DELETE FROM updates WHERE update_id = ? AND completed = 0', updateId);
    }

    if (command === 'check') {
      const hourly =
        sql
          .exec<{
            total: number;
          }>('SELECT COUNT(*) AS total FROM checks WHERE requested_at > ?', now - 3_600)
          .toArray()[0]?.total ?? 0;
      const daily =
        sql
          .exec<{
            total: number;
          }>('SELECT COUNT(*) AS total FROM checks WHERE requested_at > ?', now - 86_400)
          .toArray()[0]?.total ?? 0;
      if (hourly >= MAX_SCENARIO_REQUESTS_PER_HOUR || daily >= MAX_SCENARIO_REQUESTS_PER_DAY) {
        sql.exec(
          'INSERT INTO updates(update_id, created_at, completed) VALUES (?, ?, 0)',
          updateId,
          now
        );
        return 'rate_limited';
      }
      sql.exec('INSERT INTO checks(update_id, requested_at) VALUES (?, ?)', updateId, now);
    }

    sql.exec(
      'INSERT INTO updates(update_id, created_at, completed) VALUES (?, ?, 0)',
      updateId,
      now
    );
    return 'reserved';
  }

  getLocale(telegramUserId: number): 'en' | 'zh' {
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return 'en';
    const row = this.ctx.storage.sql
      .exec<{
        locale: string;
      }>(
        'SELECT locale FROM user_preferences WHERE telegram_user_id = ? LIMIT 1',
        String(telegramUserId)
      )
      .toArray()[0];
    return row?.locale === 'zh' ? 'zh' : 'en';
  }

  async recordScenarioAssessmentHistory(
    input: RecordTelegramAssessmentHistoryInput
  ): Promise<void> {
    recordTelegramAssessmentHistoryInSql(this.ctx.storage.sql, input);
    await this.scheduleExpiryAlarm();
  }

  async createTelegramAssessmentReminder(
    input: CreateTelegramAssessmentReminderInput
  ): Promise<{ created: boolean }> {
    const result = createTelegramAssessmentReminderInSql(this.ctx.storage.sql, input);
    if (result.created) await this.scheduleExpiryAlarm();
    return result;
  }

  listTelegramAssessmentReminders(input: ListTelegramAssessmentRemindersInput): {
    items: TelegramAssessmentReminderItem[];
  } {
    return listTelegramAssessmentRemindersFromSql(this.ctx.storage.sql, input);
  }

  async cancelTelegramAssessmentReminder(
    input: CancelTelegramAssessmentReminderInput
  ): Promise<{ cancelled: boolean }> {
    const result = cancelTelegramAssessmentReminderInSql(this.ctx.storage.sql, input);
    if (result.cancelled) await this.scheduleExpiryAlarm();
    return result;
  }

  listScenarioAssessmentHistory(input: ListTelegramAssessmentHistoryInput) {
    return listTelegramAssessmentHistoryFromSql(this.ctx.storage.sql, input);
  }

  getScenarioAssessmentHistory(input: GetTelegramAssessmentHistoryInput) {
    return getTelegramAssessmentHistoryFromSql(this.ctx.storage.sql, input);
  }

  recordTelegramStartAttribution(input: RecordTelegramStartAttributionInput) {
    return recordTelegramStartAttributionInSql(this.ctx.storage.sql, input);
  }

  async setPredictionMarketSearchContext(
    telegramUserId: number,
    venue: PredictionMarketVenue,
    network: MultiOutcomeNetwork,
    expiresAt: number,
    now: number
  ): Promise<void> {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(venue) ||
      !['mainnet', 'testnet'].includes(network) ||
      (network === 'testnet' && venue !== 'hyperliquid_hip4') ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 600
    ) {
      throw new TypeError('Invalid prediction market search context');
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO prediction_market_search_context(telegram_user_id, venue, network, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_user_id) DO UPDATE SET venue = excluded.venue, network = excluded.network, expires_at = excluded.expires_at',
      String(telegramUserId),
      venue,
      network,
      expiresAt
    );
    await this.scheduleExpiryAlarm();
  }

  async consumePredictionMarketSearchContext(
    telegramUserId: number,
    now: number
  ): Promise<{ venue: PredictionMarketVenue; network: MultiOutcomeNetwork } | null> {
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || !Number.isSafeInteger(now))
      return null;
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        venue: string;
        network: string;
        expires_at: number;
      }>(
        'SELECT venue, network, expires_at FROM prediction_market_search_context WHERE telegram_user_id = ? LIMIT 1',
        String(telegramUserId)
      )
      .toArray()[0];
    sql.exec(
      'DELETE FROM prediction_market_search_context WHERE telegram_user_id = ?',
      String(telegramUserId)
    );
    await this.scheduleExpiryAlarm();
    if (
      !row ||
      row.expires_at <= now ||
      !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(row.venue) ||
      !['mainnet', 'testnet'].includes(row.network) ||
      (row.network === 'testnet' && row.venue !== 'hyperliquid_hip4')
    )
      return null;
    return {
      venue: row.venue as PredictionMarketVenue,
      network: row.network as MultiOutcomeNetwork,
    };
  }

  async createPredictionMarketEventSelections(
    telegramUserId: number,
    selections: PredictionMarketEventSelectionInput[],
    now: number
  ): Promise<void> {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      selections.length > 12
    )
      throw new TypeError('Invalid prediction market event selections');
    const tokens = new Set<string>();
    for (const selection of selections) {
      const validEventId =
        selection.venue === 'polymarket'
          ? /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(selection.eventId)
          : selection.venue === 'kalshi'
            ? /^[A-Za-z0-9._:-]{1,256}$/.test(selection.eventId)
            : /^(0|[1-9][0-9]{0,11})$/.test(selection.eventId);
      if (
        !/^[a-f0-9]{24}$/.test(selection.token) ||
        tokens.has(selection.token) ||
        !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(selection.venue) ||
        !['mainnet', 'testnet'].includes(selection.network) ||
        (selection.network === 'testnet' && selection.venue !== 'hyperliquid_hip4') ||
        !validEventId ||
        !selection.title.trim() ||
        selection.title.length > 2_000 ||
        !['single_market', 'mutually_exclusive', 'related_markets', 'unknown'].includes(
          selection.relationship
        ) ||
        (selection.candidateCount !== null &&
          (!Number.isSafeInteger(selection.candidateCount) ||
            selection.candidateCount < 1 ||
            selection.candidateCount > 100_000)) ||
        !Number.isSafeInteger(selection.expiresAt) ||
        selection.expiresAt <= now ||
        selection.expiresAt > now + 300
      )
        throw new TypeError('Invalid prediction market event selection');
      tokens.add(selection.token);
    }
    const sql = this.ctx.storage.sql;
    const userId = String(telegramUserId);
    sql.exec('DELETE FROM prediction_market_event_selections WHERE expires_at <= ?', now);
    sql.exec('DELETE FROM prediction_market_event_selections WHERE telegram_user_id = ?', userId);
    for (const selection of selections) {
      sql.exec(
        'INSERT INTO prediction_market_event_selections(token, telegram_user_id, venue, network, event_id, title, relationship, candidate_count, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        selection.token,
        userId,
        selection.venue,
        selection.network,
        selection.eventId,
        selection.title,
        selection.relationship,
        selection.candidateCount,
        selection.expiresAt
      );
    }
    await this.scheduleExpiryAlarm();
  }

  consumePredictionMarketEventSelection(
    token: string,
    telegramUserId: number,
    now: number
  ): Omit<PredictionMarketEventSelectionInput, 'token' | 'expiresAt'> | null {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      return null;
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        venue: string;
        network: string;
        event_id: string;
        title: string;
        relationship: string;
        candidate_count: number | null;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT venue, network, event_id, title, relationship, candidate_count, expires_at, consumed FROM prediction_market_event_selections WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now || row.consumed !== 0) return null;
    sql.exec(
      'UPDATE prediction_market_event_selections SET consumed = 1 WHERE token = ? AND consumed = 0',
      token
    );
    if (
      !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(row.venue) ||
      !['mainnet', 'testnet'].includes(row.network) ||
      !['single_market', 'mutually_exclusive', 'related_markets', 'unknown'].includes(
        row.relationship
      )
    )
      return null;
    return {
      venue: row.venue as PredictionMarketVenue,
      network: row.network as MultiOutcomeNetwork,
      eventId: row.event_id,
      title: row.title,
      relationship: row.relationship as PredictionMarketRelationship,
      candidateCount: row.candidate_count,
    };
  }

  setLocale(telegramUserId: number, locale: 'en' | 'zh'): void {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !['en', 'zh'].includes(locale)
    ) {
      throw new TypeError('Invalid Telegram language preference');
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO user_preferences(telegram_user_id, locale) VALUES (?, ?) ON CONFLICT(telegram_user_id) DO UPDATE SET locale = excluded.locale',
      String(telegramUserId),
      locale
    );
  }

  completeUpdate(updateId: number): void {
    this.ctx.storage.sql.exec('UPDATE updates SET completed = 1 WHERE update_id = ?', updateId);
  }

  releaseUpdate(updateId: number): void {
    this.ctx.storage.sql.exec('DELETE FROM checks WHERE update_id = ?', updateId);
    this.ctx.storage.sql.exec(
      'DELETE FROM updates WHERE update_id = ? AND completed = 0',
      updateId
    );
  }

  async storeSourceEvidence(
    updateId: number,
    marketId: string,
    collectedAt: string,
    evidenceHash: string,
    payloadJson: string,
    now: number
  ): Promise<void> {
    if (
      !Number.isSafeInteger(updateId) ||
      updateId < 0 ||
      !marketId ||
      marketId.length > 100 ||
      !Number.isFinite(Date.parse(collectedAt)) ||
      !/^0x[\da-f]{64}$/i.test(evidenceHash) ||
      new TextEncoder().encode(payloadJson).byteLength > 64 * 1024 ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      throw new TypeError('Invalid verified Polymarket source evidence record');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM source_evidence WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT OR REPLACE INTO source_evidence(update_id, market_id, collected_at, evidence_hash, payload_json, recorded_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      updateId,
      marketId,
      collectedAt,
      evidenceHash.toLowerCase(),
      payloadJson,
      now,
      now + EVIDENCE_RETENTION_SECONDS
    );
    sql.exec(
      'DELETE FROM source_evidence WHERE update_id IN (SELECT update_id FROM source_evidence ORDER BY recorded_at DESC LIMIT -1 OFFSET ?)',
      MAX_SOURCE_EVIDENCE_RECORDS
    );
    await this.scheduleExpiryAlarm();
  }

  async getSourceEvidence(
    updateId: number,
    now: number
  ): Promise<{
    marketId: string;
    collectedAt: string;
    evidenceHash: string;
    payloadJson: string;
  } | null> {
    if (!Number.isSafeInteger(updateId) || updateId < 0 || !Number.isSafeInteger(now) || now < 0) {
      throw new TypeError('Invalid source evidence record lookup');
    }
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        market_id: string;
        collected_at: string;
        evidence_hash: string;
        payload_json: string;
        expires_at: number;
      }>(
        'SELECT market_id, collected_at, evidence_hash, payload_json, expires_at FROM source_evidence WHERE update_id = ? LIMIT 1',
        updateId
      )
      .toArray()[0];
    if (!row) return null;
    if (row.expires_at <= now) {
      sql.exec('DELETE FROM source_evidence WHERE update_id = ?', updateId);
      await this.scheduleExpiryAlarm();
      return null;
    }
    return {
      marketId: row.market_id,
      collectedAt: row.collected_at,
      evidenceHash: row.evidence_hash,
      payloadJson: row.payload_json,
    };
  }

  async alarm(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.ctx.storage.sql.exec('DELETE FROM source_evidence WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('DELETE FROM scenario_quotes WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('DELETE FROM assessment_quotes WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('DELETE FROM multi_outcome_selections WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('DELETE FROM event_market_selections WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec(
      'DELETE FROM prediction_market_search_context WHERE expires_at <= ?',
      now
    );
    this.ctx.storage.sql.exec(
      'DELETE FROM prediction_market_event_selections WHERE expires_at <= ?',
      now
    );
    deleteExpiredTelegramAssessmentHistoryFromSql(this.ctx.storage.sql, now);
    this.ctx.storage.sql.exec(
      "UPDATE action_handoffs SET status='EXPIRED', token=NULL, request_json=NULL, insight_assessment_json=NULL, updated_at=? WHERE status='PENDING' AND (expires_at <= ? OR link_expires_at <= ?)",
      now,
      now,
      now
    );
    this.ctx.storage.sql.exec(
      'UPDATE action_handoffs SET request_json=NULL, token=NULL WHERE token IS NOT NULL AND link_expires_at <= ?',
      now
    );
    this.ctx.storage.sql.exec('DELETE FROM action_handoffs WHERE retention_expires_at <= ?', now);
    deleteExpiredTelegramAssessmentRemindersFromSql(this.ctx.storage.sql, now);
    const dueReminders = claimDueTelegramAssessmentRemindersFromSql(this.ctx.storage.sql, now);
    const token = (this.env as typeof this.env & { TELEGRAM_BOT_TOKEN?: string })
      .TELEGRAM_BOT_TOKEN;
    for (const reminder of dueReminders)
      await deliverTelegramAssessmentReminderToTelegram(this.ctx.storage.sql, reminder, token);
    await this.scheduleExpiryAlarm();
  }

  private async scheduleExpiryAlarm(): Promise<void> {
    const nextExpiry = this.ctx.storage.sql
      .exec<{
        expires_at: number;
      }>(
        "SELECT MIN(expires_at) AS expires_at FROM (SELECT expires_at FROM source_evidence UNION ALL SELECT expires_at FROM scenario_quotes UNION ALL SELECT expires_at FROM assessment_quotes UNION ALL SELECT expires_at FROM multi_outcome_selections UNION ALL SELECT expires_at FROM prediction_market_search_context UNION ALL SELECT expires_at FROM prediction_market_event_selections UNION ALL SELECT expires_at FROM event_market_selections UNION ALL SELECT link_expires_at AS expires_at FROM action_handoffs WHERE token IS NOT NULL UNION ALL SELECT retention_expires_at AS expires_at FROM action_handoffs UNION ALL SELECT retention_expires_at AS expires_at FROM scenario_assessments UNION ALL SELECT retention_expires_at AS expires_at FROM telegram_assessment_reminders UNION ALL SELECT next_attempt_at AS expires_at FROM telegram_assessment_reminders WHERE status IN ('PENDING', 'DELIVERING'))"
      )
      .toArray()[0]?.expires_at;
    const reminderAlarmAt = nextTelegramAssessmentReminderAlarmAtFromSql(
      this.ctx.storage.sql,
      Math.floor(Date.now() / 1000)
    );
    const nextAlarmAt = [nextExpiry, reminderAlarmAt]
      .filter((value): value is number => typeof value === 'number')
      .reduce((earliest, value) => Math.min(earliest, value), Number.POSITIVE_INFINITY);
    if (Number.isFinite(nextAlarmAt)) {
      const now = Math.floor(Date.now() / 1000);
      await this.ctx.storage.setAlarm(Math.max(now + 1, nextAlarmAt) * 1000);
    } else await this.ctx.storage.deleteAlarm();
  }

  reserveLendingAssessment(now: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM lending_assessments WHERE requested_at < ?', now - 86_400);
    const hourly =
      sql
        .exec<{
          total: number;
        }>('SELECT COUNT(*) AS total FROM lending_assessments WHERE requested_at > ?', now - 3_600)
        .toArray()[0]?.total ?? 0;
    const daily =
      sql
        .exec<{
          total: number;
        }>('SELECT COUNT(*) AS total FROM lending_assessments WHERE requested_at > ?', now - 86_400)
        .toArray()[0]?.total ?? 0;
    if (hourly >= MAX_SCENARIO_REQUESTS_PER_HOUR || daily >= MAX_SCENARIO_REQUESTS_PER_DAY)
      return false;
    sql.exec('INSERT INTO lending_assessments(requested_at) VALUES (?)', now);
    return true;
  }

  reserveSwapSettlement(now: number): boolean {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM swap_settlements WHERE requested_at < ?', now - 86_400);
    const hourly =
      sql
        .exec<{
          total: number;
        }>('SELECT COUNT(*) AS total FROM swap_settlements WHERE requested_at > ?', now - 3_600)
        .toArray()[0]?.total ?? 0;
    const daily =
      sql
        .exec<{
          total: number;
        }>('SELECT COUNT(*) AS total FROM swap_settlements WHERE requested_at > ?', now - 86_400)
        .toArray()[0]?.total ?? 0;
    if (hourly >= 3 || daily >= 10) return false;
    sql.exec('INSERT INTO swap_settlements(requested_at) VALUES (?)', now);
    return true;
  }

  reservePolymarketTrial(
    telegramUserId: number,
    updateId: number,
    now: number
  ): 'reserved' | 'used' | 'in_progress' {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(updateId) ||
      updateId < 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      throw new TypeError('Invalid Telegram trial reservation');
    const userId = String(telegramUserId);
    const sql = this.ctx.storage.sql;
    const existing = sql
      .exec<{
        update_id: number;
        requested_at: number;
        completed: number;
      }>(
        'SELECT update_id, requested_at, completed FROM polymarket_trials WHERE telegram_user_id = ? LIMIT 1',
        userId
      )
      .toArray()[0];
    if (existing?.completed === 1) return 'used';
    if (existing && existing.requested_at > now - 120) return 'in_progress';
    sql.exec(
      'INSERT OR REPLACE INTO polymarket_trials(telegram_user_id, update_id, requested_at, completed) VALUES (?, ?, ?, 0)',
      userId,
      updateId,
      now
    );
    return 'reserved';
  }

  completePolymarketTrial(telegramUserId: number, updateId: number): void {
    this.ctx.storage.sql.exec(
      'UPDATE polymarket_trials SET completed = 1 WHERE telegram_user_id = ? AND update_id = ?',
      String(telegramUserId),
      updateId
    );
  }

  releasePolymarketTrial(telegramUserId: number, updateId: number): void {
    this.ctx.storage.sql.exec(
      'DELETE FROM polymarket_trials WHERE telegram_user_id = ? AND update_id = ? AND completed = 0',
      String(telegramUserId),
      updateId
    );
  }

  async createAssessmentQuote(
    token: string,
    telegramUserId: number,
    slug: string,
    side: string,
    cost: number,
    referencePrice: number,
    tickSize: number,
    expiresAt: number,
    now: number
  ): Promise<void> {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !/^(?:[a-z0-9][a-z0-9_-]{1,199}|[0-9]{1,100})$/i.test(slug) ||
      !Number.isSafeInteger(cost) ||
      cost < 0 ||
      !side.trim() ||
      side.length > 100 ||
      !Number.isFinite(referencePrice) ||
      referencePrice < 0 ||
      referencePrice > 1 ||
      !Number.isFinite(tickSize) ||
      tickSize <= 0 ||
      tickSize > 1 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 120
    ) {
      throw new TypeError('Invalid assessment quote');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM assessment_quotes WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO assessment_quotes(token, telegram_user_id, market_slug, side, quoted_cost, reference_price, tick_size, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      slug,
      side,
      cost,
      referencePrice,
      tickSize,
      expiresAt
    );
    await this.scheduleExpiryAlarm();
  }

  consumeAssessmentQuote(
    token: string,
    telegramUserId: number,
    now: number
  ): {
    slug: string;
    side: string;
    cost: number;
    referencePrice: number;
    tickSize: number;
    expiresAt: number;
  } | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        market_slug: string;
        side: string;
        quoted_cost: number;
        reference_price: number;
        tick_size: number;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT market_slug, side, quoted_cost, reference_price, tick_size, expires_at, consumed FROM assessment_quotes WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.expires_at <= now ||
      row.consumed !== 0 ||
      !row.side.trim() ||
      row.side.length > 100 ||
      !Number.isFinite(row.reference_price) ||
      !Number.isFinite(row.tick_size)
    )
      return null;
    sql.exec('UPDATE assessment_quotes SET consumed = 1 WHERE token = ? AND consumed = 0', token);
    return {
      slug: row.market_slug,
      side: row.side,
      cost: row.quoted_cost,
      referencePrice: row.reference_price,
      tickSize: row.tick_size,
      expiresAt: row.expires_at,
    };
  }

  createMarketSelection(
    token: string,
    telegramUserId: number,
    marketId: string,
    marketSlug: string,
    question: string,
    outcomes: string[],
    expiresAt: number,
    now: number
  ): void {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !/^[0-9]{1,100}$/.test(marketId) ||
      !/^[a-z0-9][a-z0-9_-]{1,199}$/i.test(marketSlug) ||
      !question.trim() ||
      question.length > 2_000 ||
      outcomes.length !== 2 ||
      outcomes.some((outcome) => !outcome.trim() || outcome.length > 100) ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 300
    ) {
      throw new TypeError('Invalid Polymarket selection');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM market_selections WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO market_selections(token, telegram_user_id, market_id, market_slug, question, outcomes_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      marketId,
      marketSlug,
      question,
      JSON.stringify(outcomes),
      expiresAt
    );
  }

  consumeMarketSelection(
    token: string,
    telegramUserId: number,
    outcomeIndex: number,
    now: number
  ): {
    marketId: string;
    marketSlug: string;
    question: string;
    outcome: string;
  } | null {
    if (!Number.isSafeInteger(outcomeIndex) || outcomeIndex < 0 || outcomeIndex > 1) return null;
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        market_id: string;
        market_slug: string;
        question: string;
        outcomes_json: string;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT market_id, market_slug, question, outcomes_json, expires_at, consumed FROM market_selections WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now || row.consumed !== 0) return null;
    let outcomes: unknown;
    try {
      outcomes = JSON.parse(row.outcomes_json) as unknown;
    } catch {
      return null;
    }
    if (
      !Array.isArray(outcomes) ||
      outcomes.length !== 2 ||
      outcomes.some((value) => typeof value !== 'string')
    )
      return null;
    sql.exec('UPDATE market_selections SET consumed = 1 WHERE token = ? AND consumed = 0', token);
    return {
      marketId: row.market_id,
      marketSlug: row.market_slug,
      question: row.question,
      outcome: outcomes[outcomeIndex] as string,
    };
  }

  createKalshiMarketSelection(
    token: string,
    telegramUserId: number,
    marketTicker: string,
    title: string,
    expiresAt: number,
    now: number
  ): void {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !/^[A-Z0-9][A-Z0-9._:-]{0,255}$/.test(marketTicker) ||
      !title.trim() ||
      title.length > 2_048 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 300
    ) {
      throw new TypeError('Invalid Kalshi selection');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM kalshi_market_selections WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO kalshi_market_selections(token, telegram_user_id, market_ticker, title, expires_at) VALUES (?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      marketTicker,
      title,
      expiresAt
    );
  }

  consumeKalshiMarketSelection(
    token: string,
    telegramUserId: number,
    side: 'yes' | 'no',
    now: number
  ): { ticker: string; title: string; side: 'yes' | 'no' } | null {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !['yes', 'no'].includes(side) ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      return null;
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        market_ticker: string;
        title: string;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT market_ticker, title, expires_at, consumed FROM kalshi_market_selections WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.expires_at <= now ||
      row.consumed !== 0 ||
      !/^[A-Z0-9][A-Z0-9._:-]{0,255}$/.test(row.market_ticker) ||
      !row.title.trim()
    )
      return null;
    sql.exec(
      'UPDATE kalshi_market_selections SET consumed = 1 WHERE token = ? AND consumed = 0',
      token
    );
    return { ticker: row.market_ticker, title: row.title, side };
  }

  createEventMarketSelection(
    token: string,
    telegramUserId: number,
    eventSlug: string,
    eventTitle: string,
    markets: EventMarketOption[],
    expiresAt: number,
    now: number,
    venue: EventMarketVenue = 'polymarket'
  ): void {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !validEventSelectionId(venue, eventSlug) ||
      !eventTitle.trim() ||
      eventTitle.length > 2_000 ||
      markets.length < (venue === 'polymarket' ? 2 : 1) ||
      markets.length > 500 ||
      markets.some((market) => !validEventMarketOption(market, venue)) ||
      new TextEncoder().encode(JSON.stringify(markets)).byteLength > 256 * 1024 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 600
    ) {
      throw new TypeError('Invalid event market selection');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM event_market_selections WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO event_market_selections(token, telegram_user_id, event_slug, event_title, markets_json, expires_at, venue) VALUES (?, ?, ?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      eventSlug,
      eventTitle,
      JSON.stringify(markets),
      expiresAt,
      venue
    );
  }

  getEventMarketSelectionPage(
    token: string,
    telegramUserId: number,
    page: number,
    now: number
  ): {
    eventSlug: string;
    eventTitle: string;
    venue: EventMarketVenue;
    page: number;
    pageCount: number;
    markets: EventMarketOption[];
  } | null {
    if (!Number.isSafeInteger(page) || page < 0) return null;
    const row = this.ctx.storage.sql
      .exec<{
        event_slug: string;
        event_title: string;
        venue: string;
        markets_json: string;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT event_slug, event_title, venue, markets_json, expires_at, consumed FROM event_market_selections WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now || row.consumed !== 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.markets_json) as unknown;
    } catch {
      return null;
    }
    if (
      !['polymarket', 'kalshi'].includes(row.venue) ||
      !Array.isArray(parsed) ||
      parsed.length < (row.venue === 'polymarket' ? 2 : 1) ||
      parsed.length > 500 ||
      parsed.some((item) => !validEventMarketOption(item, row.venue as EventMarketVenue))
    )
      return null;
    const options = parsed as EventMarketOption[];
    const pageCount = Math.ceil(options.length / EVENT_MARKET_PAGE_SIZE);
    if (page >= pageCount) return null;
    return {
      eventSlug: row.event_slug,
      eventTitle: row.event_title,
      venue: row.venue as EventMarketVenue,
      page,
      pageCount,
      markets: options.slice(page * EVENT_MARKET_PAGE_SIZE, (page + 1) * EVENT_MARKET_PAGE_SIZE),
    };
  }

  consumeEventMarketSelection(
    token: string,
    telegramUserId: number,
    page: number,
    index: number,
    now: number
  ): (EventMarketOption & { venue: EventMarketVenue }) | null {
    if (
      !Number.isSafeInteger(page) ||
      page < 0 ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= EVENT_MARKET_PAGE_SIZE
    )
      return null;
    const row = this.ctx.storage.sql
      .exec<{
        venue: string;
        markets_json: string;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT venue, markets_json, expires_at, consumed FROM event_market_selections WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now || row.consumed !== 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.markets_json) as unknown;
    } catch {
      return null;
    }
    if (
      !['polymarket', 'kalshi'].includes(row.venue) ||
      !Array.isArray(parsed) ||
      parsed.length < (row.venue === 'polymarket' ? 2 : 1) ||
      parsed.length > 500
    )
      return null;
    const option = parsed[page * EVENT_MARKET_PAGE_SIZE + index];
    if (!validEventMarketOption(option, row.venue as EventMarketVenue)) return null;
    this.ctx.storage.sql.exec(
      'UPDATE event_market_selections SET consumed = 1 WHERE token = ? AND consumed = 0',
      token
    );
    return { ...option, venue: row.venue as EventMarketVenue };
  }

  async createScenarioQuote(
    token: string,
    telegramUserId: number,
    scenario: string,
    requestJson: string,
    cost: number,
    expiresAt: number,
    now: number
  ): Promise<void> {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !['base_lending', 'hyperliquid_perps', 'dex_swap'].includes(scenario) ||
      new TextEncoder().encode(requestJson).byteLength > 4096 ||
      !Number.isSafeInteger(cost) ||
      cost <= 0 ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 7 * 86_400
    )
      throw new TypeError('Invalid Telegram scenario quote');
    const parsed: unknown = JSON.parse(requestJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new TypeError('Invalid Telegram scenario request');
    const quote = parsed as Record<string, unknown>;
    const input = quote.input;
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      'accountAddress' in input ||
      (quote.accountReadRequested !== undefined && quote.accountReadRequested !== true) ||
      (quote.accountReadRequested === true && expiresAt > now + 10 * 60) ||
      (quote.accountReadRequested === true &&
        (!['base_lending', 'hyperliquid_perps'].includes(scenario) || quote.scenario !== scenario))
    ) {
      throw new TypeError('Telegram scenario quotes must not persist a public account address');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM scenario_quotes WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO scenario_quotes(token, telegram_user_id, scenario, request_json, quoted_cost, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      scenario,
      requestJson,
      cost,
      expiresAt
    );
    await this.scheduleExpiryAlarm();
  }

  consumeScenarioQuote(
    token: string,
    telegramUserId: number,
    now: number
  ): { scenario: string; request: ScenarioRequest; cost: number } | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        scenario: string;
        request_json: string;
        quoted_cost: number;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT scenario, request_json, quoted_cost, expires_at, consumed FROM scenario_quotes WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.consumed !== 0 ||
      row.expires_at <= now ||
      !['base_lending', 'hyperliquid_perps', 'dex_swap'].includes(row.scenario)
    )
      return null;
    let request: unknown;
    try {
      request = JSON.parse(row.request_json);
    } catch {
      return null;
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    sql.exec('DELETE FROM scenario_quotes WHERE token = ? AND consumed = 0', token);
    return { scenario: row.scenario, request: request as ScenarioRequest, cost: row.quoted_cost };
  }

  confirmScenarioAccountRead(
    token: string,
    telegramUserId: number,
    now: number
  ): { scenario: string } | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        scenario: string;
        request_json: string;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT scenario, request_json, expires_at, consumed FROM scenario_quotes WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      ![0, 2].includes(row.consumed) ||
      row.expires_at <= now ||
      !['base_lending', 'hyperliquid_perps'].includes(row.scenario)
    )
      return null;
    let request: unknown;
    try {
      request = JSON.parse(row.request_json);
    } catch {
      return null;
    }
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      (request as Record<string, unknown>).scenario !== row.scenario ||
      (request as Record<string, unknown>).accountReadRequested !== true
    )
      return null;
    const input = (request as Record<string, unknown>).input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || 'accountAddress' in input)
      return null;
    if (row.consumed === 0) {
      sql.exec(
        'UPDATE scenario_quotes SET consumed = 2 WHERE token = ? AND telegram_user_id = ? AND consumed = 0',
        token,
        String(telegramUserId)
      );
    }
    return { scenario: row.scenario };
  }

  releaseScenarioAccountRead(token: string, telegramUserId: number, now: number): void {
    this.ctx.storage.sql.exec(
      'UPDATE scenario_quotes SET consumed = 0 WHERE token = ? AND telegram_user_id = ? AND expires_at > ? AND consumed = 2',
      token,
      String(telegramUserId),
      now
    );
  }

  consumeScenarioAccountAddress(
    token: string,
    telegramUserId: number,
    now: number
  ): { scenario: string; request: ScenarioRequest; cost: number } | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        scenario: string;
        request_json: string;
        quoted_cost: number;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT scenario, request_json, quoted_cost, expires_at, consumed FROM scenario_quotes WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.consumed !== 2 ||
      row.expires_at <= now ||
      !['base_lending', 'hyperliquid_perps'].includes(row.scenario)
    )
      return null;
    let request: unknown;
    try {
      request = JSON.parse(row.request_json);
    } catch {
      return null;
    }
    if (
      !request ||
      typeof request !== 'object' ||
      Array.isArray(request) ||
      (request as Record<string, unknown>).scenario !== row.scenario ||
      (request as Record<string, unknown>).accountReadRequested !== true
    )
      return null;
    const input = (request as Record<string, unknown>).input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || 'accountAddress' in input)
      return null;
    sql.exec(
      'DELETE FROM scenario_quotes WHERE token = ? AND telegram_user_id = ? AND consumed = 2',
      token,
      String(telegramUserId)
    );
    delete (request as Record<string, unknown>).accountReadRequested;
    return { scenario: row.scenario, request: request as ScenarioRequest, cost: row.quoted_cost };
  }

  clearScenarioQuotes(telegramUserId: number): void {
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0)
      throw new TypeError('Invalid Telegram user id');
    this.ctx.storage.sql.exec(
      'DELETE FROM scenario_quotes WHERE telegram_user_id = ?',
      String(telegramUserId)
    );
  }

  async clearPendingAssessmentState(telegramUserId: number): Promise<void> {
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0)
      throw new TypeError('Invalid Telegram user id');
    const userId = String(telegramUserId);
    const sql = this.ctx.storage.sql;
    for (const table of [
      'assessment_quotes',
      'market_selections',
      'kalshi_market_selections',
      'event_market_selections',
      'scenario_quotes',
      'evidence_quotes',
      'multi_outcome_selections',
    ]) {
      sql.exec(`DELETE FROM ${table} WHERE telegram_user_id = ?`, userId);
    }
    sql.exec('DELETE FROM prediction_market_search_context WHERE telegram_user_id = ?', userId);
    sql.exec('DELETE FROM prediction_market_event_selections WHERE telegram_user_id = ?', userId);
    await this.scheduleExpiryAlarm();
  }

  async createMultiOutcomeSelections(
    telegramUserId: number,
    selections: MultiOutcomeSelectionInput[],
    now: number
  ): Promise<void> {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      selections.length > 12
    ) {
      throw new TypeError('Invalid multi-outcome selection list');
    }
    const tokens = new Set<string>();
    for (const selection of selections) {
      const validGroupId =
        selection.venue === 'polymarket'
          ? /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(selection.groupId)
          : selection.venue === 'kalshi'
            ? /^[A-Za-z0-9._:-]{1,256}$/.test(selection.groupId)
            : selection.venue === 'hyperliquid_hip4'
              ? /^(0|[1-9][0-9]{0,11})$/.test(selection.groupId)
              : false;
      if (
        !/^[a-f0-9]{24}$/.test(selection.token) ||
        tokens.has(selection.token) ||
        !validGroupId ||
        !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(selection.venue) ||
        !['mainnet', 'testnet'].includes(selection.network) ||
        (selection.network === 'testnet' && selection.venue !== 'hyperliquid_hip4') ||
        !selection.title.trim() ||
        selection.title.length > 2_000 ||
        (selection.candidateCount !== null &&
          (!Number.isSafeInteger(selection.candidateCount) ||
            selection.candidateCount < 2 ||
            selection.candidateCount > 100_000)) ||
        !Number.isSafeInteger(selection.expiresAt) ||
        selection.expiresAt <= now ||
        selection.expiresAt > now + 300
      ) {
        throw new TypeError('Invalid multi-outcome selection');
      }
      tokens.add(selection.token);
    }
    const sql = this.ctx.storage.sql;
    const userId = String(telegramUserId);
    sql.exec('DELETE FROM multi_outcome_selections WHERE expires_at <= ?', now);
    sql.exec(
      "DELETE FROM multi_outcome_selections WHERE telegram_user_id = ? AND stage IN ('selection', 'quoted', 'page')",
      userId
    );
    for (const selection of selections) {
      sql.exec(
        'INSERT INTO multi_outcome_selections(token, telegram_user_id, venue, network, group_id, title, candidate_count, stage, quoted_cost, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
        selection.token,
        userId,
        selection.venue,
        selection.network,
        selection.groupId,
        selection.title,
        selection.candidateCount,
        'selection',
        selection.expiresAt
      );
    }
    await this.scheduleExpiryAlarm();
  }

  async createMultiOutcomeSearchPage(
    telegramUserId: number,
    page: {
      token: string;
      venue: MultiOutcomeVenue;
      network: MultiOutcomeNetwork;
      query: string;
      cursor: string;
      expiresAt: number;
    },
    now: number
  ): Promise<void> {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !/^[a-f0-9]{24}$/.test(page.token) ||
      !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(page.venue) ||
      !['mainnet', 'testnet'].includes(page.network) ||
      (page.network === 'testnet' && page.venue !== 'hyperliquid_hip4') ||
      !page.query.trim() ||
      page.query.length > 120 ||
      page.cursor.length < 1 ||
      page.cursor.length > 4_096 ||
      !Number.isSafeInteger(now) ||
      now < 0 ||
      !Number.isSafeInteger(page.expiresAt) ||
      page.expiresAt <= now ||
      page.expiresAt > now + 300
    ) {
      throw new TypeError('Invalid multi-outcome search cursor');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM multi_outcome_selections WHERE expires_at <= ?', now);
    sql.exec(
      "DELETE FROM multi_outcome_selections WHERE telegram_user_id = ? AND stage = 'page'",
      String(telegramUserId)
    );
    sql.exec(
      "INSERT INTO multi_outcome_selections(token, telegram_user_id, venue, network, group_id, title, candidate_count, stage, quoted_cost, expires_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'page', NULL, ?)",
      page.token,
      String(telegramUserId),
      page.venue,
      page.network,
      page.query,
      page.cursor,
      page.expiresAt
    );
    await this.scheduleExpiryAlarm();
  }

  consumeMultiOutcomeSearchPage(
    token: string,
    telegramUserId: number,
    now: number
  ): {
    venue: MultiOutcomeVenue;
    network: MultiOutcomeNetwork;
    query: string;
    cursor: string;
  } | null {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      return null;
    }
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        venue: string;
        network: string;
        group_id: string;
        title: string;
        expires_at: number;
      }>(
        "SELECT venue, network, group_id, title, expires_at FROM multi_outcome_selections WHERE token = ? AND telegram_user_id = ? AND stage = 'page' LIMIT 1",
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now) return null;
    sql.exec(
      "UPDATE multi_outcome_selections SET stage = 'consumed' WHERE token = ? AND telegram_user_id = ? AND stage = 'page'",
      token,
      String(telegramUserId)
    );
    return {
      venue: row.venue as MultiOutcomeVenue,
      network: row.network as MultiOutcomeNetwork,
      query: row.group_id,
      cursor: row.title,
    };
  }

  prepareMultiOutcomeQuote(
    token: string,
    telegramUserId: number,
    cost: number,
    now: number
  ):
    | (Omit<MultiOutcomeSelectionInput, 'token' | 'expiresAt'> & {
        cost: number;
        expiresAt: number;
      })
    | null {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(cost) ||
      cost <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      return null;
    }
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        venue: string;
        network: string;
        group_id: string;
        title: string;
        candidate_count: number | null;
        expires_at: number;
      }>(
        "SELECT venue, network, group_id, title, candidate_count, expires_at FROM multi_outcome_selections WHERE token = ? AND telegram_user_id = ? AND stage = 'selection' LIMIT 1",
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (!row || row.expires_at <= now) return null;
    const expiresAt = now + 120;
    sql.exec(
      "UPDATE multi_outcome_selections SET stage = 'quoted', quoted_cost = ?, expires_at = ? WHERE token = ? AND telegram_user_id = ? AND stage = 'selection'",
      cost,
      expiresAt,
      token,
      String(telegramUserId)
    );
    return {
      venue: row.venue as MultiOutcomeVenue,
      network: row.network as MultiOutcomeNetwork,
      groupId: row.group_id,
      title: row.title,
      candidateCount: row.candidate_count,
      cost,
      expiresAt,
    };
  }

  consumeMultiOutcomeQuote(
    token: string,
    telegramUserId: number,
    now: number
  ): (Omit<MultiOutcomeSelectionInput, 'token'> & { cost: number }) | null {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      return null;
    }
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        venue: string;
        network: string;
        group_id: string;
        title: string;
        candidate_count: number | null;
        quoted_cost: number | null;
        expires_at: number;
      }>(
        "SELECT venue, network, group_id, title, candidate_count, quoted_cost, expires_at FROM multi_outcome_selections WHERE token = ? AND telegram_user_id = ? AND stage = 'quoted' LIMIT 1",
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.expires_at <= now ||
      row.quoted_cost === null ||
      !Number.isSafeInteger(row.quoted_cost)
    ) {
      return null;
    }
    sql.exec(
      "UPDATE multi_outcome_selections SET stage = 'consumed' WHERE token = ? AND telegram_user_id = ? AND stage = 'quoted'",
      token,
      String(telegramUserId)
    );
    return {
      venue: row.venue as MultiOutcomeVenue,
      network: row.network as MultiOutcomeNetwork,
      groupId: row.group_id,
      title: row.title,
      candidateCount: row.candidate_count,
      expiresAt: row.expires_at,
      cost: row.quoted_cost,
    };
  }

  createEvidenceQuote(
    token: string,
    telegramUserId: number,
    marketId: string,
    cost: number,
    expiresAt: number,
    now: number
  ): void {
    if (
      !/^[a-f0-9]{24}$/.test(token) ||
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(marketId) ||
      !Number.isSafeInteger(cost) ||
      cost <= 0 ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 7 * 86_400
    ) {
      throw new TypeError('Invalid Telegram source-evidence quote');
    }
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM evidence_quotes WHERE expires_at <= ?', now);
    sql.exec(
      'INSERT INTO evidence_quotes(token, telegram_user_id, market_id, quoted_cost, expires_at) VALUES (?, ?, ?, ?, ?)',
      token,
      String(telegramUserId),
      marketId,
      cost,
      expiresAt
    );
  }

  consumeEvidenceQuote(
    token: string,
    telegramUserId: number,
    now: number
  ): { marketId: string; cost: number } | null {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{
        market_id: string;
        quoted_cost: number;
        expires_at: number;
        consumed: number;
      }>(
        'SELECT market_id, quoted_cost, expires_at, consumed FROM evidence_quotes WHERE token = ? AND telegram_user_id = ? LIMIT 1',
        token,
        String(telegramUserId)
      )
      .toArray()[0];
    if (
      !row ||
      row.expires_at <= now ||
      row.consumed !== 0 ||
      !/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(row.market_id) ||
      !Number.isSafeInteger(row.quoted_cost) ||
      row.quoted_cost <= 0
    )
      return null;
    sql.exec('UPDATE evidence_quotes SET consumed = 1 WHERE token = ? AND consumed = 0', token);
    return { marketId: row.market_id, cost: row.quoted_cost };
  }

  recordPolymarketLatency(durationMs: number, now: number): void {
    if (
      !Number.isSafeInteger(durationMs) ||
      durationMs < 0 ||
      durationMs > 3_600_000 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      throw new TypeError('Invalid assessment latency sample');
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM polymarket_latency_samples WHERE recorded_at < ?', now - 30 * 86_400);
    sql.exec(
      'INSERT INTO polymarket_latency_samples(duration_ms, recorded_at) VALUES (?, ?)',
      durationMs,
      now
    );
    sql.exec(
      'DELETE FROM polymarket_latency_samples WHERE id IN (SELECT id FROM polymarket_latency_samples ORDER BY recorded_at DESC LIMIT -1 OFFSET 10000)'
    );
  }

  getPolymarketLatencyReserve(
    now: number
  ): { reserveMs: number; source: 'cold-start-cap' | 'measured-p999' } | null {
    if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Invalid latency sample cutoff');
    const sql = this.ctx.storage.sql;
    const count =
      sql
        .exec<{
          total: number;
        }>(
          'SELECT COUNT(*) AS total FROM polymarket_latency_samples WHERE recorded_at >= ?',
          now - 30 * 86_400
        )
        .toArray()[0]?.total ?? 0;
    if (count < LATENCY_SAMPLE_MINIMUM) {
      return { reserveMs: COLD_START_MARKET_RESERVE_MS, source: 'cold-start-cap' };
    }
    const p999 = sql
      .exec<{
        duration_ms: number;
      }>(
        'SELECT duration_ms FROM polymarket_latency_samples WHERE recorded_at >= ? ORDER BY duration_ms ASC LIMIT 1 OFFSET ?',
        now - 30 * 86_400,
        Math.max(0, Math.ceil(count * 0.999) - 1)
      )
      .toArray()[0]?.duration_ms;
    if (typeof p999 !== 'number') return null;
    const reserveMs = latencyReserveMs(p999);
    if (reserveMs === undefined || reserveMs > MAX_FIVE_MINUTE_MARKET_RESERVE_MS) return null;
    return { reserveMs, source: 'measured-p999' };
  }

  reserveSponsoredTrialBudget(updateId: number, credits: number, now: number): boolean {
    if (
      !Number.isSafeInteger(updateId) ||
      updateId < 0 ||
      !Number.isSafeInteger(credits) ||
      credits <= 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      return false;
    const month = new Date(now * 1000).toISOString().slice(0, 7);
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM sponsored_trial_budget WHERE month < ?', month);
    const existing = sql
      .exec<{
        completed: number;
        reserved_at: number;
      }>(
        'SELECT completed, reserved_at FROM sponsored_trial_budget WHERE month = ? AND update_id = ? LIMIT 1',
        month,
        updateId
      )
      .toArray()[0];
    if (existing?.completed === 1 || (existing && existing.reserved_at > now - 120)) return false;
    if (existing)
      sql.exec(
        'DELETE FROM sponsored_trial_budget WHERE month = ? AND update_id = ? AND completed = 0',
        month,
        updateId
      );
    const total =
      sql
        .exec<{
          credits: number;
        }>(
          'SELECT COALESCE(SUM(credits), 0) AS credits FROM sponsored_trial_budget WHERE month = ?',
          month
        )
        .toArray()[0]?.credits ?? 0;
    if (total + credits > SPONSORED_TRIAL_MONTHLY_CREDIT_CAP) return false;
    sql.exec(
      'INSERT INTO sponsored_trial_budget(month, update_id, credits, completed, reserved_at) VALUES (?, ?, ?, 0, ?)',
      month,
      updateId,
      credits,
      now
    );
    return true;
  }

  completeSponsoredTrialBudget(updateId: number, now: number): void {
    if (!Number.isSafeInteger(now) || now < 0)
      throw new TypeError('Invalid sponsored trial completion time');
    this.ctx.storage.sql.exec(
      'UPDATE sponsored_trial_budget SET completed = 1 WHERE update_id = ?',
      updateId
    );
  }

  releaseSponsoredTrialBudget(updateId: number, now: number): void {
    if (!Number.isSafeInteger(now) || now < 0)
      throw new TypeError('Invalid sponsored trial release time');
    this.ctx.storage.sql.exec(
      'DELETE FROM sponsored_trial_budget WHERE update_id = ? AND completed = 0',
      updateId
    );
  }
}
