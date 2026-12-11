import { hashTypedData, verifyTypedData } from 'viem';

import {
  HYPERLIQUID_OUTCOME_DOMAIN,
  HYPERLIQUID_OUTCOME_TYPES,
} from '../../../telegram-bot/src/hyperliquid-outcome-assessment';
import {
  KALSHI_GUARD_DOMAIN,
  KALSHI_GUARD_TYPES,
} from '../../../telegram-bot/src/kalshi-assessment';
import {
  MULTI_OUTCOME_ASSESSMENT_DOMAIN,
  MULTI_OUTCOME_ASSESSMENT_TYPES,
} from '../../../telegram-bot/src/multi-outcome-assessment';

import { insightTelegramShareStartUrl, type TelegramShareScenario } from './botLink';
import {
  INSIGHT_POLYMARKET_GUARD_DOMAIN,
  INSIGHT_POLYMARKET_GUARD_TYPES,
} from './polymarket-guard-verification';
import {
  INSIGHT_POLYMARKET_MARKET_ASSESSMENT_DOMAIN,
  INSIGHT_POLYMARKET_MARKET_ASSESSMENT_TYPES,
} from './polymarket-market-verification';

const SCENARIO_SHARE_SCHEMA = 'insight.telegram-scenario-share.v1';
const PREDICTION_SHARE_SCHEMA = 'insight.telegram-prediction-market-share.v1';
const SCENARIOS = ['base_lending', 'hyperliquid_perps', 'dex_swap'] as const;
const SCENARIO_VALIDITY_SECONDS = 30 * 86_400;
const MARKET_VALIDITY_SECONDS = 60;
const SCENARIO_DOMAIN = { name: 'Insight Telegram Read-only Assessment', version: '1' } as const;
const SCENARIO_TYPES = {
  TelegramScenarioAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'scenario', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

type JsonRecord = Record<string, unknown>;
export type PredictionMarketShareFamily =
  | 'kalshi_guard'
  | 'polymarket_guard'
  | 'polymarket_outcome'
  | 'hip4_outcome'
  | 'multi_outcome';

type ScenarioReceipt = {
  schema: typeof SCENARIO_SHARE_SCHEMA;
  attestation: {
    type: 'TelegramScenarioAssessment';
    schemaVersion: 2;
    uid: string;
    attester: string;
    signature: string;
    data: {
      assessmentHash: string;
      scenario: (typeof SCENARIOS)[number];
      verdict: 0 | 1 | 2;
      issuedAt: number;
      validUntil: number;
      schemaVersion: 2;
    };
  };
};

type PredictionMarketReceipt = {
  schema: typeof PREDICTION_SHARE_SCHEMA;
  family: PredictionMarketShareFamily;
  attestation: {
    type: string;
    schemaVersion: 1;
    uid: string;
    attester: string;
    signature: string;
    data: JsonRecord;
  };
};

export type TelegramScenarioShareReceipt = ScenarioReceipt;
export type TelegramShareReceipt = ScenarioReceipt | PredictionMarketReceipt;

export type TelegramScenarioShareVerification = {
  signatureValid: true;
  trustedSigner: boolean;
  keyId: string | null;
  expired: boolean;
  assessmentHash: string;
  scenario: (typeof SCENARIOS)[number] | null;
  family: PredictionMarketShareFamily | null;
  subject: string;
  action: string | null;
  verdict: 0 | 1 | 2;
  issuedAt: number;
  validUntil: number;
  attester: string;
};

const MARKET_FAMILY_CONFIG: Record<
  PredictionMarketShareFamily,
  {
    type: string;
    dataFields: readonly string[];
    label: { en: string; zh: string };
  }
> = {
  kalshi_guard: {
    type: 'KalshiGuardDecision',
    dataFields: [
      'assessmentHash',
      'protocolId',
      'marketTicker',
      'action',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ],
    label: { en: 'Kalshi market structure and quote check', zh: 'Kalshi 市场结构与报价检查' },
  },
  polymarket_guard: {
    type: 'PolymarketGuardDecision',
    dataFields: [
      'assessmentHash',
      'protocolId',
      'marketSlug',
      'action',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ],
    label: {
      en: 'Polymarket binary market structure and quote check',
      zh: 'Polymarket 二元市场结构与报价检查',
    },
  },
  polymarket_outcome: {
    type: 'PolymarketMarketAssessment',
    dataFields: [
      'assessmentHash',
      'marketId',
      'outcome',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ],
    label: { en: 'Polymarket market and outcome check', zh: 'Polymarket 市场与结果检查' },
  },
  hip4_outcome: {
    type: 'HyperliquidOutcomeDecision',
    dataFields: [
      'assessmentHash',
      'protocolId',
      'outcomeId',
      'action',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ],
    label: {
      en: 'Hyperliquid HIP-4 market structure and quote check',
      zh: 'Hyperliquid HIP-4 市场结构与报价检查',
    },
  },
  multi_outcome: {
    type: 'MultiOutcomeMarketAssessment',
    dataFields: [
      'assessmentHash',
      'venue',
      'network',
      'groupId',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ],
    label: {
      en: 'Prediction-market group structure and quote check',
      zh: '预测市场结果组结构与报价检查',
    },
  },
};

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHex(value: unknown, bytes: number): value is string {
  return typeof value === 'string' && new RegExp(`^0x[\\da-f]{${bytes * 2}}$`, 'i').test(value);
}

function exactKeys(value: JsonRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return (
    actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index])
  );
}

function validTimestampPair(data: JsonRecord, maxValidity: number): boolean {
  return (
    Number.isSafeInteger(data.issuedAt) &&
    Number.isSafeInteger(data.validUntil) &&
    Number(data.validUntil) > Number(data.issuedAt) &&
    Number(data.validUntil) - Number(data.issuedAt) <= maxValidity
  );
}

function isScenarioReceipt(value: unknown): value is ScenarioReceipt {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['schema', 'attestation']) ||
    value.schema !== SCENARIO_SHARE_SCHEMA ||
    !isRecord(value.attestation)
  )
    return false;
  const attestation = value.attestation;
  const data = isRecord(attestation.data) ? attestation.data : null;
  return Boolean(
    exactKeys(attestation, ['type', 'schemaVersion', 'uid', 'attester', 'signature', 'data']) &&
    data &&
    exactKeys(data, [
      'assessmentHash',
      'scenario',
      'verdict',
      'issuedAt',
      'validUntil',
      'schemaVersion',
    ]) &&
    attestation.type === 'TelegramScenarioAssessment' &&
    attestation.schemaVersion === 2 &&
    isHex(attestation.uid, 32) &&
    isHex(attestation.attester, 20) &&
    isHex(attestation.signature, 65) &&
    isHex(data.assessmentHash, 32) &&
    SCENARIOS.includes(data.scenario as (typeof SCENARIOS)[number]) &&
    Number.isSafeInteger(data.verdict) &&
    [0, 1, 2].includes(Number(data.verdict)) &&
    data.schemaVersion === 2 &&
    validTimestampPair(data, SCENARIO_VALIDITY_SECONDS) &&
    Number(data.validUntil) - Number(data.issuedAt) === SCENARIO_VALIDITY_SECONDS
  );
}

function validPredictionData(family: PredictionMarketShareFamily, data: JsonRecord): boolean {
  const { dataFields, type } = MARKET_FAMILY_CONFIG[family];
  if (
    !exactKeys(data, dataFields) ||
    data.schemaVersion !== 1 ||
    !isHex(data.assessmentHash, 32) ||
    !Number.isSafeInteger(data.verdict) ||
    ![0, 1, 2].includes(Number(data.verdict)) ||
    !validTimestampPair(data, MARKET_VALIDITY_SECONDS)
  )
    return false;

  if (family === 'kalshi_guard')
    return (
      type === 'KalshiGuardDecision' &&
      data.protocolId === 'kalshi-prediction-mainnet' &&
      typeof data.marketTicker === 'string' &&
      /^[A-Za-z0-9._:-]{1,256}$/.test(data.marketTicker) &&
      ['buy_yes', 'buy_no'].includes(String(data.action))
    );
  if (family === 'polymarket_guard')
    return (
      data.protocolId === 'polymarket-prediction-mainnet' &&
      typeof data.marketSlug === 'string' &&
      /^[a-z0-9][a-z0-9-]{0,199}$/i.test(data.marketSlug) &&
      ['buy_up', 'buy_down'].includes(String(data.action))
    );
  if (family === 'polymarket_outcome')
    return (
      typeof data.marketId === 'string' &&
      data.marketId.length > 0 &&
      data.marketId.length <= 256 &&
      typeof data.outcome === 'string' &&
      data.outcome.trim().length > 0 &&
      data.outcome.length <= 256
    );
  if (family === 'hip4_outcome')
    return (
      ['hyperliquid-hip4-outcomes-mainnet', 'hyperliquid-hip4-outcomes-testnet'].includes(
        String(data.protocolId)
      ) &&
      Number.isSafeInteger(data.outcomeId) &&
      Number(data.outcomeId) >= 0 &&
      ['buy_side_0', 'buy_side_1', 'sell_side_0', 'sell_side_1'].includes(String(data.action))
    );
  return (
    ['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(String(data.venue)) &&
    ['polygon-mainnet', 'kalshi-mainnet', 'hyperliquid-mainnet', 'hyperliquid-testnet'].includes(
      String(data.network)
    ) &&
    typeof data.groupId === 'string' &&
    data.groupId.length > 0 &&
    data.groupId.length <= 256
  );
}

function isPredictionReceipt(value: unknown): value is PredictionMarketReceipt {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['schema', 'family', 'attestation']) ||
    value.schema !== PREDICTION_SHARE_SCHEMA ||
    typeof value.family !== 'string' ||
    !Object.hasOwn(MARKET_FAMILY_CONFIG, value.family) ||
    !isRecord(value.attestation)
  )
    return false;
  const family = value.family as PredictionMarketShareFamily;
  const attestation = value.attestation;
  const data = isRecord(attestation.data) ? attestation.data : null;
  return Boolean(
    exactKeys(attestation, ['type', 'schemaVersion', 'uid', 'attester', 'signature', 'data']) &&
    data &&
    attestation.type === MARKET_FAMILY_CONFIG[family].type &&
    attestation.schemaVersion === 1 &&
    isHex(attestation.uid, 32) &&
    isHex(attestation.attester, 20) &&
    isHex(attestation.signature, 65) &&
    validPredictionData(family, data)
  );
}

function base64UrlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(value: string): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function unwrapDecision(value: unknown): JsonRecord | null {
  if (!isRecord(value)) return null;
  const candidate = isRecord(value.decision) ? value.decision : value;
  if (candidate.success === true && isRecord(candidate.data)) return candidate.data;
  return candidate;
}

function compactAttestation(decision: JsonRecord): JsonRecord | null {
  if (!isRecord(decision.attestation)) return null;
  const envelope = decision.attestation;
  return isRecord(envelope.attestation) ? envelope.attestation : envelope;
}

function createPredictionReceipt(value: unknown): PredictionMarketReceipt | null {
  const decision = unwrapDecision(value);
  if (!decision) return null;
  const attestation = compactAttestation(decision);
  const data = attestation && isRecord(attestation.data) ? attestation.data : null;
  if (!attestation || !data) return null;

  let family: PredictionMarketShareFamily | null = null;
  if (decision.schema === 'insight.kalshi-guard-decision.v1') family = 'kalshi_guard';
  else if (decision.schema === 'insight.polymarket-guard-decision.v1') family = 'polymarket_guard';
  else if (decision.schema === 'insight.hyperliquid-hip4-outcome-decision.v1')
    family = 'hip4_outcome';
  else if (isRecord(decision.assessment) && isRecord(decision.attestation)) {
    if (decision.attestation.schema === 'insight.multi-outcome-market-assessment-attestation.v1')
      family = 'multi_outcome';
    else if (decision.attestation.schema === 'insight.polymarket-market-assessment-attestation.v1')
      family = 'polymarket_outcome';
  }
  if (!family) return null;

  const receipt: PredictionMarketReceipt = {
    schema: PREDICTION_SHARE_SCHEMA,
    family,
    attestation: {
      type: attestation.type as string,
      schemaVersion: 1,
      uid: attestation.uid as string,
      attester: attestation.attester as string,
      signature: attestation.signature as string,
      data: Object.fromEntries(
        MARKET_FAMILY_CONFIG[family].dataFields.map((key) => [key, data[key]])
      ),
    },
  };
  return isPredictionReceipt(receipt) ? receipt : null;
}

function createScenarioReceipt(decision: unknown): ScenarioReceipt | null {
  if (!isRecord(decision) || decision.schema !== 'insight.telegram-scenario-assessment.v2')
    return null;
  const attestation = isRecord(decision.attestation) ? decision.attestation : null;
  const data = attestation && isRecord(attestation.data) ? attestation.data : null;
  const receipt: ScenarioReceipt = {
    schema: SCENARIO_SHARE_SCHEMA,
    attestation: {
      type: 'TelegramScenarioAssessment',
      schemaVersion: 2,
      uid: String(attestation?.uid ?? ''),
      attester: String(attestation?.attester ?? ''),
      signature: String(attestation?.signature ?? ''),
      data: {
        assessmentHash: String(data?.assessmentHash ?? ''),
        scenario: data?.scenario as ScenarioReceipt['attestation']['data']['scenario'],
        verdict: data?.verdict as ScenarioReceipt['attestation']['data']['verdict'],
        issuedAt: Number(data?.issuedAt),
        validUntil: Number(data?.validUntil),
        schemaVersion: 2,
      },
    },
  };
  return isScenarioReceipt(receipt) ? receipt : null;
}

function receiptFromValue(value: unknown): TelegramShareReceipt | null {
  const decision = unwrapDecision(value);
  if (decision?.schema === 'insight.telegram-scenario-assessment.v2')
    return createScenarioReceipt(decision);
  return createPredictionReceipt(value);
}

/** Build a compact receipt that exposes only fixed, signed decision fields. */
export function encodeTelegramShareReceipt(value: unknown): string | null {
  const receipt = receiptFromValue(value);
  if (!receipt) return null;
  const encoded = base64UrlEncode(JSON.stringify(receipt));
  return encoded.length <= 4_096 ? encoded : null;
}

/** Backward-compatible scenario helper for existing integrations and tests. */
export function encodeTelegramScenarioShareReceipt(decision: unknown): string | null {
  return encodeTelegramShareReceipt(decision);
}

export function decodeTelegramShareReceipt(encoded: string): TelegramShareReceipt | null {
  if (!encoded || encoded.length > 4_096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const receipt: unknown = JSON.parse(base64UrlDecode(encoded));
    if (isScenarioReceipt(receipt) || isPredictionReceipt(receipt)) return receipt;
    return null;
  } catch {
    return null;
  }
}

export const decodeTelegramScenarioShareReceipt = decodeTelegramShareReceipt;

function scenarioLabel(scenario: string, locale: 'en' | 'zh'): string {
  const labels: Record<string, { en: string; zh: string }> = {
    base_lending: { en: 'lending', zh: '借贷' },
    hyperliquid_perps: { en: 'perpetuals', zh: '永续合约' },
    dex_swap: { en: 'DEX swap', zh: 'DEX 兑换' },
  };
  return labels[scenario]?.[locale] ?? scenario;
}

function receiptText(receipt: TelegramShareReceipt, locale: 'en' | 'zh'): string {
  const attestation = receipt.attestation;
  const verdict = ['ALLOW', 'CAUTION', 'BLOCK'][Number(attestation.data.verdict)] ?? 'UNKNOWN';
  const scenario: TelegramShareScenario =
    receipt.schema === SCENARIO_SHARE_SCHEMA
      ? receipt.attestation.data.scenario
      : 'prediction_market';
  const botUrl = insightTelegramShareStartUrl(scenario);
  if (receipt.schema === SCENARIO_SHARE_SCHEMA) {
    const scenario = scenarioLabel(receipt.attestation.data.scenario, locale);
    return locale === 'zh'
      ? `Insight ${scenario} 已签名评估：${verdict}。可验证签名和报告摘要。\n打开 Bot 评估你的场景：${botUrl}`
      : `Insight ${scenario} signed assessment: ${verdict}. Verify the signature and report hash.\nOpen the bot to assess your scenario: ${botUrl}`;
  }
  const config = MARKET_FAMILY_CONFIG[receipt.family];
  return locale === 'zh'
    ? `Insight ${config.label.zh}：${verdict}。仅为市场结构与报价快照，不预测结果或判断结算。\n打开 Bot 查看市场结构与报价：${botUrl}`
    : `Insight ${config.label.en}: ${verdict}. A market-structure and quote snapshot, not an outcome or settlement decision.\nOpen the bot for market structure and quote checks: ${botUrl}`;
}

export function buildTelegramVerifyUrl(
  value: unknown,
  verifyBaseUrl: string,
  locale: 'en' | 'zh'
): string | null {
  const receipt = receiptFromValue(value);
  if (!receipt) return null;
  try {
    const base = new URL(verifyBaseUrl);
    if (base.protocol !== 'https:' || base.username || base.password) return null;
    const verifyUrl = new URL('/verify', base);
    verifyUrl.searchParams.set('telegramReceipt', base64UrlEncode(JSON.stringify(receipt)));
    verifyUrl.searchParams.set('lang', locale);
    return verifyUrl.toString().length <= 8_192 ? verifyUrl.toString() : null;
  } catch {
    return null;
  }
}

export function buildTelegramShareUrl(
  value: unknown,
  verifyBaseUrl: string,
  locale: 'en' | 'zh'
): string | null {
  const receipt = receiptFromValue(value);
  const verifyUrl = buildTelegramVerifyUrl(value, verifyBaseUrl, locale);
  if (!receipt || !verifyUrl) return null;
  try {
    const shareUrl = new URL('https://t.me/share/url');
    shareUrl.searchParams.set('url', verifyUrl);
    shareUrl.searchParams.set('text', receiptText(receipt, locale));
    return shareUrl.toString().length <= 4_096 ? shareUrl.toString() : null;
  } catch {
    return null;
  }
}

export const buildTelegramScenarioShareUrl = buildTelegramShareUrl;

function trustedKey(
  registry: unknown,
  attester: string,
  issuedAt: number
): { keyId: string } | null {
  if (!isRecord(registry)) return null;
  if (registry.public_keys !== undefined && registry.keys !== undefined) return null;
  if (registry.revoked_keys !== undefined && registry.revoked !== undefined) return null;
  const keys = registry.public_keys ?? registry.keys;
  const revoked = registry.revoked_keys ?? registry.revoked ?? [];
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100 || !Array.isArray(revoked))
    return null;
  const matches = keys.filter(
    (item) =>
      isRecord(item) &&
      typeof item.public_key === 'string' &&
      item.public_key.toLowerCase() === attester.toLowerCase()
  );
  if (matches.length !== 1) return null;
  const key = matches[0];
  if (
    !isRecord(key) ||
    typeof key.key_id !== 'string' ||
    key.key_id.length < 1 ||
    key.key_id.length > 128 ||
    key.revoked !== false ||
    (key.role !== undefined && key.role !== 'attester') ||
    typeof key.validFrom !== 'string' ||
    !Number.isFinite(Date.parse(key.validFrom)) ||
    (key.validUntil !== null &&
      (typeof key.validUntil !== 'string' || !Number.isFinite(Date.parse(key.validUntil)))) ||
    issuedAt < Date.parse(key.validFrom) / 1_000 ||
    (key.validUntil !== null && issuedAt >= Date.parse(key.validUntil as string) / 1_000) ||
    revoked.some((entry) => isRecord(entry) && entry.key_id === key.key_id)
  )
    return null;
  return { keyId: key.key_id };
}

function typedDataForReceipt(receipt: TelegramShareReceipt) {
  const data = receipt.attestation.data as JsonRecord;
  if (receipt.schema === SCENARIO_SHARE_SCHEMA) {
    return {
      domain: SCENARIO_DOMAIN,
      types: SCENARIO_TYPES,
      primaryType: 'TelegramScenarioAssessment' as const,
      message: {
        assessmentHash: data.assessmentHash as `0x${string}`,
        scenario: String(data.scenario),
        verdict: Number(data.verdict) as 0 | 1 | 2,
        issuedAt: BigInt(Number(data.issuedAt)),
        validUntil: BigInt(Number(data.validUntil)),
        schemaVersion: 2n,
      },
    };
  }
  switch (receipt.family) {
    case 'kalshi_guard':
      return {
        domain: KALSHI_GUARD_DOMAIN,
        types: KALSHI_GUARD_TYPES,
        primaryType: 'KalshiGuardDecision' as const,
        message: {
          assessmentHash: data.assessmentHash as `0x${string}`,
          protocolId: String(data.protocolId),
          marketTicker: String(data.marketTicker),
          action: String(data.action),
          verdict: Number(data.verdict) as 0 | 1 | 2,
          issuedAt: BigInt(Number(data.issuedAt)),
          validUntil: BigInt(Number(data.validUntil)),
          schemaVersion: 1n,
        },
      };
    case 'polymarket_guard':
      return {
        domain: INSIGHT_POLYMARKET_GUARD_DOMAIN,
        types: INSIGHT_POLYMARKET_GUARD_TYPES,
        primaryType: 'PolymarketGuardDecision' as const,
        message: {
          assessmentHash: data.assessmentHash as `0x${string}`,
          protocolId: String(data.protocolId),
          marketSlug: String(data.marketSlug),
          action: String(data.action),
          verdict: Number(data.verdict) as 0 | 1 | 2,
          issuedAt: BigInt(Number(data.issuedAt)),
          validUntil: BigInt(Number(data.validUntil)),
          schemaVersion: 1n,
        },
      };
    case 'polymarket_outcome':
      return {
        domain: INSIGHT_POLYMARKET_MARKET_ASSESSMENT_DOMAIN,
        types: INSIGHT_POLYMARKET_MARKET_ASSESSMENT_TYPES,
        primaryType: 'PolymarketMarketAssessment' as const,
        message: {
          assessmentHash: data.assessmentHash as `0x${string}`,
          marketId: String(data.marketId),
          outcome: String(data.outcome),
          verdict: Number(data.verdict) as 0 | 1 | 2,
          issuedAt: BigInt(Number(data.issuedAt)),
          validUntil: BigInt(Number(data.validUntil)),
          schemaVersion: 1n,
        },
      };
    case 'hip4_outcome':
      return {
        domain: HYPERLIQUID_OUTCOME_DOMAIN,
        types: HYPERLIQUID_OUTCOME_TYPES,
        primaryType: 'HyperliquidOutcomeDecision' as const,
        message: {
          assessmentHash: data.assessmentHash as `0x${string}`,
          protocolId: String(data.protocolId),
          outcomeId: BigInt(Number(data.outcomeId)),
          action: String(data.action),
          verdict: Number(data.verdict) as 0 | 1 | 2,
          issuedAt: BigInt(Number(data.issuedAt)),
          validUntil: BigInt(Number(data.validUntil)),
          schemaVersion: 1n,
        },
      };
    case 'multi_outcome':
      return {
        domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
        types: MULTI_OUTCOME_ASSESSMENT_TYPES,
        primaryType: 'MultiOutcomeMarketAssessment' as const,
        message: {
          assessmentHash: data.assessmentHash as `0x${string}`,
          venue: String(data.venue),
          network: String(data.network),
          groupId: String(data.groupId),
          verdict: Number(data.verdict) as 0 | 1 | 2,
          issuedAt: BigInt(Number(data.issuedAt)),
          validUntil: BigInt(Number(data.validUntil)),
          schemaVersion: 1n,
        },
      };
  }
}

/** Verify only signed identifiers, verdict, report commitment, and issuer key. */
export async function verifyTelegramShareReceipt(
  receiptInput: unknown,
  keyRegistry: unknown,
  now = Math.floor(Date.now() / 1_000)
): Promise<TelegramScenarioShareVerification> {
  if (!isScenarioReceipt(receiptInput) && !isPredictionReceipt(receiptInput))
    throw new TypeError('TELEGRAM_SHARE_RECEIPT_INVALID');
  const receipt = receiptInput;
  const { attestation } = receipt;
  const data = attestation.data as JsonRecord;
  if (Number(data.issuedAt) > now + 30) throw new TypeError('TELEGRAM_SHARE_RECEIPT_FUTURE');
  const typedData = typedDataForReceipt(receipt);
  if (hashTypedData(typedData as never).toLowerCase() !== attestation.uid.toLowerCase())
    throw new TypeError('TELEGRAM_SHARE_UID_MISMATCH');
  if (
    !(await verifyTypedData({
      ...typedData,
      address: attestation.attester as `0x${string}`,
      signature: attestation.signature as `0x${string}`,
    } as never))
  )
    throw new TypeError('TELEGRAM_SHARE_SIGNATURE_INVALID');
  const issuedAt = Number(data.issuedAt);
  const validUntil = Number(data.validUntil);
  const key = trustedKey(keyRegistry, attestation.attester, issuedAt);
  const subject =
    receipt.schema === SCENARIO_SHARE_SCHEMA
      ? scenarioLabel(String(data.scenario), 'en')
      : receipt.family === 'kalshi_guard'
        ? String(data.marketTicker)
        : receipt.family === 'polymarket_guard'
          ? String(data.marketSlug)
          : receipt.family === 'polymarket_outcome'
            ? `${String(data.marketId)} · ${String(data.outcome)}`
            : receipt.family === 'hip4_outcome'
              ? `HIP-4 #${String(data.outcomeId)} · ${String(data.protocolId).endsWith('testnet') ? 'testnet' : 'mainnet'}`
              : `${String(data.venue)} · ${String(data.groupId)}`;
  const action =
    receipt.schema !== PREDICTION_SHARE_SCHEMA ||
    !('action' in data) ||
    typeof data.action !== 'string'
      ? null
      : data.action;
  return {
    signatureValid: true,
    trustedSigner: key !== null,
    keyId: key?.keyId ?? null,
    expired: now >= validUntil,
    assessmentHash: String(data.assessmentHash),
    scenario:
      receipt.schema === SCENARIO_SHARE_SCHEMA
        ? (String(data.scenario) as (typeof SCENARIOS)[number])
        : null,
    family: receipt.schema === PREDICTION_SHARE_SCHEMA ? receipt.family : null,
    subject,
    action,
    verdict: Number(data.verdict) as 0 | 1 | 2,
    issuedAt,
    validUntil,
    attester: attestation.attester,
  };
}

export const verifyTelegramScenarioShareReceipt = verifyTelegramShareReceipt;
