import { DurableObject } from 'cloudflare:workers';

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

// Alarm scheduling runs during initialization and on normal commands. Keep the
// candidates in VALUES rows instead of a long UNION ALL compound SELECT, which
// production Durable Object SQLite rejects with SQLITE_ERROR.
const NEXT_EXPIRY_SQL = `SELECT MIN(column1) AS expires_at FROM (VALUES
  ((SELECT MIN(expires_at) FROM scenario_quotes)),
  ((SELECT MIN(link_expires_at) FROM action_handoffs WHERE token IS NOT NULL)),
  ((SELECT MIN(retention_expires_at) FROM action_handoffs)),
  ((SELECT MIN(retention_expires_at) FROM scenario_assessments)),
  ((SELECT MIN(updated_at) FROM last_scenario_commands)),
  ((SELECT MIN(retention_expires_at) FROM telegram_assessment_reminders)),
  ((SELECT MIN(next_attempt_at) FROM telegram_assessment_reminders WHERE status IN ('PENDING', 'DELIVERING')))
) AS expiry_candidates`;

// Existing chats may still have expiring rows from retired features.
const LEGACY_EXPIRY_TABLES = [
  'source_evidence',
  'assessment_quotes',
  'multi_outcome_selections',
  'market_selections',
  'kalshi_market_selections',
  'event_market_selections',
  'prediction_market_event_selections',
  'prediction_market_search_context',
  'evidence_quotes',
] as const;

type CheckCommand = 'check' | 'other';
type Reservation = 'reserved' | 'duplicate' | 'in_progress' | 'rate_limited';
type ScenarioRequestValue = string | number | boolean | null;
type ScenarioRequest = { scenario: string; input: Record<string, ScenarioRequestValue> };
export const MAX_SCENARIO_REQUESTS_PER_HOUR = 60;
export const LAST_SCENARIO_COMMAND_RETENTION_SECONDS = 30 * 86_400;
export const MAX_SCENARIO_REQUESTS_PER_DAY = 500;

/** Per-chat durable update deduplication and rolling usage limits. */
export class TelegramBotState extends DurableObject<Env> {
  private legacyExpiryTables: string[] = [];
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const existingTables = new Set(
        ctx.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray()
          .map((row) => row.name)
      );
      this.legacyExpiryTables = LEGACY_EXPIRY_TABLES.filter((table) => existingTables.has(table));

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
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS user_preferences (
        telegram_user_id TEXT PRIMARY KEY, locale TEXT NOT NULL CHECK (locale IN ('en', 'zh'))
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS last_scenario_commands (
        telegram_user_id TEXT NOT NULL, scenario TEXT NOT NULL,
        request_json TEXT NOT NULL, command_text TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (telegram_user_id, scenario)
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
        }>(NEXT_EXPIRY_SQL)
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

  setLastScenarioCommand(
    telegramUserId: number,
    scenario: string,
    requestJson: string,
    commandText: string,
    now: number
  ): void {
    if (
      !Number.isSafeInteger(telegramUserId) ||
      telegramUserId <= 0 ||
      !['base_lending', 'hyperliquid_perps', 'dex_swap'].includes(scenario) ||
      new TextEncoder().encode(requestJson).byteLength > 4096 ||
      commandText.length === 0 ||
      commandText.length > 256 ||
      !Number.isSafeInteger(now)
    )
      throw new TypeError('Invalid Telegram last scenario command');
    this.ctx.storage.sql.exec(
      `INSERT INTO last_scenario_commands(telegram_user_id, scenario, request_json, command_text, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(telegram_user_id, scenario) DO UPDATE SET
         request_json = excluded.request_json,
         command_text = excluded.command_text,
         updated_at = excluded.updated_at`,
      String(telegramUserId),
      scenario,
      requestJson,
      commandText,
      now
    );
    void this.scheduleExpiryAlarm();
  }

  getLastScenarioCommand(
    telegramUserId: number,
    scenario: string,
    now: number
  ): { requestJson: string; commandText: string } | null {
    if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return null;
    const row = this.ctx.storage.sql
      .exec<{
        request_json: string;
        command_text: string;
        updated_at: number;
      }>(
        'SELECT request_json, command_text, updated_at FROM last_scenario_commands WHERE telegram_user_id = ? AND scenario = ? LIMIT 1',
        String(telegramUserId),
        scenario
      )
      .toArray()[0];
    if (
      !row ||
      !Number.isSafeInteger(row.updated_at) ||
      row.updated_at <= now - LAST_SCENARIO_COMMAND_RETENTION_SECONDS
    )
      return null;
    return { requestJson: row.request_json, commandText: row.command_text };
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

  async alarm(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    this.ctx.storage.sql.exec('DELETE FROM scenario_quotes WHERE expires_at <= ?', now);
    for (const table of this.legacyExpiryTables) {
      this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE expires_at <= ?`, now);
    }
    deleteExpiredTelegramAssessmentHistoryFromSql(this.ctx.storage.sql, now);
    this.ctx.storage.sql.exec(
      'DELETE FROM last_scenario_commands WHERE updated_at <= ?',
      now - LAST_SCENARIO_COMMAND_RETENTION_SECONDS
    );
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
      }>(NEXT_EXPIRY_SQL)
      .toArray()[0]?.expires_at;
    const legacyExpiry = this.legacyExpiryTables.length
      ? this.ctx.storage.sql
          .exec<{
            expires_at: number | null;
          }>(
            `SELECT MIN(column1) AS expires_at FROM (VALUES ${this.legacyExpiryTables.map((table) => `((SELECT MIN(expires_at) FROM ${table}))`).join(', ')})`
          )
          .toArray()[0]?.expires_at
      : null;
    const reminderAlarmAt = nextTelegramAssessmentReminderAlarmAtFromSql(
      this.ctx.storage.sql,
      Math.floor(Date.now() / 1000)
    );
    const nextAlarmAt = [nextExpiry, legacyExpiry, reminderAlarmAt]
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
      expiresAt > now + 10 * 60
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
    sql.exec('DELETE FROM scenario_quotes WHERE telegram_user_id = ?', userId);
    await this.scheduleExpiryAlarm();
  }
}
