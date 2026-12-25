import { hashTypedData, verifyTypedData } from 'viem';

import { insightTelegramShareStartUrl } from './botLink';

const SCENARIO_SHARE_SCHEMA = 'insight.telegram-scenario-share.v1';
const SCENARIOS = ['base_lending', 'hyperliquid_perps', 'dex_swap'] as const;
const SCENARIO_VALIDITY_SECONDS = 30 * 86_400;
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

export type TelegramScenarioShareReceipt = ScenarioReceipt;
export type TelegramShareReceipt = ScenarioReceipt;

export type TelegramScenarioShareVerification = {
  signatureValid: true;
  trustedSigner: boolean;
  keyId: string | null;
  expired: boolean;
  assessmentHash: string;
  scenario: (typeof SCENARIOS)[number] | null;
  family: null;
  subject: string;
  action: string | null;
  verdict: 0 | 1 | 2;
  issuedAt: number;
  validUntil: number;
  attester: string;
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
  return createScenarioReceipt(unwrapDecision(value));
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
    if (isScenarioReceipt(receipt)) return receipt;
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
  const verdict =
    ['ALLOW', 'CAUTION', 'BLOCK'][Number(receipt.attestation.data.verdict)] ?? 'UNKNOWN';
  const scenario = scenarioLabel(receipt.attestation.data.scenario, locale);
  const botUrl = insightTelegramShareStartUrl(receipt.attestation.data.scenario);
  return locale === 'zh'
    ? 'Insight ' +
        scenario +
        ' 已签名评估：' +
        verdict +
        '。可验证签名和报告摘要。\n打开 Bot 评估你的场景：' +
        botUrl
    : 'Insight ' +
        scenario +
        ' signed assessment: ' +
        verdict +
        '. Verify the signature and report hash.\nOpen the bot to assess your scenario: ' +
        botUrl;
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

/** Verify only signed identifiers, verdict, report commitment, and issuer key. */
export async function verifyTelegramShareReceipt(
  receiptInput: unknown,
  keyRegistry: unknown,
  now = Math.floor(Date.now() / 1_000)
): Promise<TelegramScenarioShareVerification> {
  if (!isScenarioReceipt(receiptInput)) throw new TypeError('TELEGRAM_SHARE_RECEIPT_INVALID');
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
  const subject = scenarioLabel(String(data.scenario), 'en');
  const action = null;
  return {
    signatureValid: true,
    trustedSigner: key !== null,
    keyId: key?.keyId ?? null,
    expired: now >= validUntil,
    assessmentHash: String(data.assessmentHash),
    scenario: String(data.scenario) as (typeof SCENARIOS)[number],
    family: null,
    subject,
    action,
    verdict: Number(data.verdict) as 0 | 1 | 2,
    issuedAt,
    validUntil,
    attester: attestation.attester,
  };
}

export const verifyTelegramScenarioShareReceipt = verifyTelegramShareReceipt;
