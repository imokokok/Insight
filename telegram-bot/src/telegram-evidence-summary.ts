import {
  summarizeTelegramAssessmentEvidence,
  type TelegramAssessmentEvidenceStatus,
} from '../../src/lib/telegram/evidence-contract.ts';
import { formatMarketDataRequirements } from '../../src/lib/telegram/market-data-requirements.ts';
import { formatScenarioDataExplanation } from '../../src/lib/telegram/scenario-data-explanation.ts';
import { formatThreeDimensionalResult } from '../../src/lib/telegram/three-dimensional-result.ts';

type JsonRecord = Record<string, unknown>;
const MAX_TELEGRAM_EVIDENCE_SUMMARY_LENGTH = 3_000;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeField(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const safe = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return safe ? safe.slice(0, maxLength) : null;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

function evidenceStatusLabel(status: TelegramAssessmentEvidenceStatus, locale: 'en' | 'zh') {
  const labels = {
    VERIFIED: ['VERIFIED 可核验', 'VERIFIED'],
    SOURCE_REPORTED: ['SOURCE_REPORTED 单源报告', 'SOURCE_REPORTED'],
    UNAVAILABLE: ['UNAVAILABLE 不可用', 'UNAVAILABLE'],
    STALE: ['STALE 已过期', 'STALE'],
    UNMAPPED: ['UNMAPPED 未映射', 'UNMAPPED'],
    CONFLICT: ['CONFLICT 来源冲突', 'CONFLICT'],
  } satisfies Record<TelegramAssessmentEvidenceStatus, [string, string]>;
  return labels[status][locale === 'zh' ? 0 : 1];
}

function sourceLocation(source: JsonRecord): string | null {
  const endpoint = safeField(source.endpoint, 512);
  let endpointLabel: string | null = null;
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      endpointLabel = `${url.origin}${url.pathname}`;
    } catch {
      endpointLabel = endpoint;
    }
  }
  const contractAddress = safeField(source.contractAddress, 160);
  const method = safeField(source.method, 160);
  return (
    [endpointLabel, contractAddress, method].filter((part) => part !== null).join(' · ') || null
  );
}

function observationReason(
  status: TelegramAssessmentEvidenceStatus | null,
  verification: unknown,
  locale: 'en' | 'zh'
): string | null {
  if (!status) return null;
  if (status === 'SOURCE_REPORTED')
    return locale === 'zh'
      ? '原因：仅单源报告，不能独立核验'
      : 'reason: single-source report; independent verification unavailable';
  if ((status !== 'CONFLICT' && status !== 'UNAVAILABLE') || !isRecord(verification)) return null;
  const reference = safeField(verification.reference, 160);
  if (!reference) return null;
  const deviation = reference.match(/price-deviation=([\d.]+)% exceeds=([\d.]+)%/);
  if (deviation) {
    return locale === 'zh'
      ? `原因：独立价格偏差 ${deviation[1]}%，超过 ${deviation[2]}% 上限`
      : `reason: independent price deviation ${deviation[1]}% exceeds the ${deviation[2]}% limit`;
  }
  const unavailableCode = reference.match(/^unavailable:([a-z0-9_]+)$/i)?.[1];
  const unavailableReasons: Record<string, [string, string]> = {
    gateway_key_missing: ['缺少 RedStone 网关密钥', 'RedStone gateway key is missing'],
    signer_registry_unavailable: [
      'RedStone 签名者列表不可用',
      'RedStone signer registry is unavailable',
    ],
    signer_registry_incomplete: [
      'RedStone 签名者数量不足',
      'RedStone signer registry is incomplete',
    ],
    signer_quorum_missing: ['RedStone 签名数量不足', 'RedStone signer quorum is missing'],
    signed_package_verification_failed: [
      'RedStone 签名数据验证失败',
      'RedStone signed package verification failed',
    ],
    gateway_unavailable: ['RedStone 网关不可用', 'RedStone gateway is unavailable'],
  };
  if (unavailableCode && unavailableReasons[unavailableCode])
    return locale === 'zh'
      ? `原因：${unavailableReasons[unavailableCode][0]}`
      : `reason: ${unavailableReasons[unavailableCode][1]}`;
  return `${locale === 'zh' ? '原因' : 'reason'}: ${reference}`;
}

/** Render bounded, user-readable evidence status without exposing raw source payloads. */
export function formatTelegramEvidenceSummary(value: unknown, locale: 'en' | 'zh'): string | null {
  if (!isRecord(value) || !Array.isArray(value.observations)) return null;
  const version3 = value.schema === 'insight.telegram-assessment-evidence.v3';
  const review = version3 ? summarizeTelegramAssessmentEvidence(value) : null;
  const rows = value.observations
    .filter(isRecord)
    .slice(0, 6)
    .map((observation) => {
      const provider = safeField(observation.provider, 48) ?? 'unknown';
      const v3Status = TelegramStatus(observation.status);
      const status = v3Status
        ? evidenceStatusLabel(v3Status, locale)
        : observation.status === 'unavailable'
          ? locale === 'zh'
            ? '不可用'
            : 'unavailable'
          : locale === 'zh'
            ? '提供方已读取'
            : 'provider reported';
      const source = isRecord(observation.source) ? observation.source : {};
      const marketId = safeField(source.marketId, 256);
      const location = sourceLocation(source);
      const observedAt = timestamp(observation.observedAt);
      const retrievedAt = timestamp(observation.retrievedAt);
      const age =
        typeof observation.freshnessSeconds === 'number' &&
        Number.isFinite(observation.freshnessSeconds)
          ? `${Math.ceil(observation.freshnessSeconds)}s`
          : null;
      const maxAge =
        typeof observation.maxAgeSeconds === 'number' && Number.isFinite(observation.maxAgeSeconds)
          ? `${observation.maxAgeSeconds}s`
          : null;
      const identity = marketId ? ` · ${locale === 'zh' ? '市场' : 'market'}: ${marketId}` : '';
      const sourceRef = location ? ` · ${location}` : '';
      const time = `${locale === 'zh' ? '源时间' : 'source time'}: ${observedAt ?? (locale === 'zh' ? '未提供' : 'not reported')}; ${locale === 'zh' ? '读取时间' : 'retrieved'}: ${retrievedAt ?? (locale === 'zh' ? '未提供' : 'not reported')}`;
      const freshness = age
        ? `; ${locale === 'zh' ? '年龄' : 'age'}: ${age}${maxAge ? ` / ${maxAge}` : ''}`
        : '';
      const reason = observationReason(v3Status, observation.verification, locale);
      return `${provider}${identity}${sourceRef} (${status}; ${time}${freshness}${reason ? `; ${reason}` : ''})`;
    });
  if (!rows.length) return null;

  const evaluatedAt = timestamp(value.evaluatedAt);
  const collected = evaluatedAt
    ? ` · ${locale === 'zh' ? '评估采集' : 'assessment collected'}: ${evaluatedAt}`
    : '';
  const heading = locale === 'zh' ? '证据来源与状态（UTC）' : 'Evidence sources and status (UTC)';
  const gate = review
    ? locale === 'zh'
      ? `准入：${review.verified}/${review.required} 项关键证据 VERIFIED${review.allowEligible ? '；满足 ALLOW 证据门槛' : '；未满足时不返回 ALLOW'}`
      : `Gate: ${review.verified}/${review.required} critical observations VERIFIED${review.allowEligible ? '; ALLOW evidence gate passed' : '; ALLOW is withheld'}`
    : null;
  const prefix = `${heading}${collected}${gate ? ` · ${gate}` : ''}: `;
  const shownRows: string[] = [];
  for (const row of rows) {
    const candidate = `${prefix}${[...shownRows, row].join('; ')}`;
    const remaining = rows.length - shownRows.length - 1;
    const omittedLabel =
      locale === 'zh'
        ? ` · 另有 ${remaining} 条证据因消息长度限制未显示`
        : ` · ${remaining} more evidence rows omitted due to message length`;
    if (
      candidate.length + (remaining > 0 ? omittedLabel.length : 0) >
      MAX_TELEGRAM_EVIDENCE_SUMMARY_LENGTH
    )
      break;
    shownRows.push(row);
  }
  const omitted = rows.length - shownRows.length;
  const omission =
    omitted > 0
      ? locale === 'zh'
        ? ` · 另有 ${omitted} 条证据因消息长度限制未显示`
        : ` · ${omitted} more evidence rows omitted due to message length`
      : '';
  return `${prefix}${shownRows.join('; ')}${omission}`;
}

/** Render the signed three-dimensional result separately from raw evidence rows. */
export function formatAssessmentThreeDimensionalSummary(
  assessment: unknown,
  locale: 'en' | 'zh'
): string | null {
  if (!isRecord(assessment)) return null;
  return formatThreeDimensionalResult(assessment.threeDimensionalResult, locale);
}

/** Render the item-by-item market data reconciliation of the signed assessment. */
export function formatAssessmentRequirementSummary(
  assessment: unknown,
  locale: 'en' | 'zh'
): string | null {
  if (!isRecord(assessment)) return null;
  return formatMarketDataRequirements(assessment.marketDataRequirements, locale);
}

/** Render the market-specific reading of the data the assessment used. */
export function formatAssessmentScenarioExplanation(
  assessment: unknown,
  locale: 'en' | 'zh'
): string | null {
  if (!isRecord(assessment)) return null;
  return formatScenarioDataExplanation(assessment.scenarioDataExplanation, locale);
}

function TelegramStatus(value: unknown): TelegramAssessmentEvidenceStatus | null {
  return value === 'VERIFIED' ||
    value === 'SOURCE_REPORTED' ||
    value === 'UNAVAILABLE' ||
    value === 'STALE' ||
    value === 'UNMAPPED' ||
    value === 'CONFLICT'
    ? value
    : null;
}
