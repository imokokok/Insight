/* eslint-disable max-lines -- Preserve the migrated Worker protocol and billing flow intact; route extraction should be a separate behavior-preserving change. */
import { keccak256, toBytes } from 'viem';

import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../../src/lib/perps/synthetixMainnetConstants.ts';
import { verifyInsightTelegramScenarioAssessment } from '../../src/lib/telegram/bot-verification.ts';
import {
  INSIGHT_TELEGRAM_SUPPORT_EMAIL,
  INSIGHT_TELEGRAM_SUPPORT_URL,
  parseInsightTelegramShareStartSource,
} from '../../src/lib/telegram/botLink.ts';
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

import { finishAssessmentDelivery } from './assessment-delivery.js';
import {
  assessmentExplanationInline,
  assessmentExplanationPresentation,
} from './assessment-explanation-presentation.ts';
import { assessmentHistoryUserId } from './assessment-history-actor.ts';
import {
  assessmentHistoryFallback,
  assessmentHistoryItemPage,
  assessmentHistoryNavigationMarkup,
  assessmentHistoryPage,
} from './assessment-history-presentation.ts';
import { verifyInsightBaseAgentSwapGuardDecision } from './base-agent-swap-guard-assessment.js';
import { commandOf, isUnknownBotCommand, type BotCommand } from './command-parser.ts';
import { createInsightFetcher } from './insight-fetch.js';
import { marketCatalogMessage } from './market-catalog.ts';
import {
  marketCatalogKeyboard,
  marketPickerCommand,
  marketPickerKeyboard,
  marketPickerTitle,
} from './market-pickers.ts';
import { marketUsage } from './market-preview-format.ts';
import { isMarketPreview, marketPreviewMessage, parseMarketPreview } from './market-preview.ts';
import { fitTelegramSummary } from './message-budget.js';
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
  boundAssessmentCaption,
  lendingBasisSummary,
  scenarioAssessmentFailureMessage,
  scenarioFormInvalid,
  scenarioFormPrompt,
} from './result-presentation.js';
import {
  parseScenarioCommand,
  scenarioCommandUsage,
  scenarioMemoryCommandText,
} from './scenario-command.ts';
import { accountReadMatchesEvidence } from './scenario-evidence.js';
import {
  parseScenarioAccountAddressData,
  parseScenarioMiniAppData,
} from './scenario-mini-app-api.js';
import {
  dexDirectionPresentation,
  dexSlippagePresentation,
  lendingPresentation,
  perpetualPresentation,
} from './scenario-presentation.ts';
import {
  hypercoreSpotPreviewMessage,
  isHypercoreSpotPreview,
  parseHypercoreSpotPreview,
} from './spot-preview.ts';
import { privateBetaStartMessage } from './start-access.ts';
import {
  parseTelegramAccountStatus,
  type TelegramAccountStatus,
} from './telegram-account-status.ts';
import { assertTelegramDexGuardBinding } from './telegram-dex-binding.js';
import {
  formatAssessmentThreeDimensionalSummary,
  formatTelegramEvidenceSummary,
} from './telegram-evidence-summary.js';
import {
  callerPolicyResultSummary,
  callerPolicySummary,
  verifyTelegramCallerPolicy,
} from './telegram-pretrade-verification.ts';
import { MAX_SCENARIO_REQUESTS_PER_DAY, MAX_SCENARIO_REQUESTS_PER_HOUR } from './telegram-state.js';
import { upstreamHttpError, upstreamTransportError } from './upstream-errors.ts';

import type { TelegramBotState } from './telegram-state.ts';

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
type TelegramScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

const MAX_BODY_BYTES = 32 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024;
const SCENARIO_QUOTE_TTL_SECONDS = 10 * 60;
const DEFAULT_INSIGHT_REQUEST_TIMEOUT_MS = 15_000;
// Insight's scenario-assessment route has a 60s execution budget, matching the
// pre-trade route's worst-case oracle fanout. Guarded lending/perp scenarios run
// two parallel pre-trade checks each, so the caller deadline must allow the
// route's full budget instead of aborting the bot before a valid result returns.
const INSIGHT_SCENARIO_ASSESSMENT_TIMEOUT_MS = 55_000;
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
          ...(isRecord(result) && typeof result.description === 'string'
            ? {
                telegramReason:
                  /BUTTON_URL_INVALID|BUTTON_DATA_INVALID|MESSAGE_TOO_LONG|CHAT_NOT_FOUND/i
                    .exec(result.description)?.[0]
                    ?.toUpperCase() ?? 'other',
              }
            : {}),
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
  replyMarkup?: Record<string, unknown>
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
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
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

/**
 * Edit a previously sent bot card in place. The assessment result card is a
 * document message (caption only), while failure and navigation cards are
 * text messages; Telegram rejects editMessageText on caption-only messages,
 * so fall back to editMessageCaption.
 */
async function editTelegramCardContent(
  env: Env,
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<boolean> {
  if (await editTelegramMessage(env, chatId, messageId, text, replyMarkup)) return true;
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageCaption`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          caption: text,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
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
  const boundedSummary = boundAssessmentCaption(visibleLines, maxSummaryLength, locale);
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
    const scenario = receipt.attestation.data.scenario;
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
  const scenario = receipt.attestation.data.scenario;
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

async function sendAssessmentHistoryFallback(
  env: Env,
  chatId: number,
  page: { text: string; replyMarkup: Record<string, unknown> }
): Promise<boolean> {
  const fallback = assessmentHistoryFallback(page);
  if (await sendTelegramMessage(env, chatId, fallback.text, fallback.replyMarkup, 'HTML'))
    return true;
  return sendTelegramMessage(
    env,
    chatId,
    page.text,
    assessmentHistoryNavigationMarkup(page.replyMarkup)
  );
}

async function loadAssessmentHistoryPage(
  env: Env,
  chatId: number,
  locale: 'en' | 'zh',
  before?: { createdAt: number; recordId: number }
): Promise<{ text: string; replyMarkup: Record<string, unknown> }> {
  try {
    const history = await env.STATE.getByName(String(chatId)).listScenarioAssessmentHistory({
      telegramUserId: chatId,
      now: Math.floor(Date.now() / 1_000),
      ...(before ? { before } : {}),
    });
    return assessmentHistoryPage(history, locale, true);
  } catch {
    return {
      text:
        locale === 'zh'
          ? '暂时无法读取评估历史，请稍后重试。'
          : 'Assessment history is temporarily unavailable. Please retry later.',
      replyMarkup: accountKeyboard(locale),
    };
  }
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

function scenarioInputSummary(
  scenario: string,
  request: Record<string, unknown>,
  locale: 'en' | 'zh',
  accountReadRequested = false
): string {
  const input = isRecord(request.input) ? request.input : {};
  if (scenario === 'base_lending') {
    const { chain, protocol } = lendingPresentation(input.chainId, input.protocolId);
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
    const { venue: venueName, market: marketName } = perpetualPresentation(input, locale);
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
  const slippageSummary = dexSlippagePresentation(input, guarded, locale);
  const direction = dexDirectionPresentation(dexProfile, input.direction);
  const directionLabel = direction
    ? `${direction.source} → ${direction.destination}`
    : locale === 'zh'
      ? '未知'
      : 'Unknown';
  const amount = `${String(input.amountIn)}${direction ? ` ${direction.source}` : ''}`;
  return locale === 'zh'
    ? `兑换路线：${routeName}；方向：${directionLabel}；输入数量（由你填写）：${amount}；${slippageSummary}；评估模式：${executionDetails}；参数截止时间：${new Date(Number(input.deadlineUnixSeconds) * 1000).toISOString()}`
    : `Route: ${routeName}; direction: ${directionLabel}; input amount (you entered): ${amount}; ${slippageSummary}; mode: ${executionDetails}; request deadline: ${new Date(Number(input.deadlineUnixSeconds) * 1000).toISOString()}`;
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

async function sendTelegramExplanationDocument(
  env: Env,
  chatId: number,
  recordId: number,
  content: string,
  locale: 'en' | 'zh'
): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  try {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    form.set('caption', locale === 'zh' ? '完整评估说明' : 'Full assessment explanation');
    form.set(
      'document',
      new Blob([content], { type: 'text/plain;charset=utf-8' }),
      'insight-assessment-explanation-' + recordId + '.txt'
    );
    const response = await fetch(
      'https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendDocument',
      { method: 'POST', body: form, signal: AbortSignal.timeout(10_000) }
    );
    if (!response.ok) return false;
    const body = await readBoundedStream(response.body, 8 * 1024);
    if (body === null) return false;
    const result: unknown = JSON.parse(body);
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
  const scenarioCost = account.scenarioAssessmentCostCredits;
  const prices =
    Number.isSafeInteger(scenarioCost) && scenarioCost > 0
      ? locale === 'zh'
        ? `借贷、永续和 DEX 场景评估每次 ${scenarioCost} 积分。`
        : `Lending, perpetuals, and DEX assessments cost ${scenarioCost} credits each.`
      : locale === 'zh'
        ? '当前无法读取场景评估费用。'
        : 'Current scenario assessment price is unavailable.';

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
  return parseTelegramAccountStatus(response);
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

function assessmentNextStep(verdict: unknown, locale: 'en' | 'zh'): string {
  if (verdict === 'BLOCK')
    return locale === 'zh'
      ? '下一步：查看阻断原因；如输入有误可修正后重新评估。数据不足时请等待来源恢复。'
      : 'Next: Review the blocking reasons. Correct any input errors before reassessing, or wait for missing data to recover.';
  if (verdict === 'CAUTION')
    return locale === 'zh'
      ? '下一步：人工复核下方原因、数据时效和未覆盖项。'
      : 'Next: Review the reasons, data age, and gaps manually.';
  if (verdict === 'ALLOW')
    return locale === 'zh'
      ? '下一步：核对本次输入和数据时间。结果仅适用于本次检查范围。'
      : 'Next: Check the inputs and data timestamps. The result applies only to the scope of this check.';
  return locale === 'zh'
    ? '下一步：结果信息不完整，请查看证据后再决定是否重新评估。'
    : 'Next: The result is incomplete. Review the evidence before deciding whether to reassess.';
}

function scenarioEvidenceSummary(value: unknown, locale: 'en' | 'zh'): string | null {
  return formatTelegramEvidenceSummary(value, locale);
}

// eslint-disable-next-line complexity -- Keep reservation, charge, refund, and evidence binding order explicit during the Insight migration.
async function assessLinkedScenario(
  env: Env,
  telegramUserId: number,
  updateId: number,
  request: Record<string, unknown>,
  locale: 'en' | 'zh'
): Promise<{ text: string; explanation: string | null; evidence: Record<string, unknown> }> {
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
  const explanation = assessmentExplanationPresentation(
    assessment.reasons,
    assessment.limitations,
    locale,
    scenario === 'hyperliquid_perps' &&
      isRecord(request.input) &&
      request.input.protocolId === 'hyperliquid-hip3-perps-mainnet'
      ? 5
      : 3
  );
  const notes = explanation.reasons;
  const limitations = explanation.limitations;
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
  const dimensionSummary = formatAssessmentThreeDimensionalSummary(assessment, locale);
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
  const observedPositionsCount =
    accountRead?.status === 'observed'
      ? ['collaterals', 'borrows', 'positions'].reduce(
          (count, key) => count + (Array.isArray(accountRead[key]) ? accountRead[key].length : 0),
          0
        )
      : 0;
  const accountReadBasisStatus =
    accountRead?.status === 'observed' && observedPositionsCount === 0
      ? 'observed_empty'
      : accountRead?.status;
  const summaryParts = [
    assessmentConclusion(combinedVerdict, locale),
    ...(scenario === 'base_lending' ? [lendingBasisSummary(accountReadBasisStatus, locale)] : []),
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
    assessmentNextStep(combinedVerdict, locale),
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
    ...(dimensionSummary ? [dimensionSummary] : []),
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
      ? [
          `${locale === 'zh' ? '范围限制' : 'Scope limits'}: ${limitations.join(locale === 'zh' ? '；' : '; ')}`,
        ]
      : []),
    `${locale === 'zh' ? '签名报告核验窗口截止（UTC）' : 'Signed report verification window ends (UTC)'}: ${new Date(Number(data.validUntil) * 1000).toISOString()} · ${locale === 'zh' ? '这不表示数据持续新鲜' : 'this is not a data freshness guarantee'}`,
    `${locale === 'zh' ? '签名评估摘要' : 'Signed assessment'}: ${committed}`,
    `${locale === 'zh' ? 'Insight 签名与可信密钥验证' : 'Insight signature and trusted key verification'}: ${locale === 'zh' ? '通过' : 'passed'}`,
    `${locale === 'zh' ? '交易权限' : 'Transaction authority'}: none`,
    `${locale === 'zh' ? 'Insight 扣除积分' : 'Insight credits charged'}: ${String(isRecord(response.billing) ? response.billing.chargedCredits : 'confirmed')}`,
    locale === 'zh'
      ? '这是只读风险评估，不是交易指令或结果保证；机器人不代签、不广播。'
      : 'This is a read-only risk assessment, not a trade instruction or guarantee. The bot does not sign or broadcast.',
  ];
  const summary = fitTelegramSummary(summaryParts);
  return {
    text: summary,
    explanation: explanation.fullText,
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
    refundedCredits: number;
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
    row.chargedCredits > 0 &&
    typeof row.refundedCredits === 'number' &&
    Number.isSafeInteger(row.refundedCredits) &&
    row.refundedCredits >= 0 &&
    row.refundedCredits <= row.chargedCredits
      ? [
          {
            assessedAt: row.assessedAt,
            chargedCredits: row.chargedCredits,
            refundedCredits: row.refundedCredits,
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

async function refundUndeliveredAssessment(
  env: Env,
  telegramUserId: number,
  updateId: number
): Promise<void> {
  const endpoint = new URL('/api/telegram/assessment/refund', insightBase(env));
  const response = await signedInsightJson(
    env,
    endpoint.toString(),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ telegramUserId: String(telegramUserId), updateId }),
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

function safeOperationalErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^(?:INSIGHT|TELEGRAM|SYNTHETIX|KEY_REGISTRY|SCENARIO|ATTESTATION|MARKET|CREDIT|BOT)_[A-Z0-9_]{1,72}$/.test(
    message
  )
    ? message
    : 'UNCLASSIFIED';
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
        : commandOf(messageText);
    let confirmedScenario: {
      scenario: string;
      request: Record<string, unknown>;
      cost: number;
    } | null = null;
    let reassessTarget: { chatId: number; messageId: number } | null = null;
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
      const callbackData = callback.data ?? '';
      if (message.chat.id <= 0 || callback.from.id !== message.chat.id) {
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '请在机器人私聊中打开此评估。'
            : 'Open this assessment in your private chat with the bot.'
        );
        return new Response('ok');
      }
      if (!allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS)) {
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '此私聊尚未启用内测权限。'
            : 'This private beta is not enabled for this chat yet.'
        );
        return new Response('ok');
      }
      const page = navigationPage(callbackData, locale, scenarioNavigationOptions(env, locale));
      if (page) {
        await answerTelegramCallback(env, callback.id);
        await renderNavigationMessage(env, message, page.text, page.replyMarkup);
        return new Response('ok');
      }
      const historyCursorMatch = /^history:next:(\d{1,16}):(\d{1,16})$/.exec(callbackData);
      const historyItemMatch = /^history:item:(\d{1,16})$/.exec(callbackData);
      if (historyItemMatch) {
        await answerTelegramCallback(env, callback.id);
        let page: { text: string; replyMarkup: Record<string, unknown> };
        try {
          const record = await env.STATE.getByName(
            String(message.chat.id)
          ).getScenarioAssessmentHistory({
            telegramUserId: message.chat.id,
            recordId: Number(historyItemMatch[1]),
            now: Math.floor(Date.now() / 1_000),
          });
          page = assessmentHistoryItemPage(record, locale);
        } catch {
          page = assessmentHistoryItemPage(null, locale);
        }
        if (!(await sendTelegramMessage(env, message.chat.id, page.text, page.replyMarkup))) {
          if (!(await sendAssessmentHistoryFallback(env, message.chat.id, page))) {
            await sendTelegramMessage(
              env,
              message.chat.id,
              page.text,
              assessmentHistoryNavigationMarkup(page.replyMarkup)
            );
          }
        }
        return new Response('ok');
      }
      if (callbackData === 'account:history' || historyCursorMatch) {
        await answerTelegramCallback(env, callback.id);
        const before = historyCursorMatch
          ? { createdAt: Number(historyCursorMatch[1]), recordId: Number(historyCursorMatch[2]) }
          : undefined;
        const page = await loadAssessmentHistoryPage(env, message.chat.id, locale, before);
        if (!(await sendTelegramMessage(env, message.chat.id, page.text, page.replyMarkup))) {
          if (!(await sendAssessmentHistoryFallback(env, message.chat.id, page))) {
            await renderNavigationMessage(env, message, page.text, page.replyMarkup);
          }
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
        /^reminder:create:(base_lending|hyperliquid_perps|dex_swap):(86400|604800)$/.exec(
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
          | 'dex_swap';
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
      if (callbackData === 'account:usage' || callbackData === 'account:privacy') {
        await answerTelegramCallback(env, callback.id);
        command = { command: callbackData.endsWith(':usage') ? 'usage' : 'privacy', args: '' };
      } else if (callbackData === 'language:en' || callbackData === 'language:zh') {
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
      } else if (callbackData === 'menu:cancel') {
        await answerTelegramCallback(env, callback.id, locale === 'zh' ? '已取消。' : 'Cancelled.');
        await sendTelegramMessage(
          env,
          message.chat.id,
          locale === 'zh'
            ? '已取消，没有发起评估。准备好后使用 /menu。'
            : 'Cancelled. No assessment was requested. Use /menu whenever you are ready.',
          localizedMenu(locale, env)
        );
        return new Response('ok');
      } else if (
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
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh' ? '未知场景。' : 'Unknown scenario.'
          );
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
                ? 'DEX 兑换'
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
      } else if (callbackData.startsWith('catalog:')) {
        const target = callbackData.slice('catalog:'.length);
        const catalogScenario =
          target === 'lending'
            ? 'base_lending'
            : target === 'perp'
              ? 'hyperliquid_perps'
              : target === 'swap'
                ? 'dex_swap'
                : target === 'home'
                  ? 'home'
                  : null;
        if (!catalogScenario) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '此按钮已过期，请使用 /start 打开最新菜单。'
              : 'This button has expired. Use /start for a fresh menu.'
          );
          return new Response('ok');
        }
        const catalogText =
          catalogScenario === 'home'
            ? marketCatalogMessage(locale)
            : marketPickerTitle(catalogScenario, locale);
        const catalogMarkup =
          catalogScenario === 'home'
            ? marketCatalogKeyboard(locale)
            : marketPickerKeyboard(
                catalogScenario,
                locale,
                scenarioMiniAppUrl(env, catalogScenario, locale)
              );
        await answerTelegramCallback(env, callback.id);
        if (message.message_id) {
          const edited = await editTelegramMessage(
            env,
            message.chat.id,
            message.message_id,
            catalogText,
            catalogMarkup
          );
          if (edited) return new Response('ok');
        }
        await sendTelegramMessage(env, message.chat.id, catalogText, catalogMarkup);
        return new Response('ok');
      } else if (callbackData.startsWith('pick:')) {
        // A picker click is a shortcut to a canonical text command: it lands
        // on the quoted confirmation card, never bypasses credit checks.
        const payload = callbackData.slice('pick:'.length);
        const separator = payload.indexOf(':');
        const scope = separator > 0 ? payload.slice(0, separator) : '';
        const id = separator > 0 ? payload.slice(separator + 1) : '';
        const commandName =
          scope === 'lending'
            ? 'lending'
            : scope === 'perp'
              ? 'perp'
              : scope === 'swap'
                ? 'swap'
                : null;
        const pickedScenario =
          scope === 'lending'
            ? 'base_lending'
            : scope === 'perp'
              ? 'hyperliquid_perps'
              : scope === 'swap'
                ? 'dex_swap'
                : null;
        const pickedCommand = pickedScenario ? marketPickerCommand(pickedScenario, id) : null;
        if (!commandName || !pickedCommand) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '该市场已更新，请重新选择。'
              : 'That market has changed. Please choose again.'
          );
          return new Response('ok');
        }
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh' ? '已选择，请核对确认卡。' : 'Selected. Review the confirmation card.'
        );
        command = { command: commandName, args: pickedCommand.slice(commandName.length + 2) };
      } else if (callbackData.startsWith('scenario-reassess:')) {
        // One-tap re-assessment from a result card. The remembered command is
        // re-parsed against the current registries and a fresh quote is
        // created and consumed immediately: the button click is the
        // confirmation, so the assessment runs through the same credited
        // scenario-run path as every other assessment.
        const scenarioKey = callbackData.slice('scenario-reassess:'.length);
        const commandName =
          scenarioKey === 'base_lending'
            ? 'lending'
            : scenarioKey === 'hyperliquid_perps'
              ? 'perp'
              : scenarioKey === 'dex_swap'
                ? 'swap'
                : null;
        if (
          !commandName ||
          message.chat.id <= 0 ||
          !allowedChat(message.chat.id, env.ALLOWED_CHAT_IDS) ||
          callback.from.id !== message.chat.id
        ) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '此按钮已过期，请使用 /start 打开最新菜单。'
              : 'This button has expired. Use /start for a fresh menu.'
          );
          return new Response('ok');
        }
        const memoryUserId = callback.from.id;
        let storedCommand: { requestJson: string; commandText: string } | null = null;
        try {
          storedCommand = await env.STATE.getByName(String(memoryUserId)).getLastScenarioCommand(
            memoryUserId,
            scenarioKey,
            Math.floor(Date.now() / 1000)
          );
        } catch {
          storedCommand = null;
        }
        const bare = storedCommand
          ? storedCommand.commandText.slice(('/' + commandName).length).trim()
          : '';
        const reassessCommand = bare ? parseScenarioCommand(commandName, bare) : null;
        if (!reassessCommand) {
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '没有可复评的参数；请用 /lending、/perp 或 /swap 重新评估。'
              : 'No saved parameters to re-assess; use /lending, /perp, or /swap.'
          );
          return new Response('ok');
        }
        try {
          const account = await telegramAccountStatus(env, message.chat.id);
          const cost = account.scenarioAssessmentCostCredits;
          if (!account.linked) throw new Error('TELEGRAM_ACCOUNT_NOT_LINKED');
          if (
            !Number.isSafeInteger(cost) ||
            !cost ||
            !Number.isSafeInteger(account.balance) ||
            !Number.isSafeInteger(account.frozen)
          )
            throw new Error('SCENARIO_PRICE_UNVERIFIABLE');
          if (account.balance! - account.frozen! < cost) throw new Error('CREDIT_EXHAUSTED');
          const state = env.STATE.getByName(String(message.chat.id));
          const tokenBytes = crypto.getRandomValues(new Uint8Array(12));
          const token = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, '0')).join(
            ''
          );
          const nowSec = Math.floor(Date.now() / 1000);
          await state.createScenarioQuote(
            token,
            message.chat.id,
            scenarioKey,
            JSON.stringify(reassessCommand.request),
            cost,
            nowSec + SCENARIO_QUOTE_TTL_SECONDS,
            nowSec
          );
          await answerTelegramCallback(
            env,
            callback.id,
            locale === 'zh'
              ? '已确认，正在读取当前数据并重新评估。'
              : 'Confirmed. Reading fresh data and re-assessing.'
          );
          reassessTarget = message.message_id
            ? { chatId: message.chat.id, messageId: message.message_id }
            : null;
          if (reassessTarget) {
            // In-place feedback while the run is in flight; the fresh report
            // itself is delivered as a new message below this card.
            await editTelegramCardContent(
              env,
              reassessTarget.chatId,
              reassessTarget.messageId,
              locale === 'zh'
                ? '正在重新评估，最新报告将发送在本条消息下方…'
                : 'Re-assessing; the fresh report will arrive just below…'
            );
          }
          confirmedScenario = await state.consumeScenarioQuote(token, message.chat.id, nowSec);
          if (confirmedScenario) command = { command: 'scenario-run', args: '' };
        } catch (reassessError) {
          const reassessCode = safeOperationalErrorCode(reassessError);
          await answerTelegramCallback(env, callback.id);
          await sendTelegramMessage(
            env,
            message.chat.id,
            reassessCode === 'TELEGRAM_ACCOUNT_NOT_LINKED'
              ? locale === 'zh'
                ? '此场景需要绑定 Insight 账户并使用自己的积分。使用 /link 绑定后再试。'
                : 'This scene requires a linked Insight account and your own credits. Use /link, then try again.'
              : reassessCode === 'CREDIT_EXHAUSTED'
                ? locale === 'zh'
                  ? '可用积分不足，未发起评估。'
                  : 'Not enough available credits. No assessment was started.'
                : locale === 'zh'
                  ? '暂时无法核实价格或余额；没有评估，请稍后重试。'
                  : 'The price or balance could not be verified. No assessment was requested; retry later.',
            localizedMenu(locale, env)
          );
        }
      } else {
        await answerTelegramCallback(
          env,
          callback.id,
          locale === 'zh'
            ? '此按钮已过期，请使用 /start 打开最新菜单。'
            : 'This button has expired. Use /start for a fresh menu.'
        );
        return new Response('ok');
      }
    }
    if (!command && message.chat.id > 0 && isUnknownBotCommand(messageText)) {
      command = { command: 'unknown', args: '' };
    }
    if (!command) return new Response('ok');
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
        command.command === 'language' ||
        command.command === 'markets') &&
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
        command.command === 'history' ||
        command.command === 'lending' ||
        command.command === 'perp' ||
        command.command === 'swap' ||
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

    if (command.command === 'start' && command.args === 'account_link') {
      command = { command: 'link', args: '' };
    }

    if (
      (command.command === 'lending' || command.command === 'perp' || command.command === 'swap') &&
      command.args === '' &&
      message.chat.id > 0
    ) {
      // Bare scenario command: replay the last successfully assessed command
      // for this user as a fresh confirmation card. Only commands that still
      // parse against the current registries are replayed; anything else
      // falls through to the form prompt below.
      const memoryUserId = assessmentHistoryUserId(message, undefined);
      if (typeof memoryUserId === 'number' && memoryUserId > 0) {
        try {
          const scenarioKey =
            command.command === 'lending'
              ? 'base_lending'
              : command.command === 'perp'
                ? 'hyperliquid_perps'
                : 'dex_swap';
          const stored = await env.STATE.getByName(String(memoryUserId)).getLastScenarioCommand(
            memoryUserId,
            scenarioKey,
            Math.floor(Date.now() / 1000)
          );
          const bare = stored
            ? stored.commandText.slice(('/' + command.command).length).trim()
            : '';
          if (bare && parseScenarioCommand(command.command, bare)) command.args = bare;
        } catch {
          // Memory is best-effort; fall back to the form prompt.
        }
      }
    }
    const scenarioCommand =
      miniAppPayload ??
      (command.command === 'lending' || command.command === 'perp' || command.command === 'swap'
        ? parseScenarioCommand(command.command, command.args)
        : null);
    const object = env.STATE.getByName(String(message.chat.id));
    const reservation = await object.reserveUpdate(
      update.update_id,
      Math.floor(Date.now() / 1000),

      command.command === 'scenario-run' || Boolean(scenarioCommand) ? 'check' : 'other'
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
    let assessmentExplanation: string | null = null;

    let linkedAssessmentForRefund: {
      telegramUserId: number;
      updateId: number;
    } | null = null;
    if (reservation === 'rate_limited') {
      reply =
        locale === 'zh'
          ? `已达到请求上限：每个聊天滚动 1 小时内最多 ${MAX_SCENARIO_REQUESTS_PER_HOUR} 次场景评估请求，滚动 1 天内最多 ${MAX_SCENARIO_REQUESTS_PER_DAY} 次。请稍后再试。`
          : `Request limit reached: each chat can make up to ${MAX_SCENARIO_REQUESTS_PER_HOUR} scenario requests in any rolling hour and ${MAX_SCENARIO_REQUESTS_PER_DAY} in any rolling day. Please try again later.`;
    } else if (command.command === 'markets') {
      reply = marketCatalogMessage(locale);
      replyMarkup = marketCatalogKeyboard(locale);
    } else if (command.command === 'market' && isMarketPreview(command.args)) {
      const request = parseMarketPreview(command.args);
      if (!request) {
        reply = marketUsage(locale);
      } else {
        try {
          reply = await marketPreviewMessage(request, locale);
        } catch {
          reply =
            locale === 'zh'
              ? '暂时无法读取该市场信息，请稍后重试。'
              : 'Market information is temporarily unavailable.';
        }
      }
    } else if (command.command === 'market' && isHypercoreSpotPreview(command.args)) {
      const request = parseHypercoreSpotPreview(command.args);
      if (!request) {
        reply =
          locale === 'zh'
            ? '用法：/market hypercore-spot HYPE buy 1（支持 HYPE、UBTC、USOL、UETH）'
            : 'Usage: /market hypercore-spot HYPE buy 1 (HYPE, UBTC, USOL, UETH)';
      } else {
        try {
          reply = await hypercoreSpotPreviewMessage(request, locale);
        } catch {
          reply =
            locale === 'zh'
              ? '暂时无法读取该现货盘口，请稍后重试。'
              : 'The spot book is temporarily unavailable. Please try again later.';
        }
      }
    } else if (command.command === 'market') {
      reply = marketUsage(locale);
    } else if (command.command === 'scenario-run' && confirmedScenario) {
      let duplicateUpdate = false;
      let refundConfirmed = false;
      let assessmentDelivered = false;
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
        expandableAssessmentResult = true;
        assessmentExplanation = assessed.explanation;
        assessmentDelivered = true;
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
      // Remember the assessed command for one-tap re-assessment. Only
      // successful, text-expressible assessments are remembered; failures
      // never overwrite the last good parameters.
      if (assessmentDelivered && failedScenario) {
        try {
          const memoryUserId = assessmentHistoryUserId(message, callback);
          const memoryText = scenarioMemoryCommandText(failedScenario, confirmedScenario.request);
          if (memoryText && typeof memoryUserId === 'number' && memoryUserId > 0)
            await env.STATE.getByName(String(memoryUserId)).setLastScenarioCommand(
              memoryUserId,
              failedScenario,
              JSON.stringify(confirmedScenario.request),
              memoryText,
              Math.floor(Date.now() / 1000)
            );
        } catch (memoryError) {
          console.warn(
            JSON.stringify({
              event: 'telegram_last_command_store_failed',
              code: safeOperationalErrorCode(memoryError),
            })
          );
        }
      }
      const reassessAllowed =
        failedScenario !== null && (assessmentDelivered || (refundConfirmed && !duplicateUpdate));
      replyMarkup = failedScenario
        ? scenarioFailureKeyboard(
            failedScenario,
            locale,
            refundConfirmed && !duplicateUpdate,
            reassessAllowed
          )
        : localizedMenu(locale, env);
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
        const usage = scenarioCommandUsage(
          command.command === 'lending' ? 'lending' : command.command === 'perp' ? 'perp' : 'swap',
          locale
        );
        reply = formUrl
          ? `${usage}\n\n${scenarioFormInvalid(locale)}\n\n` +
            (locale === 'zh'
              ? '也可直接点下方市场按钮生成可核对与手改的确认卡。'
              : 'Or pick a market below to open a reviewable, editable confirmation card.')
          : locale === 'zh'
            ? `${usage}\n\n参数格式或数值无效；未发起评估，也未使用默认值。可点下方市场按钮直接生成确认卡。此场景表单当前不可用，请稍后使用 /menu 重试。`
            : `${usage}\n\nThe values are invalid. No assessment was started and no defaults were applied. Pick a market below to open a confirmation card. The secure form is unavailable; try /menu again later.`;
        replyMarkup = marketPickerKeyboard(scenarioForForm, locale, formUrl);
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
                  : locale === 'zh'
                    ? 'DEX 兑换'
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
    } else if (command.command === 'unknown') {
      reply =
        locale === 'zh'
          ? '未识别此命令。发送 /help 查看使用说明，或发送 /menu 打开主菜单。'
          : 'Unknown command. Send /help for guidance or /menu to open the main menu.';
      replyMarkup = homeKeyboard(locale);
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
            ? '使用 /menu 选择借贷、永续或 DEX 场景评估。确认前会显示积分费用。使用 /account 查看积分，/status 检查账户服务，/support 联系支持。Bot 不连接钱包、不签署交易，也不下单。'
            : 'Use /menu to choose lending, perpetuals, or DEX assessments. Review the credit cost before confirming. Use /account for credits, /status for account-service status, and /support for help. The bot does not connect a wallet or place trades.';
        reply +=
          locale === 'zh'
            ? '\n已审核市场目录：/markets；只读市场预览：/market hypercore-spot HYPE buy 1、/market xyz-catalog SP500、/market robinhood-stock AAPL、/market variational BTC-PERP perpetual size_1k。'
            : '\nReviewed market catalog: /markets; read-only market previews: /market hypercore-spot HYPE buy 1, /market xyz-catalog SP500, /market robinhood-stock AAPL, /market variational BTC-PERP perpetual size_1k.';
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
        const callbackData = `scene:${shareStart.scenario}`;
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
          ? '隐私与数据说明\nBot 不连接钱包，也不收集私钥、助记词或交易所密钥。公开地址仅在你确认读取后用于本次查询，不会写入评估报价或报告。评估历史仅保存场景、结论和签名收据链接，最多保留 30 天；提醒仅在你主动开启后保存场景与计划发送时间，最多保留 30 天，发送或取消后记录仍可能保留至到期。为统计分享引流，Bot 会记录与你的 Telegram 用户关联的首次私聊入口来源类别（直接进入或对应场景的分享链接），不记录分享者身份或原始分享消息。提醒不会自动读取数据、运行评估或扣积分。使用 /cancel 可取消待确认评估；使用 /unlink 可解除账户绑定。为支持一键复评，Bot 还会按场景保存你最近一次成功评估的参数（仅命令文本，不含结果），最多保留 30 天。\n完整的数据使用、保留和删除说明：https://www.oracleinsight.xyz/privacy'
          : 'Privacy and data use\nThe bot never connects to a wallet or collects private keys, seed phrases, or exchange credentials. A public address is used for a one-time read only after you confirm; it is not added to the assessment quote or report. Assessment history stores only the scenario, verdict, and signed receipt link for up to 30 days. After you opt in, a reminder stores its scenario and scheduled send time for up to 30 days, including after delivery or cancellation. For referral measurement, the bot records your Telegram user ID and the source category of your first private-chat start (direct or a scenario-specific share link); it does not record who shared the link or the original message. Reminders never fetch data, run assessments, or charge credits automatically. Use /cancel to clear pending assessments or /unlink to disconnect your account. To support one-tap re-assessment, the bot also stores the parameters of your last successful assessment per scenario (command text only, no results) for up to 30 days.\nFull details on data use, retention, and deletion: https://www.oracleinsight.xyz/privacy';
    } else if (command.command === 'history') {
      const page = await loadAssessmentHistoryPage(env, message.chat.id, locale);
      reply = page.text;
      replyMarkup = page.replyMarkup;
    } else if (command.command === 'usage') {
      try {
        const usage = await telegramUsage(env, message.chat.id);
        reply = usage.length
          ? `${locale === 'zh' ? '近期评估用量（时间为 UTC）：' : 'Recent assessment usage (UTC):'}\n${usage.map((item) => `${new Date(item.assessedAt).toISOString()} · ${item.verdict ?? (locale === 'zh' ? '未知' : 'unknown')} · ${locale === 'zh' ? `扣费 ${item.chargedCredits} · 退款 ${item.refundedCredits} · 净扣 ${item.chargedCredits - item.refundedCredits} 积分` : `charged ${item.chargedCredits} · refunded ${item.refundedCredits} · net ${item.chargedCredits - item.refundedCredits} credits`}${item.requestId ? ` · ${locale === 'zh' ? '回执' : 'receipt'} ${item.requestId}` : ''}`).join('\n')}\n\n${locale === 'zh' ? 'Bot 与 API 共用账户积分。完整流水（含充值、扣费和退款）请使用下方“充值与完整账单”打开 Insight 网页。' : 'Bot and API usage share account credits. For the full ledger, including top-ups, charges, and refunds, open Insight billing using the button below.'}`
          : locale === 'zh'
            ? '暂无评估用量记录。Bot 与 API 共用账户积分；完整积分流水可在 Insight 网页查看。'
            : 'No assessment usage yet. Bot and API usage share account credits; view the full credit ledger on the Insight website.';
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
              ? 'Telegram 已与 Insight 账户解绑，所有待处理的场景确认均已清除。解绑不会删除已完成的用量记录或已保存证据；请发送 /privacy 查看保留与删除说明。'
              : 'Telegram is unlinked from Insight, and all pending scenario confirmations were cleared. Completed usage records and saved evidence remain; send /privacy for retention and deletion details.';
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
      reply = locale === 'zh' ? '请使用 /menu 选择场景。' : 'Use /menu to choose a scenario.';
      replyMarkup = localizedMenu(locale, env);
    }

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
        64 * 1024,
        shareMarkup
      );
      const deliveryOutcome = await finishAssessmentDelivery(reportDelivered, {
        recordHistory: async () => {
          try {
            await recordAssessmentHistory(
              env,
              object,
              message.chat.id,
              assessmentHistoryUserId(message, callback),
              evidenceDocument.recordId,
              isRecord(evidenceDocument.value) ? evidenceDocument.value.decision : undefined,
              locale
            );
          } catch {
            console.warn(JSON.stringify({ event: 'telegram_assessment_history_write_failed' }));
          }
        },
        refund: async () => {
          if (!linkedAssessmentForRefund) return;
          try {
            await refundUndeliveredAssessment(
              env,
              linkedAssessmentForRefund.telegramUserId,
              linkedAssessmentForRefund.updateId
            );
          } catch (error) {
            console.error(
              JSON.stringify({
                event: 'telegram_scenario_report_refund_failed',
                code: safeOperationalErrorCode(error),
              })
            );
            throw error;
          }
        },
      });
      if (deliveryOutcome !== 'refund_pending') linkedAssessmentForRefund = null;
      if (reportDelivered && assessmentExplanation) {
        const inline = assessmentExplanationInline(assessmentExplanation, locale);
        const explanationDelivered = inline
          ? await sendTelegramMessage(env, message.chat.id, inline, undefined, 'HTML')
          : await sendTelegramExplanationDocument(
              env,
              message.chat.id,
              evidenceDocument.recordId,
              assessmentExplanation,
              locale
            );
        if (!explanationDelivered) {
          console.warn(
            JSON.stringify({ event: 'telegram_assessment_explanation_delivery_failed' })
          );
          await sendTelegramMessage(
            env,
            message.chat.id,
            locale === 'zh'
              ? '完整评估说明发送失败。结果和证据已发送，请联系支持获取说明，无需重新付费评估。'
              : 'The full explanation could not be sent. The report and evidence were delivered. Contact support for the explanation without purchasing another assessment.'
          );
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
    if (delivered && reassessTarget && reassessTarget.messageId > 0) {
      // Mark the clicked card as consumed once the fresh report has been
      // delivered below it; best-effort, never blocks the result.
      try {
        await editTelegramCardContent(
          env,
          reassessTarget.chatId,
          reassessTarget.messageId,
          locale === 'zh'
            ? '已重新评估，最新报告见下方消息。'
            : 'Re-assessed; the fresh report is in the message below.'
        );
      } catch {
        // Ignore: the placeholder card text is already accurate enough.
      }
      reassessTarget = null;
    }
    if (!delivered && command.command === 'history' && reply && replyMarkup) {
      delivered = await sendAssessmentHistoryFallback(env, message.chat.id, {
        text: reply,
        replyMarkup,
      });
    }
    if (delivered && linkedAssessmentForRefund) {
      try {
        await refundUndeliveredAssessment(
          env,
          linkedAssessmentForRefund.telegramUserId,
          linkedAssessmentForRefund.updateId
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
      if (linkedAssessmentForRefund) {
        try {
          await refundUndeliveredAssessment(
            env,
            linkedAssessmentForRefund.telegramUserId,
            linkedAssessmentForRefund.updateId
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
    await object.completeUpdate(update.update_id);
    return new Response('ok');
  },
} satisfies ExportedHandler<Env>;
