/* eslint-disable max-lines -- Preserve the migrated Worker protocol and billing flow intact; route extraction should be a separate behavior-preserving change. */
import { keccak256, toBytes } from 'viem';

import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../../src/lib/perps/synthetixMainnetConstants.ts';
import { verifyInsightTelegramScenarioAssessment } from '../../src/lib/telegram/bot-verification.ts';
import {
  INSIGHT_TELEGRAM_SUPPORT_EMAIL,
  INSIGHT_TELEGRAM_SUPPORT_URL,
  parseInsightTelegramShareStartSource,
} from '../../src/lib/telegram/botLink.ts';
import { isValidInsightScenarioEvidenceContract } from '../../src/lib/telegram/evidence-contract.ts';
import { verifyInsightPolymarketGuardDecision } from '../../src/lib/telegram/polymarket-guard-verification.ts';
import { verifyInsightPolymarketMarketAssessmentAttestation } from '../../src/lib/telegram/polymarket-market-verification.ts';
import {
  TELEGRAM_DEX_PROFILES,
  type TelegramDexProfileId,
} from '../../src/lib/telegram/scenario-profiles.ts';
import {
  buildTelegramShareUrl,
  buildTelegramVerifyUrl,
  decodeTelegramShareReceipt,
  encodeTelegramShareReceipt,
} from '../../src/lib/telegram/share-receipt.ts';

import {
  COLD_START_MARKET_RESERVE_MS,
  hasUsableMarketWindow,
  exceedsOnePriceTick,
  priceContractEndTimeMs,
  quoteExpiryMs,
  USER_REVIEW_WINDOW_MS,
} from './assessment-window.js';
import { verifyInsightBaseAgentSwapGuardDecision } from './base-agent-swap-guard-assessment.js';
import {
  commandOf,
  parseHip4OutcomeArgs,
  parseMultiOutcomeSearchArgs,
  type BotCommand,
} from './command-parser.ts';
import { verifyInsightHyperliquidOutcomeDecision } from './hyperliquid-outcome-assessment.ts';
import { createInsightFetcher } from './insight-fetch.js';
import { verifyInsightKalshiGuardDecision } from './kalshi-assessment.js';
import {
  fetchKalshiEventChoice,
  fetchKalshiMarketReference,
  kalshiTickerFromReference,
  fetchMarketReference,
  fetchPolymarketEventChoice,
  fetchPolymarketMarketChoice,
  type MarketReference,
  type KalshiMarketReference,
  type PolymarketEventChoice,
  type PolymarketEventMarketChoice,
  type PolymarketMarketChoice,
} from './market-data.js';
import {
  parseMultiOutcomeDiscoveryResponse,
  parsePredictionMarketDiscoveryResponse,
  verifyInsightMultiOutcomeAssessment,
  type MultiOutcomeAssessmentInput,
  type MultiOutcomeDiscoveryPage,
  type PredictionMarketDiscoveryPage,
} from './multi-outcome-assessment.ts';
import {
  accountKeyboard,
  commandMenu,
  homeKeyboard,
  homeText,
  navigationPage,
  scenarioFailureKeyboard,
  scenarioFormKeyboard,
} from './navigation.ts';
import {
  lendingBasisSummary,
  multiOutcomeQuoteCaveat,
  predictionMarketConclusion,
  scenarioAssessmentFailureMessage,
  scenarioFormInvalid,
  scenarioFormPrompt,
} from './result-presentation.js';
import { accountReadMatchesEvidence } from './scenario-evidence.js';
import {
  parseScenarioAccountAddressData,
  parseScenarioMiniAppData,
} from './scenario-mini-app-api.js';
import { collectMarketEvidence, readStoredMarketEvidence } from './source-evidence.js';
import { privateBetaStartMessage } from './start-access.ts';
import { assertTelegramDexGuardBinding } from './telegram-dex-binding.js';
import {
  callerPolicyResultSummary,
  callerPolicySummary,
  verifyTelegramCallerPolicy,
} from './telegram-pretrade-verification.ts';
import {
  MAX_SCENARIO_REQUESTS_PER_DAY,
  MAX_SCENARIO_REQUESTS_PER_HOUR,
  SPONSORED_TRIAL_MONTHLY_CREDIT_CAP,
} from './telegram-state.js';
import {
  upstreamAssessmentFailure,
  upstreamHttpError,
  upstreamTransportError,
} from './upstream-errors.ts';

import type { TelegramBotState } from './telegram-state.ts';
import type { KeyRegistry } from 'verify-insight-receipt';

export { TelegramBotState } from './telegram-state.js';

type TelegramBotStateStub = Pick<TelegramBotState, keyof TelegramBotState>;
type Env = Omit<Cloudflare.Env, 'STATE'> & {
  STATE: Omit<Cloudflare.Env['STATE'], 'getByName'> & {
    getByName: (name: string) => TelegramBotStateStub;
  };
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  WEBHOOK_SETUP_SECRET?: string;
  INSIGHT_API_KEY?: string;
  TELEGRAM_INTEGRATION_PRIVATE_KEY?: string;
  ALLOWED_CHAT_IDS?: string;
  LENDING_MINI_APP_ORIGIN?: string;
  LENDING_MINI_APP_URL?: string;
};

type TelegramMessage = {
  message_id?: number;
  chat: { id: number };
  from?: { id: number; language_code?: string };
  text?: string;
  web_app_data?: { data: string; button_text?: string };
};
type TelegramCallbackQuery = {
  id: string;
  from: { id: number; language_code?: string };
  message?: TelegramMessage;
  data?: string;
};
type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};
type GuardVerdict = 'ALLOW' | 'CAUTION' | 'BLOCK';
type PolymarketReference = { kind: 'event' | 'market'; value: string; allowEventFallback: boolean };
type TelegramScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

const MAX_BODY_BYTES = 32 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const SCENARIO_QUOTE_TTL_SECONDS = 10 * 60;
const DEFAULT_INSIGHT_REQUEST_TIMEOUT_MS = 15_000;
// Insight's scenario-assessment route has a 30s execution budget. Keep the
// caller deadline below it while allowing the full risk/oracle assessment to
// finish when it exceeds the bot's shorter default upstream budget.
const INSIGHT_SCENARIO_ASSESSMENT_TIMEOUT_MS = 25_000;
const PROTOCOL_ID = 'polymarket-prediction-mainnet';
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) return null;
  return readBoundedStream(request.body, maxBytes);
}

async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function secretMatches(expected: string, actual: string | null): Promise<boolean> {
  if (!actual || !expected) return false;
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [left, right] = await Promise.all([digest(expected), digest(actual)]);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

function allowedChat(chatId: number, raw: string | undefined): boolean {
  if (!raw) return false;
  const entries = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (entries.length === 1 && entries[0] === '*') return true;
  return entries.includes(String(chatId));
}

function parseTelegramMessage(value: unknown): TelegramMessage | null {
  if (
    !isRecord(value) ||
    !isRecord(value.chat) ||
    !Number.isSafeInteger(value.chat.id) ||
    (value.text !== undefined && typeof value.text !== 'string') ||
    (value.web_app_data !== undefined &&
      (!isRecord(value.web_app_data) ||
        typeof value.web_app_data.data !== 'string' ||
        value.web_app_data.data.length > 4_096 ||
        (value.web_app_data.button_text !== undefined &&
          (typeof value.web_app_data.button_text !== 'string' ||
            value.web_app_data.button_text.length > 64))))
  )
    return null;
  return {
    chat: { id: value.chat.id as number },
    ...(Number.isSafeInteger(value.message_id) && (value.message_id as number) > 0
      ? { message_id: value.message_id as number }
      : {}),
    ...(isRecord(value.from) && Number.isSafeInteger(value.from.id)
      ? {
          from: {
            id: value.from.id as number,
            ...(typeof value.from.language_code === 'string'
              ? { language_code: value.from.language_code.slice(0, 16) }
              : {}),
          },
        }
      : {}),
    ...(typeof value.text === 'string' ? { text: value.text } : {}),
    ...(isRecord(value.web_app_data) && typeof value.web_app_data.data === 'string'
      ? {
          web_app_data: {
            data: value.web_app_data.data,
            ...(typeof value.web_app_data.button_text === 'string'
              ? { button_text: value.web_app_data.button_text }
              : {}),
          },
        }
      : {}),
  };
}

function parseUpdate(value: unknown): TelegramUpdate | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.update_id) || (value.update_id as number) < 0)
    return null;
  if (value.message !== undefined) {
    const message = parseTelegramMessage(value.message);
    if (!message) return null;
    return { update_id: value.update_id as number, message };
  }
  if (value.callback_query !== undefined) {
    const query = value.callback_query;
    if (
      !isRecord(query) ||
      typeof query.id !== 'string' ||
      query.id.length > 256 ||
      !isRecord(query.from) ||
      !Number.isSafeInteger(query.from.id) ||
      (query.data !== undefined && typeof query.data !== 'string')
    )
      return null;
    const message = query.message === undefined ? undefined : parseTelegramMessage(query.message);
    if (query.message !== undefined && !message) return null;
    return {
      update_id: value.update_id as number,
      callback_query: {
        id: query.id,
        from: {
          id: query.from.id as number,
          ...(typeof query.from.language_code === 'string'
            ? { language_code: query.from.language_code.slice(0, 16) }
            : {}),
        },
        ...(message ? { message } : {}),
        ...(typeof query.data === 'string' ? { data: query.data } : {}),
      },
    };
  }
  return {
    update_id: value.update_id as number,
  };
}

function isSupportedPriceContractSlug(slug: string): boolean {
  return priceContractEndTimeMs(slug) !== undefined;
}

async function sendTelegramMessage(
  env: Env,
  chatId: number,
  text: string,
  replyMarkup?: Record<string, unknown>,
  parseMode?: 'HTML'
): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) {
    console.error(JSON.stringify({ event: 'telegram_send_failed', reason: 'bot_token_missing' }));
    return false;
  }
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    const resultText = await readBoundedStream(response.body, 8 * 1024);
    if (resultText === null) {
      console.error(
        JSON.stringify({
          event: 'telegram_send_failed',
          reason: 'response_body_unavailable',
          httpStatus: response.status,
        })
      );
      return false;
    }
    let result: unknown;
    try {
      result = JSON.parse(resultText) as unknown;
    } catch {
      console.error(
        JSON.stringify({
          event: 'telegram_send_failed',
          reason: 'response_body_invalid_json',
          httpStatus: response.status,
        })
      );
      return false;
    }
    if (!response.ok || !isRecord(result) || result.ok !== true) {
      const telegramErrorCode =
        isRecord(result) &&
        Number.isSafeInteger(result.error_code) &&
        typeof result.error_code === 'number'
          ? result.error_code
          : undefined;
      console.error(
        JSON.stringify({
          event: 'telegram_send_failed',
          reason: response.ok ? 'telegram_api_rejected' : 'http_error',
          httpStatus: response.status,
          ...(telegramErrorCode !== undefined ? { telegramErrorCode } : {}),
        })
      );
      return false;
    }
    return true;
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown';
    console.error(
      JSON.stringify({
        event: 'telegram_send_failed',
        reason: errorName === 'TimeoutError' ? 'timeout' : 'fetch_error',
      })
    );
    return false;
  }
}

async function deleteTelegramMessageQuietly(
  env: Env,
  chatId: number,
  messageId: number
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
        signal: AbortSignal.timeout(3_000),
      }
    );
    await readBoundedStream(response.body, 2 * 1024);
  } catch {
    // Removing Telegram's Web App service bubble is best-effort; the submitted
    // form and its confirmation flow remain authoritative if deletion fails.
  }
}

async function editTelegramMessage(
  env: Env,
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup: Record<string, unknown>
): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text,
          disable_web_page_preview: true,
          reply_markup: replyMarkup,
        }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    const resultText = await readBoundedStream(response.body, 8 * 1024);
    if (resultText === null) return false;
    let result: unknown;
    try {
      result = JSON.parse(resultText) as unknown;
    } catch {
      return false;
    }
    return response.ok && isRecord(result) && result.ok === true;
  } catch {
    return false;
  }
}

async function renderNavigationMessage(
  env: Env,
  message: TelegramMessage,
  text: string,
  replyMarkup: Record<string, unknown>
): Promise<void> {
  const edited =
    'inline_keyboard' in replyMarkup &&
    message.message_id !== undefined &&
    (await editTelegramMessage(env, message.chat.id, message.message_id, text, replyMarkup));
  if (!edited) await sendTelegramMessage(env, message.chat.id, text, replyMarkup);
}

function escapeTelegramHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function assessmentResultPresentation(
  text: string,
  locale: 'en' | 'zh'
): { caption: string; expandableText: string; hasDetails: boolean } {
  const reportIdLines: string[] = [];
  const billingLines: string[] = [];
  const lines = text.split('\n').filter((line) => {
    if (/^(?:Report ID:|报告 ID：)/.test(line)) {
      reportIdLines.push(line);
      return false;
    }
    if (
      /^(?:Sponsored trial:|Sponsored pilot:|赞助试用：|赞助试点：|Insight credits charged:|Charged \d+ Insight credits\b|本次扣除 Insight 积分：|本次扣除 \d+ Insight 积分)/.test(
        line
      )
    ) {
      billingLines.push(line);
      return false;
    }
    return true;
  });
  const scopeLines = lines.filter((line) => /^(?:Scope limits|范围限制):/i.test(line));
  const summaryLines = lines.filter((line) => !/^(?:Scope limits|范围限制):/i.test(line));
  const sourceIndex = summaryLines.findIndex(
    (line, index) =>
      index > 0 && /(?:evidence sources?|source evidence|证据来源|来源证据)/i.test(line)
  );
  const detailMarkerIndex = summaryLines.findIndex(
    (line, index) =>
      index > 0 &&
      /^(?:Insight signature|Insight 签名|Signed report verification|签名报告核验|交易权限|Transaction authority)/i.test(
        line
      )
  );
  const fallbackIndex = Math.min(summaryLines.length, Math.max(3, summaryLines.length - 3));
  const detailStart =
    sourceIndex >= 0 ? sourceIndex + 1 : detailMarkerIndex >= 0 ? detailMarkerIndex : fallbackIndex;
  const visibleSummaryLines = summaryLines.slice(0, detailStart);
  const reasonsIndex = visibleSummaryLines.findIndex((line) =>
    /(?:Main reasons|主要原因)/i.test(line)
  );
  const scopedSummaryLines =
    scopeLines.length && reasonsIndex >= 0
      ? [
          ...visibleSummaryLines.slice(0, reasonsIndex + 1),
          ...scopeLines,
          ...visibleSummaryLines.slice(reasonsIndex + 1),
        ]
      : [...scopeLines, ...visibleSummaryLines];
  const visibleLines = [...scopedSummaryLines, ...reportIdLines, ...billingLines].filter(
    (line) => line.trim().length > 0
  );
  const detailLines = summaryLines.slice(detailStart).filter((line) => line.trim().length > 0);
  const summary = visibleLines.join('\n');
  if (!detailLines.length) return { caption: text, expandableText: text, hasDetails: false };

  const detailLabel =
    locale === 'zh'
      ? '展开查看完整来源与核验细节'
      : 'Expand for full sources and verification details';
  const attachmentNote =
    locale === 'zh' ? '完整证据 JSON 文件已附上。' : 'The complete evidence JSON is attached.';
  const maxSummaryLength = 1_024 - attachmentNote.length - 2;
  let boundedSummary = summary;
  if (boundedSummary.length > maxSummaryLength) {
    boundedSummary = boundedSummary.slice(0, maxSummaryLength - 1).trimEnd();
    if (/[\uD800-\uDBFF]$/.test(boundedSummary)) boundedSummary = boundedSummary.slice(0, -1);
    boundedSummary += '…';
  }
  const caption = `${boundedSummary}\n\n${attachmentNote}`;
  const expandableText = `${escapeTelegramHtml(summary)}\n\n<b>${detailLabel}</b>\n<blockquote expandable>${escapeTelegramHtml(detailLines.join('\n'))}</blockquote>`;
  return { caption, expandableText, hasDetails: true };
}

async function answerTelegramCallback(
  env: Env,
  callbackQueryId: string,
  text?: string
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 180) } : {}),
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    /* the chat reply below remains the source of truth */
  }
}

function scenarioMiniAppUrl(
  env: Env,
  scenario: TelegramScenario,
  locale: 'en' | 'zh'
): string | null {
  const rawUrl = env.LENDING_MINI_APP_URL?.trim() || 'https://www.oracleinsight.xyz/telegram';
  const expectedOrigin = env.LENDING_MINI_APP_ORIGIN?.trim() || 'https://www.oracleinsight.xyz';
  try {
    const url = new URL(rawUrl);
    const origin = new URL(expectedOrigin);
    if (
      url.protocol !== 'https:' ||
      origin.protocol !== 'https:' ||
      origin.origin !== expectedOrigin ||
      url.origin !== origin.origin ||
      url.username ||
      url.password ||
      url.hash
    )
      return null;
    url.search = '';
    url.searchParams.set('scenario', scenario);
    url.searchParams.set('lang', locale);
    return url.toString();
  } catch {
    return null;
  }
}

function scenarioNavigationOptions(env: Env, locale: 'en' | 'zh') {
  const scenarioUrls = {
    base_lending: scenarioMiniAppUrl(env, 'base_lending', locale),
    hyperliquid_perps: scenarioMiniAppUrl(env, 'hyperliquid_perps', locale),
    dex_swap: scenarioMiniAppUrl(env, 'dex_swap', locale),
  };
  return {
    scenarioAvailability: {
      base_lending: scenarioUrls.base_lending !== null,
      hyperliquid_perps: scenarioUrls.hyperliquid_perps !== null,
      dex_swap: scenarioUrls.dex_swap !== null,
    },
    scenarioUrls,
  };
}

function assessmentShareKeyboard(
  env: Env,
  value: unknown,
  locale: 'en' | 'zh'
): Record<string, unknown> | undefined {
  if (!isRecord(value) || !isRecord(value.decision)) return undefined;
  try {
    const base = insightBase(env);
    if (base.protocol !== 'https:') return undefined;
    const shareUrl = buildTelegramShareUrl(value.decision, base.toString(), locale);
    if (!shareUrl) return undefined;
    const encoded = encodeTelegramShareReceipt(value.decision);
    const receipt = encoded ? decodeTelegramShareReceipt(encoded) : null;
    if (!receipt) return undefined;
    const scenario =
      receipt.schema === 'insight.telegram-scenario-share.v1'
        ? receipt.attestation.data.scenario
        : 'prediction_market';
    return {
      inline_keyboard: [
        [
          {
            text: locale === 'zh' ? '分享可验证摘要' : 'Share verifiable summary',
            url: shareUrl,
          },
        ],
        [
          {
            text: locale === 'zh' ? '1 天后提醒我重评' : 'Remind me to reassess in 1 day',
            callback_data: `reminder:create:${scenario}:86400`,
          },
          {
            text: locale === 'zh' ? '7 天后提醒我重评' : 'Remind me to reassess in 7 days',
            callback_data: `reminder:create:${scenario}:604800`,
          },
        ],
      ],
    };
  } catch {
    return undefined;
  }
}

async function recordAssessmentHistory(
  env: Env,
  object: TelegramBotStateStub,
  chatId: number,
  userId: number | undefined,
  updateId: number,
  value: unknown,
  locale: 'en' | 'zh'
): Promise<void> {
  if (chatId <= 0 || userId !== chatId) return;
  const encoded = encodeTelegramShareReceipt(value);
  const receipt = encoded ? decodeTelegramShareReceipt(encoded) : null;
  if (!receipt) return;
  const data = receipt.attestation.data;
  const scenario =
    receipt.schema === 'insight.telegram-scenario-share.v1'
      ? receipt.attestation.data.scenario
      : 'prediction_market';
  const verdict =
    data.verdict === 0
      ? 'ALLOW'
      : data.verdict === 1
        ? 'CAUTION'
        : data.verdict === 2
          ? 'BLOCK'
          : 'UNKNOWN';
  const receiptRef = buildTelegramVerifyUrl(value, insightBase(env).toString(), locale);
  if (!receiptRef) return;
  const now = Math.floor(Date.now() / 1_000);
  await object.recordScenarioAssessmentHistory({
    recordId: updateId,
    telegramUserId: userId,
    scenario,
    verdict,
    receiptRef,
    createdAt: Number(data.issuedAt),
    validUntil: Number(data.validUntil),
    now,
  });
}

function assessmentHistoryPage(
  result: {
    items: Array<{
      recordId: number;
      scenario: string;
      verdict: string;
      summary: string;
      receiptRef: string | null;
      createdAt: number;
      validUntil: number;
    }>;
    nextCursor: { createdAt: number; recordId: number } | null;
  },
  locale: 'en' | 'zh'
): { text: string; replyMarkup: Record<string, unknown> } {
  const scenarioLabel: Record<string, { en: string; zh: string }> = {
    base_lending: { en: 'Lending', zh: '借贷' },
    hyperliquid_perps: { en: 'Perpetuals', zh: '永续合约' },
    dex_swap: { en: 'DEX', zh: 'DEX 交易' },
    prediction_market: { en: 'Prediction market', zh: '预测市场' },
  };
  const date = (timestamp: number) =>
    new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date(timestamp * 1_000));
  const rows: Record<string, string>[][] = result.items.flatMap((item) => {
    if (!item.receiptRef) return [];
    const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
    return [
      [
        {
          text: `${label} · ${item.verdict} · ${date(item.createdAt)}`.slice(0, 64),
          url: item.receiptRef,
        },
      ],
    ];
  });
  const before = result.nextCursor;
  if (before) {
    rows.push([
      {
        text: locale === 'zh' ? '更早记录' : 'Older assessments',
        callback_data: `history:next:${before.createdAt}:${before.recordId}`,
      },
    ]);
  }
  rows.push([
    {
      text: locale === 'zh' ? '返回账户与设置' : 'Back to account & settings',
      callback_data: 'product:account',
    },
  ]);
  const title =
    locale === 'zh'
      ? '评估历史（最多 20 条，保留 30 天）'
      : 'Assessment history (up to 20, retained for 30 days)';
  const content = result.items.length
    ? result.items
        .map((item) => {
          const label = scenarioLabel[item.scenario]?.[locale] ?? item.scenario;
          return `${label} · ${item.verdict} · ${date(item.createdAt)} UTC`;
        })
        .join('\n')
    : locale === 'zh'
      ? '暂无评估记录。完成的场景评估会在此显示，可重新打开并核验已签名收据。'
      : 'No assessments yet. Completed scenario checks will appear here with links to their signed receipts.';
  return { text: `${title}\n${content}`, replyMarkup: { inline_keyboard: rows } };
}

function assessmentRemindersPage(
  reminders: {
    reminderId: string;
    scenario: string;
    locale: 'en' | 'zh';
    dueAt: number;
    attempts: number;
  }[],
  locale: 'en' | 'zh'
): { text: string; replyMarkup: Record<string, unknown> } {
  const scenarioLabel: Record<string, { en: string; zh: string }> = {
    base_lending: { en: 'Lending', zh: '借贷' },
    hyperliquid_perps: { en: 'Perpetuals', zh: '永续合约' },
    dex_swap: { en: 'DEX', zh: 'DEX 交易' },
    prediction_market: { en: 'Prediction market', zh: '预测市场' },
  };
  const rows = reminders.map((reminder) => {
    const label = scenarioLabel[reminder.scenario]?.[locale] ?? reminder.scenario;
    const due = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date(reminder.dueAt * 1_000));
    return [
      {
        text: `${locale === 'zh' ? '取消提醒' : 'Cancel'} · ${label} · ${due} UTC`.slice(0, 64),
        callback_data: `reminder:cancel:${reminder.reminderId}`,
      },
    ];
  });
  rows.push([
    {
      text: locale === 'zh' ? '返回账户与设置' : 'Back to account & settings',
      callback_data: 'product:account',
    },
  ]);
  const text =
    reminders.length > 0
      ? locale === 'zh'
        ? `待发送的一次性重评提醒（${reminders.length}/5）\n到时只提醒你重新评估，不会自动读取数据、运行评估或扣积分。点击对应按钮可取消。`
        : `Pending one-time reassessment reminders (${reminders.length}/5)\nThey only prompt you to reassess. They do not fetch data, run an assessment, or charge credits. Select a reminder to cancel it.`
      : locale === 'zh'
        ? '当前没有待发送的提醒。评估结果中的 1 天或 7 天按钮可主动开启一次性重评提醒。提醒不会自动读取数据、运行评估或扣积分。'
        : 'No pending reminders. Use the 1-day or 7-day option on an assessment result to opt in to a one-time reassessment reminder. Reminders do not fetch data, run assessments, or charge credits.';
  return { text, replyMarkup: { inline_keyboard: rows } };
}

function localizedMenu(locale: 'en' | 'zh', env: Env): Record<string, unknown> {
  void env;
  return homeKeyboard(locale);
}

function languageKeyboard(): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        { text: 'English', callback_data: 'language:en' },
        { text: '简体中文', callback_data: 'language:zh' },
      ],
    ],
  };
}

function parseScenarioCommand(
  command: BotCommand,
  raw: string
): { scenario: TelegramScenario; request: Record<string, unknown> } | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const number = (value: string | undefined) =>
    value && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(value) ? Number(value) : Number.NaN;
  if (command === 'lending' && parts.length === 5) {
    const [action, collateralSymbol, loanSymbol, collateralValue, debtValue] = parts;
    if (
      !['supply', 'borrow'].includes(action!.toLowerCase()) ||
      !['WETH', 'USDC'].includes(collateralSymbol!.toUpperCase()) ||
      !['WETH', 'USDC'].includes(loanSymbol!.toUpperCase())
    )
      return null;
    const collateral = number(collateralValue);
    const debt = number(debtValue);
    if (!Number.isFinite(collateral) || collateral <= 0 || !Number.isFinite(debt) || debt < 0)
      return null;
    return {
      scenario: 'base_lending',
      request: {
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'aave-v3-base',
          action: action!.toLowerCase(),
          collateralSymbol: collateralSymbol!.toUpperCase(),
          loanSymbol: loanSymbol!.toUpperCase(),
          collateralValueUsd: collateral,
          debtValueUsd: debt,
        },
      },
    };
  }
  if (command === 'perp' && parts.length === 4) {
    const [action, asset, size, margin] = parts;
    if (
      !['long', 'short'].includes(action!.toLowerCase()) ||
      !['BTC', 'ETH'].includes(asset!.toUpperCase())
    )
      return null;
    const sizeUsd = number(size);
    const marginValueUsd = number(margin);
    if (
      !Number.isFinite(sizeUsd) ||
      sizeUsd <= 0 ||
      !Number.isFinite(marginValueUsd) ||
      marginValueUsd <= 0
    )
      return null;
    return {
      scenario: 'hyperliquid_perps',
      request: {
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: action!.toLowerCase() === 'long' ? 'open_long' : 'open_short',
          assetSymbol: asset!.toUpperCase(),
          marginAssetSymbol: 'USDC',
          sizeUsd,
          marginValueUsd,
        },
      },
    };
  }
  if (command === 'swap' && parts.length === 3) {
    const [pair, direction, amountIn] = parts;
    const profileId =
      pair!.toLowerCase() === 'weth-usdc'
        ? 'base-aerodrome-slipstream-weth-usdc-cl100'
        : pair!.toLowerCase() === 'usdc-usdt'
          ? 'base-aerodrome-slipstream-usdc-usdt-cl1'
          : null;
    if (
      !profileId ||
      !['forward', 'reverse'].includes(direction!.toLowerCase()) ||
      !/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/.test(amountIn!)
    )
      return null;
    return {
      scenario: 'dex_swap',
      request: {
        scenario: 'dex_swap',
        input: {
          profileId,
          direction:
            direction!.toLowerCase() === 'forward' ? 'token0-to-token1' : 'token1-to-token0',
          amountIn,
          maxSlippageBps: 50,
          executionMode: 'quote_only',
          deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 10 * 60,
        },
      },
    };
  }
  return null;
}

function scenarioInputSummary(
  scenario: string,
  request: Record<string, unknown>,
  locale: 'en' | 'zh',
  accountReadRequested = false
): string {
  const input = isRecord(request.input) ? request.input : {};
  if (scenario === 'base_lending') {
    const chains: Record<string, string> = {
      '56': 'BNB Chain',
      '137': 'Polygon',
      '999': 'HyperEVM',
      '42161': 'Arbitrum',
      '8453': 'Base',
    };
    const protocols: Record<string, string> = {
      'aave-v3-base': 'Aave V3',
      'morpho-blue-base': 'Morpho Blue',
      'compound-v3-base': 'Compound V3',
      'moonwell-base': 'Moonwell',
      'aave-v3-polygon': 'Aave V3',
      'morpho-blue-polygon': 'Morpho Blue',
      'aave-v3-arbitrum': 'Aave V3',
      'compound-v3-arbitrum': 'Compound V3',
      'morpho-blue-arbitrum': 'Morpho Blue',
      'euler-v2-arbitrum': 'Euler V2',
      'dolomite-arbitrum': 'Dolomite',
      'fluid-vault-t1-arbitrum': 'Fluid T1',
      'aave-v3-bnb': 'Aave V3',
      'venus-core-bnb': 'Venus Core',
      'lista-moolah-bnb': 'Lista Moolah',
      'euler-v2-base': 'Euler V2',
      'fluid-vault-t1-base': 'Fluid T1',
      'morpho-blue-hyperevm': 'Morpho Blue',
      'euler-v2-hyperevm': 'Euler V2',
      'hyperlend-core-hyperevm': 'HyperLend Core',
    };
    const chain = chains[String(input.chainId)] ?? 'Unknown chain';
    const protocol = protocols[String(input.protocolId)] ?? 'Lending protocol';
    const reference =
      typeof input.marketId === 'string'
        ? `; market ID: ${input.marketId}`
        : typeof input.marketAddress === 'string'
          ? `; market: ${input.marketAddress}${typeof input.collateralVaultAddress === 'string' ? `; collateral vault: ${input.collateralVaultAddress}` : ''}`
          : input.protocolId === 'dolomite-arbitrum'
            ? `; collateral market: ${String(input.collateralMarketId)}; borrow market: ${String(input.loanMarketId)}; account: ${String(input.accountNumber)}`
            : '';
    const referenceZh =
      typeof input.marketId === 'string'
        ? `；市场 ID：${input.marketId}`
        : typeof input.marketAddress === 'string'
          ? `；市场地址：${input.marketAddress}${typeof input.collateralVaultAddress === 'string' ? `；抵押金库：${input.collateralVaultAddress}` : ''}`
          : input.protocolId === 'dolomite-arbitrum'
            ? `；抵押市场：${String(input.collateralMarketId)}；借款市场：${String(input.loanMarketId)}；账户：${String(input.accountNumber)}`
            : '';
    return locale === 'zh'
      ? `网络：${chain}；协议：${protocol}；操作：${input.action === 'supply' ? '存入' : '借款'}；抵押：${String(input.collateralSymbol)}；借款资产：${String(input.loanSymbol)}；操作后抵押估值（由你填写）：$${String(input.collateralValueUsd)}；总债务（由你填写）：$${String(input.debtValueUsd)}${accountReadRequested ? '；确认后进行一次公开仓位读取' : ''}${referenceZh}`
      : `Network: ${chain}; protocol: ${protocol}; action: ${String(input.action)}; collateral: ${String(input.collateralSymbol)}; borrow asset: ${String(input.loanSymbol)}; post-action collateral estimate (you entered): $${String(input.collateralValueUsd)}; total debt estimate (you entered): $${String(input.debtValueUsd)}${accountReadRequested ? '; one-time public position read after confirmation' : ''}${reference}`;
  }
  if (scenario === 'hyperliquid_perps') {
    const leverage =
      typeof input.sizeUsd === 'number' &&
      typeof input.marginValueUsd === 'number' &&
      input.marginValueUsd > 0
        ? (input.sizeUsd / input.marginValueUsd).toFixed(2)
        : locale === 'zh'
          ? '无法计算'
          : 'not available';
    const isHip3 = input.protocolId === 'hyperliquid-hip3-perps-mainnet';
    const isSynthetix = input.protocolId === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID;
    const marginAsset = String(input.marginAssetSymbol ?? 'USDC');
    const venueName = isHip3
      ? `Hyperliquid HIP-3 · ${String(input.dex).toUpperCase()}`
      : isSynthetix
        ? 'Synthetix Exchange · Ethereum Mainnet'
        : String(input.protocolId);
    const marketName = isHip3
      ? `${String(input.dex).toLowerCase()}:${String(input.assetSymbol).toUpperCase()}-PERP`
      : isSynthetix
        ? `${String(input.assetSymbol).toUpperCase()}-USDT`
        : `${String(input.assetSymbol)} perpetual`;
    const marginSummary = isSynthetix
      ? locale === 'zh'
        ? `保证金估值（由你填写，美元；USDT 结算参考）：$${String(input.marginValueUsd)}`
        : `margin estimate (you entered, USD; USDT settlement reference): $${String(input.marginValueUsd)}`
      : locale === 'zh'
        ? `保证金（由你填写，${marginAsset}）：$${String(input.marginValueUsd)}`
        : `margin (you entered, ${marginAsset}): $${String(input.marginValueUsd)}`;
    return locale === 'zh'
      ? `交易场所：${venueName}；市场：${marketName}；方向：${input.action === 'open_short' ? '做空' : '做多'}；名义仓位（由你填写）：$${String(input.sizeUsd)}；${marginSummary}；估算杠杆：${leverage}×${isHip3 ? '；HIP-3 审查范围上限为 3× 与 $250,000 名义金额；缺少保证金阶梯时至少为 CAUTION' : ''}${accountReadRequested ? '；确认后仅读取该交易场所的公开账户状态' : ''}`
      : `Venue: ${venueName}; market: ${marketName}; direction: ${input.action === 'open_short' ? 'short' : 'long'}; notional (you entered): $${String(input.sizeUsd)}; ${marginSummary}; estimated leverage: ${leverage}×${isHip3 ? '; reviewed HIP-3 scope is capped at 3× and $250,000 notional; missing margin tiers produce at least CAUTION' : ''}${accountReadRequested ? '; read this venue public account state after confirmation' : ''}`;
  }
  const dexProfile =
    typeof input.profileId === 'string' && Object.hasOwn(TELEGRAM_DEX_PROFILES, input.profileId)
      ? TELEGRAM_DEX_PROFILES[input.profileId as TelegramDexProfileId]
      : null;
  const routeName = dexProfile
    ? `${dexProfile.network.toUpperCase()} · ${dexProfile.label}`
    : 'Reviewed DEX route';
  const guarded = input.executionMode === 'guarded';
  const executionDetails = guarded
    ? locale === 'zh'
      ? `Guard 直接调用；收款地址：${String(input.recipient)}；你填写的输入/目标资产价格：$${String(input.sourceDecisionPriceUsd)} / $${String(input.destinationDecisionPriceUsd)}`
      : `Guarded direct calls; recipient: ${String(input.recipient)}; your source/destination prices: $${String(input.sourceDecisionPriceUsd)} / $${String(input.destinationDecisionPriceUsd)}`
    : locale === 'zh'
      ? '仅报价；未收集收款地址，滑点未绑定到交易调用'
      : 'Quote only; recipient not collected and slippage is not bound to a transaction call';
  return locale === 'zh'
    ? `兑换路线：${routeName}；方向：${input.direction === 'token1-to-token0' ? '第二种资产换第一种' : '第一种资产换第二种'}；输入数量（由你填写）：${String(input.amountIn)}；最大滑点：${String(input.maxSlippageBps)} 基点；评估模式：${executionDetails}；参数截止时间：${new Date(Number(input.deadlineUnixSeconds) * 1000).toISOString()}`
    : `Route: ${routeName}; direction: ${input.direction === 'token1-to-token0' ? 'second asset to first' : 'first asset to second'}; input amount (you entered): ${String(input.amountIn)}; maximum slippage: ${String(input.maxSlippageBps)} bps; mode: ${executionDetails}; request deadline: ${new Date(Number(input.deadlineUnixSeconds) * 1000).toISOString()}`;
}

function scenarioSummaryLines(summary: string, locale: 'en' | 'zh'): string {
  const delimiter = locale === 'zh' ? '；' : '; ';
  return summary
    .split(delimiter)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `• ${line}`)
    .join('\n');
}

function marketSideKeyboard(): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        { text: 'Assess Up outcome', callback_data: 'market:btc:up' },
        { text: 'Assess Down outcome', callback_data: 'market:btc:down' },
      ],
      [{ text: 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

function localizedMarketSideKeyboard(locale: 'en' | 'zh'): Record<string, unknown> {
  if (locale === 'en') return marketSideKeyboard();
  return {
    inline_keyboard: [
      [
        { text: '评估上涨结果', callback_data: 'market:btc:up' },
        { text: '评估下跌结果', callback_data: 'market:btc:down' },
      ],
      [{ text: '取消', callback_data: 'menu:cancel' }],
    ],
  };
}

function marketSelectionKeyboard(
  token: string,
  outcomes: string[],
  locale: 'en' | 'zh'
): Record<string, unknown> {
  return {
    inline_keyboard: [
      outcomes.map((outcome, index) => ({
        text: outcome.slice(0, 48),
        callback_data: `market:select:${token}:${index}`,
      })),
      [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

function eventMarketSelectionKeyboard(
  token: string,
  page: number,
  pageCount: number,
  markets: PolymarketEventMarketChoice[],
  locale: 'en' | 'zh',
  groupToken: string | null = null
): Record<string, unknown> {
  const rows = markets.map((market, index) => [
    {
      text: market.label.slice(0, 48),
      callback_data: `market:event:${token}:select:${page}:${index}`,
    },
  ]);
  const navigation = [
    ...(page > 0
      ? [
          {
            text: locale === 'zh' ? '上一页' : 'Previous',
            callback_data: `market:event:${token}:page:${page - 1}`,
          },
        ]
      : []),
    ...(page + 1 < pageCount
      ? [
          {
            text: locale === 'zh' ? '下一页' : 'Next',
            callback_data: `market:event:${token}:page:${page + 1}`,
          },
        ]
      : []),
  ];
  return {
    inline_keyboard: [
      ...(groupToken
        ? [
            [
              {
                text: locale === 'zh' ? '评估整个互斥结果组' : 'Assess the full exclusive group',
                callback_data: `multi-select:${groupToken}`,
              },
            ],
          ]
        : []),
      ...rows,
      ...(navigation.length ? [navigation] : []),
      [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

function kalshiSideKeyboard(token: string, locale: 'en' | 'zh'): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        {
          text: locale === 'zh' ? '评估 YES' : 'Assess YES',
          callback_data: 'kalshi-select:' + token + ':yes',
        },
        {
          text: locale === 'zh' ? '评估 NO' : 'Assess NO',
          callback_data: 'kalshi-select:' + token + ':no',
        },
      ],
      [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

function kalshiConfirmationKeyboard(token: string, locale: 'en' | 'zh'): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        {
          text: locale === 'zh' ? '确认并评估' : 'Confirm assessment',
          callback_data: 'kalshi-confirm:' + token,
        },
      ],
      [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

function polymarketReference(raw: string): PolymarketReference | null {
  const value = raw.trim();
  if (/^[0-9]{1,100}$/.test(value)) return { kind: 'market', value, allowEventFallback: false };
  if (/^[a-z0-9][a-z0-9_-]{1,199}$/i.test(value))
    return { kind: 'market', value, allowEventFallback: true };
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      !['polymarket.com', 'www.polymarket.com'].includes(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.port
    )
      return null;
    const parts = url.pathname.split('/').filter(Boolean);
    const isSlug = (slug: string | undefined) =>
      Boolean(slug && /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(slug));
    if (parts[0] === 'event' && parts.length === 2 && isSlug(parts[1])) {
      return { kind: 'event', value: parts[1]!, allowEventFallback: false };
    }
    if (parts[0] === 'event' && parts.length >= 3 && isSlug(parts[2])) {
      return { kind: 'market', value: parts[2]!, allowEventFallback: false };
    }
    if (parts[0] === 'market' && isSlug(parts[1])) {
      return { kind: 'market', value: parts[1]!, allowEventFallback: false };
    }
    return null;
  } catch {
    return null;
  }
}

function directPolymarketLinkCommand(text: string): { command: 'check'; args: string } | null {
  if (text.length > 2_000 || !polymarketReference(text)) return null;
  if (!/^https:\/\/(?:www\.)?polymarket\.com\/(?:event|market)\//i.test(text.trim())) return null;
  return { command: 'check', args: text.trim() };
}

function directKalshiLinkCommand(text: string): { command: 'kalshi'; args: string } | null {
  if (text.length > 2_000 || !/^https:\/\/(?:www\.)?kalshi\.com\/markets\//i.test(text.trim()))
    return null;
  try {
    return { command: 'kalshi', args: kalshiTickerFromReference(text.trim()) };
  } catch {
    return null;
  }
}

function parseCheckArgs(raw: string): { market: string | null; outcome: string | null } {
  const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(raw.trim());
  if (!match) return { market: null, outcome: null };
  let outcome = match[2]?.trim() ?? null;
  if (outcome?.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(outcome);
      if (typeof parsed === 'string') outcome = parsed;
    } catch {
      /* plain outcome text remains available for exact validation below */
    }
  }
  return { market: match[1] ?? null, outcome };
}

async function localeOf(env: Env, update: TelegramUpdate): Promise<'en' | 'zh'> {
  const telegramUserId = update.message?.from?.id ?? update.callback_query?.from.id;
  if (
    typeof telegramUserId !== 'number' ||
    !Number.isSafeInteger(telegramUserId) ||
    telegramUserId <= 0
  )
    return 'en';
  try {
    return await env.STATE.getByName(String(telegramUserId)).getLocale(telegramUserId);
  } catch {
    return 'en';
  }
}

function confirmationKeyboard(token: string, locale: 'en' | 'zh'): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        {
          text: locale === 'zh' ? '确认并评估' : 'Confirm assessment',
          callback_data: `confirm:${token}`,
        },
        { text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' },
      ],
    ],
  };
}

function assessableBtcPriceContractSlug(
  nowMs = Date.now(),
  reserveMs = COLD_START_MARKET_RESERVE_MS
): string {
  const windowSeconds = 5 * 60;
  const startSeconds = Math.floor(nowMs / 1_000 / windowSeconds) * windowSeconds;
  const endMs = (startSeconds + windowSeconds) * 1_000;
  // Preserve two full minutes for the user's review, then the measured service
  // reserve. A button click never embeds a timestamp.
  const selectedStart =
    endMs - nowMs >= USER_REVIEW_WINDOW_MS + reserveMs
      ? startSeconds
      : startSeconds + windowSeconds;
  return `btc-updown-5m-${selectedStart}`;
}

function marketLatencyObject(env: Env): TelegramBotStateStub {
  return env.STATE.getByName('polymarket-latency-global-v1');
}

function localizedQuoteUnavailable(locale: 'en' | 'zh'): string {
  return locale === 'zh'
    ? '当前市场报价或评估服务状态无法验证，没有发起评估或扣费。请稍后重试。'
    : 'The market quote or assessment service could not be verified. No assessment ran and no credits were charged; please retry later.';
}

async function issueAssessmentQuote(
  env: Env,
  state: TelegramBotStateStub,
  telegramUserId: number,
  slug: string,
  side: string,
  cost: number,
  linked: boolean,
  available: number,
  locale: 'en' | 'zh',
  marketChoice: PolymarketMarketChoice | null = null,
  reserveOverride?: { reserveMs: number; source: 'cold-start-cap' | 'measured-p999' } | null
): Promise<{ text: string; keyboard: Record<string, unknown> } | null> {
  const priceContractEndMs = priceContractEndTimeMs(slug);
  const reserve =
    priceContractEndMs === undefined
      ? null
      : reserveOverride === undefined
        ? await marketLatencyObject(env).getPolymarketLatencyReserve(Math.floor(Date.now() / 1_000))
        : reserveOverride;
  if (priceContractEndMs !== undefined && !reserve) return null;
  if (reserve)
    console.log(
      JSON.stringify({
        event: 'polymarket_latency_reserve_applied',
        reserveMs: reserve.reserveMs,
        source: reserve.source,
      })
    );
  const reference = await fetchMarketReference(slug, side, marketChoice);
  // Start the user's quote window only after the market reference has loaded.
  // The market lookup is service latency, not time the user should have to spend.
  const nowMs = Date.now();
  const retrievedAt = new Date(nowMs).toISOString();
  const nowSeconds = Math.floor(nowMs / 1_000);
  const expiresAtMs =
    priceContractEndMs === undefined
      ? nowMs + USER_REVIEW_WINDOW_MS
      : hasUsableMarketWindow(priceContractEndMs, nowMs, reserve!.reserveMs)
        ? quoteExpiryMs(priceContractEndMs, nowMs, reserve!.reserveMs)
        : undefined;
  const expiresAt = expiresAtMs === undefined ? nowSeconds : Math.floor(expiresAtMs / 1_000);
  if (expiresAt <= nowSeconds) return null;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  await state.createAssessmentQuote(
    token,
    telegramUserId,
    slug,
    side,
    cost,
    reference.price,
    reference.tickSize,
    expiresAt,
    nowSeconds
  );
  const price = reference.price.toFixed(3);
  const expiryCopy =
    locale === 'zh'
      ? `报价预览读取时间（UTC）：${retrievedAt}；参考中间价 ${price}，最小价格跳动 ${reference.tickSize}。预览复核截止（UTC）：${new Date(expiresAt * 1_000).toISOString()}。确认后会重新读取报价和评估数据。`
      : `Quote preview retrieved (UTC): ${retrievedAt}; reference midpoint ${price}, tick size ${reference.tickSize}. Review by (UTC): ${new Date(expiresAt * 1_000).toISOString()}. The quote and assessment data are fetched again after confirmation.`;
  const quoteText = linked
    ? locale === 'zh'
      ? `市场评估报价\n市场 ID / slug：${safeField(slug, 200)}\n结果：${safeField(side, 100)}\n积分费用：${cost}\n可用积分：${available}\n${expiryCopy}\n\n确认后运行只读评估并扣除积分。确认时会再次核对报价、余额和费用。`
      : `Market assessment quote\nMarket ID / slug: ${safeField(slug, 200)}\nOutcome: ${safeField(side, 100)}\nCredit cost: ${cost}\nAvailable credits: ${available}\n${expiryCopy}\n\nConfirm to run the read-only assessment. The bot rechecks the quote, balance, and cost before charging credits.`
    : locale === 'zh'
      ? `赞助试用报价\n市场 ID / slug：${safeField(slug, 200)}\n结果：${safeField(side, 100)}\n你的费用：0 积分（由试用额度承担）\n${expiryCopy}\n\n每个 Telegram 账户限用一次；月度试用总额度上限为 ${SPONSORED_TRIAL_MONTHLY_CREDIT_CAP} 积分。确认后开始评估。`
      : `Sponsored trial quote\nMarket ID / slug: ${safeField(slug, 200)}\nOutcome: ${safeField(side, 100)}\nYour cost: 0 credits (covered by the trial budget)\n${expiryCopy}\n\nOne trial per Telegram account; the monthly trial budget is capped at ${SPONSORED_TRIAL_MONTHLY_CREDIT_CAP} credits. Confirm to start.`;
  return { text: quoteText, keyboard: confirmationKeyboard(token, locale) };
}

async function issueKalshiQuote(
  state: TelegramBotStateStub,
  telegramUserId: number,
  reference: KalshiMarketReference,
  side: 'yes' | 'no',
  cost: number,
  linked: boolean,
  available: number,
  locale: 'en' | 'zh',
  retrievedAt: string
): Promise<{ text: string; keyboard: Record<string, unknown> }> {
  const now = Math.floor(Date.now() / 1_000);
  const expiresAt = now + 120;
  const reviewBy = new Date(expiresAt * 1_000).toISOString();
  const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  await state.createAssessmentQuote(
    token,
    telegramUserId,
    reference.ticker,
    side,
    cost,
    reference.chosenSidePrice,
    reference.tickSize,
    expiresAt,
    now
  );
  const yesBid =
    reference.yesBid === null ? 'n/a' : String(Math.round(reference.yesBid * 100)) + '¢';
  const yesAsk =
    reference.yesAsk === null ? 'n/a' : String(Math.round(reference.yesAsk * 100)) + '¢';
  const noBid = reference.noBid === null ? 'n/a' : String(Math.round(reference.noBid * 100)) + '¢';
  const noAsk = reference.noAsk === null ? 'n/a' : String(Math.round(reference.noAsk * 100)) + '¢';
  const close = reference.closeTime ?? (locale === 'zh' ? '未提供' : 'not provided');
  const quote = String(Math.round(reference.chosenSidePrice * 100)) + '¢';
  const text = linked
    ? locale === 'zh'
      ? [
          'Kalshi 市场评估报价',
          safeField(reference.title, 220),
          `代码：${reference.ticker} · 结果：${side.toUpperCase()} · 参考价：${quote}`,
          `YES 买价/卖价：${yesBid} / ${yesAsk} · NO 买价/卖价：${noBid} / ${noAsk}`,
          `市场收盘时间（UTC）：${close}`,
          `Insight 读取报价时间（UTC）：${retrievedAt} · 场所报价源时间戳未提供`,
          `积分费用：${cost} · 可用积分：${available}`,
          `请在此时间前确认（UTC）：${reviewBy}`,
          '确认后会重新读取报价和评估数据。若报价变动超过 1¢，需要重新确认。',
        ].join('\n')
      : [
          'Kalshi market assessment quote',
          safeField(reference.title, 220),
          `Ticker: ${reference.ticker} · outcome: ${side.toUpperCase()} · reference price: ${quote}`,
          `YES bid/ask: ${yesBid} / ${yesAsk} · NO bid/ask: ${noBid} / ${noAsk}`,
          `Market close (UTC): ${close}`,
          `Quote read by Insight (UTC): ${retrievedAt} · venue source timestamp not provided`,
          `Credit cost: ${cost} · available credits: ${available}`,
          `Confirm by (UTC): ${reviewBy}`,
          'The quote and assessment data are fetched again after you confirm. A move greater than 1¢ requires a new confirmation.',
        ].join('\n')
    : locale === 'zh'
      ? [
          'Kalshi 赞助试用报价',
          safeField(reference.title, 220),
          `代码：${reference.ticker} · 结果：${side.toUpperCase()} · 参考价：${quote}`,
          `YES 买价/卖价：${yesBid} / ${yesAsk} · NO 买价/卖价：${noBid} / ${noAsk}`,
          `市场收盘时间（UTC）：${close}`,
          `Insight 读取报价时间（UTC）：${retrievedAt} · 场所报价源时间戳未提供`,
          '你的费用：0 积分（由试用额度承担）',
          `请在此时间前确认（UTC）：${reviewBy}`,
          '每个 Telegram 账户仅一次；确认后会重新读取报价和评估数据。',
        ].join('\n')
      : [
          'Kalshi sponsored trial quote',
          safeField(reference.title, 220),
          `Ticker: ${reference.ticker} · outcome: ${side.toUpperCase()} · reference price: ${quote}`,
          `YES bid/ask: ${yesBid} / ${yesAsk} · NO bid/ask: ${noBid} / ${noAsk}`,
          `Market close (UTC): ${close}`,
          `Quote read by Insight (UTC): ${retrievedAt} · venue source timestamp not provided`,
          'Your cost: 0 credits (covered by the trial budget)',
          `Confirm by (UTC): ${reviewBy}`,
          'One per Telegram account; the quote and assessment data are fetched again after confirmation.',
        ].join('\n');
  return { text, keyboard: kalshiConfirmationKeyboard(token, locale) };
}
async function sendTelegramEvidenceRecord(
  env: Env,
  chatId: number,
  caption: string,
  recordId: number,
  payload: unknown,
  maxBytes = 64 * 1024,
  replyMarkup?: Record<string, unknown>
): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  let content: string;
  try {
    content = JSON.stringify(payload);
  } catch {
    return false;
  }
  if (new TextEncoder().encode(content).byteLength > maxBytes) return false;
  try {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('caption', caption.slice(0, 1_024));
    if (replyMarkup) form.set('reply_markup', JSON.stringify(replyMarkup));
    form.set(
      'document',
      new Blob([content], { type: 'application/json' }),
      `insight-assessment-evidence-${recordId}.json`
    );
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
      {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!response.ok) return false;
    const resultText = await readBoundedStream(response.body, 8 * 1024);
    if (resultText === null) return false;
    const result: unknown = JSON.parse(resultText);
    return isRecord(result) && result.ok === true;
  } catch {
    return false;
  }
}

async function fetchJson(
  env: Env,
  url: string,
  init: RequestInit,
  maxBytes = MAX_RESPONSE_BYTES,
  timeoutMs = DEFAULT_INSIGHT_REQUEST_TIMEOUT_MS
): Promise<unknown> {
  const service = url.includes('/.well-known/oracle-keys.json') ? 'KEY_REGISTRY' : 'INSIGHT';
  let response: Response;
  const startedAt = Date.now();
  try {
    response = await createInsightFetcher(env.INSIGHT_WEB)(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'insight_upstream_fetch_failed',
        service,
        path: new URL(url).pathname,
        transport: env.INSIGHT_WEB ? 'service_binding' : 'public_fetch',
        elapsedMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : 'UNKNOWN',
      })
    );
    throw upstreamTransportError(service);
  }
  if (!response.ok) throw upstreamHttpError(response, service);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    throw new Error(`${service}_RESPONSE_TOO_LARGE`);
  const text = await readBoundedStream(response.body, maxBytes);
  if (text === null) throw new Error(`${service}_RESPONSE_TOO_LARGE`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${service}_INVALID_JSON`);
  }
}

async function signedInsightJson(
  env: Env,
  url: string,
  init: RequestInit,
  maxBytes = MAX_RESPONSE_BYTES,
  timeoutMs = DEFAULT_INSIGHT_REQUEST_TIMEOUT_MS
): Promise<unknown> {
  const pem = env.TELEGRAM_INTEGRATION_PRIVATE_KEY;
  if (!pem) throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  const keyBytes = decodeBase64(
    pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')
  );
  const keyBuffer = new ArrayBuffer(keyBytes.byteLength);
  new Uint8Array(keyBuffer).set(keyBytes);
  const key = await crypto.subtle.importKey('pkcs8', keyBuffer, { name: 'Ed25519' }, false, [
    'sign',
  ]);
  const method = (init.method ?? 'GET').toUpperCase();
  const body =
    typeof init.body === 'string' ? new TextEncoder().encode(init.body) : new Uint8Array();
  const bodyDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  const bodyHash = Array.from(bodyDigest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const path = new URL(url).pathname;
  const message = new TextEncoder().encode(`${timestamp}\n${method}\n${path}\n${bodyHash}`);
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key, message));
  const headers = new Headers(init.headers);
  headers.delete('authorization');
  headers.set('x-telegram-key-id', 'telegram-ed25519-v1');
  headers.set('x-telegram-timestamp', timestamp);
  headers.set('x-telegram-signature', encodeBase64(signature));
  return fetchJson(env, url, { ...init, headers }, maxBytes, timeoutMs);
}

function decodeBase64(value: string): Uint8Array {
  const decoded = atob(value);
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function polymarketAssessmentFailure(error: unknown, locale: 'en' | 'zh' = 'en'): string {
  const message = error instanceof Error ? error.message : '';
  const failure =
    locale === 'zh'
      ? '当前无法生成或验证可信评估。没有发起交易，评估失败不会扣除用户积分；请稍后重试。'
      : message === 'INSIGHT_INVALID_JSON'
        ? 'Insight returned an unreadable assessment response. No assessment was accepted.'
        : message === 'KEY_REGISTRY_INVALID_JSON' || message === 'KEY_REGISTRY_INVALID'
          ? 'The trusted key registry returned invalid data. No assessment was accepted.'
          : message === 'INSIGHT_RESPONSE_TOO_LARGE' ||
              message === 'KEY_REGISTRY_RESPONSE_TOO_LARGE'
            ? 'An upstream verification response exceeded the bot safety limit. No assessment was accepted.'
            : message.startsWith('ATTESTATION_')
              ? 'Insight returned a decision that failed trusted signature verification. No assessment was accepted.'
              : message === 'ATTESTED_RESULT_MISMATCH'
                ? 'Insight returned a signed assessment for a different market or side. No assessment was accepted.'
                : upstreamAssessmentFailure(
                    error,
                    'Could not return a trusted assessment right now. Please try again later.'
                  );
  return failure;
}

type TelegramAccountStatus = {
  linked: boolean;
  ready?: boolean;
  balance?: number;
  frozen?: number;
  assessmentCostCredits?: number;
  scenarioAssessmentCostCredits?: number;
  sourceEvidenceCostCredits?: number;
};

function accountOverviewText(locale: 'en' | 'zh', account: TelegramAccountStatus): string {
  const sharedCredits =
    locale === 'zh'
      ? 'Bot 与 Insight API 共用此 Insight 账户的积分；API Key 月度预算是额外限制。'
      : 'The bot and Insight API share this account’s Insight credits; API key monthly budgets are an additional limit.';
  if (!account.linked) {
    return locale === 'zh'
      ? `此 Telegram 账户尚未绑定 Insight。发送 /link 开始绑定。\n${sharedCredits}`
      : `This Telegram account is not linked to Insight. Send /link to connect it.\n${sharedCredits}`;
  }

  const balance = account.balance ?? 0;
  const frozen = account.frozen ?? 0;
  const available = Math.max(0, balance - frozen);
  const marketCost = account.assessmentCostCredits;
  const scenarioCost = account.scenarioAssessmentCostCredits;
  const prices =
    typeof marketCost === 'number'
      ? locale === 'zh'
        ? `市场评估每次 ${marketCost} 积分${typeof scenarioCost === 'number' ? `；借贷、永续和 DEX 场景评估每次 ${scenarioCost} 积分` : ''}。`
        : `Market assessments cost ${marketCost} credits${typeof scenarioCost === 'number' ? `; lending, perpetuals, and DEX assessments cost ${scenarioCost} credits` : ''}.`
      : locale === 'zh'
        ? '当前无法读取评估费用。'
        : 'Current assessment prices are unavailable.';

  return locale === 'zh'
    ? `Insight 账户已绑定。积分：总额 ${balance}，冻结 ${frozen}，可用 ${available}。${prices}\n仅在生成并验证有效评估后扣费。${sharedCredits}`
    : `Insight account linked. Credits: ${balance} total, ${frozen} on hold, ${available} available. ${prices}\nCredits are charged only for a verified assessment. ${sharedCredits}`;
}

function accountServiceStatusText(locale: 'en' | 'zh', account: TelegramAccountStatus): string {
  const timestamp = new Date().toISOString();
  const service =
    locale === 'zh'
      ? 'Insight 账户与积分服务：可连接'
      : 'Insight account and credit service: reachable';
  const scope =
    locale === 'zh'
      ? '具体评估数据源和市场状态会在你发起评估时单独检查；此状态不会预先测试每个数据源。'
      : 'Assessment data sources and market status are checked when you request an assessment; this status does not pre-test every source.';
  return `${locale === 'zh' ? '服务状态' : 'Service status'} · ${timestamp} UTC\n${service}\n${accountOverviewText(locale, account)}\n${scope}`;
}

function supportKeyboard(locale: 'en' | 'zh'): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        {
          text: locale === 'zh' ? '打开 Insight 联系页' : 'Open Insight contact page',
          url: INSIGHT_TELEGRAM_SUPPORT_URL,
        },
      ],
      [
        {
          text: locale === 'zh' ? '查看账户状态' : 'Check account status',
          callback_data: 'account:service-status',
        },
      ],
    ],
  };
}

function insightBase(env: Env): URL {
  if (!env.INSIGHT_BASE_URL || !env.TELEGRAM_INTEGRATION_PRIVATE_KEY)
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  const base = new URL(env.INSIGHT_BASE_URL);
  if (base.protocol !== 'https:' || base.origin !== 'https://www.oracleinsight.xyz')
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  return base;
}

async function telegramAccountStatus(
  env: Env,
  telegramUserId: number
): Promise<TelegramAccountStatus> {
  const endpoint = new URL('/api/telegram/account', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId) }),
    },
    16 * 1024
  );
  if (!isRecord(response) || response.success !== true || typeof response.linked !== 'boolean') {
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  for (const field of [
    'assessmentCostCredits',
    ...(response.linked ? ['balance', 'frozen'] : []),
  ]) {
    const value = response[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  if (
    response.scenarioAssessmentCostCredits !== undefined &&
    (!Number.isSafeInteger(response.scenarioAssessmentCostCredits) ||
      (response.scenarioAssessmentCostCredits as number) <= 0)
  )
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  if (
    response.sourceEvidenceCostCredits !== undefined &&
    (!Number.isSafeInteger(response.sourceEvidenceCostCredits) ||
      (response.sourceEvidenceCostCredits as number) <= 0)
  )
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  if (response.linked && (response.frozen as number) > (response.balance as number))
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  return {
    linked: response.linked,
    ...(typeof response.ready === 'boolean' ? { ready: response.ready } : {}),
    ...(typeof response.balance === 'number' ? { balance: response.balance } : {}),
    ...(typeof response.frozen === 'number' ? { frozen: response.frozen } : {}),
    assessmentCostCredits: response.assessmentCostCredits as number,
    ...(typeof response.sourceEvidenceCostCredits === 'number'
      ? { sourceEvidenceCostCredits: response.sourceEvidenceCostCredits }
      : {}),
    ...(typeof response.scenarioAssessmentCostCredits === 'number'
      ? { scenarioAssessmentCostCredits: response.scenarioAssessmentCostCredits }
      : {}),
  };
}

function randomStateToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

function multiOutcomeSelectionKeyboard(
  selections: Array<{ token: string; title: string; candidateCount: number | null }>,
  pageToken: string | null,
  locale: 'en' | 'zh'
): Record<string, unknown> {
  const rows = selections.map((selection) => [
    {
      text: `${safeField(selection.title, 42)}${selection.candidateCount ? ` · ${selection.candidateCount}` : ''}`,
      callback_data: `multi-select:${selection.token}`,
    },
  ]);
  if (pageToken)
    rows.push([
      {
        text: locale === 'zh' ? '下一页' : 'Next page',
        callback_data: `multi-page:${pageToken}`,
      },
    ]);
  rows.push([
    {
      text: locale === 'zh' ? '取消' : 'Cancel',
      callback_data: 'menu:cancel',
    },
  ]);
  return { inline_keyboard: rows };
}

function predictionMarketDiscoveryKeyboard(
  selections: Array<{
    token: string;
    eventToken: string | null;
    venue: 'polymarket' | 'kalshi' | 'hyperliquid_hip4';
    title: string;
    relationship: 'single_market' | 'mutually_exclusive' | 'related_markets' | 'unknown';
    candidateCount: number | null;
  }>,
  pageToken: string | null,
  locale: 'en' | 'zh'
): Record<string, unknown> {
  const rows = selections.map((selection) => {
    const relationshipLabel =
      selection.relationship === 'single_market'
        ? locale === 'zh'
          ? '单个合约'
          : 'Single contract'
        : selection.relationship === 'mutually_exclusive'
          ? locale === 'zh'
            ? '互斥结果组'
            : 'Exclusive group'
          : selection.relationship === 'related_markets'
            ? locale === 'zh'
              ? '关联市场，逐个评估'
              : 'Related markets'
            : locale === 'zh'
              ? '关系待核验'
              : 'Relationship unknown';
    const count = selection.candidateCount === null ? '' : ` · ${selection.candidateCount}`;
    const title = safeField(selection.title, 26);
    if (selection.relationship === 'mutually_exclusive')
      return [
        {
          text: `${title} · ${relationshipLabel}${count}`,
          callback_data: `multi-select:${selection.token}`,
        },
        ...(selection.eventToken
          ? [
              {
                text: `${title} · ${locale === 'zh' ? '选择合约' : 'Choose contract'}`,
                callback_data: `market-event-select:${selection.eventToken}`,
              },
            ]
          : []),
      ];
    return [
      {
        text: `${title} · ${relationshipLabel}${count}`,
        callback_data: `market-event-select:${selection.token}`,
      },
    ];
  });
  if (pageToken)
    rows.push([
      {
        text: locale === 'zh' ? '下一页' : 'Next page',
        callback_data: `market-search-page:${pageToken}`,
      },
    ]);
  rows.push([{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }]);
  return { inline_keyboard: rows };
}

function hip4OutcomeSelectionKeyboard(
  choices: Array<{ token: string; title: string; outcomeId: number }>,
  pageToken: string | null,
  locale: 'en' | 'zh'
): Record<string, unknown> {
  const rows = choices.map((choice) => [
    {
      text: `${safeField(choice.title, 44)} · #${choice.outcomeId}`,
      callback_data: `market-event-select:${choice.token}`,
    },
  ]);
  if (pageToken)
    rows.push([
      {
        text: locale === 'zh' ? '下一页 outcome' : 'Next outcomes',
        callback_data: `hip4-page:${pageToken}`,
      },
    ]);
  rows.push([{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }]);
  return { inline_keyboard: rows };
}

function hip4SideSelectionKeyboard(
  outcomeId: number,
  network: 'mainnet' | 'testnet',
  sideNames: [string, string],
  locale: 'en' | 'zh'
): Record<string, unknown> {
  return {
    inline_keyboard: [
      ...sideNames.map((name, sideIndex) => [
        {
          text: safeField(name, 50),
          callback_data: `hip4-side:${network}:${outcomeId}:${sideIndex}`,
        },
      ]),
      [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
    ],
  };
}

async function createHip4QuestionOutcomePage(
  env: Env,
  state: TelegramBotStateStub,
  telegramUserId: number,
  input: { questionId: number; network: 'mainnet' | 'testnet'; offset: number },
  locale: 'en' | 'zh'
): Promise<{ text: string; keyboard?: Record<string, unknown> }> {
  const result = await fetchHip4OutcomeChoices(env, telegramUserId, {
    network: input.network,
    kind: 'question',
    id: input.questionId,
    offset: input.offset,
  });
  const now = Math.floor(Date.now() / 1_000);
  const selections = result.choices.map((choice) => ({
    token: randomStateToken(),
    venue: 'hyperliquid_hip4' as const,
    network: input.network,
    eventId: String(choice.outcomeId),
    title: choice.name,
    relationship: 'single_market' as const,
    candidateCount: 1,
    expiresAt: now + 300,
  }));
  await state.createPredictionMarketEventSelections(telegramUserId, selections, now);
  const hasMore = input.offset + result.choices.length < result.total;
  let pageToken: string | null = null;
  if (hasMore) {
    pageToken = randomStateToken();
    await state.createMultiOutcomeSearchPage(
      telegramUserId,
      {
        token: pageToken,
        venue: 'hyperliquid_hip4',
        network: input.network,
        query: `hip4-question:${input.questionId}`,
        cursor: String(input.offset + result.choices.length),
        expiresAt: now + 300,
      },
      now
    );
  }
  if (!selections.length) {
    const unavailable = result.unavailableCount
      ? locale === 'zh'
        ? `\n${result.unavailableCount} 个 outcome 缺少有效元数据，无法单独评估。`
        : `\n${result.unavailableCount} outcome(s) lack valid metadata and cannot be assessed individually.`
      : '';
    return {
      text:
        locale === 'zh'
          ? `${safeField(result.title, 220)}\n目前没有可单独评估的有效二元 outcome 元数据。${unavailable}`
          : `${safeField(result.title, 220)}\nNo individually assessable two-sided outcomes are currently available.${unavailable}`,
    };
  }
  return {
    text:
      locale === 'zh'
        ? `${safeField(result.title, 220)}\n选择一个 outcome 合约后再选择其实际 side。逐个合约评估，不代表整组预测；整组结构评估可返回上一步选择“评估互斥组”。${result.unavailableCount ? `\n${result.unavailableCount} 个 outcome 缺少有效元数据，无法单独评估。` : ''}`
        : `${safeField(result.title, 220)}\nChoose an outcome contract, then one of its actual venue sides. This assesses one contract at a time; select “assess exclusive group” for the separate group-structure assessment.${result.unavailableCount ? `\n${result.unavailableCount} outcome(s) lack valid metadata and cannot be assessed individually.` : ''}`,
    keyboard: hip4OutcomeSelectionKeyboard(
      selections.map((selection) => ({
        token: selection.token,
        title: selection.title,
        outcomeId: Number(selection.eventId),
      })),
      pageToken,
      locale
    ),
  };
}

async function discoverMultiOutcomeGroups(
  env: Env,
  telegramUserId: number,
  request: NonNullable<ReturnType<typeof parseMultiOutcomeSearchArgs>>,
  cursor?: string
): Promise<MultiOutcomeDiscoveryPage> {
  const endpoint = new URL('/api/telegram/market-discovery', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      venue: request.venue,
      network: request.network,
      query: request.query,
      limit: 8,
      ...(cursor ? { cursor } : {}),
    }),
  });
  const page = parseMultiOutcomeDiscoveryResponse(response, request);
  if (!page) throw new Error('MARKET_DISCOVERY_RESPONSE_INVALID');
  return page;
}

async function discoverPredictionMarketEvents(
  env: Env,
  telegramUserId: number,
  request: NonNullable<ReturnType<typeof parseMultiOutcomeSearchArgs>>,
  cursor?: string
): Promise<PredictionMarketDiscoveryPage> {
  const endpoint = new URL('/api/telegram/market-discovery', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      venue: request.venue,
      network: request.network,
      query: request.query,
      limit: 8,
      includeRelated: true,
      ...(cursor ? { cursor } : {}),
    }),
  });
  const page = parsePredictionMarketDiscoveryResponse(response, request);
  if (!page) throw new Error('MARKET_DISCOVERY_RESPONSE_INVALID');
  return page;
}

type Hip4OutcomeChoice = {
  outcomeId: number;
  name: string;
  description: string;
  sideNames: [string, string];
  fallback: boolean;
};

async function fetchHip4OutcomeChoices(
  env: Env,
  telegramUserId: number,
  input: {
    network: 'mainnet' | 'testnet';
    kind: 'outcome' | 'question';
    id: number;
    offset?: number;
  }
): Promise<{
  title: string;
  choices: Hip4OutcomeChoice[];
  total: number;
  unavailableCount: number;
}> {
  const endpoint = new URL('/api/telegram/hip4-market', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      network: input.network,
      mode: input.kind,
      id: input.id,
      offset: input.offset ?? 0,
      limit: input.kind === 'question' ? 8 : 1,
    }),
  });
  if (!isRecord(response) || response.success !== true || !isRecord(response.data))
    throw new Error('HIP4_MARKET_RESPONSE_INVALID');
  const data = response.data;
  if (
    typeof data.title !== 'string' ||
    data.title.length < 1 ||
    data.title.length > 2_000 ||
    !Number.isSafeInteger(data.total) ||
    (data.total as number) < 0 ||
    (data.total as number) > 101 ||
    !Number.isSafeInteger(data.unavailableCount) ||
    (data.unavailableCount as number) < 0 ||
    (data.unavailableCount as number) > 101 ||
    !Array.isArray(data.choices) ||
    data.choices.length > 8
  )
    throw new Error('HIP4_MARKET_RESPONSE_INVALID');
  const choices = data.choices.map((raw): Hip4OutcomeChoice | null => {
    if (
      !isRecord(raw) ||
      !Number.isSafeInteger(raw.outcomeId) ||
      (raw.outcomeId as number) < 1 ||
      (raw.outcomeId as number) > 1_000_000_000 ||
      typeof raw.name !== 'string' ||
      !raw.name.trim() ||
      raw.name.length > 200 ||
      typeof raw.description !== 'string' ||
      raw.description.length > 2_000 ||
      !Array.isArray(raw.sideNames) ||
      raw.sideNames.length !== 2 ||
      raw.sideNames.some((side) => typeof side !== 'string' || !side.trim() || side.length > 100) ||
      typeof raw.fallback !== 'boolean'
    )
      return null;
    return {
      outcomeId: raw.outcomeId as number,
      name: raw.name,
      description: raw.description,
      sideNames: [raw.sideNames[0] as string, raw.sideNames[1] as string],
      fallback: raw.fallback,
    };
  });
  if (choices.some((choice) => choice === null)) throw new Error('HIP4_MARKET_RESPONSE_INVALID');
  return {
    title: data.title,
    choices: choices as Hip4OutcomeChoice[],
    total: data.total as number,
    unavailableCount: data.unavailableCount as number,
  };
}

async function fetchHip4OutcomeReference(
  env: Env,
  telegramUserId: number,
  input: { outcomeId: number; network: 'mainnet' | 'testnet'; action: 'buy_side_0' | 'buy_side_1' }
): Promise<Record<string, unknown>> {
  const endpoint = new URL('/api/telegram/hip4-market', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      network: input.network,
      mode: 'reference',
      outcomeId: input.outcomeId,
      action: input.action,
    }),
  });
  if (!isRecord(response) || response.success !== true || !isRecord(response.data))
    throw new Error('HIP4_MARKET_REFERENCE_UNAVAILABLE');
  return response.data;
}

async function assessLinkedMultiOutcome(
  env: Env,
  telegramUserId: number,
  updateId: number,
  input: MultiOutcomeAssessmentInput
): Promise<{ assessment: Record<string, unknown>; decision: unknown; chargedCredits: number }> {
  const base = insightBase(env);
  const registryUrl = new URL(env.INSIGHT_KEY_REGISTRY_URL ?? '', base);
  if (
    registryUrl.protocol !== 'https:' ||
    registryUrl.origin !== base.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  )
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  const [response, registry] = await Promise.all([
    signedInsightJson(env, new URL('/api/telegram/assessment', base).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId), updateId, input }),
    }),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  if (
    !isRecord(response) ||
    response.success !== true ||
    !isRecord(response.billing) ||
    response.billing.chargeConfirmed !== true ||
    typeof response.billing.chargedCredits !== 'number' ||
    !Number.isSafeInteger(response.billing.chargedCredits) ||
    response.billing.chargedCredits <= 0 ||
    !isRecord(registry) ||
    !('data' in response)
  ) {
    const code =
      isRecord(response) && typeof response.code === 'string'
        ? response.code
        : 'TELEGRAM_ASSESSMENT_BILLING_INVALID';
    throw new Error(code);
  }
  const verified = await verifyInsightMultiOutcomeAssessment(response.data, input, registry);
  if (!verified.valid || !verified.assessment) throw new Error(`MULTI_OUTCOME_${verified.reason}`);
  return {
    assessment: verified.assessment,
    decision: response.data,
    chargedCredits: response.billing.chargedCredits,
  };
}

function evidenceTimestamp(value: unknown): string | null {
  const milliseconds =
    typeof value === 'number'
      ? value < 1_000_000_000_000
        ? value * 1_000
        : value
      : typeof value === 'string'
        ? Date.parse(value)
        : Number.NaN;
  return Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 8_640_000_000_000_000
    ? new Date(milliseconds).toISOString()
    : null;
}

function assessmentConclusion(verdict: unknown, locale: 'en' | 'zh'): string {
  if (verdict === 'ALLOW')
    return locale === 'zh'
      ? '本次检查未发现已配置规则的阻断项；这不代表资产安全、适合交易或能够盈利。'
      : 'This check found no configured rule blocks. It does not establish asset safety, suitability, or profit.';
  if (verdict === 'CAUTION')
    return locale === 'zh'
      ? '本次检查发现需要人工复核的事项；请查看下方原因和范围。'
      : 'This check found items that need human review. Read the reasons and scope below.';
  if (verdict === 'BLOCK')
    return locale === 'zh'
      ? '本次输入未满足已配置的检查门槛；请停止或修改输入后重新检查。'
      : 'This input did not meet the configured checks. Stop or revise it before checking again.';
  return locale === 'zh'
    ? '信息不足，无法形成可用结论；本次检查未获准继续。'
    : 'There is not enough information for a usable conclusion. This check does not authorize proceeding.';
}

function assessmentReasons(reasons: unknown, checks: unknown): string[] {
  const supplied = Array.isArray(reasons)
    ? reasons.filter((item): item is string => typeof item === 'string').slice(0, 3)
    : [];
  if (supplied.length) return supplied.map((item) => safeField(item, 180));
  if (!Array.isArray(checks)) return [];
  return checks
    .filter(isRecord)
    .filter((item) => item.status === 'caution' || item.status === 'block')
    .map((item) => {
      for (const key of ['reason', 'message', 'detail', 'name']) {
        if (typeof item[key] === 'string') return safeField(item[key], 180);
      }
      return null;
    })
    .filter((item): item is string => item !== null)
    .slice(0, 3);
}

function scenarioEvidenceSummary(value: unknown, locale: 'en' | 'zh'): string | null {
  if (!isRecord(value) || !Array.isArray(value.observations)) return null;
  const rows = value.observations
    .filter(isRecord)
    .slice(0, 6)
    .map((source) => {
      const provider =
        typeof source.provider === 'string' ? safeField(source.provider, 48) : 'unknown';
      const status =
        source.status === 'unavailable'
          ? locale === 'zh'
            ? '不可用'
            : 'unavailable'
          : locale === 'zh'
            ? '已读取'
            : 'observed';
      const observedAt = evidenceTimestamp(source.observedAt);
      const retrievedAt = evidenceTimestamp(source.retrievedAt);
      const age =
        typeof source.freshnessSeconds === 'number' && Number.isFinite(source.freshnessSeconds)
          ? `${Math.ceil(source.freshnessSeconds)}s`
          : null;
      return `${provider} (${status}; ${locale === 'zh' ? '源数据时间' : 'source time'}: ${observedAt ?? (locale === 'zh' ? '未提供' : 'not reported')}; ${locale === 'zh' ? '读取时间' : 'retrieved'}: ${retrievedAt ?? (locale === 'zh' ? '未提供' : 'not reported')}${age ? `; ${locale === 'zh' ? '时效' : 'age'}: ${age}` : ''})`;
    });
  if (!rows.length) return null;
  const evaluatedAt = evidenceTimestamp(value.evaluatedAt);
  return `${locale === 'zh' ? '证据来源与时间（UTC）' : 'Evidence sources and times (UTC)'}${evaluatedAt ? ` · ${locale === 'zh' ? '评估采集' : 'assessment collected'}: ${evaluatedAt}` : ''}: ${rows.join('; ')}`;
}

// eslint-disable-next-line complexity -- Keep reservation, charge, refund, and evidence binding order explicit during the Insight migration.
async function assessLinkedScenario(
  env: Env,
  telegramUserId: number,
  updateId: number,
  request: Record<string, unknown>,
  locale: 'en' | 'zh'
): Promise<{ text: string; evidence: Record<string, unknown> }> {
  const { callerPolicy, accountReadRequested, ...serviceRequest } = request;
  const apiRequest = isRecord(callerPolicy) ? { ...serviceRequest, callerPolicy } : serviceRequest;
  const base = insightBase(env);
  const registryUrl = new URL(env.INSIGHT_KEY_REGISTRY_URL ?? '', base);
  if (
    registryUrl.origin !== base.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  )
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  const [response, registry] = await Promise.all([
    signedInsightJson(
      env,
      new URL('/api/telegram/scenario-assessment', base).toString(),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          telegramUserId: String(telegramUserId),
          updateId,
          request: apiRequest,
        }),
      },
      MAX_RESPONSE_BYTES,
      INSIGHT_SCENARIO_ASSESSMENT_TIMEOUT_MS
    ),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  if (
    !isRecord(response) ||
    response.success !== true ||
    !isRecord(response.billing) ||
    response.billing.chargeConfirmed !== true ||
    typeof response.billing.chargedCredits !== 'number' ||
    !Number.isSafeInteger(response.billing.chargedCredits) ||
    response.billing.chargedCredits <= 0 ||
    !isRecord(response.data) ||
    !isRecord(response.data.assessment) ||
    !isRecord(response.data.attestation) ||
    !isRecord(registry)
  )
    throw new Error('SCENARIO_RESPONSE_INVALID');
  const verified = await verifyInsightTelegramScenarioAssessment({
    request: apiRequest,
    decision: response.data,
    keyRegistry: registry,
  });
  const decision = verified.decision;
  const scenario =
    decision.scenario === 'base_lending' ||
    decision.scenario === 'hyperliquid_perps' ||
    decision.scenario === 'dex_swap'
      ? decision.scenario
      : null;
  const assessment = isRecord(decision.assessment) ? decision.assessment : null;
  if (!scenario || !assessment) throw new Error('SCENARIO_RESPONSE_INVALID');
  const attestation = decision.attestation as Record<string, unknown>;
  const data = attestation.data as Record<string, unknown>;
  const committed = verified.assessmentHash;
  const riskVerdict =
    callerPolicy && ['ALLOW', 'CAUTION', 'BLOCK'].includes(String(assessment.insightVerdict))
      ? assessment.insightVerdict
      : assessment.verdict;
  if (scenario === 'dex_swap') {
    const requestInput = isRecord(apiRequest.input) ? apiRequest.input : {};
    const guardSummary = isRecord(assessment.guardSummary) ? assessment.guardSummary : null;
    const guardDecision = assessment.baseAgentSwapGuardDecision;
    if (requestInput.executionMode === 'guarded' && !guardSummary)
      throw new Error('SCENARIO_RESPONSE_INVALID');
    if (guardSummary?.attestationAvailable === true) {
      if (!isRecord(guardDecision)) throw new Error('SCENARIO_RESPONSE_INVALID');
      const verifiedGuard = await verifyInsightBaseAgentSwapGuardDecision(guardDecision, registry);
      if (!verifiedGuard.valid) throw new Error('SCENARIO_RESPONSE_INVALID');
      if (requestInput.executionMode === 'guarded')
        assertTelegramDexGuardBinding(guardDecision, apiRequest);
    } else if (guardDecision !== undefined) {
      throw new Error('SCENARIO_RESPONSE_INVALID');
    }
  }
  const callerPolicyResult = callerPolicy
    ? verifyTelegramCallerPolicy(callerPolicy, scenario, assessment)
    : null;
  const combinedVerdict = assessment.verdict;
  if (callerPolicyResult && callerPolicyResult.result.combinedVerdict !== combinedVerdict)
    throw new Error('SCENARIO_CALLER_POLICY_INVALID');
  const scenarioLabel =
    scenario === 'base_lending'
      ? locale === 'zh'
        ? '多链借贷'
        : 'Multichain lending'
      : scenario === 'hyperliquid_perps'
        ? locale === 'zh'
          ? '永续合约风险评估'
          : 'Perpetual market risk check'
        : locale === 'zh'
          ? 'DEX 报价评估'
          : 'DEX quote assessment';
  const detail = (value: unknown, limit: number) =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === 'string')
          .slice(0, limit)
          .map((item) => safeField(item, 220))
      : [];
  const notes = detail(
    assessment.reasons,
    scenario === 'hyperliquid_perps' &&
      isRecord(request.input) &&
      request.input.protocolId === 'hyperliquid-hip3-perps-mainnet'
      ? 5
      : 3
  );
  const limitations = detail(assessment.limitations, 3);
  const requestInput = isRecord(request.input) ? request.input : null;
  const scope = isRecord(assessment.scope) ? assessment.scope : null;
  const market = isRecord(assessment.market) ? assessment.market : null;
  const projected = isRecord(assessment.projected) ? assessment.projected : null;
  const evidenceContract = isRecord(assessment.evidenceContract)
    ? assessment.evidenceContract
    : null;
  const quote = isRecord(assessment.quote) ? assessment.quote : null;
  const accountRead = isRecord(assessment.accountRead) ? assessment.accountRead : null;
  const expectedAddressHash =
    isRecord(request.input) && typeof request.input.accountAddress === 'string'
      ? keccak256(toBytes(request.input.accountAddress.toLowerCase())).toLowerCase()
      : null;
  const expectedHip3Dex =
    isRecord(request.input) &&
    request.input.protocolId === 'hyperliquid-hip3-perps-mainnet' &&
    typeof request.input.dex === 'string'
      ? request.input.dex
      : null;
  if (
    (expectedAddressHash !== null && accountRead?.addressHash !== expectedAddressHash) ||
    (expectedAddressHash === null && accountRead !== null) ||
    (Number(data.schemaVersion) === 2 &&
      !accountReadMatchesEvidence(
        expectedAddressHash,
        accountRead,
        evidenceContract,
        expectedHip3Dex
      ))
  ) {
    throw new Error('SCENARIO_ACCOUNT_BINDING_INVALID');
  }
  const accountLines: string[] = [];
  if (accountRead?.status === 'observed') {
    for (const [key, label] of [
      ['collaterals', locale === 'zh' ? '已读抵押' : 'Read collateral'],
      ['borrows', locale === 'zh' ? '已读借款' : 'Read debt'],
      ['positions', locale === 'zh' ? '已读永续仓位' : 'Read perp positions'],
    ] as const) {
      const rows: Array<Record<string, unknown>> = Array.isArray(accountRead[key])
        ? accountRead[key].filter(isRecord).slice(0, 3)
        : [];
      if (!rows.length) continue;
      const values = rows.map((row) => {
        const symbol =
          typeof row.symbol === 'string'
            ? row.symbol
            : typeof row.asset === 'string'
              ? row.asset
              : 'asset';
        const amount =
          typeof row.amount === 'number' && Number.isFinite(row.amount)
            ? row.amount.toPrecision(5)
            : typeof row.size === 'number' && Number.isFinite(row.size)
              ? row.size.toPrecision(5)
              : null;
        const usd =
          typeof row.valueUsd === 'number' && Number.isFinite(row.valueUsd)
            ? ` · $${row.valueUsd.toFixed(2)}`
            : typeof row.positionValueUsd === 'number' && Number.isFinite(row.positionValueUsd)
              ? ` · $${row.positionValueUsd.toFixed(2)}`
              : '';
        return `${safeField(symbol, 32)}${amount ? ` ${amount}` : ''}${usd}`;
      });
      accountLines.push(`${label}: ${values.join(', ')}`);
    }
    if (!accountLines.length)
      accountLines.push(
        locale === 'zh'
          ? '公开账户读取成功；未发现开放仓位。'
          : 'Public account read succeeded; no open positions were returned.'
      );
  }
  const sourceSummary = scenarioEvidenceSummary(evidenceContract, locale);
  const inputSummary = scenarioInputSummary(
    scenario,
    serviceRequest,
    locale,
    accountReadRequested === true
  );
  const reasonLines = notes.length
    ? notes.map((note) => `• ${note}`)
    : [
        locale === 'zh'
          ? '服务未返回单独的判断理由。'
          : 'The service did not return separate reason details.',
      ];
  const exactInput = market && isRecord(market.exactInput) ? market.exactInput : null;
  const guardSummary = isRecord(assessment.guardSummary) ? assessment.guardSummary : null;
  const guardDecision = isRecord(assessment.baseAgentSwapGuardDecision)
    ? assessment.baseAgentSwapGuardDecision
    : null;
  const guardDecisionBody =
    guardDecision && isRecord(guardDecision.guard) ? guardDecision.guard : null;
  const exactCalls =
    guardDecisionBody && isRecord(guardDecisionBody.transactionsToSign)
      ? guardDecisionBody.transactionsToSign
      : null;
  const exactCallsPrepared =
    exactCalls !== null && isRecord(exactCalls.approval) && isRecord(exactCalls.swap);
  const routeLabel = market && typeof market.market === 'string' ? market.market : null;
  const isHip3Scenario =
    scenario === 'hyperliquid_perps' &&
    requestInput?.protocolId === 'hyperliquid-hip3-perps-mainnet';
  const hip3Market = isHip3Scenario && isRecord(assessment.market) ? assessment.market : null;
  const hip3Venue = isHip3Scenario && isRecord(assessment.venue) ? assessment.venue : null;
  const isSynthetixScenario =
    scenario === 'hyperliquid_perps' &&
    requestInput?.protocolId === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID;
  const synthetixMarket =
    isSynthetixScenario && isRecord(assessment.market) ? assessment.market : null;
  const synthetixVenue =
    isSynthetixScenario && isRecord(assessment.venue) ? assessment.venue : null;
  const formatMetric = (value: unknown, digits = 6) =>
    typeof value === 'number' && Number.isFinite(value) ? value.toPrecision(digits) : 'n/a';
  const assetPair =
    market && typeof market.sourceAsset === 'string' && typeof market.destinationAsset === 'string'
      ? `${market.sourceAsset} → ${market.destinationAsset}`
      : null;
  const summary = [
    assessmentConclusion(combinedVerdict, locale),
    ...(scenario === 'base_lending' ? [lendingBasisSummary(accountRead?.status, locale)] : []),
    ...(callerPolicyResult
      ? [
          `${locale === 'zh' ? 'Insight 原始判断' : 'Insight verdict'}: ${String(riskVerdict)} · ${locale === 'zh' ? '你的策略' : 'your policy'}: ${String(callerPolicyResult.result.policyVerdict)} · ${locale === 'zh' ? '合并判断' : 'combined'}: ${String(combinedVerdict)}`,
          ...callerPolicyResultSummary(
            callerPolicyResult.policy,
            callerPolicyResult.result,
            locale
          ),
        ]
      : []),
    `${locale === 'zh' ? '主要原因' : 'Main reasons'}:\n${reasonLines.join('\n')}`,
    `${locale === 'zh' ? '本次检查' : 'This check'}: ${scenarioLabel}`,
    `${locale === 'zh' ? '输入摘要' : 'Input summary'}: ${inputSummary}`,
    ...(sourceSummary
      ? [sourceSummary]
      : [
          locale === 'zh'
            ? '证据来源和采集时间：服务未提供。'
            : 'Evidence source and collection time were not provided.',
        ]),
    `${locale === 'zh' ? '评估完成时间（UTC）' : 'Assessment completed (UTC)'}: ${evidenceTimestamp(assessment.evaluatedAt) ?? 'n/a'}`,
    ...(typeof scope?.protocolId === 'string'
      ? [`${locale === 'zh' ? '协议' : 'Protocol'}: ${safeField(scope.protocolId, 100)}`]
      : []),
    ...(hip3Market
      ? [
          locale === 'zh'
            ? `HIP-3 市场参数: ${safeField(hip3Market.qualifiedCoin, 64)} · deployer ${safeField(hip3Market.deployerAddress ?? '未提供', 44)} · oracle updater ${safeField(hip3Market.oracleUpdaterAddress ?? '未提供', 44)} · 抵押 USDC token index ${safeField(hip3Market.collateralToken, 12)} · 保证金模式 ${safeField(hip3Market.marginMode ?? '未提供', 32)}${hip3Market.onlyIsolated === true ? '（仅逐仓）' : ''} · 评估杠杆上限 ${formatMetric(hip3Market.maxLeverage, 4)}× · 保证金表 ID ${safeField(hip3Market.marginTableId ?? '未提供', 12)}，完整阶梯${hip3Market.marginTierDetailsAvailable === true ? '已提供' : '未提供'} · 停牌状态未独立核验`
            : `HIP-3 market parameters: ${safeField(hip3Market.qualifiedCoin, 64)} · deployer ${safeField(hip3Market.deployerAddress ?? 'not reported', 44)} · oracle updater ${safeField(hip3Market.oracleUpdaterAddress ?? 'not reported', 44)} · USDC collateral token index ${safeField(hip3Market.collateralToken, 12)} · margin mode ${safeField(hip3Market.marginMode ?? 'not reported', 32)}${hip3Market.onlyIsolated === true ? ' (isolated only)' : ''} · assessed leverage cap ${formatMetric(hip3Market.maxLeverage, 4)}× · margin table ID ${safeField(hip3Market.marginTableId ?? 'not reported', 12)}, full tiers ${hip3Market.marginTierDetailsAvailable === true ? 'available' : 'unavailable'} · halt status not independently verified`,
        ]
      : []),
    ...(hip3Venue
      ? [
          locale === 'zh'
            ? `HIP-3 实时市场证据: ${hip3Venue.status === 'observed' ? '已读取' : '不可用'} · ${evidenceTimestamp(hip3Venue.observedAt) ?? '时间未提供'} UTC · mark/oracle ${formatMetric(hip3Venue.markPrice)} / ${formatMetric(hip3Venue.oraclePrice)} · 偏差 ${formatMetric(hip3Venue.markOracleDeviationBps, 4)} bps · spread ${formatMetric(hip3Venue.spreadBps, 4)} bps · 本方向 20 档可见深度 $${formatMetric(hip3Venue.visibleSideDepthUsd, 5)}`
            : `HIP-3 live market evidence: ${hip3Venue.status === 'observed' ? 'observed' : 'unavailable'} · ${evidenceTimestamp(hip3Venue.observedAt) ?? 'time not reported'} UTC · mark/oracle ${formatMetric(hip3Venue.markPrice)} / ${formatMetric(hip3Venue.oraclePrice)} · deviation ${formatMetric(hip3Venue.markOracleDeviationBps, 4)} bps · spread ${formatMetric(hip3Venue.spreadBps, 4)} bps · visible 20-level depth on this side $${formatMetric(hip3Venue.visibleSideDepthUsd, 5)}`,
          locale === 'zh'
            ? `市场背景（仅披露，不改变本次判断）: funding ${formatMetric(hip3Venue.fundingRate, 6)} · open interest ${formatMetric(hip3Venue.openInterest, 5)} · 24 小时名义成交额 $${formatMetric(hip3Venue.dayNotionalVolume, 5)}`
            : `Market context (disclosed only; does not change this verdict): funding ${formatMetric(hip3Venue.fundingRate, 6)} · open interest ${formatMetric(hip3Venue.openInterest, 5)} · 24h notional volume $${formatMetric(hip3Venue.dayNotionalVolume, 5)}`,
        ]
      : []),
    ...(synthetixMarket && synthetixVenue
      ? [
          locale === 'zh'
            ? `Synthetix 市场参数: ${safeField(synthetixMarket.symbol, 32)} · 当前开放 ${synthetixMarket.isOpen === true ? '是' : synthetixMarket.isOpen === false ? '否' : '未知'} · 仅平仓 ${synthetixMarket.isCloseOnly === true ? '是' : synthetixMarket.isCloseOnly === false ? '否' : '未知'} · 本次名义金额适用的实时最高杠杆 ${formatMetric(synthetixMarket.maxLeverage, 4)}× · 参数来源 ${safeField(synthetixMarket.parameterSource, 48)}`
            : `Synthetix market parameters: ${safeField(synthetixMarket.symbol, 32)} · open ${synthetixMarket.isOpen === true ? 'yes' : synthetixMarket.isOpen === false ? 'no' : 'unknown'} · close-only ${synthetixMarket.isCloseOnly === true ? 'yes' : synthetixMarket.isCloseOnly === false ? 'no' : 'unknown'} · live max leverage for this notional ${formatMetric(synthetixMarket.maxLeverage, 4)}× · source ${safeField(synthetixMarket.parameterSource, 48)}`,
          locale === 'zh'
            ? `Synthetix 实时数据: ${synthetixVenue.status === 'observed' ? '已读取' : '不可用'} · ${evidenceTimestamp(synthetixVenue.observedAt) ?? '时间未提供'} UTC · mark/index ${formatMetric(synthetixVenue.markPrice)} / ${formatMetric(synthetixVenue.indexPrice)} · 偏差 ${formatMetric(synthetixVenue.markIndexDeviationBps, 4)} bps · spread ${formatMetric(synthetixVenue.spreadBps, 4)} bps · 报价年龄 ${formatMetric(synthetixVenue.sourceFreshnessSeconds, 4)} 秒`
            : `Synthetix live data: ${synthetixVenue.status === 'observed' ? 'observed' : 'unavailable'} · ${evidenceTimestamp(synthetixVenue.observedAt) ?? 'time not reported'} UTC · mark/index ${formatMetric(synthetixVenue.markPrice)} / ${formatMetric(synthetixVenue.indexPrice)} · deviation ${formatMetric(synthetixVenue.markIndexDeviationBps, 4)} bps · spread ${formatMetric(synthetixVenue.spreadBps, 4)} bps · price age ${formatMetric(synthetixVenue.sourceFreshnessSeconds, 4)}s`,
          locale === 'zh'
            ? `市场背景（仅披露）: 1 小时资金费率 ${formatMetric(synthetixVenue.estimatedFundingRate, 6)} · 下次结算 ${evidenceTimestamp(synthetixVenue.nextFundingTime) ?? '未提供'} UTC · 本方向前 20 档可见深度 $${formatMetric(synthetixVenue.visibleSideDepthUsd, 5)}（${formatMetric(synthetixVenue.visibleSideDepthLevels, 3)} 档）`
            : `Market context (disclosed only): 1h estimated funding ${formatMetric(synthetixVenue.estimatedFundingRate, 6)} · next settlement ${evidenceTimestamp(synthetixVenue.nextFundingTime) ?? 'not reported'} UTC · visible top-20 depth on this side $${formatMetric(synthetixVenue.visibleSideDepthUsd, 5)} (${safeField(synthetixVenue.visibleSideDepthLevels, 3)} levels)`,
        ]
      : []),
    ...(routeLabel
      ? [
          `${locale === 'zh' ? '兑换路线' : 'Route'}: ${safeField(routeLabel, 120)}${assetPair ? ` · ${assetPair}` : ''}`,
        ]
      : []),
    ...(scenario === 'dex_swap' && requestInput
      ? [
          `${locale === 'zh' ? '输入数量' : 'Input amount'}: ${safeField(requestInput.amountIn, 48)}`,
          ...(typeof quote?.estimatedAmountOut === 'string' &&
          /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(quote.estimatedAmountOut) &&
          Number.isFinite(Number(quote.estimatedAmountOut)) &&
          Number(quote.estimatedAmountOut) > 0
            ? [
                `${locale === 'zh' ? '预估输出' : 'Estimated output'}: ${safeField(quote.estimatedAmountOut, 48)}${typeof market?.market === 'string' && market.market.includes('/') ? ` ${market.market.split('/')[requestInput.direction === 'token1-to-token0' ? 0 : 1]}` : ''}`,
              ]
            : []),
          ...(typeof quote?.minimumAmountOut === 'string' &&
          typeof market?.market === 'string' &&
          market.market.includes('/')
            ? [
                `${locale === 'zh' ? '报价最小输出参考' : 'Quoted minimum output reference'}: ${safeField(quote.minimumAmountOut, 48)} ${market.market.split('/')[requestInput.direction === 'token1-to-token0' ? 0 : 1]}`,
              ]
            : []),
          ...(typeof quote?.priceImpactPct === 'number' && Number.isFinite(quote.priceImpactPct)
            ? [
                `${locale === 'zh' ? '路线价格影响' : 'Route price impact'}: ${quote.priceImpactPct.toFixed(4)}%`,
              ]
            : []),
          ...(typeof quote?.priceImpactPct !== 'number' &&
          typeof quote?.priceImpactBps === 'number' &&
          Number.isFinite(quote.priceImpactBps)
            ? [
                `${locale === 'zh' ? '价格影响' : 'Price impact'}: ${(quote.priceImpactBps / 100).toFixed(4)}%`,
              ]
            : []),
          ...(typeof quote?.quoteAgeSeconds === 'number' && Number.isFinite(quote.quoteAgeSeconds)
            ? [
                `${locale === 'zh' ? '报价年龄' : 'Quote age'}: ${quote.quoteAgeSeconds.toFixed(1)}s`,
              ]
            : []),
          `${locale === 'zh' ? '最大滑点约束' : 'Maximum slippage constraint'}: ${safeField(requestInput.maxSlippageBps, 16)} bps`,
          `${locale === 'zh' ? '参数截止时间（UTC）' : 'Parameter deadline (UTC)'}: ${evidenceTimestamp(new Date(Number(requestInput.deadlineUnixSeconds) * 1000).toISOString()) ?? 'n/a'}`,
          ...(exactCallsPrepared
            ? [
                locale === 'zh'
                  ? 'Guard 已生成签名绑定的未签名授权与兑换调用；请先在钱包中逐项核对链、收款地址、路由、金额、期限和 calldata。Bot 不会代签、广播或成交。'
                  : 'The Guard prepared unsigned approval and swap calls bound to a signed decision. Review chain, recipient, route, amounts, deadline, and calldata in the attached evidence before using a wallet. The bot will not sign, broadcast, or execute them.',
              ]
            : requestInput.executionMode === 'guarded'
              ? [
                  locale === 'zh'
                    ? `Guard 未提供可用的签名调用（${guardSummary?.attestationAvailable === false ? '可信 Guard 证明不可用，调用已隐藏' : '评估未通过'}）；不要签名。`
                    : `No signed Guard calls were returned (${guardSummary?.attestationAvailable === false ? 'trusted Guard attestation unavailable; calls withheld' : 'the assessment did not pass'}); do not sign.`,
                ]
              : [
                  locale === 'zh'
                    ? '这是报价评估，未绑定交易收款地址；最大滑点不会限制另行构造的交易。'
                    : 'This is a quote assessment with no recipient binding; maximum slippage does not constrain a separately built transaction.',
                ]),
        ]
      : []),
    ...(typeof projected?.effectiveLeverage === 'number' &&
    Number.isFinite(projected.effectiveLeverage)
      ? [
          `${locale === 'zh' ? '估算杠杆' : 'Estimated leverage'}: ${projected.effectiveLeverage.toFixed(2)}×`,
        ]
      : []),
    ...(scenario !== 'dex_swap' &&
    typeof exactInput?.priceImpactBps === 'number' &&
    Number.isFinite(exactInput.priceImpactBps)
      ? [
          `${locale === 'zh' ? '价格影响' : 'Price impact'}: ${(exactInput.priceImpactBps / 100).toFixed(2)}%`,
        ]
      : []),
    ...(typeof exactInput?.effectiveDestinationPerSource === 'number' &&
    Number.isFinite(exactInput.effectiveDestinationPerSource) &&
    assetPair
      ? [
          `${locale === 'zh' ? '报价比例' : 'Quote rate'}: 1 ${assetPair.split(' → ')[0]} ≈ ${exactInput.effectiveDestinationPerSource.toPrecision(6)} ${assetPair.split(' → ')[1]}`,
        ]
      : []),
    ...accountLines,
    ...(evidenceContract?.accountState === 'not_read'
      ? [
          locale === 'zh'
            ? '账户仓位：未读取；本次评估按你填写的数值处理。'
            : 'Account positions: not read; this assessment uses the values you entered.',
        ]
      : evidenceContract?.accountState === 'unavailable'
        ? [
            locale === 'zh'
              ? '账户仓位：本次读取不可用；评估仍按你填写的数值处理。'
              : 'Account positions: the one-time read was unavailable; the assessment still uses your inputs.',
          ]
        : evidenceContract?.accountState === 'public_read'
          ? [
              locale === 'zh'
                ? '账户仓位：通过公开接口本次读取，Bot 不会在评估后保存该地址。'
                : 'Account positions: read once from a public source; the bot does not retain the address after this assessment.',
            ]
          : []),
    ...(limitations.length
      ? [`${locale === 'zh' ? '范围限制' : 'Scope limits'}: ${limitations.join('; ')}`]
      : []),
    `${locale === 'zh' ? '签名报告核验窗口截止（UTC）' : 'Signed report verification window ends (UTC)'}: ${new Date(Number(data.validUntil) * 1000).toISOString()} · ${locale === 'zh' ? '这不表示数据持续新鲜' : 'this is not a data freshness guarantee'}`,
    `${locale === 'zh' ? '签名评估摘要' : 'Signed assessment'}: ${committed}`,
    `${locale === 'zh' ? 'Insight 签名与可信密钥验证' : 'Insight signature and trusted key verification'}: ${locale === 'zh' ? '通过' : 'passed'}`,
    `${locale === 'zh' ? '交易权限' : 'Transaction authority'}: none`,
    `${locale === 'zh' ? 'Insight 扣除积分' : 'Insight credits charged'}: ${String(isRecord(response.billing) ? response.billing.chargedCredits : 'confirmed')}`,
    locale === 'zh'
      ? '这是只读风险评估，不是交易指令或结果保证；机器人不代签、不广播。'
      : 'This is a read-only risk assessment, not a trade instruction or guarantee. The bot does not sign or broadcast.',
  ].join('\n');
  return {
    text: summary,
    evidence: {
      ...decision,
      ...(callerPolicyResult
        ? {
            telegramCallerPolicy: {
              schema: 'insight.telegram-caller-policy-result.v1',
              policy: callerPolicyResult.policy,
              result: callerPolicyResult.result,
              signatureScope:
                'The selected caller policy, its result, and the combined verdict are bound by Insight’s signed assessment. The bot independently recomputes the result before display.',
            },
          }
        : {}),
    },
  };
}

async function telegramUsage(
  env: Env,
  telegramUserId: number
): Promise<
  Array<{
    assessedAt: string;
    chargedCredits: number;
    requestId?: string;
    verdict?: GuardVerdict;
  }>
> {
  const endpoint = new URL('/api/telegram/usage', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId) }),
    },
    16 * 1024
  );
  if (!isRecord(response) || response.success !== true || !Array.isArray(response.assessments))
    throw new Error('TELEGRAM_USAGE_UNAVAILABLE');
  return response.assessments.flatMap((row) =>
    isRecord(row) &&
    typeof row.assessedAt === 'string' &&
    Number.isFinite(Date.parse(row.assessedAt)) &&
    typeof row.chargedCredits === 'number' &&
    Number.isSafeInteger(row.chargedCredits) &&
    row.chargedCredits > 0
      ? [
          {
            assessedAt: row.assessedAt,
            chargedCredits: row.chargedCredits,
            ...(typeof row.requestId === 'string' && /^[A-Za-z0-9:_-]{1,100}$/.test(row.requestId)
              ? { requestId: row.requestId }
              : {}),
            ...(row.verdict === 'ALLOW' || row.verdict === 'CAUTION' || row.verdict === 'BLOCK'
              ? { verdict: row.verdict }
              : {}),
          },
        ]
      : []
  );
}

async function telegramAccountLink(env: Env, telegramUserId: number): Promise<string> {
  const endpoint = new URL('/api/telegram/link/start', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId) }),
    },
    16 * 1024
  );
  if (!isRecord(response) || response.success !== true || typeof response.link !== 'string') {
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  const link = new URL(response.link);
  if (
    link.origin !== 'https://www.oracleinsight.xyz' ||
    link.pathname !== '/telegram-link' ||
    !link.searchParams.has('challenge')
  ) {
    throw new Error('TELEGRAM_ACCOUNT_LINK_INVALID');
  }
  return link.toString();
}

async function unlinkTelegramAccount(env: Env, telegramUserId: number): Promise<boolean> {
  const endpoint = new URL('/api/telegram/link/remove', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId) }),
    },
    16 * 1024
  );
  return isRecord(response) && response.success === true && response.unlinked === true;
}

async function assessLinkedPolymarket(
  env: Env,
  telegramUserId: number,
  updateId: number,
  slug: string,
  action: 'buy_up' | 'buy_down'
): Promise<{ decision: unknown; chargedCredits: number }> {
  const endpoint = new URL('/api/telegram/assessment', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      updateId,
      input: { protocolId: PROTOCOL_ID, marketSlug: slug, action },
    }),
  });
  if (!isRecord(response) || response.success !== true || !('data' in response)) {
    const code =
      isRecord(response) && typeof response.code === 'string'
        ? response.code
        : 'TELEGRAM_ASSESSMENT_UNAVAILABLE';
    throw new Error(code);
  }
  const chargedCredits =
    isRecord(response.billing) && typeof response.billing.chargedCredits === 'number'
      ? response.billing.chargedCredits
      : 0;
  if (!Number.isSafeInteger(chargedCredits) || chargedCredits <= 0)
    throw new Error('TELEGRAM_ASSESSMENT_BILLING_INVALID');
  return { decision: response.data, chargedCredits };
}

async function assessLinkedPolymarketMarket(
  env: Env,
  telegramUserId: number,
  updateId: number,
  marketId: string,
  outcome: string
): Promise<{ decision: unknown; chargedCredits: number }> {
  const endpoint = new URL('/api/telegram/assessment', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      updateId,
      input: { marketId, outcome },
    }),
  });
  if (!isRecord(response) || response.success !== true || !('data' in response)) {
    const code =
      isRecord(response) && typeof response.code === 'string'
        ? response.code
        : 'TELEGRAM_ASSESSMENT_UNAVAILABLE';
    throw new Error(code);
  }
  const chargedCredits =
    isRecord(response.billing) && typeof response.billing.chargedCredits === 'number'
      ? response.billing.chargedCredits
      : 0;
  if (!Number.isSafeInteger(chargedCredits) || chargedCredits <= 0)
    throw new Error('TELEGRAM_ASSESSMENT_BILLING_INVALID');
  return { decision: response.data, chargedCredits };
}

async function assessLinkedKalshi(
  env: Env,
  telegramUserId: number,
  updateId: number,
  ticker: string,
  action: 'buy_yes' | 'buy_no'
): Promise<{ decision: unknown; chargedCredits: number }> {
  const endpoint = new URL('/api/telegram/assessment', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      updateId,
      input: { protocolId: 'kalshi-prediction-mainnet', marketTicker: ticker, action },
    }),
  });
  if (!isRecord(response) || response.success !== true || !('data' in response)) {
    const code =
      isRecord(response) && typeof response.code === 'string'
        ? response.code
        : 'TELEGRAM_ASSESSMENT_UNAVAILABLE';
    throw new Error(code);
  }
  const chargedCredits =
    isRecord(response.billing) && typeof response.billing.chargedCredits === 'number'
      ? response.billing.chargedCredits
      : 0;
  if (!Number.isSafeInteger(chargedCredits) || chargedCredits <= 0)
    throw new Error('TELEGRAM_ASSESSMENT_BILLING_INVALID');
  return { decision: response.data, chargedCredits };
}

async function assessLinkedHyperliquidOutcome(
  env: Env,
  telegramUserId: number,
  updateId: number,
  input: {
    outcomeId: number;
    network: 'mainnet' | 'testnet';
    action: 'buy_side_0' | 'buy_side_1';
  }
): Promise<{ decision: unknown; chargedCredits: number }> {
  const endpoint = new URL('/api/telegram/assessment', insightBase(env));
  const response = await signedInsightJson(env, endpoint.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegramUserId: String(telegramUserId),
      updateId,
      input: {
        protocolId:
          input.network === 'testnet'
            ? 'hyperliquid-hip4-outcomes-testnet'
            : 'hyperliquid-hip4-outcomes-mainnet',
        outcomeId: input.outcomeId,
        action: input.action,
      },
    }),
  });
  if (!isRecord(response) || response.success !== true || !('data' in response)) {
    const code =
      isRecord(response) && typeof response.code === 'string'
        ? response.code
        : 'TELEGRAM_ASSESSMENT_UNAVAILABLE';
    throw new Error(code);
  }
  const chargedCredits =
    isRecord(response.billing) && typeof response.billing.chargedCredits === 'number'
      ? response.billing.chargedCredits
      : 0;
  if (!Number.isSafeInteger(chargedCredits) || chargedCredits <= 0)
    throw new Error('TELEGRAM_ASSESSMENT_BILLING_INVALID');
  return { decision: response.data, chargedCredits };
}

// eslint-disable-next-line complexity -- Preserve the existing linked-account billing and verification sequence while migrating the Worker.
async function checkKalshiGuard(
  env: Env,
  ticker: string,
  side: 'yes' | 'no',
  linked: { telegramUserId: number; updateId: number } | undefined,
  reference: MarketReference | undefined,
  locale: 'en' | 'zh'
): Promise<{ report: string; decision: unknown }> {
  if (!linked && !env.INSIGHT_API_KEY) throw new Error('BOT_CONFIGURATION_INCOMPLETE');
  const base = insightBase(env);
  const registryUrl = new URL(env.INSIGHT_KEY_REGISTRY_URL ?? '', base);
  if (
    registryUrl.origin !== base.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  )
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  const action = side === 'yes' ? 'buy_yes' : 'buy_no';
  const endpoint = new URL('/api/v1/safety/prediction-guard/kalshi-attestation', base);
  endpoint.search = new URLSearchParams({
    protocolId: 'kalshi-prediction-mainnet',
    action,
    marketTicker: ticker,
  }).toString();
  const [response, registry] = await Promise.all([
    linked
      ? assessLinkedKalshi(env, linked.telegramUserId, linked.updateId, ticker, action)
      : fetchJson(env, endpoint.toString(), {
          headers: { 'X-API-Key': env.INSIGHT_API_KEY ?? '', accept: 'application/json' },
        }),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  if (!isRecord(registry)) throw new Error('KEY_REGISTRY_INVALID');
  const decision = isRecord(response) && 'decision' in response ? response.decision : response;
  const verified = await verifyInsightKalshiGuardDecision(
    decision,
    { marketTicker: ticker, action },
    registry as KeyRegistry
  );
  const guard = verified.guard as typeof verified.guard & { evidenceContract?: unknown };
  if (
    !isValidInsightScenarioEvidenceContract(guard.evidenceContract, {
      scenario: 'kalshi',
      input: { protocolId: 'kalshi-prediction-mainnet', marketTicker: ticker, action },
    })
  )
    throw new Error('SCENARIO_EVIDENCE_INVALID');
  const quotes = isRecord(guard.quotes) ? guard.quotes : {};
  const market = isRecord(guard.market) ? guard.market : {};
  const fees = isRecord(guard.fees) ? guard.fees : {};
  const checks = Array.isArray(guard.checks) ? guard.checks.filter(isRecord) : [];
  const counts = checks.reduce<{ pass: number; caution: number; block: number }>(
    (result, check) => {
      if (check.status === 'pass') result.pass++;
      else if (check.status === 'caution') result.caution++;
      else if (check.status === 'block') result.block++;
      return result;
    },
    { pass: 0, caution: 0, block: 0 }
  );
  const price =
    typeof quotes.chosenSidePrice === 'number' && Number.isFinite(quotes.chosenSidePrice)
      ? Math.round(quotes.chosenSidePrice * 100) + '¢'
      : 'n/a';
  if (
    reference &&
    typeof quotes.chosenSidePrice === 'number' &&
    exceedsOnePriceTick(reference.price, quotes.chosenSidePrice, reference.tickSize)
  ) {
    throw new Error('KALSHI_PRICE_MOVED');
  }
  const verdict = ['ALLOW', 'CAUTION', 'BLOCK'].includes(String(guard.verdict))
    ? String(guard.verdict)
    : 'UNKNOWN';
  const reasons = assessmentReasons(guard.reasons, checks);
  const close =
    typeof market.closeTime === 'string'
      ? market.closeTime
      : locale === 'zh'
        ? '未提供'
        : 'not provided';
  const feeText =
    typeof fees.feeType === 'string' ? fees.feeType : locale === 'zh' ? '未提供' : 'not provided';
  const rulesPresent = market.rulesPresent === true;
  const evaluatedAt =
    typeof guard.evaluatedAt === 'string' && Number.isFinite(Date.parse(guard.evaluatedAt))
      ? new Date(guard.evaluatedAt).toISOString()
      : 'n/a';
  const evidenceLine = scenarioEvidenceSummary(guard.evidenceContract, locale);
  const reasonText = reasons.length
    ? `${locale === 'zh' ? '主要原因' : 'Main reasons'}: ${reasons.join(locale === 'zh' ? '；' : '; ')}`
    : locale === 'zh'
      ? '主要原因：服务未返回单独的理由详情。'
      : 'Main reasons: the service returned no separate reason details.';
  const report =
    locale === 'zh'
      ? [
          predictionMarketConclusion(verdict, locale),
          '本次检查：Kalshi · ' +
            safeField(market.title, 220) +
            ' · ' +
            side.toUpperCase() +
            ' · ' +
            safeField(market.ticker, 256),
          reasonText,
          '场所参考价：' +
            price +
            ' · YES 买/卖：' +
            (typeof quotes.yesBid === 'number' ? Math.round(quotes.yesBid * 100) + '¢' : '未知') +
            ' / ' +
            (typeof quotes.yesAsk === 'number' ? Math.round(quotes.yesAsk * 100) + '¢' : '未知') +
            ' · NO 买/卖：' +
            (typeof quotes.noBid === 'number' ? Math.round(quotes.noBid * 100) + '¢' : '未知') +
            ' / ' +
            (typeof quotes.noAsk === 'number' ? Math.round(quotes.noAsk * 100) + '¢' : '未知'),
          '市场状态：' +
            safeField(market.status) +
            ' · 收盘：' +
            close +
            ' · 规则说明：' +
            (rulesPresent ? '可用' : '缺失') +
            ' · 费用类型：' +
            safeField(feeText),
          '检查统计：' +
            counts.pass +
            ' 项满足，' +
            counts.caution +
            ' 项提示，' +
            counts.block +
            ' 项阻断 · 评估完成时间（UTC）：' +
            evaluatedAt,
          ...(evidenceLine ? [evidenceLine] : ['证据来源和采集时间：服务未提供。']),
          'Insight 签名与可信密钥验证：通过',
          '报价和结算元数据由 Kalshi API 提供，未独立核验最终结算。这不是预测或交易建议；机器人不下单。',
        ].join('\n')
      : [
          predictionMarketConclusion(verdict, locale),
          'This check: Kalshi · ' +
            safeField(market.title, 220) +
            ' · ' +
            side.toUpperCase() +
            ' · ' +
            safeField(market.ticker, 256),
          reasonText,
          'Venue reference: ' +
            price +
            ' · YES bid/ask: ' +
            (typeof quotes.yesBid === 'number' ? Math.round(quotes.yesBid * 100) + '¢' : 'n/a') +
            ' / ' +
            (typeof quotes.yesAsk === 'number' ? Math.round(quotes.yesAsk * 100) + '¢' : 'n/a') +
            ' · NO bid/ask: ' +
            (typeof quotes.noBid === 'number' ? Math.round(quotes.noBid * 100) + '¢' : 'n/a') +
            ' / ' +
            (typeof quotes.noAsk === 'number' ? Math.round(quotes.noAsk * 100) + '¢' : 'n/a'),
          'Market status: ' +
            safeField(market.status) +
            ' · close: ' +
            close +
            ' · rules: ' +
            (rulesPresent ? 'available' : 'missing') +
            ' · fee type: ' +
            safeField(feeText),
          'Checks: ' +
            counts.pass +
            ' met, ' +
            counts.caution +
            ' caution, ' +
            counts.block +
            ' blocked · assessment completed (UTC): ' +
            evaluatedAt,
          ...(evidenceLine
            ? [evidenceLine]
            : ['Evidence sources and collection times were not provided.']),
          'Insight signature and trusted key verification: passed',
          'Kalshi supplies quotes and API-declared settlement metadata; settlement is not independently verified. No forecast, trade recommendation, or order is produced.',
        ].join('\n');
  const chargedCredits =
    isRecord(response) && typeof response.chargedCredits === 'number'
      ? response.chargedCredits
      : isRecord(response) &&
          isRecord(response.billing) &&
          typeof response.billing.chargedCredits === 'number'
        ? response.billing.chargedCredits
        : 0;
  return {
    report:
      chargedCredits > 0
        ? report + (locale === 'zh' ? '\n扣除积分：' : '\nCredits charged: ') + chargedCredits
        : report,
    decision,
  };
}

async function checkHyperliquidOutcomeGuard(
  env: Env,
  telegramUserId: number,
  updateId: number,
  input: { outcomeId: number; network: 'mainnet' | 'testnet'; sideIndex: 0 | 1 },
  referencePrice: number,
  locale: 'en' | 'zh'
): Promise<{ report: string; decision: unknown; chargedCredits: number }> {
  const action = `buy_side_${input.sideIndex}` as 'buy_side_0' | 'buy_side_1';
  const protocolId =
    input.network === 'testnet'
      ? 'hyperliquid-hip4-outcomes-testnet'
      : 'hyperliquid-hip4-outcomes-mainnet';
  const base = insightBase(env);
  const registryUrl = new URL(env.INSIGHT_KEY_REGISTRY_URL ?? '', base);
  if (
    registryUrl.origin !== base.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  )
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  const [result, registry] = await Promise.all([
    assessLinkedHyperliquidOutcome(env, telegramUserId, updateId, {
      outcomeId: input.outcomeId,
      network: input.network,
      action,
    }),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  if (!isRecord(registry)) throw new Error('KEY_REGISTRY_INVALID');
  const verified = await verifyInsightHyperliquidOutcomeDecision(
    result.decision,
    { outcomeId: input.outcomeId, action, protocolId },
    registry as KeyRegistry
  );
  const guard = verified.guard as typeof verified.guard & { evidenceContract?: unknown };
  if (
    !isValidInsightScenarioEvidenceContract(guard.evidenceContract, {
      scenario: 'hyperliquid_outcome',
      input: { protocolId, outcomeId: input.outcomeId, action },
    })
  )
    throw new Error('SCENARIO_EVIDENCE_INVALID');

  const quotes = isRecord(guard.quotes) ? guard.quotes : {};
  const market = isRecord(guard.market) ? guard.market : {};
  const sideName =
    typeof quotes.selectedSideName === 'string'
      ? quotes.selectedSideName
      : `side ${input.sideIndex}`;
  const currentAsk =
    typeof quotes.selectedSideAsk === 'number' && Number.isFinite(quotes.selectedSideAsk)
      ? quotes.selectedSideAsk
      : null;
  if (currentAsk === null || Math.abs(currentAsk - referencePrice) > 0.01)
    throw new Error('HIP4_PRICE_MOVED');
  const checks = Array.isArray(guard.checks) ? guard.checks.filter(isRecord) : [];
  const counts = checks.reduce<{ pass: number; caution: number; block: number }>(
    (summary, check) => {
      if (check.status === 'pass') summary.pass++;
      else if (check.status === 'caution') summary.caution++;
      else if (check.status === 'block') summary.block++;
      return summary;
    },
    { pass: 0, caution: 0, block: 0 }
  );
  const ask = currentAsk === null ? 'n/a' : `${(currentAsk * 100).toFixed(2)}¢`;
  const bid =
    typeof quotes.selectedSideBid === 'number'
      ? `${(quotes.selectedSideBid * 100).toFixed(2)}¢`
      : 'n/a';
  const mid =
    typeof quotes.selectedSideMid === 'number'
      ? `${(quotes.selectedSideMid * 100).toFixed(2)}¢`
      : 'n/a';
  const reasons = assessmentReasons(guard.reasons, checks);
  const evaluatedAt =
    typeof guard.evaluatedAt === 'string' && Number.isFinite(Date.parse(guard.evaluatedAt))
      ? new Date(guard.evaluatedAt).toISOString()
      : 'n/a';
  const observedAt =
    typeof quotes.observedAt === 'string' && Number.isFinite(Date.parse(quotes.observedAt))
      ? new Date(quotes.observedAt).toISOString()
      : locale === 'zh'
        ? '场所未提供'
        : 'not provided by the venue';
  const reasonText = reasons.length
    ? reasons.join(locale === 'zh' ? '；' : '; ')
    : locale === 'zh'
      ? '没有单独的阻断理由。'
      : 'No separate blocking reason was returned.';
  const verdict = ['ALLOW', 'CAUTION', 'BLOCK'].includes(String(guard.verdict))
    ? String(guard.verdict)
    : 'UNKNOWN';
  const report =
    locale === 'zh'
      ? [
          `HIP-4 市场结构与报价评估：${verdict}`,
          predictionMarketConclusion(verdict, locale),
          `${safeField(market.name, 100)} · outcome #${input.outcomeId} · ${safeField(sideName, 100)} · ${input.network}`,
          `所选 side 买价/卖价/中间价：${bid} / ${ask} / ${mid}`,
          `盘口观测时间（UTC）：${observedAt} · 评估时间（UTC）：${evaluatedAt}`,
          `检查：${counts.pass} 项通过 / ${counts.caution} 项提示 / ${counts.block} 项阻断`,
          `说明：${safeField(reasonText, 480)}`,
          'Insight 签名与可信密钥验证：通过。HIP-4 报价是场所合约价格，不是现实概率；未知结算模板会提示复核。本流程不预测结果、不确认最终结算、不连接钱包或下单。',
          `扣除积分：${result.chargedCredits}`,
        ].join('\n')
      : [
          `HIP-4 market structure and quote assessment: ${verdict}`,
          predictionMarketConclusion(verdict, locale),
          `${safeField(market.name, 100)} · outcome #${input.outcomeId} · ${safeField(sideName, 100)} · ${input.network}`,
          `Selected-side bid/ask/mid: ${bid} / ${ask} / ${mid}`,
          `Book observed (UTC): ${observedAt} · assessed (UTC): ${evaluatedAt}`,
          `Checks: ${counts.pass} pass / ${counts.caution} caution / ${counts.block} blocked`,
          `Notes: ${safeField(reasonText, 480)}`,
          'Insight signature and trusted key verification: passed. HIP-4 prices are venue contract quotes, not real-world probabilities; unknown settlement templates require review. This flow does not forecast outcomes, determine final settlement, connect a wallet, or place orders.',
          `Credits charged: ${result.chargedCredits}`,
        ].join('\n');
  return { report, decision: result.decision, chargedCredits: result.chargedCredits };
}

async function refundUndeliveredAssessment(
  env: Env,
  telegramUserId: number,
  updateId: number,
  product: 'assessment' | 'source_evidence' = 'assessment'
): Promise<void> {
  const endpoint = new URL('/api/telegram/assessment/refund', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId), updateId, product }),
    },
    16 * 1024
  );
  if (!isRecord(response) || response.success !== true)
    throw new Error('TELEGRAM_ASSESSMENT_REFUND_UNCONFIRMED');
}

function safeField(value: unknown, maxLength = 180): string {
  return typeof value === 'string'
    ? value.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').slice(0, maxLength)
    : 'n/a';
}

function guardFromResponse(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const data = value.success === true && isRecord(value.data) ? value.data : value;
  return isRecord(data) && isRecord(data.guard) ? data.guard : null;
}

function safeOperationalErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^(?:INSIGHT|TELEGRAM|SYNTHETIX|KEY_REGISTRY|SCENARIO|ATTESTATION|POLYMARKET|KALSHI|MARKET|CREDIT|BOT)_[A-Z0-9_]{1,72}$/.test(
    message
  )
    ? message
    : 'UNCLASSIFIED';
}

function buildSummary(
  slug: string,
  action: 'buy_up' | 'buy_down',
  guard: Record<string, unknown>,
  locale: 'en' | 'zh' = 'en'
): string {
  const market = isRecord(guard.market) ? guard.market : {};
  const quotes = isRecord(guard.quotes) ? guard.quotes : {};
  const timing = isRecord(guard.timing) ? guard.timing : {};
  const verdict = guard.verdict as GuardVerdict;
  const status =
    verdict === 'ALLOW' || verdict === 'CAUTION' || verdict === 'BLOCK' ? verdict : 'UNKNOWN';
  const displayAction =
    action === 'buy_up'
      ? locale === 'zh'
        ? '上涨方向'
        : 'up'
      : locale === 'zh'
        ? '下跌方向'
        : 'down';
  const checks = Array.isArray(guard.checks) ? guard.checks.filter(isRecord) : [];
  const checkSummary = checks.reduce<{ pass: number; caution: number; block: number }>(
    (counts, item) => {
      if (item.status === 'pass') counts.pass++;
      else if (item.status === 'caution') counts.caution++;
      else if (item.status === 'block') counts.block++;
      return counts;
    },
    { pass: 0, caution: 0, block: 0 }
  );
  const quotedPrice =
    typeof quotes.chosenSidePrice === 'number' && Number.isFinite(quotes.chosenSidePrice)
      ? quotes.chosenSidePrice.toFixed(3)
      : 'n/a';
  const evaluatedAt =
    Number.isSafeInteger(timing.evaluatedAtMs) &&
    (timing.evaluatedAtMs as number) >= 0 &&
    (timing.evaluatedAtMs as number) <= 8_640_000_000_000_000
      ? new Date(timing.evaluatedAtMs as number).toISOString()
      : 'n/a';
  const marketName = safeField(market.question ?? market.title ?? market.marketSlug ?? slug, 220);
  const reasons = assessmentReasons(guard.reasons, checks);
  const reasonText = reasons.length
    ? `${locale === 'zh' ? '主要原因' : 'Main reasons'}: ${reasons.join(locale === 'zh' ? '；' : '; ')}`
    : locale === 'zh'
      ? '主要原因：服务未返回单独的理由详情。'
      : 'Main reasons: the service returned no separate reason details.';
  const sourceLine = scenarioEvidenceSummary(guard.evidenceContract, locale);
  const marketActive =
    typeof market.active === 'boolean'
      ? String(market.active)
      : locale === 'zh'
        ? '未知'
        : 'unknown';
  const settlement = `${safeField(market.settlementVenue)} · ${safeField(market.resolutionSourceUrl)}`;
  if (locale === 'zh')
    return [
      predictionMarketConclusion(status, locale),
      `本次检查：Polymarket · ${marketName} · ${displayAction}`,
      reasonText,
      `场所参考价：${quotedPrice} · 读取时市场开放：${marketActive}`,
      `检查统计：${checkSummary.pass} 项满足、${checkSummary.caution} 项提示、${checkSummary.block} 项阻断`,
      `结算方 / 声明来源：${settlement}（未独立核验结算结果）`,
      `评估完成时间（UTC）：${evaluatedAt}`,
      ...(sourceLine ? [sourceLine] : ['证据来源和采集时间：服务未提供。']),
      'Insight 签名与可信密钥验证：通过',
      '交易权限：无。此评估不预测市场结果、不构成交易建议，也不下单。',
    ].join('\n');
  return [
    predictionMarketConclusion(status, locale),
    `This check: Polymarket · ${marketName} · ${displayAction}`,
    reasonText,
    `Venue reference: ${quotedPrice} · market open when read: ${marketActive}`,
    `Checks: ${checkSummary.pass} met, ${checkSummary.caution} caution, ${checkSummary.block} blocked`,
    `Settlement venue / declared source: ${settlement} (settlement is not independently verified)`,
    `Assessment completed (UTC): ${evaluatedAt}`,
    ...(sourceLine ? [sourceLine] : ['Evidence sources and collection times were not provided.']),
    'Insight signature and trusted key verification: passed',
    'Transaction authority: none. This assessment does not forecast an outcome, recommend a trade, or place an order.',
  ].join('\n');
}
async function checkMarket(
  env: Env,
  slug: string,
  action: 'buy_up' | 'buy_down',
  linked?: { telegramUserId: number; updateId: number },
  locale: 'en' | 'zh' = 'en',
  reference?: MarketReference
): Promise<{ report: string; decision: unknown }> {
  const apiKey = env.INSIGHT_API_KEY;
  const base = env.INSIGHT_BASE_URL;
  const registryAddress = env.INSIGHT_KEY_REGISTRY_URL;
  if (!apiKey || !base || !registryAddress) throw new Error('BOT_CONFIGURATION_INCOMPLETE');
  let baseUrl: URL;
  let registryUrl: URL;
  try {
    baseUrl = new URL(base);
    registryUrl = new URL(registryAddress);
  } catch {
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  }
  if (
    baseUrl.protocol !== 'https:' ||
    registryUrl.protocol !== 'https:' ||
    baseUrl.origin !== 'https://www.oracleinsight.xyz' ||
    registryUrl.origin !== baseUrl.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  )
    throw new Error('BOT_UPSTREAM_URL_INVALID');

  const endpoint = new URL('/api/v1/safety/prediction-guard/attestation', baseUrl);
  endpoint.search = new URLSearchParams({
    protocolId: PROTOCOL_ID,
    action,
    marketSlug: slug,
  }).toString();
  const [response, registryDocument] = await Promise.all([
    linked
      ? assessLinkedPolymarket(env, linked.telegramUserId, linked.updateId, slug, action)
      : fetchJson(env, endpoint.toString(), {
          headers: { 'X-API-Key': apiKey, accept: 'application/json' },
        }),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  const decision = isRecord(response) && 'decision' in response ? response.decision : response;
  if (!isRecord(registryDocument)) throw new Error('KEY_REGISTRY_INVALID');
  const unwrapped =
    isRecord(decision) && decision.success === true && isRecord(decision.data)
      ? decision.data
      : decision;
  const verification = await verifyInsightPolymarketGuardDecision(unwrapped, {
    keyRegistry: registryDocument as KeyRegistry,
  });
  if (!verification.valid) throw new Error(`ATTESTATION_${verification.reason}`);
  const guard = guardFromResponse(unwrapped);
  if (
    !guard ||
    guard.market === null ||
    !isRecord(guard.market) ||
    guard.market.marketSlug !== slug ||
    guard.action !== action
  ) {
    throw new Error('ATTESTED_RESULT_MISMATCH');
  }
  if (
    !isValidInsightScenarioEvidenceContract(guard.evidenceContract, {
      scenario: 'polymarket_binary',
      input: { protocolId: PROTOCOL_ID, action, marketSlug: slug },
    })
  )
    throw new Error('SCENARIO_EVIDENCE_INVALID');
  if (reference) {
    const quotes = isRecord(guard.quotes) ? guard.quotes : null;
    const assessedPrice =
      quotes && typeof quotes.chosenSidePrice === 'number' ? quotes.chosenSidePrice : Number.NaN;
    if (exceedsOnePriceTick(reference.price, assessedPrice, reference.tickSize))
      throw new Error('POLYMARKET_PRICE_MOVED');
  }
  const billingText =
    isRecord(response) && typeof response.chargedCredits === 'number'
      ? locale === 'zh'
        ? `\n本次扣除 Insight 积分：${response.chargedCredits}`
        : `\nInsight credits charged: ${response.chargedCredits}`
      : '';
  const sourceLine = scenarioEvidenceSummary(guard.evidenceContract, locale);
  return {
    report: `${buildSummary(slug, action, guard, locale)}${sourceLine ? `\n${sourceLine}` : ''}${billingText}`,
    decision: unwrapped,
  };
}

// eslint-disable-next-line complexity -- Keep market binding, signed assessment verification, and linked-account billing checks together.
async function checkPolymarketOutcome(
  env: Env,
  marketId: string,
  outcome: string,
  linked?: { telegramUserId: number; updateId: number },
  locale: 'en' | 'zh' = 'en',
  reference?: MarketReference
): Promise<{ report: string; decision: unknown }> {
  const apiKey = env.INSIGHT_API_KEY;
  const base = insightBase(env);
  const registryAddress = env.INSIGHT_KEY_REGISTRY_URL;
  if (!apiKey || !registryAddress) throw new Error('BOT_CONFIGURATION_INCOMPLETE');
  const registryUrl = new URL(registryAddress);
  if (
    registryUrl.protocol !== 'https:' ||
    registryUrl.origin !== base.origin ||
    registryUrl.pathname !== '/.well-known/oracle-keys.json'
  ) {
    throw new Error('BOT_UPSTREAM_URL_INVALID');
  }
  const assessmentUrl = new URL('/api/v1/safety/prediction-guard', base);
  const [response, registryDocument] = await Promise.all([
    linked
      ? assessLinkedPolymarketMarket(env, linked.telegramUserId, linked.updateId, marketId, outcome)
      : fetchJson(env, assessmentUrl.toString(), {
          method: 'POST',
          headers: {
            'X-API-Key': apiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ marketId, outcome }),
        }),
    fetchJson(env, registryUrl.toString(), { headers: { accept: 'application/json' } }),
  ]);
  if (!isRecord(registryDocument)) throw new Error('KEY_REGISTRY_INVALID');
  const decision = isRecord(response) && 'decision' in response ? response.decision : response;
  const verified = await verifyInsightPolymarketMarketAssessmentAttestation(decision, {
    keyRegistry: registryDocument as KeyRegistry,
  });
  if (!verified.valid || !verified.trusted || verified.expired)
    throw new Error(`ATTESTATION_${verified.reason}`);
  const root =
    isRecord(decision) && decision.success === true && isRecord(decision.data)
      ? decision.data
      : decision;
  const assessment = isRecord(root) && isRecord(root.assessment) ? root.assessment : null;
  const market = assessment && isRecord(assessment.market) ? assessment.market : null;
  const selectedOutcome = assessment && isRecord(assessment.outcome) ? assessment.outcome : null;
  if (
    !assessment ||
    !market ||
    !selectedOutcome ||
    market.id !== marketId ||
    selectedOutcome.name !== outcome
  ) {
    throw new Error('ATTESTED_RESULT_MISMATCH');
  }
  if (
    !isValidInsightScenarioEvidenceContract(assessment.evidenceContract, {
      scenario: 'polymarket_market',
      input: { marketId, outcome },
    })
  )
    throw new Error('SCENARIO_EVIDENCE_INVALID');
  const probability =
    typeof selectedOutcome.probability === 'number' && Number.isFinite(selectedOutcome.probability)
      ? selectedOutcome.probability
      : Number.NaN;
  if (reference && exceedsOnePriceTick(reference.price, probability, reference.tickSize))
    throw new Error('POLYMARKET_PRICE_MOVED');
  const checks = Array.isArray(assessment.checks) ? assessment.checks.filter(isRecord) : [];
  const counts = checks.reduce<{ pass: number; caution: number; block: number }>(
    (total, item) => {
      if (item.status === 'pass') total.pass++;
      else if (item.status === 'caution') total.caution++;
      else if (item.status === 'block') total.block++;
      return total;
    },
    { pass: 0, caution: 0, block: 0 }
  );
  const verdict = ['ALLOW', 'CAUTION', 'BLOCK'].includes(String(assessment.verdict))
    ? String(assessment.verdict)
    : 'UNKNOWN';
  const price = Number.isFinite(probability) ? `${(probability * 100).toFixed(1)}%` : 'unavailable';
  const question = safeField(market.question, 240);
  const quote = isRecord(assessment.quotes) ? assessment.quotes : {};
  const sourceLine = scenarioEvidenceSummary(assessment.evidenceContract, locale);
  const reasons = assessmentReasons(assessment.reasons, checks);
  const reasonText = reasons.length
    ? `${locale === 'zh' ? '主要原因' : 'Main reasons'}: ${reasons.join(locale === 'zh' ? '；' : '; ')}`
    : locale === 'zh'
      ? '主要原因：服务未返回单独的理由详情。'
      : 'Main reasons: the service returned no separate reason details.';
  const evidenceContract = isRecord(assessment.evidenceContract)
    ? assessment.evidenceContract
    : null;
  const evaluatedAt = evidenceTimestamp(evidenceContract?.evaluatedAt);
  const endDate = evidenceTimestamp(market.endDate);
  const bid =
    typeof quote.bestBid === 'number' && Number.isFinite(quote.bestBid)
      ? `${(quote.bestBid * 100).toFixed(1)}%`
      : 'n/a';
  const ask =
    typeof quote.bestAsk === 'number' && Number.isFinite(quote.bestAsk)
      ? `${(quote.bestAsk * 100).toFixed(1)}%`
      : 'n/a';
  const spread =
    typeof quote.spread === 'number' && Number.isFinite(quote.spread)
      ? `${(quote.spread * 100).toFixed(2)}%`
      : 'n/a';
  const quoteObservedAt = evidenceTimestamp(quote.timestamp);
  const resolutionSource = safeField(market.resolutionSource, 220);
  const rulesDigest =
    typeof market.rulesDigest === 'string'
      ? safeField(market.rulesDigest, 20)
      : locale === 'zh'
        ? '未提供'
        : 'not provided';
  const details =
    locale === 'zh'
      ? [
          predictionMarketConclusion(verdict, locale),
          `本次检查：Polymarket · ${question} · 结果：${safeField(selectedOutcome.name, 120)}`,
          reasonText,
          `所选结果的场所参考价：${price} · 买/卖：${bid} / ${ask} · 价差：${spread}`,
          `市场 ID：${marketId} · 规则摘要：${rulesDigest}`,
          `读取时市场状态：${market.active === true && market.closed === false ? '开放' : '未开放或状态未知'}${endDate ? ` · 结束时间（UTC）：${endDate}` : ''}`,
          `结算来源声明：${resolutionSource}（未独立核验最终结算）${quoteObservedAt ? ` · 报价源时间（UTC）：${quoteObservedAt}` : ''}`,
          `检查统计：${counts.pass} 项满足 · ${counts.caution} 项提示 · ${counts.block} 项阻断`,
          ...(sourceLine ? [sourceLine] : ['证据来源和采集时间：服务未提供。']),
          ...(evaluatedAt ? [`评估完成时间（UTC）：${evaluatedAt}`] : []),
          `签名报告核验窗口截止（UTC）：${evidenceTimestamp(verified.validUntil) ?? '未提供'}；这不表示市场数据在该时刻前持续新鲜。`,
          'Insight 签名与可信密钥验证：通过',
          '此结果不是事件预测、交易建议或交易授权。',
        ]
      : [
          predictionMarketConclusion(verdict, locale),
          `This check: Polymarket · ${question} · selected outcome: ${safeField(selectedOutcome.name, 120)}`,
          reasonText,
          `Venue reference for selected outcome: ${price} · bid/ask: ${bid} / ${ask} · spread: ${spread}`,
          `Market ID: ${marketId} · rules digest: ${rulesDigest}`,
          `Market status when read: ${market.active === true && market.closed === false ? 'open' : 'not open or unknown'}${endDate ? ` · end date (UTC): ${endDate}` : ''}`,
          `Declared resolution source: ${resolutionSource} (final settlement is not independently verified)${quoteObservedAt ? ` · quote source time (UTC): ${quoteObservedAt}` : ''}`,
          `Checks: ${counts.pass} met · ${counts.caution} caution · ${counts.block} blocked`,
          ...(sourceLine
            ? [sourceLine]
            : ['Evidence sources and collection times were not provided.']),
          ...(evaluatedAt ? [`Assessment completed (UTC): ${evaluatedAt}`] : []),
          `Signed report verification window ends (UTC): ${evidenceTimestamp(verified.validUntil) ?? 'not provided'}; this does not mean the market data stay fresh until then.`,
          'Insight signature and trusted key verification: passed',
          'This is not an event forecast, trade recommendation, or transaction authorization.',
        ];
  const billingText =
    isRecord(response) && typeof response.chargedCredits === 'number'
      ? locale === 'zh'
        ? `本次扣除 Insight 积分：${response.chargedCredits}`
        : `Insight credits charged: ${response.chargedCredits}`
      : '';
  return { report: [...details, ...(billingText ? [billingText] : [])].join('\n'), decision: root };
}

export default {
  // eslint-disable-next-line complexity, max-lines-per-function -- This webhook coordinator preserves update dedupe and the charge/refund ordering; route extraction requires a separate behavior-preserving review.
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      const ready = Boolean(
        env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET && env.INSIGHT_API_KEY
      );
      return new Response(ready ? 'ok' : 'service unavailable', { status: ready ? 200 : 503 });
    }
    if (request.method === 'POST' && url.pathname === '/admin/register-webhook') {
      if (!env.WEBHOOK_SETUP_SECRET) return new Response('not found', { status: 404 });
      const authorization = request.headers.get('Authorization');
      const setupToken = authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
      if (!(await secretMatches(env.WEBHOOK_SETUP_SECRET, setupToken)))
        return new Response('unauthorized', { status: 401 });
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET)
        return new Response('service unavailable', { status: 503 });

      try {
        const telegramResponse = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              url: new URL('/telegram/webhook', url.origin).toString(),
              secret_token: env.TELEGRAM_WEBHOOK_SECRET,
              allowed_updates: ['message', 'callback_query'],
            }),
            signal: AbortSignal.timeout(10_000),
          }
        );
        const telegramText = await readBoundedStream(telegramResponse.body, 8 * 1024);
        if (!telegramResponse.ok || telegramText === null)
          return new Response('webhook registration failed', { status: 502 });
        const telegramResult: unknown = JSON.parse(telegramText);
        if (
          !isRecord(telegramResult) ||
          telegramResult.ok !== true ||
          telegramResult.result !== true
        ) {
          return new Response('webhook registration failed', { status: 502 });
        }
        const commandsResponse = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ commands: commandMenu('en') }),
            signal: AbortSignal.timeout(10_000),
          }
        );
        const commandsText = await readBoundedStream(commandsResponse.body, 8 * 1024);
        if (!commandsResponse.ok || commandsText === null)
          return new Response('bot command registration failed', { status: 502 });
        const commandsResult: unknown = JSON.parse(commandsText);
        if (
          !isRecord(commandsResult) ||
          commandsResult.ok !== true ||
          commandsResult.result !== true
        ) {
          return new Response('bot command registration failed', { status: 502 });
        }
        const localizedCommandsResponse = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ language_code: 'zh', commands: commandMenu('zh') }),
            signal: AbortSignal.timeout(10_000),
          }
        );
        const localizedCommandsText = await readBoundedStream(
          localizedCommandsResponse.body,
          8 * 1024
        );
        if (!localizedCommandsResponse.ok || localizedCommandsText === null)
          return new Response('localized bot command registration failed', { status: 502 });
        const localizedCommandsResult: unknown = JSON.parse(localizedCommandsText);
        if (
          !isRecord(localizedCommandsResult) ||
          localizedCommandsResult.ok !== true ||
          localizedCommandsResult.result !== true
        ) {
          return new Response('localized bot command registration failed', { status: 502 });
        }
        return new Response('webhook registered');
      } catch {
        return new Response('webhook registration failed', { status: 502 });
      }
    }
    if (request.method !== 'POST' || url.pathname !== '/telegram/webhook')
      return new Response('not found', { status: 404 });
    if (!env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_BOT_TOKEN || !env.INSIGHT_API_KEY) {
      return new Response('service unavailable', { status: 503 });
    }
    if (
      !(await secretMatches(
        env.TELEGRAM_WEBHOOK_SECRET,
        request.headers.get('X-Telegram-Bot-Api-Secret-Token')
      ))
    ) {
      return new Response('unauthorized', { status: 401 });
    }

    const text = await readBoundedText(request, MAX_BODY_BYTES);
    if (text === null) return new Response('payload too large', { status: 413 });
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return new Response('invalid json', { status: 400 });
    }
    const update = parseUpdate(raw);
    if (!update) return new Response('invalid update', { status: 400 });
    const callback = update.callback_query;
    const message = update.message ?? callback?.message;
    if (!message) return new Response('ok');
    const messageText = message.text ?? '';
    if (message.web_app_data && (message.chat.id <= 0 || message.from?.id !== message.chat.id))
      return new Response('ok');
    if (
      message.web_app_data &&
      message.message_id !== undefined &&
      allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)
    ) {
      await deleteTelegramMessageQuietly(env, message.chat.id, message.message_id);
    }
    const miniAppPayload = message.web_app_data
      ? parseScenarioMiniAppData(message.web_app_data.data)
      : null;
    const accountAddressPayload = message.web_app_data
      ? parseScenarioAccountAddressData(message.web_app_data.data)
      : null;
    let command = accountAddressPayload
      ? { command: 'scenario-run' as const, args: '' }
      : miniAppPayload
        ? {
            command:
              miniAppPayload.scenario === 'base_lending'
                ? ('lending' as const)
                : miniAppPayload.scenario === 'hyperliquid_perps'
                  ? ('perp' as const)
                  : ('swap' as const),
            args: 'mini-app',
          }
        : (commandOf(messageText) ??
          directPolymarketLinkCommand(messageText) ??
          directKalshiLinkCommand(messageText));
    let confirmedAssessment: {
      slug: string;
      side: string;
      cost: number;
      referencePrice: number;
      tickSize: number;
      expiresAt: number;
    } | null = null;
    let confirmedReference: MarketReference | null = null;
    let confirmedScenario: {
      scenario: string;
      request: Record<string, unknown>;
      cost: number;
    } | null = null;
    let confirmedEvidence: { marketId: string; cost: number } | null = null;
    let confirmedKalshi: {
      ticker: string;
      side: 'yes' | 'no';
      cost: number;
      referencePrice: number;
      tickSize: number;
    } | null = null;
    let confirmedHip4Quote: {
      outcomeId: number;
      network: 'mainnet' | 'testnet';
      sideIndex: 0 | 1;
      cost: number;
      referencePrice: number;
    } | null = null;
    let multiPageToken: string | null = null;
    let marketSearchPageToken: string | null = null;
    let multiConfirmToken: string | null = null;
    let hip4QuestionRequest: {
      questionId: number;
      network: 'mainnet' | 'testnet';
      offset: number;
    } | null = null;
    let confirmationReceivedAtMs: number | null = null;
    const locale = await localeOf(env, update);
    if (message.web_app_data && !miniAppPayload && !accountAddressPayload) {
      if (message.chat.id > 0 && allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)) {
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '表单数据无效或已过期。请重新打开场景表单再试；没有发起评估。'
            : 'The form data is invalid or expired. Reopen the scenario form and try again. No assessment was started.',
          localizedMenu(locale, env)
        );
      }
      return new Response('ok');
    }
    if (accountAddressPayload) {
      if (message.chat.id <= 0 || !allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS))
        return new Response('ok');
      const state = env.STATE.getByName(String(message.chat.id));
      const pending = await state.consumeScenarioAccountAddress(
        accountAddressPayload.token,
        message.chat.id,
        Math.floor(Date.now() / 1000)
      );
      const input = pending && isRecord(pending.request.input) ? pending.request.input : null;
      if (!pending || !input) {
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '地址确认已过期或已使用。请重新选择场景并确认；没有发起评估。'
            : 'This address confirmation expired or was used. Start a fresh assessment; no assessment was started.',
          localizedMenu(locale, env)
        );
        return new Response('ok');
      }
      input.accountAddress = accountAddressPayload.accountAddress;
      confirmedScenario = pending;
      command = { command: 'scenario-run', args: '' };
    }
    if (callback) {
      let callbackData = callback.data ?? '';
      if (message.chat.id <= 0 || callback.from.id !== message.chat.id) {
        await answerTelegramCallback(
          env,
          callback.id,
          'Open this assessment in your private chat with the bot.'
        );
        return new Response('ok');
      }
      if (!allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)) {
        await answerTelegramCallback(
          env,
          callback.id,
          'This private beta is not enabled for this chat yet.'
        );
        return new Response('ok');
      }
      const marketVenueMatch = /^market-venue:(polymarket|kalshi|hyperliquid_hip4)$/.exec(
        callbackData
      );
      if (marketVenueMatch) {
        const venue = marketVenueMatch[1] as 'polymarket' | 'kalshi' | 'hyperliquid_hip4';
        const now = Math.floor(Date.now() / 1_000);
        await env.STATE.getByName(String(message.chat.id)).setPredictionMarketSearchContext(
          message.chat.id,
          venue,
          'mainnet',
          now + 600,
          now
        );
        await answerTelegramCallback(env, callback.id);
        const venueName =
          venue === 'polymarket'
            ? 'Polymarket'
            : venue === 'kalshi'
              ? 'Kalshi'
              : 'Hyperliquid HIP-4';
        const directInput =
          venue === 'polymarket'
            ? locale === 'zh'
              ? '直接发送事件或市场链接'
              : 'Send an event or market link directly'
            : venue === 'kalshi'
              ? locale === 'zh'
                ? '发送市场链接或 /kalshi <ticker>'
                : 'Send a market link or use /kalshi <ticker>'
              : locale === 'zh'
                ? '用 /market hip4 [--testnet] <关键词> 搜索问题组和单个 outcome；也可用 /hip4 <outcomeId> 直接选择。'
                : 'Use /market hip4 [--testnet] <terms> to find question groups and individual outcomes, or /hip4 <outcomeId> directly.';
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? `${venueName}\n${directInput}，Bot 会按平台数据进入对应的评估流程。也可以发送关键词搜索，结果会标明单个合约、平台明确标记的互斥结果组、关联市场或关系待核验；只有互斥组可以整组评估。\n\n搜索示例：${venue === 'hyperliquid_hip4' ? '/market hip4 [--testnet] 比特币价格' : `/market ${venue} 比特币价格`}`
            : `${venueName}\n${directInput} to enter the venue-specific assessment flow. Search terms to see single contracts, venue-declared exclusive groups, related markets, or unknown relationships. Only explicitly exclusive groups can be assessed together.\n\nSearch example: ${venue === 'hyperliquid_hip4' ? '/market hip4 [--testnet] bitcoin price' : `/market ${venue} bitcoin price`}`,
          {
            inline_keyboard: [
              [
                {
                  text: locale === 'zh' ? '返回平台选择' : 'Choose another venue',
                  callback_data: 'scenario:prediction',
                },
              ],
              [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
            ],
          }
        );
        return new Response('ok');
      }
      const page = navigationPage(callbackData, locale, scenarioNavigationOptions(env, locale));
      if (page) {
        await env.STATE.getByName(String(message.chat.id)).consumePredictionMarketSearchContext(
          message.chat.id,
          Math.floor(Date.now() / 1_000)
        );
        await answerTelegramCallback(env, callback.id);
        await renderNavigationMessage(env, message, page.text, page.replyMarkup);
        return new Response('ok');
      }
      const historyCursorMatch = /^history:next:(\d{1,16}):(\d{1,16})$/.exec(callbackData);
      if (callbackData === 'account:history' || historyCursorMatch) {
        await answerTelegramCallback(env, callback.id);
        try {
          const now = Math.floor(Date.now() / 1_000);
          const before = historyCursorMatch
            ? {
                createdAt: Number(historyCursorMatch[1]),
                recordId: Number(historyCursorMatch[2]),
              }
            : undefined;
          const history = await env.STATE.getByName(
            String(message.chat.id)
          ).listScenarioAssessmentHistory({
            telegramUserId: message.chat.id,
            now,
            ...(before ? { before } : {}),
          });
          const historyPage = assessmentHistoryPage(history, locale);
          await renderNavigationMessage(env, message, historyPage.text, historyPage.replyMarkup);
        } catch {
          await renderNavigationMessage(
            env,
            message,
            locale === 'zh'
              ? '暂时无法读取评估历史，请稍后重试。'
              : 'Assessment history is temporarily unavailable. Please retry later.',
            accountKeyboard(locale)
          );
        }
        return new Response('ok');
      }
      if (callbackData === 'account:reminders') {
        await answerTelegramCallback(env, callback.id);
        try {
          const result = await env.STATE.getByName(
            String(message.chat.id)
          ).listTelegramAssessmentReminders({
            telegramUserId: message.chat.id,
            now: Math.floor(Date.now() / 1_000),
          });
          const reminderPage = assessmentRemindersPage(result.items, locale);
          await renderNavigationMessage(env, message, reminderPage.text, reminderPage.replyMarkup);
        } catch {
          await renderNavigationMessage(
            env,
            message,
            locale === 'zh'
              ? '暂时无法读取提醒，请稍后重试。'
              : 'Reminders are temporarily unavailable. Please retry later.',
            accountKeyboard(locale)
          );
        }
        return new Response('ok');
      }
      const reminderCreateMatch =
        /^reminder:create:(base_lending|hyperliquid_perps|dex_swap|prediction_market):(86400|604800)$/.exec(
          callbackData
        );
      if (reminderCreateMatch) {
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在设置一次性提醒…' : 'Setting your one-time reminder…'
        );
        const reminderId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
          byte.toString(16).padStart(2, '0')
        ).join('');
        const now = Math.floor(Date.now() / 1_000);
        const seconds = Number(reminderCreateMatch[2]);
        const dueAt = now + seconds;
        const scenario = reminderCreateMatch[1] as
          | 'base_lending'
          | 'hyperliquid_perps'
          | 'dex_swap'
          | 'prediction_market';
        try {
          const result = await env.STATE.getByName(
            String(message.chat.id)
          ).createTelegramAssessmentReminder({
            reminderId,
            telegramUserId: message.chat.id,
            scenario,
            locale,
            dueAt,
            now,
          });
          if (!result.created) {
            await sendTelegramMessage(
              env,
              message.chat.id,
              locale === 'zh'
                ? '暂时无法创建提醒：你可能已有 5 条待发送提醒，或已达到 30 天记录上限。可在“账户与设置 → 管理提醒”取消待发送提醒；如果是记录上限，请等旧记录到期后再试。'
                : 'No reminder was created. You may have five pending reminders or have reached the 30-day record limit. Cancel a pending reminder in Account & settings → Reminders, or retry after an older record expires.',
              accountKeyboard(locale)
            );
          } else {
            const due = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
              dateStyle: 'medium',
              timeStyle: 'short',
              timeZone: 'UTC',
            }).format(new Date(dueAt * 1_000));
            await sendTelegramMessage(
              env,
              message.chat.id,
              locale === 'zh'
                ? `已设置一次性重评提醒：${due} UTC。到时我只提醒你重新评估，不会自动读取数据、运行评估或扣积分。`
                : `One-time reassessment reminder set for ${due} UTC. I will only prompt you to reassess; I will not fetch data, run an assessment, or charge credits automatically.`,
              {
                inline_keyboard: [
                  [
                    {
                      text: locale === 'zh' ? '取消此提醒' : 'Cancel this reminder',
                      callback_data: `reminder:cancel:${reminderId}`,
                    },
                  ],
                  [
                    {
                      text: locale === 'zh' ? '管理提醒' : 'Manage reminders',
                      callback_data: 'account:reminders',
                    },
                  ],
                ],
              }
            );
          }
        } catch {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '提醒设置暂时失败，没有创建提醒。请稍后重试。'
              : 'The reminder could not be set, so none was created. Please retry later.'
          );
        }
        return new Response('ok');
      }
      const reminderCancelMatch = /^reminder:cancel:([a-f0-9]{24})$/.exec(callbackData);
      if (reminderCancelMatch) {
        await answerTelegramCallback(env, callback.id);
        try {
          const result = await env.STATE.getByName(
            String(message.chat.id)
          ).cancelTelegramAssessmentReminder({
            reminderId: reminderCancelMatch[1],
            telegramUserId: message.chat.id,
            now: Math.floor(Date.now() / 1_000),
          });
          await sendTelegramMessage(
            env,
            message.chat.id,
            result.cancelled
              ? locale === 'zh'
                ? '已取消此提醒。'
                : 'Reminder cancelled.'
              : locale === 'zh'
                ? '该提醒已发送、已取消或已过期。'
                : 'That reminder was already sent, cancelled, or expired.',
            accountKeyboard(locale)
          );
        } catch {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '无法取消提醒，请从“账户与设置 → 管理提醒”重试。'
              : 'The reminder could not be cancelled. Retry from Account & settings → Reminders.'
          );
        }
        return new Response('ok');
      }
      if (callbackData === 'venue:polymarket') callbackData = 'market:generic:menu';
      else if (callbackData === 'venue:kalshi') callbackData = 'market:kalshi:menu';
      else if (callbackData === 'account:usage' || callbackData === 'account:privacy') {
        await answerTelegramCallback(env, callback.id);
        command = { command: callbackData.endsWith(':usage') ? 'usage' : 'privacy', args: '' };
      }
      if (callbackData === 'language:en' || callbackData === 'language:zh') {
        const selectedLocale = callbackData === 'language:zh' ? 'zh' : 'en';
        if (selectedLocale === locale) {
          await answerTelegramCallback(
            env,
            callback.id,
            selectedLocale === 'zh' ? '当前已是简体中文。' : 'English is already selected.'
          );
          return new Response('ok');
        }
        await env.STATE.getByName(String(message.chat.id)).setLocale(
          message.chat.id,
          selectedLocale
        );
        await answerTelegramCallback(
          env,
          callback.id,
          selectedLocale === 'zh' ? '已切换为简体中文。' : 'Language set to English.'
        );
        await renderNavigationMessage(
          env,
          message,
          homeText(selectedLocale),
          homeKeyboard(selectedLocale)
        );
        return new Response('ok');
      }
      if (callbackData === 'market:generic:menu') {
        await answerTelegramCallback(env, callback.id);
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '直接发送 Polymarket event 或 market 链接；也可用 /check <链接|slug|ID>。Event 会先列出开放的子市场，再选择 Yes/No。报价、费用和余额会先展示，只有你确认后才评估。'
            : 'Send a Polymarket event or market link directly, or use /check <link|slug|ID>. For an event, choose an open market and then Yes/No. The quote, cost, and balance appear before assessment; nothing runs until you confirm.'
        );
        return new Response('ok');
      }
      if (callbackData === 'market:kalshi:menu') {
        await answerTelegramCallback(env, callback.id);
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '发送 Kalshi 市场链接或 /kalshi <ticker> 评估单个合约；使用 /market kalshi <关键词> 搜索单个合约、互斥结果组或关联市场。只有 Kalshi 明确标记为互斥的事件才可整组评估。审核费用并确认后才会运行评估。'
            : 'Send a Kalshi market link or use /kalshi <ticker> to assess one contract; use /market kalshi <terms> to find single contracts, exclusive groups, and related markets. Only events Kalshi explicitly marks as mutually exclusive can be assessed as a group. Review the cost and confirm before assessment.'
        );
        return new Response('ok');
      }
      if (callbackData === 'venue:multi') {
        await answerTelegramCallback(env, callback.id);
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '预测市场评估支持 Polymarket、Kalshi 和 Hyperliquid HIP-4。用 /market <平台> <关键词> 搜索单个合约、平台明确的互斥结果组、关联市场和关系待核验事件；HIP-4 单个 outcome 可用 /hip4 <outcomeId> 选择。只有平台明确声明互斥的结果组可整组评估。费用会先展示，确认后才运行。评估不会预测结果、判断最终结算或执行交易。'
            : 'Prediction-market assessment supports Polymarket, Kalshi, and Hyperliquid HIP-4. Use /market <venue> <terms> to find single contracts, venue-declared exclusive groups, related markets, and unknown relationships. Select a HIP-4 individual outcome with /hip4 <outcomeId>. Only venue-declared exclusive groups can be assessed together. Review the cost before confirming. Assessments do not forecast outcomes, determine final settlement, or execute trades.'
        );
        return new Response('ok');
      }
      const multiSelectMatch = /^multi-select:([a-f0-9]{24})$/.exec(callbackData);
      if (multiSelectMatch) {
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在核对账户和费用。' : 'Checking your account and the price.'
        );
        let account: Awaited<ReturnType<typeof telegramAccountStatus>>;
        try {
          account = await telegramAccountStatus(env, message.chat.id);
        } catch {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '暂时无法核对账户和费用；没有发起评估。请稍后重试。'
              : 'The account and assessment price could not be checked. No assessment was started; please retry later.'
          );
          return new Response('ok');
        }
        if (!account.linked) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '多元市场评估需要绑定 Insight 账户并使用账户积分。绑定后可重新点击此市场选项。'
              : 'Multi-outcome assessment requires a linked Insight account and account credits. Link your account, then click this market again.',
            {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '绑定 Insight 账户' : 'Link Insight account',
                    callback_data: 'account:link',
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            }
          );
          return new Response('ok');
        }
        const cost = account.assessmentCostCredits;
        const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
        if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '暂时无法确认评估价格；没有发起评估。'
              : 'The assessment price could not be verified. No assessment was started.'
          );
          return new Response('ok');
        }
        if (available < cost) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? `本次需要 ${cost} 积分，当前可用 ${available}。没有发起评估；使用 /account 查看账户。`
              : `This assessment needs ${cost} credits; ${available} are available. No assessment was started. Use /account to review your balance.`,
            {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '查看账户' : 'View account',
                    callback_data: 'account:status',
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            }
          );
          return new Response('ok');
        }
        const now = Math.floor(Date.now() / 1_000);
        const quote = await env.STATE.getByName(String(message.chat.id)).prepareMultiOutcomeQuote(
          multiSelectMatch[1]!,
          message.chat.id,
          cost,
          now
        );
        if (!quote) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '此市场选项已过期，请重新搜索。'
              : 'This market choice expired. Search again.'
          );
          return new Response('ok');
        }
        const venueLabel =
          quote.venue === 'polymarket'
            ? 'Polymarket'
            : quote.venue === 'kalshi'
              ? 'Kalshi'
              : 'Hyperliquid HIP-4';
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? `请审核多元市场评估\n${venueLabel} · ${quote.network}\n${safeField(quote.title, 220)}\n候选结果：${quote.candidateCount ?? '由评估端核验'}\n费用：${quote.cost} 积分 · 当前可用：${available}\n确认截止（UTC）：${new Date(quote.expiresAt * 1_000).toISOString()}\n此确认页不提供个别结果报价。确认后才读取已接入的数据并扣费；结果中的报价、覆盖范围和未知项以实际返回为准。此流程不预测结果或执行交易。`
            : `Review multi-outcome assessment\n${venueLabel} · ${quote.network}\n${safeField(quote.title, 220)}\nCandidate outcomes: ${quote.candidateCount ?? 'verified during assessment'}\nCost: ${quote.cost} credits · available: ${available}\nConfirm by (UTC): ${new Date(quote.expiresAt * 1_000).toISOString()}\nThis confirmation page does not show individual outcome quotes. Connected data are read and credits charged only after confirmation; quote availability, coverage, and unknowns are shown from the returned assessment. This does not forecast outcomes or execute trades.`,
          {
            inline_keyboard: [
              [
                {
                  text:
                    locale === 'zh'
                      ? `确认评估（${quote.cost} 积分）`
                      : `Confirm (${quote.cost} credits)`,
                  callback_data: `multi-confirm:${multiSelectMatch[1]}`,
                },
              ],
              [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
            ],
          }
        );
        return new Response('ok');
      }
      const multiPageMatch = /^multi-page:([a-f0-9]{24})$/.exec(callbackData);
      if (multiPageMatch) {
        multiPageToken = multiPageMatch[1]!;
        command = { command: 'multi', args: '' };
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在读取下一页。' : 'Loading the next page.'
        );
      }
      const marketSearchPageMatch = /^market-search-page:([a-f0-9]{24})$/.exec(callbackData);
      if (marketSearchPageMatch) {
        marketSearchPageToken = marketSearchPageMatch[1]!;
        command = { command: 'market', args: '' };
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在读取下一页事件。' : 'Loading the next page of events.'
        );
      }
      const hip4PageMatch = /^hip4-page:([a-f0-9]{24})$/.exec(callbackData);
      if (hip4PageMatch) {
        const page = await env.STATE.getByName(
          String(message.chat.id)
        ).consumeMultiOutcomeSearchPage(
          hip4PageMatch[1]!,
          message.chat.id,
          Math.floor(Date.now() / 1_000)
        );
        const question = page && /^hip4-question:(0|[1-9][0-9]{0,11})$/.exec(page.query);
        if (
          !page ||
          page.venue !== 'hyperliquid_hip4' ||
          !question ||
          !/^(0|[1-9][0-9]{0,2})$/.test(page.cursor)
        ) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? 'outcome 列表已过期，请重新搜索。'
              : 'This outcome list expired. Search again.'
          );
          return new Response('ok');
        }
        hip4QuestionRequest = {
          questionId: Number(question[1]),
          network: page.network,
          offset: Number(page.cursor),
        };
        command = {
          command: 'hip4',
          args: `${question[1]}${page.network === 'testnet' ? ' --testnet' : ''}`,
        };
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在读取更多 outcome。' : 'Loading more outcomes.'
        );
      }
      const multiConfirmMatch = /^multi-confirm:([a-f0-9]{24})$/.exec(callbackData);
      if (multiConfirmMatch) {
        multiConfirmToken = multiConfirmMatch[1]!;
        command = { command: 'multi', args: 'confirm' };
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '正在核对报价并评估。'
            : 'Checking the quote and starting the assessment.'
        );
      }
      const marketEventSelectMatch = /^market-event-select:([a-f0-9]{24})$/.exec(callbackData);
      const hip4SideMatch = /^hip4-side:(mainnet|testnet):([1-9][0-9]{0,9}):([01])$/.exec(
        callbackData
      );
      if (marketEventSelectMatch) {
        const state = env.STATE.getByName(String(message.chat.id));
        const selection = await state.consumePredictionMarketEventSelection(
          marketEventSelectMatch[1]!,
          message.chat.id,
          Math.floor(Date.now() / 1_000)
        );
        if (!selection) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '事件选项已过期，请重新搜索。'
              : 'This event choice expired. Search again.'
          );
          return new Response('ok');
        }
        if (selection.venue === 'polymarket') {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh' ? '正在读取事件和候选市场。' : 'Loading the event and its markets.'
          );
          command = { command: 'check', args: selection.eventId };
        } else if (selection.venue === 'kalshi') {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh' ? '正在读取事件合约。' : 'Loading event contracts.'
          );
          try {
            const event = await fetchKalshiEventChoice(selection.eventId);
            const now = Math.floor(Date.now() / 1_000);
            const eventToken = randomStateToken();
            const marketChoices = event.markets.map((market) => ({
              id: market.ticker,
              slug: market.ticker,
              question: market.title,
              label: market.title,
            }));
            await state.createEventMarketSelection(
              eventToken,
              message.chat.id,
              event.eventTicker,
              event.title,
              marketChoices,
              now + 600,
              now,
              'kalshi'
            );
            let groupToken: string | null = null;
            if (event.mutuallyExclusive === true) {
              groupToken = randomStateToken();
              await state.createMultiOutcomeSelections(
                message.chat.id,
                [
                  {
                    token: groupToken,
                    venue: 'kalshi',
                    network: 'mainnet',
                    groupId: event.eventTicker,
                    title: event.title,
                    candidateCount: null,
                    expiresAt: now + 300,
                  },
                ],
                now
              );
            }
            const page = await state.getEventMarketSelectionPage(
              eventToken,
              message.chat.id,
              0,
              now
            );
            if (!page) throw new Error('KALSHI_EVENT_MARKET_PAGE_INVALID');
            const relation =
              event.mutuallyExclusive === true
                ? locale === 'zh'
                  ? 'Kalshi 明确将本事件标记为互斥结果组。'
                  : 'Kalshi explicitly marks this event as mutually exclusive.'
                : event.mutuallyExclusive === false
                  ? locale === 'zh'
                    ? 'Kalshi 未将本事件标记为互斥；以下合约需逐个评估。'
                    : 'Kalshi does not mark this event as mutually exclusive; assess contracts individually.'
                  : locale === 'zh'
                    ? '平台没有提供互斥关系标记；以下合约需逐个评估。'
                    : 'The venue does not provide an exclusivity marker; assess contracts individually.';
            await sendTelegramMessage(
              env,
              message.chat.id,
              locale === 'zh'
                ? `${safeField(event.title, 220)}\n${event.markets.length} 个开放 YES/NO 合约。${relation}选择一个合约查看报价与费用。`
                : `${safeField(event.title, 220)}\n${event.markets.length} open YES/NO contracts. ${relation}Choose one contract to review its quote and cost.`,
              eventMarketSelectionKeyboard(
                eventToken,
                page.page,
                page.pageCount,
                page.markets,
                locale,
                groupToken
              )
            );
          } catch {
            await sendTelegramMessage(
              env,
              message.chat.id,
              locale === 'zh'
                ? '暂时无法读取该 Kalshi 事件的开放合约。没有发起评估；请直接发送具体市场 ticker。'
                : 'The open contracts for this Kalshi event could not be loaded. No assessment was started; send a specific market ticker instead.'
            );
          }
          return new Response('ok');
        } else if (selection.venue === 'hyperliquid_hip4') {
          await answerTelegramCallback(
            env,
            callback.id,
            selection.relationship === 'mutually_exclusive'
              ? locale === 'zh'
                ? '正在读取该问题的 outcome 合约。'
                : 'Loading this question’s outcome contracts.'
              : locale === 'zh'
                ? '正在读取 outcome 两侧。'
                : 'Loading both outcome sides.'
          );
          if (selection.relationship === 'mutually_exclusive') {
            const questionId = Number(selection.eventId);
            if (!Number.isSafeInteger(questionId) || questionId < 0) {
              await sendTelegramMessage(env, message.chat.id, 'This HIP-4 question is invalid.');
              return new Response('ok');
            }
            hip4QuestionRequest = { questionId, network: selection.network, offset: 0 };
            command = {
              command: 'hip4',
              args: `${questionId}${selection.network === 'testnet' ? ' --testnet' : ''}`,
            };
          } else {
            command = {
              command: 'hip4',
              args: `${selection.eventId}${selection.network === 'testnet' ? ' --testnet' : ''}`,
            };
          }
        }
      }
      if (hip4SideMatch) {
        const outcomeId = Number(hip4SideMatch[2]);
        if (!Number.isSafeInteger(outcomeId) || outcomeId > 1_000_000_000) {
          await answerTelegramCallback(env, callback.id, 'Invalid HIP-4 outcome selection.');
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在核对报价、费用和余额。' : 'Checking the quote, price, and balance.'
        );
        command = {
          command: 'hip4',
          args: `${outcomeId}${hip4SideMatch[1] === 'testnet' ? ' --testnet' : ''} --side ${hip4SideMatch[3]}`,
        };
      }
      const kalshiSelectMatch = /^kalshi-select:([a-f0-9]{24}):(yes|no)$/.exec(callbackData);
      if (kalshiSelectMatch) {
        const selection = await env.STATE.getByName(
          String(message.chat.id)
        ).consumeKalshiMarketSelection(
          kalshiSelectMatch[1]!,
          message.chat.id,
          kalshiSelectMatch[2] as 'yes' | 'no',
          Math.floor(Date.now() / 1_000)
        );
        if (!selection) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '市场选项已过期，请重新发送链接。'
              : 'The market choice expired. Send the link again.'
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '正在读取报价和账户信息。' : 'Checking the quote and account.'
        );
        command = { command: 'kalshi', args: selection.ticker + ' ' + selection.side };
      }
      const eventPageMatch = /^market:event:([a-f0-9]{24}):page:([0-9]{1,2})$/.exec(callbackData);
      const eventMarketMatch = /^market:event:([a-f0-9]{24}):select:([0-9]{1,2}):([0-7])$/.exec(
        callbackData
      );
      if (eventPageMatch || eventMarketMatch) {
        const token = (eventPageMatch ?? eventMarketMatch)![1]!;
        const state = env.STATE.getByName(String(message.chat.id));
        const now = Math.floor(Date.now() / 1_000);
        if (eventMarketMatch) {
          const market = await state.consumeEventMarketSelection(
            token,
            message.chat.id,
            Number(eventMarketMatch[2]),
            Number(eventMarketMatch[3]),
            now
          );
          if (!market) {
            await answerTelegramCallback(
              env,
              callback.id,
              locale === 'zh'
                ? '候选项已过期，请重新发送 event 链接。'
                : 'These market choices expired. Send the event link again.'
            );
            return new Response('ok');
          }
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '已选择市场，正在读取 Yes/No 选项。'
              : 'Market selected. Loading its Yes/No outcomes.'
          );
          command =
            market.venue === 'kalshi'
              ? { command: 'kalshi', args: market.id }
              : { command: 'check', args: market.id };
        } else {
          const page = await state.getEventMarketSelectionPage(
            token,
            message.chat.id,
            Number(eventPageMatch![2]),
            now
          );
          if (!page) {
            await answerTelegramCallback(
              env,
              callback.id,
              locale === 'zh'
                ? '候选项已过期，请重新发送 event 链接。'
                : 'These market choices expired. Send the event link again.'
            );
            return new Response('ok');
          }
          await answerTelegramCallback(env, callback.id);
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? `${safeField(page.eventTitle, 220)}\n选择一个开放的合约（第 ${page.page + 1}/${page.pageCount} 页），然后选择 Yes 或 No。`
              : `${safeField(page.eventTitle, 220)}\nChoose an open contract (page ${page.page + 1} of ${page.pageCount}), then choose Yes or No.`,
            eventMarketSelectionKeyboard(token, page.page, page.pageCount, page.markets, locale)
          );
          return new Response('ok');
        }
      }
      if (callbackData.startsWith('market:select:')) {
        const match = /^market:select:([a-f0-9]{24}):([01])$/.exec(callbackData);
        const selection = match
          ? await env.STATE.getByName(String(message.chat.id)).consumeMarketSelection(
              match[1]!,
              message.chat.id,
              Number(match[2]),
              Math.floor(Date.now() / 1_000)
            )
          : null;
        if (!selection) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '市场选项已过期，请重新选择。'
              : 'The market options expired. Please choose again.'
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '正在读取当前报价和账户信息。'
            : 'Checking the current quote and account.'
        );
        command = {
          command: 'check',
          args: `${selection.marketId} ${JSON.stringify(selection.outcome)}`,
        };
      } else if (callbackData === 'market:btc:menu') {
        await answerTelegramCallback(env, callback.id);
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '选择要评估的方向。点击后会生成新报价；在确认前不会发起评估或扣除积分。'
            : 'Choose a side to assess. This creates a fresh quote; no assessment or credit charge happens until you confirm.',
          localizedMarketSideKeyboard(locale)
        );
        return new Response('ok');
      }
      if (callbackData === 'menu:cancel') {
        await answerTelegramCallback(env, callback.id, 'Cancelled.');
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '已取消，没有发起评估。准备好后使用 /menu。'
            : 'Cancelled. No assessment was requested. Use /menu whenever you are ready.',
          localizedMenu(locale, env)
        );
        return new Response('ok');
      }
      if (
        callbackData === 'account:link' ||
        callbackData === 'account:status' ||
        callbackData === 'account:service-status' ||
        callbackData === 'account:support'
      ) {
        await answerTelegramCallback(env, callback.id);
        const callbackCommand: BotCommand =
          callbackData === 'account:link'
            ? 'link'
            : callbackData === 'account:service-status'
              ? 'status'
              : callbackData === 'account:support'
                ? 'support'
                : 'account';
        command = { command: callbackCommand, args: '' };
      } else if (callbackData.startsWith('scene-unavailable:')) {
        await answerTelegramCallback(env, callback.id);
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '此场景的安全表单当前未配置；没有读取实时数据。请使用 /menu 查看可用入口。'
            : 'The secure form for this scene is not configured. No live data was read. Use /menu for available entry points.',
          localizedMenu(locale, env)
        );
        return new Response('ok');
      } else if (callbackData.startsWith('scene:')) {
        const target: TelegramScenario | null =
          callbackData === 'scene:base_lending'
            ? 'base_lending'
            : callbackData === 'scene:hyperliquid_perps'
              ? 'hyperliquid_perps'
              : callbackData === 'scene:dex_swap'
                ? 'dex_swap'
                : null;
        if (!target) {
          await answerTelegramCallback(env, callback.id, 'Unknown scenario.');
          return new Response('ok');
        }
        const url = scenarioMiniAppUrl(env, target, locale);
        if (!url) {
          await answerTelegramCallback(env, callback.id);
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '此场景的安全表单当前未配置；没有读取实时数据。'
              : 'The secure form for this scene is not configured. No live data was read.'
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '正在核对账户和本次积分费用。'
            : 'Checking account access and the current credit price.'
        );
        let account: Awaited<ReturnType<typeof telegramAccountStatus>>;
        try {
          account = await telegramAccountStatus(env, message.chat.id);
        } catch {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '暂时无法核对账户或场景价格，没有打开表单或读取场景数据。请稍后重试。'
              : 'The account or scene price could not be checked. The form was not opened and no scene data was read; please retry later.',
            localizedMenu(locale, env)
          );
          return new Response('ok');
        }
        const cost = account.scenarioAssessmentCostCredits;
        const sceneName =
          target === 'base_lending'
            ? locale === 'zh'
              ? '借贷'
              : 'lending'
            : target === 'hyperliquid_perps'
              ? locale === 'zh'
                ? '永续合约'
                : 'perpetuals'
              : locale === 'zh'
                ? 'DEX Swap'
                : 'DEX swap';
        if (!Number.isSafeInteger(cost) || !cost || cost < 1) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? `已选择 ${sceneName} 评估，但无法确认当前价格；未打开表单或读取数据。请稍后重试。`
              : `You selected ${sceneName}, but its current price could not be verified. The form was not opened and no data was read; please retry later.`,
            localizedMenu(locale, env)
          );
          return new Response('ok');
        }
        if (!account.linked) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? `本次 Insight ${sceneName} 检查需要绑定账户并使用自己的积分。价格：${cost} 积分/次。先绑定后再填写参数；确认前仍会重新核对价格和余额。`
              : `This Insight ${sceneName} check requires a linked account and your own credits. Price: ${cost} credits per assessment. Link first, then enter the inputs; price and balance will be checked again before final confirmation.`,
            {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '绑定 Insight 账户' : 'Link Insight account',
                    callback_data: 'account:link',
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            }
          );
          return new Response('ok');
        }
        if (!Number.isSafeInteger(account.balance) || !Number.isSafeInteger(account.frozen)) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '账户余额暂时无法核对；没有打开表单或读取场景数据。请稍后重试。'
              : 'The account balance could not be verified. The form was not opened and no scene data was read; please retry later.',
            localizedMenu(locale, env)
          );
          return new Response('ok');
        }
        const available = Math.max(0, account.balance! - account.frozen!);
        if (available < cost) {
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? `本次 Insight ${sceneName} 检查需要 ${cost} 积分，当前可用 ${available}。暂不打开表单；使用 /account 查看账户和充值入口。`
              : `This Insight ${sceneName} check needs ${cost} credits; ${available} are available. The form was not opened. Use /account to review your account and billing options.`,
            {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '查看账户' : 'View account',
                    callback_data: 'account:status',
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            }
          );
          return new Response('ok');
        }
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? `服务：Insight ${sceneName} 只读检查\n本次价格：${cost} 积分 · 当前可用：${available}\n\n先填写必要参数。提交后，Bot 会再次核对费用和余额并展示确认卡；只有你再次确认后才读取本次评估所需的最新数据。不会连接钱包、授权、签名或提交交易。`
            : `Service: Insight ${sceneName} read-only check\nCurrent price: ${cost} credits · available: ${available}\n\nEnter only the required inputs. After submission, the bot checks price and balance again and shows a confirmation card. Fresh assessment data is read only after that final confirmation. No wallet connection, authorization, signing, or transaction submission.`,
          scenarioFormKeyboard(target, url, locale)
        );
        return new Response('ok');
      } else if (callbackData.startsWith('scenario-confirm:')) {
        const token = callbackData.slice('scenario-confirm:'.length);
        if (!/^[a-f0-9]{24}$/.test(token)) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh' ? '确认无效。' : 'Invalid confirmation.'
          );
          return new Response('ok');
        }
        const state = env.STATE.getByName(String(message.chat.id));
        const defaultScenarioUrl = scenarioMiniAppUrl(env, 'base_lending', locale);
        const addressStep = await state.confirmScenarioAccountRead(
          token,
          message.chat.id,
          Math.floor(Date.now() / 1000)
        );
        if (addressStep) {
          const addressScenario =
            addressStep.scenario === 'base_lending' || addressStep.scenario === 'hyperliquid_perps'
              ? addressStep.scenario
              : null;
          if (!addressScenario || !defaultScenarioUrl) {
            state.releaseScenarioAccountRead(token, message.chat.id, Math.floor(Date.now() / 1000));
            await answerTelegramCallback(
              env,
              callback.id,
              locale === 'zh'
                ? '场景表单暂不可用。'
                : 'The scenario form is temporarily unavailable.'
            );
            await sendTelegramMessage(
              env,
              message.chat.id,
              locale === 'zh'
                ? '暂时无法安全打开地址表单。未发起评估；请稍后重试。'
                : 'The address form could not be opened safely. No assessment was started; please retry later.'
            );
            return new Response('ok');
          }
          const url = new URL(defaultScenarioUrl);
          url.searchParams.set('scenario', addressScenario);
          url.searchParams.set('accountReadToken', token);
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '已确认，请输入本次读取的公开地址。'
              : 'Confirmed. Enter a public address for this one-time read.'
          );
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '已确认评估。请在 Mini App 中重新输入公开地址；Bot 不会在确认报价中保存地址。地址只用于本次读取。'
              : 'Assessment confirmed. Re-enter the public address in the Mini App. The bot does not store it in the confirmation quote; it is used only for this read.',
            scenarioFormKeyboard(addressScenario, url.toString(), locale)
          );
          return new Response('ok');
        }
        confirmedScenario = await state.consumeScenarioQuote(
          token,
          message.chat.id,
          Math.floor(Date.now() / 1000)
        );
        if (!confirmedScenario) {
          await answerTelegramCallback(env, callback.id);
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '此确认已过期或已使用。请重新打开场景表单并核对新价格。'
              : 'This confirmation expired or was used. Reopen the scenario form to review a fresh price.',
            localizedMenu(locale, env)
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '已确认，正在读取当前数据并评估。'
            : 'Confirmed. Reading current data and assessing.'
        );
        command = { command: 'scenario-run', args: '' };
      } else if (callbackData.startsWith('evidence-confirm:')) {
        const token = callbackData.slice('evidence-confirm:'.length);
        if (!/^[a-f0-9]{24}$/.test(token)) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh' ? '确认无效。' : 'Invalid confirmation.'
          );
          return new Response('ok');
        }
        const state = env.STATE.getByName(String(message.chat.id));
        confirmedEvidence = await state.consumeEvidenceQuote(
          token,
          message.chat.id,
          Math.floor(Date.now() / 1000)
        );
        if (!confirmedEvidence) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '此确认已过期或已使用，请重新准备。'
              : 'This confirmation expired or was used. Please prepare it again.'
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '已确认，正在获取并验证 BLS 来源证据。'
            : 'Confirmed. Collecting and verifying BLS source evidence.'
        );
        command = { command: 'evidence', args: confirmedEvidence.marketId };
      } else if (callbackData.startsWith('confirm:')) {
        const token = callbackData.slice('confirm:'.length);
        if (!/^[a-f0-9]{24}$/.test(token)) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '确认按钮无效，请重新开始。'
              : 'This confirmation is invalid. Please start again.'
          );
          return new Response('ok');
        }
        const state = env.STATE.getByName(String(message.chat.id));
        confirmedAssessment = await state.consumeAssessmentQuote(
          token,
          message.chat.id,
          Math.floor(Date.now() / 1000)
        );
        if (!confirmedAssessment) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '此确认已使用或已过期，请重新报价。'
              : 'This confirmation was used or expired. Please request a fresh quote.'
          );
          return new Response('ok');
        }
        confirmationReceivedAtMs = Date.now();
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '已确认，正在评估。' : 'Confirmed. Assessment is starting.'
        );
        command = {
          command: 'check',
          args: `${confirmedAssessment.slug} ${confirmedAssessment.side}`,
        };
      } else if (callbackData.startsWith('kalshi-confirm:')) {
        const token = callbackData.slice('kalshi-confirm:'.length);
        if (!/^[a-f0-9]{24}$/.test(token)) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '确认按钮无效，请重新开始。'
              : 'This confirmation is invalid. Please start again.'
          );
          return new Response('ok');
        }
        const quote = await env.STATE.getByName(String(message.chat.id)).consumeAssessmentQuote(
          token,
          message.chat.id,
          Math.floor(Date.now() / 1_000)
        );
        if (!quote || !['yes', 'no'].includes(quote.side)) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '此确认已使用或过期，请重新报价。'
              : 'This confirmation was used or expired. Request a fresh quote.'
          );
          return new Response('ok');
        }
        confirmedKalshi = {
          ticker: quote.slug,
          side: quote.side as 'yes' | 'no',
          cost: quote.cost,
          referencePrice: quote.referencePrice,
          tickSize: quote.tickSize,
        };
        confirmationReceivedAtMs = Date.now();
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '已确认，正在评估。' : 'Confirmed. Assessment is starting.'
        );
        command = { command: 'kalshi', args: quote.slug + ' ' + quote.side };
      } else if (callbackData.startsWith('hip4-confirm:')) {
        const token = callbackData.slice('hip4-confirm:'.length);
        const quote = /^[a-f0-9]{24}$/.test(token)
          ? await env.STATE.getByName(String(message.chat.id)).consumeAssessmentQuote(
              token,
              message.chat.id,
              Math.floor(Date.now() / 1_000)
            )
          : null;
        const outcomeId =
          quote && /^(0|[1-9][0-9]{0,11})$/.test(quote.slug) ? Number(quote.slug) : NaN;
        const sideMatch = quote ? /^(?:(testnet):)?side_([01])$/.exec(quote.side) : null;
        if (
          !quote ||
          !Number.isSafeInteger(outcomeId) ||
          outcomeId < 1 ||
          outcomeId > 1_000_000_000 ||
          !sideMatch
        ) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? 'HIP-4 确认已使用或过期，请重新读取报价。'
              : 'This HIP-4 confirmation expired or was used. Request a fresh quote.'
          );
          return new Response('ok');
        }
        confirmedHip4Quote = {
          outcomeId,
          network: sideMatch[1] ? 'testnet' : 'mainnet',
          sideIndex: Number(sideMatch[2]) as 0 | 1,
          cost: quote.cost,
          referencePrice: quote.referencePrice,
        };
        confirmationReceivedAtMs = Date.now();
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '已确认，正在重新读取盘口并评估。'
            : 'Confirmed. Refreshing the books and assessing.'
        );
        command = {
          command: 'hip4',
          args: `${confirmedHip4Quote.outcomeId}${confirmedHip4Quote.network === 'testnet' ? ' --testnet' : ''} --side ${confirmedHip4Quote.sideIndex}`,
        };
      } else if (callbackData === 'market:btc:up' || callbackData === 'market:btc:down') {
        const side = callbackData.endsWith(':up') ? 'up' : 'down';
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '正在获取当前价格和账户信息。'
            : 'Checking the current price and account.'
        );
        command = { command: 'check', args: `btc ${side}` };
      } else if (
        multiPageMatch ||
        multiConfirmMatch ||
        marketSearchPageMatch ||
        marketEventSelectMatch ||
        hip4PageMatch ||
        hip4SideMatch
      ) {
        // These callbacks continue through the same bounded reservation path as /multi.
      } else if (kalshiSelectMatch) {
        // The selected Kalshi side has already been validated above.
      } else {
        await answerTelegramCallback(
          env,
          callback.id,
          'This button has expired. Use /start for a fresh menu.'
        );
        return new Response('ok');
      }
    }
    if (!command) {
      const candidate = messageText.trim();
      if (
        message.chat.id > 0 &&
        allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS) &&
        candidate.length > 0 &&
        candidate.length <= 120 &&
        !candidate.startsWith('/') &&
        !/^https?:\/\//i.test(candidate)
      ) {
        const context = await env.STATE.getByName(
          String(message.chat.id)
        ).consumePredictionMarketSearchContext(message.chat.id, Math.floor(Date.now() / 1_000));
        if (context) {
          const venue = context.venue === 'hyperliquid_hip4' ? 'hip4' : context.venue;
          command = {
            command: 'market',
            args: `${venue}${context.network === 'testnet' ? ' --testnet' : ''} ${candidate}`,
          };
        }
      }
    }
    if (
      command &&
      !callback &&
      message.chat.id > 0 &&
      allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)
    ) {
      await env.STATE.getByName(String(message.chat.id)).consumePredictionMarketSearchContext(
        message.chat.id,
        Math.floor(Date.now() / 1_000)
      );
    }
    if (!command) {
      const candidate = messageText.trim();
      if (
        message.chat.id > 0 &&
        allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS) &&
        candidate.length <= 2_000 &&
        /^https?:\/\//i.test(candidate)
      ) {
        let host = '';
        try {
          host = new URL(candidate).hostname.toLowerCase();
        } catch {
          /* respond with the safe supported-entry guidance below */
        }
        const supportedHost = [
          'polymarket.com',
          'www.polymarket.com',
          'kalshi.com',
          'www.kalshi.com',
        ].includes(host);
        await sendTelegramMessage(
          env,
          message.chat.id,
          supportedHost
            ? locale === 'zh'
              ? '这个链接路径不在已审核范围内。请发送 Polymarket event/market 或 Kalshi markets 链接，或使用 /menu 选择场景；未读取链接内容。'
              : 'This link path is outside the reviewed routes. Send a Polymarket event/market or Kalshi markets link, or use /menu. The link was not fetched.'
            : locale === 'zh'
              ? '为保护账户，Bot 只解析已审核的 Polymarket 和 Kalshi 市场链接。HIP-4 请用 /market hip4 <关键词> 搜索，或用 /hip4 <outcomeId> 选择；此链接未被访问。'
              : 'For account safety, the bot only parses reviewed Polymarket and Kalshi market links. HIP-4 is reached through /market hip4 <terms> or /hip4 <outcomeId>; this link was not visited.',
          localizedMenu(locale, env)
        );
      }
      return new Response('ok');
    }
    if (!allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)) {
      if (message.chat.id > 0 && command.command === 'start') {
        console.warn(JSON.stringify({ event: 'telegram_chat_not_allowlisted', command: 'start' }));
        await sendTelegramMessage(
          env,
          message.chat.id,
          privateBetaStartMessage(locale, message.chat.id)
        );
      }
      return new Response('ok');
    }
    if (
      (command.command === 'start' ||
        command.command === 'help' ||
        command.command === 'menu' ||
        command.command === 'usage' ||
        command.command === 'status' ||
        command.command === 'support' ||
        command.command === 'privacy' ||
        command.command === 'cancel' ||
        command.command === 'language') &&
      message.chat.id <= 0
    ) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        locale === 'zh'
          ? '请在与 Bot 的私聊中查看账户并发起评估。'
          : 'Open a private chat with the bot to view your account and request assessments.'
      );
      return new Response('ok');
    }
    if (
      (command.command === 'link' ||
        command.command === 'unlink' ||
        command.command === 'account' ||
        command.command === 'lending' ||
        command.command === 'perp' ||
        command.command === 'swap' ||
        command.command === 'kalshi' ||
        command.command === 'hip4' ||
        command.command === 'multi' ||
        command.command === 'market') &&
      message.chat.id <= 0
    ) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        locale === 'zh'
          ? '账户绑定、积分和场景评估仅支持在 Bot 私聊中使用。'
          : 'Account linking, credits, and scenario assessments are available only in a private chat.'
      );
      return new Response('ok');
    }
    if (
      (command.command === 'check' ||
        command.command === 'kalshi' ||
        command.command === 'hip4' ||
        command.command === 'multi' ||
        command.command === 'market' ||
        command.command === 'evidence' ||
        command.command === 'evidence-record') &&
      message.chat.id <= 0
    ) {
      await sendTelegramMessage(
        env,
        message.chat.id,
        locale === 'zh'
          ? '预测市场评估和来源证据仅支持在 Bot 私聊中使用。'
          : 'Prediction-market assessments and source evidence are available only in a private chat.'
      );
      return new Response('ok');
    }

    if (command.command === 'start' && command.args === 'account_link') {
      command = { command: 'link', args: '' };
    }

    const checkArgs =
      command.command === 'check' ? parseCheckArgs(command.args) : { market: null, outcome: null };
    const requestedMarket = checkArgs.market;
    const requestedSide = checkArgs.outcome;
    const normalizedMarket = requestedMarket ? polymarketReference(requestedMarket) : null;
    const requestedReference =
      requestedMarket && /^(btc|bitcoin)$/i.test(requestedMarket)
        ? {
            kind: 'market' as const,
            value: assessableBtcPriceContractSlug(),
            allowEventFallback: false,
          }
        : normalizedMarket;
    const requestedSlug = requestedReference?.value ?? null;
    const kalshiArgs =
      command.command === 'kalshi' ? command.args.split(/\s+/).filter(Boolean) : [];
    const kalshiTicker =
      kalshiArgs.length >= 1 && kalshiArgs.length <= 2
        ? (() => {
            try {
              return kalshiTickerFromReference(kalshiArgs[0]!);
            } catch {
              return null;
            }
          })()
        : null;
    const kalshiSide =
      kalshiArgs.length === 2 && ['yes', 'no'].includes(kalshiArgs[1]!.toLowerCase())
        ? (kalshiArgs[1]!.toLowerCase() as 'yes' | 'no')
        : null;
    const validKalshiInput =
      command.command === 'kalshi' &&
      Boolean(kalshiTicker) &&
      (kalshiArgs.length === 1 || kalshiSide !== null);
    const validMarketLookup =
      command.command === 'check' && Boolean(requestedReference && !requestedSide);
    const validCheck =
      command.command === 'check' &&
      requestedReference?.kind === 'market' &&
      Boolean(
        requestedSlug &&
        requestedSide &&
        requestedSide.trim().length <= 100 &&
        !/[\u0000-\u001f\u007f]/.test(requestedSide) &&
        requestedSide.trim()
      );
    const evidenceArgs =
      command.command === 'evidence' ? command.args.split(/\s+/).filter(Boolean) : [];
    const [requestedMarketId, ...extraEvidenceArgs] = evidenceArgs;
    const validEvidence =
      command.command === 'evidence' &&
      Boolean(
        requestedMarketId &&
        !extraEvidenceArgs.length &&
        requestedMarketId.length <= 100 &&
        /^[a-z0-9][a-z0-9_-]*$/i.test(requestedMarketId)
      );
    const evidenceRecordArgs =
      command.command === 'evidence-record' ? command.args.split(/\s+/).filter(Boolean) : [];
    const [requestedEvidenceRecordId, ...extraEvidenceRecordArgs] = evidenceRecordArgs;
    const validEvidenceRecord =
      command.command === 'evidence-record' &&
      Boolean(
        requestedEvidenceRecordId &&
        !extraEvidenceRecordArgs.length &&
        /^\d{1,16}$/.test(requestedEvidenceRecordId) &&
        Number.isSafeInteger(Number(requestedEvidenceRecordId))
      );
    const scenarioCommand =
      miniAppPayload ??
      (command.command === 'lending' || command.command === 'perp' || command.command === 'swap'
        ? parseScenarioCommand(command.command, command.args)
        : null);
    const multiSearchRequest =
      command.command === 'multi' ? parseMultiOutcomeSearchArgs(command.args) : null;
    const marketSearchRequest =
      command.command === 'market' ? parseMultiOutcomeSearchArgs(command.args) : null;
    const hip4CommandRequest =
      command.command === 'hip4' ? parseHip4OutcomeArgs(command.args) : null;
    const validMultiOutcomeRequest = Boolean(
      multiSearchRequest || multiPageToken || multiConfirmToken
    );
    const validPredictionMarketRequest = Boolean(marketSearchRequest || marketSearchPageToken);
    const validHip4Request = Boolean(
      hip4CommandRequest || confirmedHip4Quote || hip4QuestionRequest
    );
    const object = env.STATE.getByName(String(message.chat.id));
    const reservation = await object.reserveUpdate(
      update.update_id,
      Math.floor(Date.now() / 1000),
      validCheck ||
        validMarketLookup ||
        validEvidence ||
        validKalshiInput ||
        validMultiOutcomeRequest ||
        validPredictionMarketRequest ||
        validHip4Request ||
        command.command === 'scenario-run' ||
        Boolean(scenarioCommand)
        ? 'check'
        : 'other'
    );
    if (reservation === 'duplicate') return new Response('ok');
    if (reservation === 'in_progress')
      return new Response('update is still being processed', { status: 503 });
    const shareStart =
      command.command === 'start' ? parseInsightTelegramShareStartSource(command.args) : null;
    if (command.command === 'start') {
      try {
        const attribution = await object.recordTelegramStartAttribution({
          updateId: update.update_id,
          telegramUserId: message.from?.id ?? message.chat.id,
          source: shareStart?.source ?? 'direct',
          now: Math.floor(Date.now() / 1_000),
          isPrivateChat: message.chat.id > 0 && message.from?.id === message.chat.id,
        });
        if (attribution.isFirstStart && attribution.source !== 'direct') {
          console.warn(
            JSON.stringify({
              event: 'telegram_share_referral_started',
              source: attribution.source,
            })
          );
        }
      } catch {
        console.warn(JSON.stringify({ event: 'telegram_share_referral_attribution_failed' }));
      }
    }
    let reply: string | null = null;
    let replyMarkup: Record<string, unknown> | undefined;
    let evidenceDocument: { recordId: number; value: unknown } | undefined;
    let expandableAssessmentResult = false;
    let reservedFreeTrial = false;
    let reservedSponsoredBudget = false;
    let successfulPolymarketAssessment = false;
    let linkedAssessmentForRefund: {
      telegramUserId: number;
      updateId: number;
      product?: 'source_evidence';
    } | null = null;
    if (reservation === 'rate_limited') {
      reply =
        locale === 'zh'
          ? `已达到请求上限：每个聊天滚动 1 小时内最多 ${MAX_SCENARIO_REQUESTS_PER_HOUR} 次场景或来源证据评估请求，滚动 1 天内最多 ${MAX_SCENARIO_REQUESTS_PER_DAY} 次。请稍后再试。`
          : `Request limit reached: each chat can make up to ${MAX_SCENARIO_REQUESTS_PER_HOUR} scenario or source-evidence requests in any rolling hour and ${MAX_SCENARIO_REQUESTS_PER_DAY} in any rolling day. Please try again later.`;
    } else if (command.command === 'market') {
      if (marketSearchRequest || marketSearchPageToken) {
        try {
          const now = Math.floor(Date.now() / 1_000);
          const pageRequest = marketSearchPageToken
            ? await object.consumeMultiOutcomeSearchPage(
                marketSearchPageToken,
                message.chat.id,
                now
              )
            : null;
          if (marketSearchPageToken && !pageRequest)
            throw new Error('MARKET_DISCOVERY_CURSOR_EXPIRED');
          const request = marketSearchRequest ?? {
            venue: pageRequest!.venue,
            network: pageRequest!.network,
            query: pageRequest!.query,
          };
          const page = await discoverPredictionMarketEvents(
            env,
            message.chat.id,
            request,
            pageRequest?.cursor
          );
          const searchChoices = page.events.map((event) => ({
            event,
            groupToken: event.relationship === 'mutually_exclusive' ? randomStateToken() : null,
            eventToken: randomStateToken(),
          }));
          const groupSelections = searchChoices.flatMap(({ event, groupToken }) =>
            groupToken
              ? [
                  {
                    token: groupToken,
                    venue: event.venue,
                    network: request.network,
                    groupId: event.groupId,
                    title: event.title,
                    candidateCount: event.candidateCount,
                    expiresAt: now + 300,
                  },
                ]
              : []
          );
          const eventSelections = searchChoices.flatMap(({ event, eventToken }) =>
            eventToken
              ? [
                  {
                    token: eventToken,
                    venue: event.venue,
                    network: request.network,
                    eventId: event.groupId,
                    title: event.title,
                    relationship: event.relationship,
                    candidateCount: event.candidateCount,
                    expiresAt: now + 300,
                  },
                ]
              : []
          );
          await object.createMultiOutcomeSelections(message.chat.id, groupSelections, now);
          await object.createPredictionMarketEventSelections(message.chat.id, eventSelections, now);
          let pageToken: string | null = null;
          if (page.hasMore && page.nextCursor) {
            pageToken = randomStateToken();
            await object.createMultiOutcomeSearchPage(
              message.chat.id,
              {
                token: pageToken,
                venue: request.venue,
                network: request.network,
                query: request.query,
                cursor: page.nextCursor,
                expiresAt: now + 300,
              },
              now
            );
          }
          const venueLabel =
            request.venue === 'polymarket'
              ? 'Polymarket'
              : request.venue === 'kalshi'
                ? 'Kalshi'
                : 'Hyperliquid HIP-4';
          const counts = page.events.reduce(
            (summary, event) => {
              summary[event.relationship]++;
              return summary;
            },
            { single_market: 0, mutually_exclusive: 0, related_markets: 0, unknown: 0 }
          );
          reply = page.events.length
            ? locale === 'zh'
              ? `${venueLabel} 事件搜索\n关键词：${safeField(request.query, 100)}\n找到 ${page.events.length} 个事件：${counts.single_market} 个单合约、${counts.mutually_exclusive} 个平台明确标记的互斥结果组、${counts.related_markets} 组关联市场、${counts.unknown} 个关系待核验。选择互斥组可评估整组；其他事件会进入合约列表逐个评估，不会推断互斥关系。确认费用前不会读取评估数据或扣费。`
              : `${venueLabel} event search\nQuery: ${safeField(request.query, 100)}\nFound ${page.events.length} events: ${counts.single_market} single contracts, ${counts.mutually_exclusive} venue-declared exclusive groups, ${counts.related_markets} related-market events, and ${counts.unknown} with unknown relationships. Exclusive groups can be assessed together; other events open a contract list for individual assessment. The bot never infers exclusivity. Assessment data and credits are untouched until you confirm the price.`
            : locale === 'zh'
              ? `${venueLabel} 没有找到匹配事件。请换关键词，或直接发送市场链接 / ticker。`
              : `No matching ${venueLabel} events were found. Try different terms or send a market link or ticker directly.`;
          if (page.events.length)
            replyMarkup = predictionMarketDiscoveryKeyboard(
              [
                ...searchChoices.map(({ event, groupToken, eventToken }) => ({
                  token: groupToken ?? eventToken!,
                  eventToken,
                  venue: event.venue,
                  title: event.title,
                  relationship: event.relationship,
                  candidateCount: event.candidateCount,
                })),
              ],
              pageToken,
              locale
            );
        } catch (error) {
          const reason = safeOperationalErrorCode(error);
          console.error(
            JSON.stringify({ event: 'prediction_market_discovery_failed', code: reason })
          );
          reply =
            locale === 'zh'
              ? '暂时无法读取该平台的事件目录，或此分页已过期。没有发起评估或扣费，请重新搜索。'
              : 'The venue event directory is temporarily unavailable or this page expired. No assessment or charge was started; search again.';
        }
      } else {
        reply =
          locale === 'zh'
            ? '用法：/market polymarket <关键词>、/market kalshi <关键词>、/market hip4 [--testnet] <关键词>。搜索会区分单合约、互斥结果组、关联市场和关系未知事件。'
            : 'Usage: /market polymarket <terms>, /market kalshi <terms>, or /market hip4 [--testnet] <terms>. Search classifies single contracts, exclusive groups, related markets, and unknown relationships.';
      }
    } else if (command.command === 'hip4') {
      if (hip4QuestionRequest) {
        try {
          const page = await createHip4QuestionOutcomePage(
            env,
            object,
            message.chat.id,
            hip4QuestionRequest,
            locale
          );
          reply = page.text;
          replyMarkup = page.keyboard;
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'hip4_question_outcomes_failed',
              code: safeOperationalErrorCode(error),
            })
          );
          reply =
            locale === 'zh'
              ? '暂时无法读取该问题的 outcome 合约。没有发起评估或扣费，请重新搜索。'
              : 'The outcomes for this HIP-4 question are temporarily unavailable. No assessment ran and no credits were charged; search again.';
        }
      } else if (!hip4CommandRequest) {
        reply =
          locale === 'zh'
            ? '用法：/hip4 <outcomeId> [--testnet]。从市场搜索选择 outcome 后，再选择平台实际提供的 side；确认前会显示报价和积分费用。'
            : 'Usage: /hip4 <outcomeId> [--testnet]. Search for an outcome or enter its ID, choose an actual venue side, then review the quote and credit cost before confirming.';
      } else if (confirmedHip4Quote) {
        try {
          const account = await telegramAccountStatus(env, message.chat.id);
          const cost = account.assessmentCostCredits;
          const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
          if (!account.linked) throw new Error('TELEGRAM_ACCOUNT_NOT_LINKED');
          if (
            typeof cost !== 'number' ||
            !Number.isSafeInteger(cost) ||
            cost <= 0 ||
            cost !== confirmedHip4Quote.cost
          )
            throw new Error('TELEGRAM_ASSESSMENT_PRICE_CHANGED');
          if (available < cost) throw new Error('TELEGRAM_CREDIT_BALANCE_CHANGED');
          linkedAssessmentForRefund = {
            telegramUserId: message.chat.id,
            updateId: update.update_id,
          };
          const result = await checkHyperliquidOutcomeGuard(
            env,
            message.chat.id,
            update.update_id,
            {
              outcomeId: confirmedHip4Quote.outcomeId,
              network: confirmedHip4Quote.network,
              sideIndex: confirmedHip4Quote.sideIndex,
            },
            confirmedHip4Quote.referencePrice,
            locale
          );
          if (result.chargedCredits !== confirmedHip4Quote.cost)
            throw new Error('TELEGRAM_ASSESSMENT_BILLING_MISMATCH');
          reply = result.report;
          evidenceDocument = {
            recordId: update.update_id,
            value: {
              schema: 'insight.hyperliquid-hip4-outcome-assessment-report.v1',
              decision: result.decision,
              billing: { chargedCredits: result.chargedCredits },
            },
          };
          successfulPolymarketAssessment = true;
        } catch (error) {
          const code = safeOperationalErrorCode(error);
          console.error(JSON.stringify({ event: 'hip4_outcome_assessment_failed', code }));
          reply =
            code === 'HIP4_PRICE_MOVED'
              ? locale === 'zh'
                ? '确认期间 HIP-4 side 卖价变动超过 1¢ 的 Insight 复核阈值，旧确认已作废。系统会冲正本次扣费（如有）；请重新运行 /hip4 并审核新报价。1¢ 是确认复核阈值，不代表交易所价格最小跳动。'
                : 'The HIP-4 side ask moved by more than Insight’s 1¢ review tolerance. The old confirmation is void; any charge will be reversed. Run /hip4 again and review a fresh quote. The 1¢ threshold is an Insight review policy, not the venue tick size.'
              : locale === 'zh'
                ? '无法生成或验证可信的 HIP-4 outcome 评估；没有提交交易。系统会核对并冲正未交付结果的扣费（如有）。请用 /account 查看余额后再重试。'
                : 'A trusted HIP-4 outcome assessment could not be produced or verified. No trade was submitted. The system will reconcile and reverse any charge for an undelivered result. Check /account before retrying.';
        }
      } else if (hip4CommandRequest.sideIndex === null) {
        try {
          const result = await fetchHip4OutcomeChoices(env, message.chat.id, {
            network: hip4CommandRequest.network,
            kind: 'outcome',
            id: hip4CommandRequest.outcomeId,
          });
          const choice = result.choices[0];
          if (!choice) throw new Error('HIP4_OUTCOME_NOT_FOUND');
          reply =
            locale === 'zh'
              ? `Hyperliquid HIP-4 单个 outcome\n${safeField(choice.name, 220)}\nOutcome ID：${choice.outcomeId} · 网络：${hip4CommandRequest.network}\n选择平台定义的 side 后，Bot 会读取当前盘口并显示费用；确认后才进行签名验证评估。未知结算模板会明确提示复核。`
              : `Hyperliquid HIP-4 single outcome\n${safeField(choice.name, 220)}\nOutcome ID: ${choice.outcomeId} · network: ${hip4CommandRequest.network}\nChoose a venue-defined side to view the live book and cost. A signed assessment runs only after confirmation; unknown settlement templates are flagged for review.`;
          replyMarkup = hip4SideSelectionKeyboard(
            choice.outcomeId,
            hip4CommandRequest.network,
            choice.sideNames,
            locale
          );
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'hip4_outcome_selection_failed',
              code: safeOperationalErrorCode(error),
            })
          );
          reply =
            locale === 'zh'
              ? '该 outcome 不存在或当前没有可验证的二元 side 元数据。请从 /market hip4 搜索结果重新选择。'
              : 'This outcome is unavailable or does not expose valid two-sided metadata. Select an outcome from /market hip4 search.';
        }
      } else {
        try {
          const account = await telegramAccountStatus(env, message.chat.id);
          if (!account.linked) {
            reply =
              locale === 'zh'
                ? 'HIP-4 单个 outcome 评估需要绑定 Insight 账户并使用账户积分。使用 /link 后重新选择 side。'
                : 'HIP-4 outcome assessment requires a linked Insight account and account credits. Use /link, then choose the side again.';
            replyMarkup = accountKeyboard(locale);
          } else {
            const cost = account.assessmentCostCredits;
            const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
            if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0)
              throw new Error('TELEGRAM_ASSESSMENT_PRICE_UNAVAILABLE');
            if (available < cost) throw new Error('TELEGRAM_CREDIT_EXHAUSTED');
            const action = `buy_side_${hip4CommandRequest.sideIndex}` as
              | 'buy_side_0'
              | 'buy_side_1';
            const guard = await fetchHip4OutcomeReference(env, message.chat.id, {
              outcomeId: hip4CommandRequest.outcomeId,
              network: hip4CommandRequest.network,
              action,
            });
            const market = isRecord(guard.market) ? guard.market : {};
            const quotes = isRecord(guard.quotes) ? guard.quotes : {};
            const checks = Array.isArray(guard.checks) ? guard.checks.filter(isRecord) : [];
            const ask = quotes.selectedSideAsk;
            const sideName = quotes.selectedSideName;
            if (
              market.outcomeId !== hip4CommandRequest.outcomeId ||
              quotes.selectedSideIndex !== hip4CommandRequest.sideIndex ||
              typeof sideName !== 'string' ||
              typeof ask !== 'number' ||
              !Number.isFinite(ask) ||
              ask <= 0 ||
              ask > 1 ||
              guard.verdict === 'BLOCK' ||
              checks.some((check) => check.status === 'block')
            )
              throw new Error('HIP4_REFERENCE_NOT_CONFIRMABLE');
            const now = Math.floor(Date.now() / 1_000);
            const expiresAt = now + 120;
            const token = randomStateToken();
            await object.createAssessmentQuote(
              token,
              message.chat.id,
              String(hip4CommandRequest.outcomeId),
              `${hip4CommandRequest.network === 'testnet' ? 'testnet:' : ''}side_${hip4CommandRequest.sideIndex}`,
              cost,
              ask,
              0.01,
              expiresAt,
              now
            );
            const bid =
              typeof quotes.selectedSideBid === 'number'
                ? `${(quotes.selectedSideBid * 100).toFixed(2)}¢`
                : 'n/a';
            const mid =
              typeof quotes.selectedSideMid === 'number'
                ? `${(quotes.selectedSideMid * 100).toFixed(2)}¢`
                : 'n/a';
            const observedAt =
              typeof quotes.observedAt === 'string'
                ? quotes.observedAt
                : locale === 'zh'
                  ? '场所未提供'
                  : 'not provided by the venue';
            reply =
              locale === 'zh'
                ? `HIP-4 单个 outcome 报价确认\n${safeField(market.name, 120)} · #${hip4CommandRequest.outcomeId} · ${safeField(sideName, 80)} · ${hip4CommandRequest.network}\n所选 side 买价/卖价/中间价：${bid} / ${(ask * 100).toFixed(2)}¢ / ${mid}\n盘口观测时间（UTC）：${safeField(observedAt, 40)}\n费用：${cost} 积分 · 当前可用：${available}\n确认截止（UTC）：${new Date(expiresAt * 1_000).toISOString()}\n确认时会重读盘口、校验签名和余额；卖价变动超过 1¢ 的 Insight 复核阈值时需重新确认。未知结算模板会提示复核。本流程不预测结果、不下单。`
                : `HIP-4 single-outcome quote confirmation\n${safeField(market.name, 120)} · #${hip4CommandRequest.outcomeId} · ${safeField(sideName, 80)} · ${hip4CommandRequest.network}\nSelected-side bid/ask/mid: ${bid} / ${(ask * 100).toFixed(2)}¢ / ${mid}\nBook observed (UTC): ${safeField(observedAt, 40)}\nCost: ${cost} credits · available: ${available}\nConfirm by (UTC): ${new Date(expiresAt * 1_000).toISOString()}\nBooks, signature, and balance are checked again after confirmation. A move above Insight’s 1¢ review tolerance requires a new confirmation; this is not the venue tick size. Unknown settlement templates are flagged. No outcome forecast or order is produced.`;
            replyMarkup = {
              inline_keyboard: [
                [
                  {
                    text:
                      locale === 'zh'
                        ? `确认评估（${cost} 积分）`
                        : `Confirm assessment (${cost} credits)`,
                    callback_data: `hip4-confirm:${token}`,
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            };
          }
        } catch (error) {
          const code = safeOperationalErrorCode(error);
          console.error(JSON.stringify({ event: 'hip4_outcome_quote_failed', code }));
          reply =
            code === 'TELEGRAM_CREDIT_EXHAUSTED'
              ? locale === 'zh'
                ? '可用积分不足，没有读取 HIP-4 盘口或发起评估。使用 /account 查看余额。'
                : 'Available credits are insufficient. No HIP-4 book or assessment was requested. Use /account to review your balance.'
              : locale === 'zh'
                ? '暂时无法核实 HIP-4 盘口、价格或账户状态。没有发起评估或扣费，请稍后重试。'
                : 'The HIP-4 book, price, or account state could not be verified. No assessment ran and no credits were charged; retry later.';
        }
      }
    } else if (command.command === 'multi') {
      if (multiConfirmToken) {
        const quote = await object.consumeMultiOutcomeQuote(
          multiConfirmToken,
          message.chat.id,
          Math.floor(Date.now() / 1_000)
        );
        if (!quote) {
          reply =
            locale === 'zh'
              ? '确认已使用或已过期。请重新搜索市场并审核新报价。'
              : 'This confirmation was used or expired. Search again and review a fresh quote.';
        } else {
          try {
            const account = await telegramAccountStatus(env, message.chat.id);
            const currentCost = account.assessmentCostCredits;
            const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
            if (!account.linked) throw new Error('TELEGRAM_ACCOUNT_NOT_LINKED');
            if (
              typeof currentCost !== 'number' ||
              !Number.isSafeInteger(currentCost) ||
              currentCost <= 0
            )
              throw new Error('TELEGRAM_ASSESSMENT_PRICE_UNAVAILABLE');
            if (currentCost !== quote.cost || available < currentCost) {
              reply =
                locale === 'zh'
                  ? `价格或可用余额已变化；没有发起评估。请重新搜索并审核报价（当前费用 ${currentCost}，可用 ${available}）。`
                  : `The price or available balance changed. No assessment was started. Search again and review a fresh quote (current cost ${currentCost}; available ${available}).`;
            } else {
              const input: MultiOutcomeAssessmentInput = {
                kind: 'multi_outcome',
                venue: quote.venue,
                groupId: quote.groupId,
                network: quote.network,
              };
              linkedAssessmentForRefund = {
                telegramUserId: message.chat.id,
                updateId: update.update_id,
              };
              const result = await assessLinkedMultiOutcome(
                env,
                message.chat.id,
                update.update_id,
                input
              );
              if (result.chargedCredits !== quote.cost)
                throw new Error('TELEGRAM_ASSESSMENT_BILLING_MISMATCH');
              const assessment = result.assessment;
              const group = isRecord(assessment.group) ? assessment.group : {};
              const candidates = Array.isArray(assessment.candidates)
                ? assessment.candidates.filter(isRecord)
                : [];
              const checks = Array.isArray(assessment.checks)
                ? assessment.checks.filter(isRecord)
                : [];
              const checkCounts = checks.reduce<{ pass: number; caution: number; block: number }>(
                (counts, check) => {
                  if (check.status === 'pass') counts.pass++;
                  else if (check.status === 'caution') counts.caution++;
                  else if (check.status === 'block') counts.block++;
                  return counts;
                },
                { pass: 0, caution: 0, block: 0 }
              );
              const candidateLines = candidates.slice(0, 5).map((candidate) => {
                const price =
                  typeof candidate.yesPrice === 'number'
                    ? `${Math.round(candidate.yesPrice * 100)}%`
                    : locale === 'zh'
                      ? '无中间价'
                      : 'no midpoint';
                return `${safeField(candidate.name, 66)} · ${price} · ${safeField(candidate.lifecycle, 12)}`;
              });
              const verdict = safeField(assessment.verdict, 16);
              const title = safeField(group.title, 140);
              const topCandidates = candidateLines.length
                ? candidateLines.join('\n')
                : locale === 'zh'
                  ? '候选结果没有可展示的中间价。'
                  : 'No candidate midpoint prices were available.';
              const quoteCaveat = multiOutcomeQuoteCaveat(assessment.venue, locale);
              const caption =
                locale === 'zh'
                  ? `市场结构与报价检查：${verdict}\n${predictionMarketConclusion(assessment.verdict, locale)}\n${safeField(assessment.venue, 32)} · ${safeField(assessment.network, 32)}\n${title}\n候选结果：${candidates.length} · 检查：${checkCounts.pass} 通过 / ${checkCounts.caution} 提示 / ${checkCounts.block} 阻断\n${topCandidates}${quoteCaveat ? `\n${quoteCaveat}` : ''}\n扣除 ${result.chargedCredits} 积分。完整签名评估见 JSON。\n只读检查；不预测结果、不判断结算、不执行交易。`
                  : `Market structure and quote check: ${verdict}\n${predictionMarketConclusion(assessment.verdict, locale)}\n${safeField(assessment.venue, 32)} · ${safeField(assessment.network, 32)}\n${title}\nCandidates: ${candidates.length} · checks: ${checkCounts.pass} pass / ${checkCounts.caution} caution / ${checkCounts.block} block\n${topCandidates}${quoteCaveat ? `\n${quoteCaveat}` : ''}\n${result.chargedCredits} credits charged. Full signed assessment is attached as JSON.\nRead-only checks; no outcome forecast, settlement determination, or trade execution.`;
              evidenceDocument = {
                recordId: update.update_id,
                value: {
                  schema: 'insight.multi-outcome-market-assessment-report.v1',
                  decision: result.decision,
                  billing: { chargedCredits: result.chargedCredits },
                },
              };
              reply = caption.slice(0, 1_000);
              successfulPolymarketAssessment = true;
            }
          } catch (error) {
            const reason = safeOperationalErrorCode(error);
            console.error(
              JSON.stringify({ event: 'multi_outcome_assessment_failed', code: reason })
            );
            reply =
              locale === 'zh'
                ? '评估未能通过可信签名验证或当前数据不可用。没有交付结果；系统将核对本次扣费并在需要时冲正。请稍后重新搜索。'
                : 'The assessment could not be verified or current data were unavailable. No result was delivered; the system will reconcile this update and reverse any charge if needed. Search again later.';
          }
        }
      } else if (multiSearchRequest || multiPageToken) {
        try {
          const now = Math.floor(Date.now() / 1_000);
          const pageRequest = multiPageToken
            ? await object.consumeMultiOutcomeSearchPage(multiPageToken, message.chat.id, now)
            : null;
          if (multiPageToken && !pageRequest) throw new Error('MARKET_DISCOVERY_CURSOR_EXPIRED');
          const request = multiSearchRequest ?? {
            venue: pageRequest!.venue,
            network: pageRequest!.network,
            query: pageRequest!.query,
          };
          const page = await discoverMultiOutcomeGroups(
            env,
            message.chat.id,
            request,
            pageRequest?.cursor
          );
          const selections = page.groups.map((group) => ({
            token: randomStateToken(),
            venue: group.venue,
            network: request.network,
            groupId: group.groupId,
            title: group.title,
            candidateCount: group.candidateCount,
            expiresAt: now + 300,
          }));
          await object.createMultiOutcomeSelections(message.chat.id, selections, now);
          let pageToken: string | null = null;
          if (page.hasMore && page.nextCursor) {
            pageToken = randomStateToken();
            await object.createMultiOutcomeSearchPage(
              message.chat.id,
              {
                token: pageToken,
                venue: request.venue,
                network: request.network,
                query: request.query,
                cursor: page.nextCursor,
                expiresAt: now + 300,
              },
              now
            );
          }
          const venueLabel =
            request.venue === 'polymarket'
              ? 'Polymarket'
              : request.venue === 'kalshi'
                ? 'Kalshi'
                : 'Hyperliquid HIP-4';
          reply = page.groups.length
            ? locale === 'zh'
              ? `${venueLabel} 事件搜索\n关键词：${safeField(request.query, 100)}\n找到 ${page.groups.length} 个由平台明确标记为互斥的结果组。选择整组后，Bot 会核对账户和费用；确认前不会读取评估数据或扣费。其他事件请直接发送具体市场链接或 ticker，按单个 Yes/No 合约评估。`
              : `${venueLabel} event search\nQuery: ${safeField(request.query, 100)}\nFound ${page.groups.length} outcome groups explicitly marked as mutually exclusive by the venue. Choose a group; the bot checks account access and price next. Assessment data are not read and credits are not charged until you confirm. For other events, send a specific market link or ticker to assess an individual Yes/No contract.`
            : locale === 'zh'
              ? `${venueLabel} 没有找到由平台明确标记为互斥的结果组。请调整关键词，或直接发送具体市场链接 / ticker 评估单个 Yes/No 合约；没有将相关事件自动合并。`
              : `No ${venueLabel} outcome groups explicitly marked as mutually exclusive were found. Try different terms, or send a market link or ticker to assess an individual Yes/No contract. Related events were not combined.`;
          if (selections.length)
            replyMarkup = multiOutcomeSelectionKeyboard(
              selections.map(({ token, title, candidateCount }) => ({
                token,
                title,
                candidateCount,
              })),
              pageToken,
              locale
            );
        } catch (error) {
          const reason = safeOperationalErrorCode(error);
          console.error(JSON.stringify({ event: 'multi_outcome_discovery_failed', code: reason }));
          reply =
            locale === 'zh'
              ? '暂时无法搜索该平台的多元市场，或此分页已过期。没有发起评估或扣费，请重新搜索。'
              : 'The market search is temporarily unavailable or this page expired. No assessment or charge was started; search again.';
        }
      } else {
        reply =
          locale === 'zh'
            ? '用法：/market polymarket <关键词>、/market kalshi <关键词>、/market hip4 [--testnet] <关键词>。搜索会区分单个合约、平台明确声明互斥的结果组、关联市场和关系待核验事件。单个合约可独立评估；只有明确互斥组可以整组评估。/multi 仍可用于兼容旧版调用。'
            : 'Usage: /market polymarket <terms>, /market kalshi <terms>, or /market hip4 [--testnet] <terms>. Search distinguishes single contracts, venue-declared exclusive groups, related markets, and unknown relationships. Single contracts can be assessed individually; only confirmed exclusive groups can be assessed together. /multi remains available for compatibility.';
      }
    } else if (command.command === 'scenario-run' && confirmedScenario) {
      let duplicateUpdate = false;
      let refundConfirmed = false;
      try {
        const account = await telegramAccountStatus(env, message.chat.id);
        const currentCost = account.scenarioAssessmentCostCredits;
        const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
        if (!account.linked) throw new Error('TELEGRAM_ACCOUNT_NOT_LINKED');
        if (
          typeof currentCost !== 'number' ||
          !Number.isSafeInteger(currentCost) ||
          currentCost !== confirmedScenario.cost
        )
          throw new Error('SCENARIO_PRICE_CHANGED');
        if (available < currentCost) throw new Error('CREDIT_EXHAUSTED');
        linkedAssessmentForRefund = { telegramUserId: message.chat.id, updateId: update.update_id };
        const assessed = await assessLinkedScenario(
          env,
          message.chat.id,
          update.update_id,
          confirmedScenario.request,
          locale
        );
        const decision = isRecord(assessed.evidence) ? assessed.evidence : null;
        const assessment = decision && isRecord(decision.assessment) ? decision.assessment : null;
        const reportRequest =
          assessment && isRecord(assessment.request) ? assessment.request : null;
        const reportInput =
          reportRequest && isRecord(reportRequest.input) ? reportRequest.input : null;
        if (!reportRequest || !reportInput || Object.hasOwn(reportInput, 'accountAddress'))
          throw new Error('SCENARIO_REPORT_BINDING_INVALID');
        const report = { request: reportRequest, decision: assessed.evidence };
        reply = `${assessed.text}\n${locale === 'zh' ? '本报告中的市场数据是评估时的快照，不是实时报价。' : 'The market data in this report is a snapshot at the assessment time, not a live quote.'}`;
        evidenceDocument = { recordId: update.update_id, value: report };
        successfulPolymarketAssessment = true;
        expandableAssessmentResult = true;
      } catch (error) {
        const code = safeOperationalErrorCode(error);
        console.error(
          JSON.stringify({
            event: 'telegram_scenario_assessment_failed',
            code,
            scenario: confirmedScenario.scenario,
          })
        );
        duplicateUpdate = code === 'INSIGHT_HTTP_409' || code === 'TELEGRAM_UPDATE_ALREADY_CHARGED';
        if (duplicateUpdate) {
          // A conflict means this idempotency key may already belong to a prior
          // successful assessment. Never refund it as compensation for a replay.
          linkedAssessmentForRefund = null;
        } else {
          try {
            await refundUndeliveredAssessment(env, message.chat.id, update.update_id);
            refundConfirmed = true;
          } catch (refundError) {
            const refundCode = safeOperationalErrorCode(refundError);
            console.error(
              JSON.stringify({ event: 'telegram_scenario_refund_failed', code: refundCode })
            );
          }
        }
        if (refundConfirmed) linkedAssessmentForRefund = null;
        reply = duplicateUpdate
          ? locale === 'zh'
            ? '这个 Telegram 更新编号已处理过，本次没有重复评估或冲正原扣费。请重新打开场景表单并生成新的确认。'
            : 'This Telegram update was already handled. No duplicate assessment was run and the earlier charge was not reversed. Reopen the scenario form to create a fresh confirmation.'
          : scenarioAssessmentFailureMessage(code, refundConfirmed, locale);
      }
      const failedScenario =
        confirmedScenario.scenario === 'base_lending' ||
        confirmedScenario.scenario === 'hyperliquid_perps' ||
        confirmedScenario.scenario === 'dex_swap'
          ? confirmedScenario.scenario
          : null;
      replyMarkup = failedScenario
        ? scenarioFailureKeyboard(failedScenario, locale, refundConfirmed && !duplicateUpdate)
        : localizedMenu(locale, env);
    } else if (command.command === 'kalshi') {
      if (!validKalshiInput || !kalshiTicker) {
        reply =
          locale === 'zh'
            ? '用法：/kalshi <Kalshi 市场链接或 ticker> [yes|no]。也可以直接发送 Kalshi 市场链接。'
            : 'Usage: /kalshi <Kalshi market link or ticker> [yes|no]. You can also send a Kalshi market link directly.';
        replyMarkup = localizedMenu(locale, env);
      } else {
        const selectedSide = confirmedKalshi?.side ?? kalshiSide;
        try {
          const quoteReference = await fetchKalshiMarketReference(
            kalshiTicker,
            selectedSide ?? 'yes'
          );
          const quoteRetrievedAt = new Date().toISOString();
          if (!selectedSide) {
            const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
              byte.toString(16).padStart(2, '0')
            ).join('');
            const now = Math.floor(Date.now() / 1_000);
            await object.createKalshiMarketSelection(
              token,
              message.chat.id,
              quoteReference.ticker,
              quoteReference.title,
              now + 300,
              now
            );
            const yesBid =
              quoteReference.yesBid === null
                ? 'n/a'
                : String(Math.round(quoteReference.yesBid * 100)) + '¢';
            const yesAsk =
              quoteReference.yesAsk === null
                ? 'n/a'
                : String(Math.round(quoteReference.yesAsk * 100)) + '¢';
            const noBid =
              quoteReference.noBid === null
                ? 'n/a'
                : String(Math.round(quoteReference.noBid * 100)) + '¢';
            const noAsk =
              quoteReference.noAsk === null
                ? 'n/a'
                : String(Math.round(quoteReference.noAsk * 100)) + '¢';
            reply =
              locale === 'zh'
                ? `Kalshi 二元市场只读预览\n${safeField(quoteReference.title, 220)}\nTicker：${quoteReference.ticker}\nYES 买/卖：${yesBid} / ${yesAsk} · NO 买/卖：${noBid} / ${noAsk}\nInsight 读取时间（UTC）：${quoteRetrievedAt} · 场所报价源时间戳未提供\n\n请选择要评估的市场一侧。报价和费用确认前会再次核对；此预览不是评估结果。`
                : `Kalshi binary market read-only preview\n${safeField(quoteReference.title, 220)}\nTicker: ${quoteReference.ticker}\nYES bid/ask: ${yesBid} / ${yesAsk} · NO bid/ask: ${noBid} / ${noAsk}\nQuote read by Insight (UTC): ${quoteRetrievedAt} · venue source timestamp not provided\n\nChoose a side. The quote and cost will be checked again before confirmation; this preview is not an assessment.`;
            replyMarkup = kalshiSideKeyboard(token, locale);
          } else {
            const account = await telegramAccountStatus(env, message.chat.id);
            const cost = account.assessmentCostCredits;
            const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
            if (!Number.isSafeInteger(cost) || !cost) {
              reply =
                locale === 'zh'
                  ? '暂时无法核实评估价格；没有发起评估，请稍后重试。'
                  : 'The assessment price could not be verified. No assessment ran; please retry later.';
            } else if (!account.linked && env.ALLOWED_CHAT_IDS?.trim() === '*') {
              reply =
                locale === 'zh'
                  ? '赞助试用仅在封闭白名单试点中开放。请绑定 Insight 账户后使用自己的积分。'
                  : 'Sponsored assessments are limited to the closed allowlisted pilot. Link your Insight account to use your credits.';
            } else if (account.linked && available < cost) {
              reply =
                locale === 'zh'
                  ? '可用积分不足。本次需要 ' +
                    cost +
                    '，当前可用 ' +
                    available +
                    '。使用 /account 查看余额。'
                  : 'Not enough available credits. This assessment needs ' +
                    cost +
                    '; available: ' +
                    available +
                    '. Use /account to review your balance.';
            } else if (!confirmedKalshi) {
              const quote = await issueKalshiQuote(
                object,
                message.chat.id,
                quoteReference,
                selectedSide,
                cost,
                account.linked,
                available,
                locale,
                quoteRetrievedAt
              );
              reply = quote.text;
              replyMarkup = quote.keyboard;
            } else if (
              confirmedKalshi.ticker !== quoteReference.ticker ||
              confirmedKalshi.cost !== cost
            ) {
              const quote = await issueKalshiQuote(
                object,
                message.chat.id,
                quoteReference,
                selectedSide,
                cost,
                account.linked,
                available,
                locale,
                quoteRetrievedAt
              );
              reply =
                locale === 'zh'
                  ? '市场或评估费用已变化，旧确认已作废。请核对新报价：\n\n' + quote.text
                  : 'The market or assessment price changed; the old confirmation is void. Review this updated quote:\n\n' +
                    quote.text;
              replyMarkup = quote.keyboard;
            } else if (
              exceedsOnePriceTick(
                confirmedKalshi.referencePrice,
                quoteReference.chosenSidePrice,
                Math.min(confirmedKalshi.tickSize, quoteReference.tickSize)
              )
            ) {
              const quote = await issueKalshiQuote(
                object,
                message.chat.id,
                quoteReference,
                selectedSide,
                cost,
                account.linked,
                available,
                locale,
                quoteRetrievedAt
              );
              reply =
                locale === 'zh'
                  ? 'Kalshi 报价变化超过 1¢，旧确认已作废。请审核新报价：\n\n' + quote.text
                  : 'The Kalshi quote moved by more than 1¢; the old confirmation is void. Review the new quote:\n\n' +
                    quote.text;
              replyMarkup = quote.keyboard;
            } else if (account.linked) {
              linkedAssessmentForRefund = {
                telegramUserId: message.chat.id,
                updateId: update.update_id,
              };
              const checked = await checkKalshiGuard(
                env,
                quoteReference.ticker,
                selectedSide,
                { telegramUserId: message.chat.id, updateId: update.update_id },
                {
                  price: confirmedKalshi.referencePrice,
                  tickSize: confirmedKalshi.tickSize,
                },
                locale
              );
              reply = checked.report;
              evidenceDocument = {
                recordId: update.update_id,
                value: {
                  schema: 'insight.kalshi-guard-assessment-report.v1',
                  decision: checked.decision,
                },
              };
              successfulPolymarketAssessment = true;
              expandableAssessmentResult = true;
            } else {
              const globalBudget = env.STATE.getByName('sponsored-trial-global-v1');
              if (
                !globalBudget.reserveSponsoredTrialBudget(
                  update.update_id,
                  cost,
                  Math.floor(Date.now() / 1000)
                )
              ) {
                reply =
                  locale === 'zh'
                    ? '本月赞助试点额度已用完或暂不可用。没有发起评估；请绑定 Insight 账户使用自己的积分。'
                    : 'The monthly sponsored pilot budget is exhausted or unavailable. No assessment ran; link your Insight account to use your credits.';
              } else {
                reservedSponsoredBudget = true;
                const trial = await object.reservePolymarketTrial(
                  message.chat.id,
                  update.update_id,
                  Math.floor(Date.now() / 1000)
                );
                if (trial === 'used')
                  reply =
                    locale === 'zh'
                      ? '你的赞助评估已使用。使用 /link 绑定 Insight 账户后，可使用自己的积分继续。'
                      : 'Your sponsored assessment has been used. Link your Insight account with /link to continue using your credits.';
                else if (trial === 'in_progress')
                  reply =
                    locale === 'zh'
                      ? '赞助评估仍在处理中，请等待结果后重试。'
                      : 'A sponsored assessment is already processing. Wait for its result before trying again.';
                else {
                  reservedFreeTrial = true;
                  const checked = await checkKalshiGuard(
                    env,
                    quoteReference.ticker,
                    selectedSide,
                    undefined,
                    {
                      price: confirmedKalshi.referencePrice,
                      tickSize: confirmedKalshi.tickSize,
                    },
                    locale
                  );
                  reply = checked.report;
                  evidenceDocument = {
                    recordId: update.update_id,
                    value: {
                      schema: 'insight.kalshi-guard-assessment-report.v1',
                      decision: checked.decision,
                    },
                  };
                  successfulPolymarketAssessment = true;
                  expandableAssessmentResult = true;
                  reply +=
                    locale === 'zh'
                      ? '\n赞助试点：未扣除你的积分。'
                      : '\nSponsored pilot: no user credits were charged.';
                }
              }
            }
          }
        } catch (error) {
          const code = safeOperationalErrorCode(error);
          console.error(JSON.stringify({ event: 'telegram_kalshi_assessment_failed', code }));
          if (linkedAssessmentForRefund) {
            try {
              await refundUndeliveredAssessment(env, message.chat.id, update.update_id);
              linkedAssessmentForRefund = null;
            } catch (refundError) {
              console.error(
                JSON.stringify({
                  event: 'telegram_kalshi_refund_failed',
                  code: safeOperationalErrorCode(refundError),
                })
              );
            }
          }
          if (reservedSponsoredBudget)
            env.STATE.getByName('sponsored-trial-global-v1').releaseSponsoredTrialBudget(
              update.update_id,
              Math.floor(Date.now() / 1000)
            );
          if (reservedFreeTrial) {
            object.releasePolymarketTrial(message.chat.id, update.update_id);
            reservedFreeTrial = false;
          }
          reply =
            code === 'KALSHI_PRICE_MOVED' && confirmedKalshi
              ? locale === 'zh'
                ? '评估期间 Kalshi 报价发生变化，本次没有扣费。请重新发送 /kalshi 查看当前报价并再次确认。'
                : 'The Kalshi quote moved during assessment. Nothing was charged; send /kalshi again to review and confirm the current quote.'
              : locale === 'zh'
                ? '无法生成或验证可信的 Kalshi 评估；没有接受订单或发起交易。若积分冲正未确认，请先使用 /account 查看余额。'
                : 'A trusted Kalshi assessment could not be produced or verified. No order or transaction was submitted. If a credit reversal is unconfirmed, check /account before retrying.';
        }
        if (!replyMarkup) replyMarkup = localizedMenu(locale, env);
      }
    } else if (
      command.command === 'lending' ||
      command.command === 'perp' ||
      command.command === 'swap'
    ) {
      const scenarioForForm: TelegramScenario =
        command.command === 'lending'
          ? 'base_lending'
          : command.command === 'perp'
            ? 'hyperliquid_perps'
            : 'dex_swap';
      const formUrl = scenarioMiniAppUrl(env, scenarioForForm, locale);
      if (!command.args) {
        reply = formUrl
          ? scenarioFormPrompt(locale)
          : locale === 'zh'
            ? '此场景的安全表单当前不可用；没有发起评估。请稍后使用 /menu 重试。'
            : 'The secure form for this scene is unavailable. No assessment was started; try /menu again later.';
        if (formUrl) replyMarkup = scenarioFormKeyboard(scenarioForForm, formUrl, locale);
      } else if (!scenarioCommand) {
        reply = formUrl
          ? scenarioFormInvalid(locale)
          : locale === 'zh'
            ? '参数格式或数值无效；未发起评估，也未使用默认值。此场景表单当前不可用，请稍后使用 /menu 重试。'
            : 'The values are invalid. No assessment was started and no defaults were applied. The secure form is unavailable; try /menu again later.';
        if (formUrl) replyMarkup = scenarioFormKeyboard(scenarioForForm, formUrl, locale);
      } else {
        try {
          const account = await telegramAccountStatus(env, message.chat.id);
          const cost = account.scenarioAssessmentCostCredits;
          if (!account.linked)
            reply =
              locale === 'zh'
                ? '此场景需要绑定 Insight 账户并使用自己的积分。使用 /link 绑定后再试。'
                : 'This scene requires a linked Insight account and your own credits. Use /link, then try again.';
          else if (
            !Number.isSafeInteger(cost) ||
            !cost ||
            !Number.isSafeInteger(account.balance) ||
            !Number.isSafeInteger(account.frozen)
          )
            reply =
              locale === 'zh'
                ? '暂时无法核实价格或余额；没有评估，请稍后重试。'
                : 'The price or balance could not be verified. No assessment was requested; retry later.';
          else if (account.balance! - account.frozen! < cost)
            reply =
              locale === 'zh'
                ? `可用积分不足。本次需要 ${cost}，当前可用 ${Math.max(0, account.balance! - account.frozen!)}。`
                : `Not enough available credits. This assessment needs ${cost}; available: ${Math.max(0, account.balance! - account.frozen!)}.`;
          else {
            const tokenBytes = crypto.getRandomValues(new Uint8Array(12));
            const token = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, '0')).join(
              ''
            );
            const now = Math.floor(Date.now() / 1000);
            const accountReadRequested =
              'accountReadRequested' in scenarioCommand &&
              scenarioCommand.accountReadRequested === true;
            const storedRequest = {
              ...scenarioCommand.request,
              ...(accountReadRequested ? { accountReadRequested: true } : {}),
            };
            await object.createScenarioQuote(
              token,
              message.chat.id,
              scenarioCommand.scenario,
              JSON.stringify(storedRequest),
              cost,
              now + SCENARIO_QUOTE_TTL_SECONDS,
              now
            );
            const scenarioName =
              scenarioCommand.scenario === 'base_lending'
                ? locale === 'zh'
                  ? '多链借贷'
                  : 'Multichain lending'
                : scenarioCommand.scenario === 'hyperliquid_perps'
                  ? locale === 'zh'
                    ? '永续合约'
                    : 'Perpetuals'
                  : 'DEX swap';
            const inputSummary = scenarioInputSummary(
              scenarioCommand.scenario,
              scenarioCommand.request,
              locale,
              accountReadRequested
            );
            const callerLimits = callerPolicySummary(
              scenarioCommand.request.callerPolicy,
              scenarioCommand.scenario,
              locale
            );
            reply =
              locale === 'zh'
                ? `确认评估参数\n${scenarioName}\n${scenarioSummaryLines(inputSummary, locale)}\n\n${scenarioSummaryLines(callerLimits, locale)}\n\n费用：${cost} 积分 · 当前可用：${account.balance! - account.frozen!}\n只有确认后才读取最新数据；仅在成功生成可信结果后扣费。${accountReadRequested ? '确认后需在 Mini App 中再次输入公开地址，地址不会保存在报价中。' : ''}${scenarioCommand.scenario === 'dex_swap' ? 'DEX 表单中的参数截止时间不代表评估数据持续新鲜。' : ''}此确认 10 分钟后过期。Bot 只读，不连接钱包、不签名、不授权、不提交交易。`
                : `Review assessment inputs\n${scenarioName}\n${scenarioSummaryLines(inputSummary, locale)}\n\n${scenarioSummaryLines(callerLimits, locale)}\n\nCost: ${cost} credits · available: ${account.balance! - account.frozen!}\nFresh data is fetched only after confirmation; credits are charged only after a trusted result is produced. ${accountReadRequested ? 'After confirming, re-enter the public address in the Mini App; it is not stored in the quote. ' : ''}${scenarioCommand.scenario === 'dex_swap' ? 'The DEX form deadline does not guarantee assessment data freshness. ' : ''}This confirmation expires in 10 minutes. The bot is read-only: no wallet connection, signing, authorization, or transaction submission.`;
            replyMarkup = {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '确认并评估' : 'Confirm assessment',
                    callback_data: `scenario-confirm:${token}`,
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            };
          }
        } catch {
          reply =
            locale === 'zh'
              ? '账户、价格或余额暂时无法核验；没有评估，请稍后重试。'
              : 'Account, price, or balance could not be verified. No assessment was requested; retry later.';
        }
      }
      if (!replyMarkup) replyMarkup = localizedMenu(locale, env);
    } else if (command.command === 'check' && validMarketLookup && requestedSlug) {
      try {
        let choice: Awaited<ReturnType<typeof fetchPolymarketMarketChoice>> | null = null;
        let eventChoice: PolymarketEventChoice | null = null;
        let previewRetrievedAt: string | null = null;
        if (requestedReference?.kind === 'event') {
          eventChoice = await fetchPolymarketEventChoice(requestedSlug);
          previewRetrievedAt = new Date().toISOString();
        } else {
          try {
            choice = await fetchPolymarketMarketChoice(requestedSlug);
            previewRetrievedAt = new Date().toISOString();
          } catch (error) {
            if (
              !requestedReference?.allowEventFallback ||
              safeOperationalErrorCode(error) !== 'POLYMARKET_MARKET_UNAVAILABLE'
            )
              throw error;
            eventChoice = await fetchPolymarketEventChoice(requestedSlug);
            previewRetrievedAt = new Date().toISOString();
          }
        }
        if (eventChoice && eventChoice.markets.length === 1) {
          if (!eventChoice.singleMarketChoice) throw new Error('POLYMARKET_EVENT_INVALID');
          choice = eventChoice.singleMarketChoice;
          eventChoice = null;
        }
        if (eventChoice) {
          const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
            byte.toString(16).padStart(2, '0')
          ).join('');
          const now = Math.floor(Date.now() / 1_000);
          object.createEventMarketSelection(
            token,
            message.chat.id,
            eventChoice.slug,
            eventChoice.title,
            eventChoice.markets,
            now + 600,
            now
          );
          let groupToken: string | null = null;
          if (eventChoice.negativeRisk) {
            groupToken = randomStateToken();
            await object.createMultiOutcomeSelections(
              message.chat.id,
              [
                {
                  token: groupToken,
                  venue: 'polymarket',
                  network: 'mainnet',
                  groupId: eventChoice.slug,
                  title: eventChoice.title,
                  candidateCount: null,
                  expiresAt: now + 300,
                },
              ],
              now
            );
          }
          reply =
            locale === 'zh'
              ? `Polymarket event 只读预览\n${safeField(eventChoice.title, 220)}\n${eventChoice.markets.length} 个开放子市场。预览读取时间（UTC）：${previewRetrievedAt ?? '未提供'}。${eventChoice.negativeRisk ? '平台将此事件标记为 NegRisk 互斥结果组；可评估整组，也可选择单个市场。' : '请选择具体市场，再选 Yes 或 No；未确认互斥关系的子市场不会合并。'}确认前会展示报价和费用，确认后重新读取最新评估数据。`
              : `Polymarket event read-only preview\n${safeField(eventChoice.title, 220)}\n${eventChoice.markets.length} open markets. Preview retrieved (UTC): ${previewRetrievedAt ?? 'not provided'}.${eventChoice.negativeRisk ? ' Polymarket marks this event as a NegRisk exclusive group; assess the full group or choose one market.' : ' Choose a specific market, then Yes or No; markets with unconfirmed relationships are not combined.'} The quote and cost appear before confirmation; fresh assessment data are fetched after confirmation.`;
          replyMarkup = eventMarketSelectionKeyboard(
            token,
            0,
            Math.ceil(eventChoice.markets.length / 8),
            eventChoice.markets.slice(0, 8),
            locale,
            groupToken
          );
        } else if (choice) {
          const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
            byte.toString(16).padStart(2, '0')
          ).join('');
          const now = Math.floor(Date.now() / 1_000);
          object.createMarketSelection(
            token,
            message.chat.id,
            choice.id,
            choice.slug,
            choice.question,
            choice.outcomes,
            now + 300,
            now
          );
          const title = safeField(choice.question, 240);
          reply =
            locale === 'zh'
              ? `Polymarket 市场信息预览\n${title}\n市场 ID：${choice.id}\n元数据读取时间（UTC）：${previewRetrievedAt ?? '未提供'}。\n\n选择要评估的结果。下一步展示报价、费用和余额；确认后重新读取评估数据。`
              : `Polymarket market metadata preview\n${title}\nMarket ID: ${choice.id}\nMetadata retrieved (UTC): ${previewRetrievedAt ?? 'not provided'}.\n\nChoose an outcome to assess. The next step shows the quote, cost, and balance; fresh assessment data are read after confirmation.`;
          replyMarkup = marketSelectionKeyboard(token, choice.outcomes, locale);
        } else {
          throw new Error('POLYMARKET_MARKET_UNAVAILABLE');
        }
      } catch (error) {
        const reason = safeOperationalErrorCode(error);
        console.error(JSON.stringify({ event: 'polymarket_input_lookup_failed', code: reason }));
        reply =
          locale === 'zh'
            ? '无法读取该 Polymarket event 或市场。请确认链接对应开放 event/market；若 event 有很多选项，也可直接发送其中一个具体 market 链接。'
            : 'Could not load that Polymarket event or market. Check that it is open; for a very large event, send a specific market link instead.';
      }
    } else if (
      command.command === 'check' &&
      validCheck &&
      requestedSlug &&
      requestedSide &&
      !confirmedAssessment
    ) {
      try {
        const priceMarket =
          isSupportedPriceContractSlug(requestedSlug) &&
          ['up', 'down'].includes(requestedSide.toLowerCase());
        const marketChoice = priceMarket ? null : await fetchPolymarketMarketChoice(requestedSlug);
        const selectedOutcome = priceMarket
          ? requestedSide.toLowerCase()
          : marketChoice?.outcomes.find(
              (name) => name.toLowerCase() === requestedSide.toLowerCase()
            );
        if (!selectedOutcome) throw new Error('POLYMARKET_OUTCOME_INVALID');
        const account = env.TELEGRAM_INTEGRATION_PRIVATE_KEY
          ? await telegramAccountStatus(env, message.chat.id)
          : null;
        const cost = account?.assessmentCostCredits;
        if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0) {
          reply =
            locale === 'zh'
              ? '暂时无法确认当前评估价格，因此没有发起评估。请稍后重试。'
              : 'The current assessment price could not be verified, so no assessment was started. Please retry later.';
        } else if (!account?.linked && env.ALLOWED_CHAT_IDS?.trim() === '*') {
          reply =
            locale === 'zh'
              ? '匿名赞助试用仅在封闭白名单试点中开放。本聊天暂不可用；请绑定 Insight 账户以使用自己的积分。'
              : 'The anonymous sponsored sample is limited to the closed allowlisted pilot and is unavailable in this chat. Link an Insight account to use your own credits.';
        } else if (
          account?.linked &&
          Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0)) < cost
        ) {
          const available = Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0));
          reply =
            locale === 'zh'
              ? `当前可用余额 ${available} 积分，低于本次费用 ${cost} 积分，因此无法继续评估。可在 Insight 充值后再试。`
              : `Your available balance is ${available} credits, below the ${cost}-credit assessment price. No assessment can run until you add credits in Insight.`;
          replyMarkup = localizedMenu(locale, env);
        } else {
          const available = account?.linked
            ? Math.max(0, (account.balance ?? 0) - (account.frozen ?? 0))
            : 0;
          const reserve = priceMarket
            ? await marketLatencyObject(env).getPolymarketLatencyReserve(
                Math.floor(Date.now() / 1_000)
              )
            : null;
          const quoteReference = priceMarket
            ? /^(btc|bitcoin)$/i.test(requestedMarket ?? '')
              ? assessableBtcPriceContractSlug(
                  Date.now(),
                  reserve?.reserveMs ?? COLD_START_MARKET_RESERVE_MS
                )
              : requestedSlug
            : marketChoice!.id;
          const quote =
            priceMarket && !reserve
              ? null
              : await issueAssessmentQuote(
                  env,
                  object,
                  message.chat.id,
                  quoteReference,
                  selectedOutcome,
                  cost,
                  account?.linked === true,
                  available,
                  locale,
                  marketChoice,
                  reserve
                );
          if (!quote) {
            reply = localizedQuoteUnavailable(locale);
            replyMarkup = localizedMenu(locale, env);
          } else {
            reply = quote.text;
            replyMarkup = quote.keyboard;
          }
        }
      } catch {
        reply =
          locale === 'zh'
            ? '无法核验该市场或所选结果；没有发起评估或扣除积分。请检查市场和 outcome 名称后重试。'
            : 'The market or selected outcome could not be verified. No assessment ran and no credits were charged; check the market and outcome label, then retry.';
        replyMarkup = localizedMenu(locale, env);
      }
    } else if (command.command === 'language') {
      reply = locale === 'zh' ? '选择界面语言：' : 'Choose your display language:';
      replyMarkup = languageKeyboard();
    } else if (
      command.command === 'start' ||
      command.command === 'help' ||
      command.command === 'menu' ||
      command.command === 'cancel'
    ) {
      if (command.command === 'help') {
        reply =
          locale === 'zh'
            ? '使用 /menu 选择场景评估或预测市场。可直接发送 Polymarket 或 Kalshi 市场链接；HIP-4 请用 /market hip4 <关键词> 搜索，或用 /hip4 <outcomeId> 选择单个 outcome。搜索会识别单个合约、互斥结果组、关联市场和关系待核验事件；只有平台明确声明互斥的组可整组评估。确认前会显示积分费用；只有确认后才运行评估。Bot 与 Insight API 共用账户积分；API Key 月度预算是额外限制。使用 /account 查看积分，/status 检查账户服务，/support 联系支持。Bot 不连接钱包、不签署交易，也不下单。'
            : 'Use /menu to choose a scenario assessment or prediction market. Send a supported Polymarket or Kalshi market link, or search any venue with /market <venue> <terms>. HIP-4 supports /market hip4 [--testnet] <terms> and /hip4 <outcomeId> [--testnet]; choose a Question group or an individual outcome, then review the venue-defined side and quote before confirming. Only venue-declared exclusive groups can be assessed together. The bot and Insight API share account credits; API key monthly budgets are additional limits. Use /account for credits, /status for account-service status, and /support for help. The bot does not connect a wallet or place trades.';
        replyMarkup = homeKeyboard(locale);
      } else if (command.command === 'cancel') {
        await env.STATE.getByName(String(message.chat.id)).clearPendingAssessmentState(
          message.chat.id
        );
        reply =
          locale === 'zh'
            ? '待确认的评估已取消。准备好后发送 /menu。'
            : 'Pending assessments were cancelled. Send /menu when you are ready.';
        replyMarkup = homeKeyboard(locale);
      } else if (
        command.command === 'start' &&
        (command.args === 'account_linked' || command.args === 'account_unlinked')
      ) {
        await object.clearPendingAssessmentState(message.chat.id);
        object.clearScenarioQuotes(message.chat.id);
        if (command.args === 'account_linked') {
          try {
            const account = await telegramAccountStatus(env, message.chat.id);
            reply =
              locale === 'zh'
                ? `已返回 Insight Bot。${accountOverviewText(locale, account)}`
                : `Welcome back to Insight Bot. ${accountOverviewText(locale, account)}`;
          } catch {
            reply =
              locale === 'zh'
                ? '绑定确认已完成，但暂时无法刷新账户状态。请使用 /status 重试；不会因此发起评估或扣费。'
                : 'The link was confirmed, but account status could not be refreshed. Use /status to retry; no assessment or charge was started.';
          }
        } else {
          reply =
            locale === 'zh'
              ? 'Telegram 已与 Insight 解绑。Insight 账户、积分、订阅和已完成用量记录均保留。'
              : 'Telegram is disconnected from Insight. Your Insight account, credits, subscription, and completed usage history remain.';
        }
        replyMarkup = accountKeyboard(locale);
      } else if (command.command === 'start' && shareStart) {
        const callbackData =
          shareStart.scenario === 'prediction_market'
            ? 'scenario:prediction'
            : `scene:${shareStart.scenario}`;
        const page = navigationPage(callbackData, locale, scenarioNavigationOptions(env, locale));
        reply = page?.text ?? homeText(locale);
        replyMarkup = page?.replyMarkup ?? homeKeyboard(locale);
      } else {
        reply = homeText(locale);
        replyMarkup = homeKeyboard(locale);
      }
    } else if (command.command === 'privacy') {
      reply =
        locale === 'zh'
          ? '隐私与数据说明\nBot 不连接钱包，也不收集私钥、助记词或交易所密钥。公开地址仅在你确认读取后用于本次查询，不会写入评估报价或报告。评估历史仅保存场景、结论和签名收据链接，最多保留 30 天；提醒仅在你主动开启后保存场景与计划发送时间，最多保留 30 天，发送或取消后记录仍可能保留至到期。为统计分享引流，Bot 会记录与你的 Telegram 用户关联的首次私聊入口来源类别（直接进入或对应场景的分享链接），不记录分享者身份或原始分享消息。提醒不会自动读取数据、运行评估或扣积分。使用 /cancel 可取消待确认评估；使用 /unlink 可解除账户绑定。\n完整的数据使用、保留和删除说明：https://www.oracleinsight.xyz/privacy'
          : 'Privacy and data use\nThe bot never connects to a wallet or collects private keys, seed phrases, or exchange credentials. A public address is used for a one-time read only after you confirm; it is not added to the assessment quote or report. Assessment history stores only the scenario, verdict, and signed receipt link for up to 30 days. After you opt in, a reminder stores its scenario and scheduled send time for up to 30 days, including after delivery or cancellation. For referral measurement, the bot records your Telegram user ID and the source category of your first private-chat start (direct or a scenario-specific share link); it does not record who shared the link or the original message. Reminders never fetch data, run assessments, or charge credits automatically. Use /cancel to clear pending assessments or /unlink to disconnect your account.\nFull details on data use, retention, and deletion: https://www.oracleinsight.xyz/privacy';
    } else if (command.command === 'usage') {
      try {
        const usage = await telegramUsage(env, message.chat.id);
        reply = usage.length
          ? `${locale === 'zh' ? '近期已计费评估（时间为 UTC）：' : 'Recent billed assessments (UTC):'}\n${usage.map((item) => `${new Date(item.assessedAt).toISOString()} · ${item.verdict ?? (locale === 'zh' ? '未知' : 'unknown')} · ${item.chargedCredits} ${locale === 'zh' ? '积分' : 'credits'}${item.requestId ? ` · ${locale === 'zh' ? '回执' : 'receipt'} ${item.requestId}` : ''}`).join('\n')}\n\n${locale === 'zh' ? 'Bot 与 API 共用账户积分。完整流水（含充值、扣费和退款）请使用下方“充值与完整账单”打开 Insight 网页。' : 'Bot and API usage share account credits. For the full ledger, including top-ups, charges, and refunds, open Insight billing using the button below.'}`
          : locale === 'zh'
            ? '暂无已计费的评估记录。Bot 与 API 共用账户积分；完整积分流水可在 Insight 网页查看。'
            : 'No billed assessments yet. Bot and API usage share account credits; view the full credit ledger on the Insight website.';
      } catch {
        reply =
          locale === 'zh'
            ? '暂时无法读取用量记录，请稍后重试。'
            : 'Usage history is temporarily unavailable. Please retry later.';
      }
      replyMarkup = accountKeyboard(locale);
    } else if (command.command === 'link') {
      try {
        await object.clearPendingAssessmentState(message.chat.id);
        object.clearScenarioQuotes(message.chat.id);
        const link = await telegramAccountLink(env, message.chat.id);
        reply =
          locale === 'zh'
            ? `打开下方 Insight 官方链接，登录后确认绑定。链接仅可使用一次，并将在 15 分钟后过期：\n${link}\n\n绑定只关联 Insight 与 Telegram 账户，不会授权或提交交易。`
            : `Open the official Insight link below, sign in, and confirm the connection. The link works once and expires in 15 minutes:\n${link}\n\nThis only links your Insight and Telegram accounts; it does not authorize or submit transactions.`;
        replyMarkup = accountKeyboard(locale);
      } catch {
        reply =
          locale === 'zh'
            ? '暂时无法创建账户绑定链接，当前连接状态未更改。请稍后重试 /link，或使用 /account 查看状态。'
            : 'I couldn’t create an account link. Your current connection was not changed; retry /link later or use /account to check its status.';
        replyMarkup = accountKeyboard(locale);
      }
    } else if (command.command === 'account') {
      try {
        const account = await telegramAccountStatus(env, message.chat.id);
        reply = accountOverviewText(locale, account);
      } catch {
        reply =
          locale === 'zh'
            ? '暂时无法读取 Insight 账户。没有发起评估，也没有更改账户。请稍后重试。'
            : 'I couldn’t load your Insight account. No assessment was started and no account changes were made. Please try again later.';
      }
      replyMarkup = accountKeyboard(locale);
    } else if (command.command === 'status') {
      try {
        const account = await telegramAccountStatus(env, message.chat.id);
        reply = accountServiceStatusText(locale, account);
      } catch {
        reply =
          locale === 'zh'
            ? `Insight 账户与积分服务：暂时无法连接。评估数据没有读取，本次没有扣费。请稍后重试 /status，或联系支持：${INSIGHT_TELEGRAM_SUPPORT_EMAIL}`
            : `Insight account and credit service: temporarily unavailable. No assessment data was read and no credits were charged. Retry /status later or contact ${INSIGHT_TELEGRAM_SUPPORT_EMAIL}.`;
      }
      replyMarkup = accountKeyboard(locale);
    } else if (command.command === 'support') {
      reply =
        locale === 'zh'
          ? `需要账户绑定、积分或评估帮助？请打开 Insight 联系页或发送邮件至 ${INSIGHT_TELEGRAM_SUPPORT_EMAIL}。请提供问题涉及的命令、UTC 时间和账单回执编号（如果有）。不要发送密码、登录验证码、私钥或助记词；官方支持不会索取这些信息。`
          : `Need help with account linking, credits, or an assessment? Open the Insight contact page or email ${INSIGHT_TELEGRAM_SUPPORT_EMAIL}. Include the command, approximate UTC time, and billing receipt ID if available. Never send passwords, login codes, private keys, or seed phrases; official support will not ask for them.`;
      replyMarkup = supportKeyboard(locale);
    } else if (command.command === 'unlink') {
      try {
        const unlinked = await unlinkTelegramAccount(env, message.chat.id);
        let pendingStateCleared = false;
        try {
          await object.clearPendingAssessmentState(message.chat.id);
          pendingStateCleared = true;
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'telegram_pending_state_cleanup_failed',
              code: safeOperationalErrorCode(error),
            })
          );
        }
        if (!pendingStateCleared) {
          reply = unlinked
            ? locale === 'zh'
              ? 'Insight 账户绑定已解除，但待处理评估状态清理未能确认。请勿使用旧确认按钮；联系支持后再继续。'
              : 'Your Insight account was unlinked, but cleanup of pending assessment state could not be confirmed. Do not use old confirmation buttons; contact support before continuing.'
            : locale === 'zh'
              ? '未找到 Insight 账户绑定，但待处理评估状态清理未能确认。请勿使用旧确认按钮；联系支持后再继续。'
              : 'No Insight account link was found, but pending assessment cleanup could not be confirmed. Do not use old confirmation buttons; contact support before continuing.';
        } else if (unlinked) {
          reply =
            locale === 'zh'
              ? 'Telegram 已与 Insight 账户解绑，所有待处理的市场、场景和来源证据确认均已清除。解绑不会删除已完成的用量记录或已保存证据；请发送 /privacy 查看保留与删除说明。'
              : 'Telegram is unlinked from Insight, and all pending market, scenario, and source-evidence confirmations were cleared. Completed usage records and saved evidence remain; send /privacy for retention and deletion details.';
        } else {
          reply =
            locale === 'zh'
              ? '此 Telegram 聊天原本没有绑定 Insight 账户；所有待处理的评估确认均已清除。'
              : 'This Telegram chat was not linked to an Insight account. All pending assessment confirmations were cleared.';
        }
        replyMarkup = accountKeyboard(locale);
      } catch {
        reply =
          locale === 'zh'
            ? '暂时无法解除绑定，没有确认账户变更。请稍后重试；不要使用旧确认按钮。'
            : 'Could not confirm the unlink operation. Please retry later and do not use old confirmation buttons.';
      }
    } else {
      if (command.command === 'check' && (!validCheck || !requestedSlug || !requestedSide)) {
        const hasSupportedShape = Boolean(
          requestedSlug && isSupportedPriceContractSlug(requestedSlug)
        );
        if (!requestedSlug)
          reply =
            locale === 'zh'
              ? '用法：/check <Polymarket event/market 链接|slug|ID> [结果名称]。Event 链接会先列出开放子市场；也可直接发送链接。'
              : 'Usage: /check <Polymarket event/market link|slug|ID> [outcome]. Event links list open markets first; you can also send a link directly.';
        else if (hasSupportedShape)
          reply =
            locale === 'zh'
              ? '请在 /check 后提供市场链接、slug 或 ID；如知道结果名称，可一并提供。'
              : 'Provide a market link, slug, or ID after /check; add the exact outcome name if you already know it.';
        else
          reply =
            locale === 'zh'
              ? '无法识别市场、event 或结果名称。请使用 Polymarket event/market 链接、slug 或 ID；event 需要先选具体开放市场。'
              : 'Market, event, or outcome not recognized. Use a Polymarket event/market link, slug, or ID; events require selecting a specific open market first.';
      } else if (command.command === 'evidence' && (!validEvidence || !requestedMarketId)) {
        reply =
          locale === 'zh'
            ? '用法：/evidence <Polymarket market ID>。仅支持已审核绑定的 BLS 宏观市场。'
            : 'Usage: /evidence <Polymarket market ID>. Only reviewed BLS macro-market bindings are supported.';
      } else if (command.command === 'evidence-record' && !validEvidenceRecord) {
        reply =
          locale === 'zh'
            ? '用法：/evidence-record <record-id>（来源证据记录编号）'
            : 'Usage: /evidence-record <record-id> (source-evidence record number)';
      } else if (command.command === 'evidence-record' && requestedEvidenceRecordId) {
        try {
          const recordId = Number(requestedEvidenceRecordId);
          const stored = await object.getSourceEvidence(recordId, Math.floor(Date.now() / 1000));
          if (!stored) {
            reply =
              locale === 'zh'
                ? '找不到此聊天中的来源证据记录，或该记录已超过 30 天保留期限。'
                : 'This source-evidence record is unavailable in this chat or has passed its 30-day retention period.';
          } else {
            const payload = readStoredMarketEvidence(stored);
            reply =
              locale === 'zh'
                ? `原始签名来源证据记录 ${recordId}。采集时间：${stored.collectedAt}。此处保存的是签发时的签名，可能已过期；这不是新的评估。`
                : `Original signed source-evidence record ${recordId}. Collected ${stored.collectedAt}. The signature is archived as issued and may have expired; this is not a new assessment.`;
            evidenceDocument = { recordId, value: payload };
          }
        } catch (error) {
          const reason = safeOperationalErrorCode(error);
          console.error(
            JSON.stringify({ event: 'polymarket_evidence_record_read_failed', code: reason })
          );
          reply =
            locale === 'zh'
              ? '无法安全读取该来源证据记录。'
              : 'Could not read that source-evidence record safely.';
        }
      } else if (command.command === 'evidence' && requestedMarketId) {
        try {
          const account = await telegramAccountStatus(env, message.chat.id);
          const cost = account.sourceEvidenceCostCredits;
          if (!account.linked) {
            reply =
              locale === 'zh'
                ? 'BLS 来源证据需要绑定 Insight 账户并使用自己的积分。使用 /link 绑定后再试。'
                : 'BLS source evidence requires a linked Insight account and your own credits. Use /link, then try again.';
          } else if (
            !Number.isSafeInteger(cost) ||
            !cost ||
            !Number.isSafeInteger(account.balance) ||
            !Number.isSafeInteger(account.frozen)
          ) {
            reply =
              locale === 'zh'
                ? '暂时无法确认来源证据价格或余额；没有发起请求，请稍后重试。'
                : 'The source-evidence price or balance could not be verified. No request was made; retry later.';
          } else if (account.balance! - account.frozen! < cost) {
            reply =
              locale === 'zh'
                ? `可用积分不足。本次来源证据需要 ${cost} 积分，当前可用 ${Math.max(0, account.balance! - account.frozen!)}。`
                : `Not enough available credits. This source-evidence request needs ${cost}; available: ${Math.max(0, account.balance! - account.frozen!)}.`;
          } else if (!confirmedEvidence) {
            const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
              byte.toString(16).padStart(2, '0')
            ).join('');
            const now = Math.floor(Date.now() / 1_000);
            object.createEvidenceQuote(
              token,
              message.chat.id,
              requestedMarketId,
              cost,
              now + 7 * 86_400,
              now
            );
            const available = account.balance! - account.frozen!;
            reply =
              locale === 'zh'
                ? `请求已审核绑定的 BLS 宏观来源证据？成功生成并验证后扣除 ${cost} Insight 积分；当前可用 ${available}。最新市场规则和 BLS 数据只会在确认后读取。此确认保留 7 天。不会判断市场结果、比较阈值或给出预测。`
                : `Request reviewed BLS macro-source evidence? ${cost} Insight credits are charged only after a signed record is produced and verified; available: ${available}. Current market rules and BLS data are read only after confirmation. This confirmation lasts 7 days. No outcome, threshold comparison, or forecast is produced.`;
            replyMarkup = {
              inline_keyboard: [
                [
                  {
                    text: locale === 'zh' ? '确认并获取证据' : 'Confirm and collect evidence',
                    callback_data: `evidence-confirm:${token}`,
                  },
                ],
                [{ text: locale === 'zh' ? '取消' : 'Cancel', callback_data: 'menu:cancel' }],
              ],
            };
          } else if (
            confirmedEvidence.marketId !== requestedMarketId ||
            confirmedEvidence.cost !== cost
          ) {
            reply =
              locale === 'zh'
                ? '证据价格或市场已变化，没有发起请求。请重新发送 /evidence 查看当前费用。'
                : 'The evidence price or market changed. No request was made; send /evidence again to review the current cost.';
          } else {
            linkedAssessmentForRefund = {
              telegramUserId: message.chat.id,
              updateId: update.update_id,
              product: 'source_evidence',
            };
            const verified = await collectMarketEvidence(env, requestedMarketId, {
              telegramUserId: message.chat.id,
              updateId: update.update_id,
            });
            const payload = JSON.parse(verified.payloadJson) as unknown;
            await object.storeSourceEvidence(
              update.update_id,
              verified.marketId,
              verified.collectedAt,
              verified.evidenceHash,
              verified.payloadJson,
              Math.floor(Date.now() / 1000)
            );
            reply = `${verified.summary}\n${locale === 'zh' ? `本次扣除 ${verified.chargedCredits} Insight 积分；剩余 ${verified.balanceAfter}。` : `Charged ${verified.chargedCredits} Insight credits; remaining ${verified.balanceAfter}.`}`;
            evidenceDocument = { recordId: update.update_id, value: payload };
            successfulPolymarketAssessment = true;
          }
        } catch (error) {
          const code = safeOperationalErrorCode(error);
          console.error(
            JSON.stringify({ event: 'telegram_polymarket_source_evidence_failed', code })
          );
          const duplicateUpdate =
            code === 'INSIGHT_HTTP_409' || code === 'TELEGRAM_UPDATE_ALREADY_CHARGED';
          let refundConfirmed = false;
          if (duplicateUpdate) {
            linkedAssessmentForRefund = null;
          } else if (linkedAssessmentForRefund) {
            try {
              await refundUndeliveredAssessment(
                env,
                message.chat.id,
                update.update_id,
                'source_evidence'
              );
              refundConfirmed = true;
            } catch (refundError) {
              console.error(
                JSON.stringify({
                  event: 'telegram_source_evidence_refund_failed',
                  code: safeOperationalErrorCode(refundError),
                })
              );
            }
          }
          if (refundConfirmed) linkedAssessmentForRefund = null;
          reply = duplicateUpdate
            ? locale === 'zh'
              ? '这个 Telegram 更新编号已处理过。没有重复获取证据，也没有冲正原扣费；请重新发起一个新的证据请求。'
              : 'This Telegram update was already handled. Evidence was not collected again and the earlier charge was not reversed. Start a new evidence request.'
            : refundConfirmed
              ? locale === 'zh'
                ? '无法生成或验证 BLS 来源证据；系统已确认没有扣费或已冲正。请检查市场是否仍开放且存在已审核 BLS 绑定，然后重试。'
                : 'BLS source evidence could not be produced or verified. The system confirmed that no charge remains. Check that the market is open and has a reviewed BLS binding, then retry.'
              : locale === 'zh'
                ? '无法确认来源证据请求的扣费冲正。请先用 /account 查看余额并联系支持；不要重复提交。'
                : 'The source-evidence charge reversal is unconfirmed. Check /account and contact support before retrying; do not resubmit yet.';
        }
      } else {
        let linkedAccount: TelegramAccountStatus | null = null;
        if (env.TELEGRAM_INTEGRATION_PRIVATE_KEY) {
          try {
            linkedAccount = await telegramAccountStatus(env, message.chat.id);
          } catch {
            reply =
              'Insight account status is temporarily unavailable. No assessment was requested or charged; please retry.';
          }
        }
        if (!reply && confirmedAssessment && requestedSlug && requestedSide) {
          try {
            const nowMs = Date.now();
            const nowSeconds = Math.floor(nowMs / 1_000);
            const priceMarket =
              isSupportedPriceContractSlug(requestedSlug) &&
              ['up', 'down'].includes(requestedSide.toLowerCase());
            const reserve = priceMarket
              ? await marketLatencyObject(env).getPolymarketLatencyReserve(nowSeconds)
              : null;
            if (priceMarket && !reserve) {
              reply = localizedQuoteUnavailable(locale);
            } else {
              const currentSlug = priceMarket
                ? assessableBtcPriceContractSlug(nowMs, reserve!.reserveMs)
                : requestedSlug;
              const marketStillUsable =
                !priceMarket ||
                (currentSlug === requestedSlug &&
                  hasUsableMarketWindow(
                    priceContractEndTimeMs(requestedSlug) ?? Number.NaN,
                    nowMs,
                    reserve!.reserveMs
                  ));
              const freshCost = linkedAccount?.assessmentCostCredits;
              const available = linkedAccount?.linked
                ? Math.max(0, (linkedAccount.balance ?? 0) - (linkedAccount.frozen ?? 0))
                : 0;
              if (
                typeof freshCost !== 'number' ||
                !Number.isSafeInteger(freshCost) ||
                freshCost <= 0
              ) {
                reply = localizedQuoteUnavailable(locale);
              } else if (
                !marketStillUsable ||
                freshCost !== confirmedAssessment.cost ||
                (linkedAccount?.linked === true && available < freshCost)
              ) {
                const quote = await issueAssessmentQuote(
                  env,
                  object,
                  message.chat.id,
                  currentSlug,
                  confirmedAssessment.side,
                  freshCost,
                  linkedAccount?.linked === true,
                  available,
                  locale,
                  null,
                  reserve
                );
                reply = quote?.text ?? localizedQuoteUnavailable(locale);
                if (quote) replyMarkup = quote.keyboard;
              } else {
                const freshReference = await fetchMarketReference(
                  requestedSlug,
                  confirmedAssessment.side
                );
                if (
                  exceedsOnePriceTick(
                    confirmedAssessment.referencePrice,
                    freshReference.price,
                    Math.min(confirmedAssessment.tickSize, freshReference.tickSize)
                  )
                ) {
                  const quote = await issueAssessmentQuote(
                    env,
                    object,
                    message.chat.id,
                    requestedSlug,
                    confirmedAssessment.side,
                    freshCost,
                    linkedAccount?.linked === true,
                    available,
                    locale,
                    null,
                    reserve
                  );
                  reply = quote?.text ?? localizedQuoteUnavailable(locale);
                  if (quote) replyMarkup = quote.keyboard;
                } else {
                  confirmedReference = freshReference;
                }
              }
            }
          } catch {
            reply = localizedQuoteUnavailable(locale);
          }
        }
        if (
          !reply &&
          linkedAccount?.linked &&
          requestedSlug &&
          requestedSide &&
          confirmedAssessment
        ) {
          // If the Insight response is interrupted after its billing commit, ask
          // its idempotent compensation route to refund this update key. When
          // nothing was charged the refund endpoint safely reports NOT_CHARGED.
          linkedAssessmentForRefund = {
            telegramUserId: message.chat.id,
            updateId: update.update_id,
          };
          try {
            const priceMarket =
              isSupportedPriceContractSlug(requestedSlug) &&
              ['up', 'down'].includes(requestedSide.toLowerCase());
            const linked = { telegramUserId: message.chat.id, updateId: update.update_id };
            const checked = priceMarket
              ? await checkMarket(
                  env,
                  requestedSlug,
                  requestedSide.toLowerCase() === 'up' ? 'buy_up' : 'buy_down',
                  linked,
                  locale,
                  confirmedReference ?? undefined
                )
              : await checkPolymarketOutcome(
                  env,
                  requestedSlug,
                  requestedSide,
                  linked,
                  locale,
                  confirmedReference ?? undefined
                );
            reply = checked.report;
            evidenceDocument = {
              recordId: update.update_id,
              value: {
                schema: priceMarket
                  ? 'insight.polymarket-binary-market-assessment-report.v1'
                  : 'insight.polymarket-market-assessment-report.v1',
                decision: checked.decision,
              },
            };
            if (priceMarket && (priceContractEndTimeMs(requestedSlug) ?? 0) <= Date.now())
              throw new Error('MARKET_CLOSED_DURING_ASSESSMENT');
            successfulPolymarketAssessment = true;
            expandableAssessmentResult = true;
          } catch (error) {
            const reason = error instanceof Error ? error.message : 'UNKNOWN';
            const failureCode = safeOperationalErrorCode(reason);
            const duplicateUpdate =
              failureCode === 'INSIGHT_HTTP_409' ||
              failureCode === 'TELEGRAM_UPDATE_ALREADY_CHARGED';
            console.error(
              JSON.stringify({
                event: 'telegram_linked_polymarket_assessment_failed',
                code: failureCode,
              })
            );
            let refundConfirmed = false;
            if (duplicateUpdate) {
              linkedAssessmentForRefund = null;
            } else {
              try {
                await refundUndeliveredAssessment(env, message.chat.id, update.update_id);
                refundConfirmed = true;
                linkedAssessmentForRefund = null;
              } catch (refundError) {
                const refundReason = safeOperationalErrorCode(refundError);
                console.error(
                  JSON.stringify({
                    event: 'telegram_assessment_interrupted_refund_failed',
                    code: refundReason,
                  })
                );
              }
            }
            reply = duplicateUpdate
              ? locale === 'zh'
                ? '这个 Telegram 更新编号已处理过。请重新提交并确认一个新的评估；原有扣费不会因重复请求而冲正。'
                : 'This Telegram update was already handled. Submit and confirm a fresh assessment; the original charge is not reversed for a replay.'
              : reason === 'CREDIT_EXHAUSTED' || reason === 'INSIGHT_HTTP_402'
                ? locale === 'zh'
                  ? 'Insight 可用积分不足。使用 /account 查看余额，并前往 Insight 账单充值。本次没有完成评估或扣费。'
                  : 'Your Insight credit balance cannot cover this assessment. Use /account to check your balance and open Insight Billing to add credits. No assessment was delivered.'
                : reason === 'TELEGRAM_ACCOUNT_NOT_LINKED'
                  ? locale === 'zh'
                    ? '账户尚未完成绑定。使用 /link 并在 Insight 官方网站确认。'
                    : 'Your account link is not available yet. Use /link and confirm it on the official Insight website.'
                  : !refundConfirmed
                    ? locale === 'zh'
                      ? '评估未能完成，当前无法确认扣费冲正。请先用 /account 查看余额并联系 /support；不要重新提交。'
                      : 'The assessment could not be completed and the charge reversal is unconfirmed. Check /account and contact /support before retrying; do not resubmit.'
                    : reason === 'POLYMARKET_PRICE_MOVED' && confirmedAssessment
                      ? await (async () => {
                          const cost = linkedAccount?.assessmentCostCredits;
                          if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0)
                            return localizedQuoteUnavailable(locale);
                          try {
                            const priceMarket =
                              isSupportedPriceContractSlug(requestedSlug) &&
                              ['up', 'down'].includes((requestedSide ?? '').toLowerCase());
                            const reserve = priceMarket
                              ? await marketLatencyObject(env).getPolymarketLatencyReserve(
                                  Math.floor(Date.now() / 1_000)
                                )
                              : null;
                            const currentSlug = priceMarket
                              ? assessableBtcPriceContractSlug(
                                  Date.now(),
                                  reserve?.reserveMs ?? COLD_START_MARKET_RESERVE_MS
                                )
                              : requestedSlug;
                            const available = linkedAccount?.linked
                              ? Math.max(
                                  0,
                                  (linkedAccount.balance ?? 0) - (linkedAccount.frozen ?? 0)
                                )
                              : 0;
                            const quote = await issueAssessmentQuote(
                              env,
                              object,
                              message.chat.id,
                              currentSlug,
                              confirmedAssessment.side,
                              cost,
                              linkedAccount?.linked === true,
                              available,
                              locale,
                              null,
                              reserve
                            );
                            if (quote) {
                              replyMarkup = quote.keyboard;
                              return `${locale === 'zh' ? '评估期间参考价格变化，旧报价已作废。请审核新报价：\n\n' : 'The reference price moved during assessment, so the old quote was discarded. Review this new quote:\n\n'}${quote.text}`;
                            }
                          } catch {
                            /* fail closed and tell the user no current quote is available */
                          }
                          return localizedQuoteUnavailable(locale);
                        })()
                      : polymarketAssessmentFailure(error, locale);
          }
        } else if (!reply && linkedAccount && !linkedAccount.linked) {
          const cost = linkedAccount.assessmentCostCredits;
          if (
            !confirmedAssessment ||
            typeof cost !== 'number' ||
            cost !== confirmedAssessment.cost ||
            env.ALLOWED_CHAT_IDS?.trim() === '*' ||
            !env.TELEGRAM_INTEGRATION_PRIVATE_KEY ||
            !confirmedReference
          ) {
            reply =
              locale === 'zh'
                ? '当前试用条件无法确认或不在封闭试点范围内，没有运行评估。请绑定账户后使用自己的积分，或稍后重试。'
                : 'The sponsored trial cannot be verified or is outside the closed pilot, so no assessment ran. Link your account to use your credits, or retry later.';
          }
          const globalBudget = env.STATE.getByName('sponsored-trial-global-v1');
          if (
            !reply &&
            !globalBudget.reserveSponsoredTrialBudget(
              update.update_id,
              cost as number,
              Math.floor(Date.now() / 1000)
            )
          ) {
            reply =
              locale === 'zh'
                ? '本月赞助试用额度已用完或暂不可用。没有发起评估；请绑定 Insight 账户使用自己的积分。'
                : 'The monthly sponsored trial budget is exhausted or unavailable. No assessment was started; link an Insight account to use your credits.';
          } else if (!reply) reservedSponsoredBudget = true;
          const trial = !reply
            ? await object.reservePolymarketTrial(
                message.chat.id,
                update.update_id,
                Math.floor(Date.now() / 1000)
              )
            : 'in_progress';
          if (!reply && trial === 'used') {
            reply =
              locale === 'zh'
                ? '你的赞助试用已使用。使用 /link 绑定 Insight 账户后，可使用自己的积分继续；使用 /account 查看账户。'
                : 'Your sponsored assessment has been used. Link an Insight account with /link to continue using your own credits; use /account to review your account.';
          } else if (!reply && trial === 'in_progress') {
            reply =
              locale === 'zh'
                ? '你的赞助评估仍在处理中。请等待结果后再开始下一次。'
                : 'Your sponsored assessment is still processing. Please wait for its result before starting another.';
          } else if (!reply) {
            reservedFreeTrial = true;
          }
        }

        if (!reply && reservedFreeTrial && requestedSlug && requestedSide) {
          try {
            const priceMarket =
              isSupportedPriceContractSlug(requestedSlug) &&
              ['up', 'down'].includes(requestedSide.toLowerCase());
            const checked = priceMarket
              ? await checkMarket(
                  env,
                  requestedSlug,
                  requestedSide.toLowerCase() === 'up' ? 'buy_up' : 'buy_down',
                  undefined,
                  locale,
                  confirmedReference ?? undefined
                )
              : await checkPolymarketOutcome(
                  env,
                  requestedSlug,
                  requestedSide,
                  undefined,
                  locale,
                  confirmedReference ?? undefined
                );
            reply = checked.report;
            evidenceDocument = {
              recordId: update.update_id,
              value: {
                schema: priceMarket
                  ? 'insight.polymarket-binary-market-assessment-report.v1'
                  : 'insight.polymarket-market-assessment-report.v1',
                decision: checked.decision,
              },
            };
            if (priceMarket && (priceContractEndTimeMs(requestedSlug) ?? 0) <= Date.now())
              throw new Error('MARKET_CLOSED_DURING_ASSESSMENT');
            successfulPolymarketAssessment = true;
            expandableAssessmentResult = true;
            reply +=
              locale === 'zh'
                ? '\n赞助试用：未扣除你的积分。试用后请使用 /link 绑定 Insight 账户以继续。'
                : '\nSponsored trial: no user credits were charged. Link your Insight account with /link to continue after this sample.';
          } catch (error) {
            const reason = safeOperationalErrorCode(error);
            console.error(
              JSON.stringify({ event: 'polymarket_trial_assessment_failed', code: reason })
            );
            reply = polymarketAssessmentFailure(error, locale);
            if (reservedSponsoredBudget)
              env.STATE.getByName('sponsored-trial-global-v1').releaseSponsoredTrialBudget(
                update.update_id,
                Math.floor(Date.now() / 1000)
              );
            if (reason === 'POLYMARKET_PRICE_MOVED' && confirmedAssessment && linkedAccount) {
              try {
                const priceMarket =
                  isSupportedPriceContractSlug(requestedSlug) &&
                  ['up', 'down'].includes((requestedSide ?? '').toLowerCase());
                const reserve = priceMarket
                  ? await marketLatencyObject(env).getPolymarketLatencyReserve(
                      Math.floor(Date.now() / 1_000)
                    )
                  : null;
                const currentSlug = priceMarket
                  ? assessableBtcPriceContractSlug(
                      Date.now(),
                      reserve?.reserveMs ?? COLD_START_MARKET_RESERVE_MS
                    )
                  : requestedSlug;
                const freshCost = linkedAccount.assessmentCostCredits;
                if (
                  typeof freshCost !== 'number' ||
                  !Number.isSafeInteger(freshCost) ||
                  freshCost <= 0
                )
                  throw new Error('PRICE_UNAVAILABLE');
                const quote = await issueAssessmentQuote(
                  env,
                  object,
                  message.chat.id,
                  currentSlug,
                  confirmedAssessment.side,
                  freshCost,
                  false,
                  0,
                  locale,
                  null,
                  reserve
                );
                if (quote) {
                  reply = `${locale === 'zh' ? '评估期间参考价格变化，旧报价已作废。请审核新报价：\n\n' : 'The reference price moved during assessment, so the old quote was discarded. Review this new quote:\n\n'}${quote.text}`;
                  replyMarkup = quote.keyboard;
                }
              } catch {
                /* fail closed and keep the no-assessment response */
              }
            }
          }
        }
      }
    }

    if (command.command === 'check' && !replyMarkup) replyMarkup = localizedMenu(locale, env);
    const assessmentPresentation =
      expandableAssessmentResult && reply !== null
        ? assessmentResultPresentation(reply, locale)
        : null;
    let delivered: boolean;
    if (evidenceDocument) {
      const shareMarkup = assessmentShareKeyboard(env, evidenceDocument.value, locale);
      const reportDelivered = await sendTelegramEvidenceRecord(
        env,
        message.chat.id,
        assessmentPresentation?.caption ?? reply ?? '',
        evidenceDocument.recordId,
        evidenceDocument.value,
        isRecord(evidenceDocument.value) &&
          evidenceDocument.value.schema === 'insight.multi-outcome-market-assessment-report.v1'
          ? MAX_RESPONSE_BYTES
          : 64 * 1024,
        shareMarkup
      );
      if (reportDelivered && shareMarkup) {
        try {
          await recordAssessmentHistory(
            env,
            object,
            message.chat.id,
            message.from?.id,
            evidenceDocument.recordId,
            evidenceDocument.value,
            locale
          );
        } catch {
          console.warn(JSON.stringify({ event: 'telegram_assessment_history_write_failed' }));
        }
      }
      if (!reportDelivered) {
        successfulPolymarketAssessment = false;
        if (linkedAssessmentForRefund) {
          try {
            await refundUndeliveredAssessment(
              env,
              linkedAssessmentForRefund.telegramUserId,
              linkedAssessmentForRefund.updateId,
              linkedAssessmentForRefund.product ?? 'assessment'
            );
            linkedAssessmentForRefund = null;
          } catch (error) {
            const reason = safeOperationalErrorCode(error);
            console.error(
              JSON.stringify({ event: 'telegram_scenario_report_refund_failed', code: reason })
            );
          }
        }
      }
      delivered =
        reportDelivered ||
        (await sendTelegramMessage(
          env,
          message.chat.id,
          linkedAssessmentForRefund
            ? locale === 'zh'
              ? '评估报告文件发送失败，冲正暂未确认。请先用 /account 查看余额并联系支持，不要重复提交。'
              : 'The report file could not be delivered and reversal is not confirmed. Check /account and contact support before retrying.'
            : locale === 'zh'
              ? '评估报告文件发送失败；系统已确认本次没有扣费或已完成冲正。请稍后重新请求。'
              : 'The report file could not be delivered; the system confirmed no charge remains for this attempt. Please retry later.',
          replyMarkup
        ));
    } else
      delivered = await sendTelegramMessage(
        env,
        message.chat.id,
        assessmentPresentation?.expandableText ??
          reply ??
          (locale === 'zh'
            ? '请求未完成，没有交付评估结果；请从 /menu 重新开始。'
            : 'The request did not complete and no assessment result was delivered. Restart from /menu.'),
        replyMarkup,
        assessmentPresentation?.hasDetails ? 'HTML' : undefined
      );
    if (delivered && linkedAssessmentForRefund && !successfulPolymarketAssessment) {
      try {
        await refundUndeliveredAssessment(
          env,
          linkedAssessmentForRefund.telegramUserId,
          linkedAssessmentForRefund.updateId,
          linkedAssessmentForRefund.product ?? 'assessment'
        );
      } catch (error) {
        const reason = safeOperationalErrorCode(error);
        console.error(
          JSON.stringify({
            event: 'telegram_assessment_interrupted_refund_retry_failed',
            code: reason,
          })
        );
      }
    }
    if (!delivered) {
      if (reservedFreeTrial) object.releasePolymarketTrial(message.chat.id, update.update_id);
      if (reservedSponsoredBudget)
        env.STATE.getByName('sponsored-trial-global-v1').releaseSponsoredTrialBudget(
          update.update_id,
          Math.floor(Date.now() / 1000)
        );
      if (linkedAssessmentForRefund) {
        try {
          await refundUndeliveredAssessment(
            env,
            linkedAssessmentForRefund.telegramUserId,
            linkedAssessmentForRefund.updateId,
            linkedAssessmentForRefund.product ?? 'assessment'
          );
        } catch (error) {
          const reason = safeOperationalErrorCode(error);
          console.error(
            JSON.stringify({ event: 'telegram_assessment_delivery_refund_failed', code: reason })
          );
        }
      }
      await object.releaseUpdate(update.update_id);
      return new Response('telegram delivery failed', { status: 502 });
    }
    if (reservedFreeTrial) {
      if (successfulPolymarketAssessment) {
        object.completePolymarketTrial(message.chat.id, update.update_id);
        if (reservedSponsoredBudget)
          env.STATE.getByName('sponsored-trial-global-v1').completeSponsoredTrialBudget(
            update.update_id,
            Math.floor(Date.now() / 1000)
          );
      } else object.releasePolymarketTrial(message.chat.id, update.update_id);
    }
    if (reservedSponsoredBudget && !successfulPolymarketAssessment)
      env.STATE.getByName('sponsored-trial-global-v1').releaseSponsoredTrialBudget(
        update.update_id,
        Math.floor(Date.now() / 1000)
      );
    if (successfulPolymarketAssessment && confirmationReceivedAtMs !== null) {
      const durationMs = Date.now() - confirmationReceivedAtMs;
      try {
        await marketLatencyObject(env).recordPolymarketLatency(
          durationMs,
          Math.floor(Date.now() / 1_000)
        );
        console.log(
          JSON.stringify({ event: 'polymarket_confirmation_to_delivery_ms', durationMs })
        );
      } catch {
        console.error(JSON.stringify({ event: 'polymarket_latency_sample_record_failed' }));
      }
    }
    await object.completeUpdate(update.update_id);
    return new Response('ok');
  },
} satisfies ExportedHandler<Env>;
