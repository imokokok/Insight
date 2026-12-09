import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
  type TelegramPreTradeCallerPolicy,
  type TelegramPreTradePolicyResult,
} from '../../src/lib/telegram/telegramPreTradeSchema.ts';

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Apply user-owned limits after the signed Insight assessment has verified. */
export function verifyTelegramCallerPolicy(
  rawPolicy: unknown,
  scenario: string,
  assessment: unknown
): { policy: TelegramPreTradeCallerPolicy; result: TelegramPreTradePolicyResult } | null {
  const parsed = TelegramPreTradeCallerPolicySchema.safeParse(rawPolicy);
  if (!parsed.success) throw new Error('CALLER_POLICY_INVALID');
  if (parsed.data.scenario !== scenario) throw new Error('CALLER_POLICY_SCENARIO_MISMATCH');
  if (!isRecord(assessment)) throw new Error('CALLER_POLICY_ASSESSMENT_INVALID');
  const result = evaluateTelegramPreTradeCallerPolicy(
    parsed.data,
    parsed.data.scenario,
    assessment
  );
  return { policy: parsed.data, result };
}

export function callerPolicySummary(
  rawPolicy: unknown,
  scenario: string,
  locale: 'en' | 'zh'
): string {
  const parsed = TelegramPreTradeCallerPolicySchema.safeParse(rawPolicy);
  if (!parsed.success || parsed.data.scenario !== scenario) {
    return locale === 'zh'
      ? '用户风险上限：未设置；仅运行 Insight 当前的场景检查。'
      : 'Caller limits: none set; only Insight’s configured scenario checks will run.';
  }
  const policy = parsed.data;
  if (policy.scenario === 'base_lending')
    return locale === 'zh'
      ? `用户风险上限（由你设定）：预测 LTV 不超过 ${policy.maxProjectedLtvPct}%`
      : `Your caller limit: projected LTV at or below ${policy.maxProjectedLtvPct}%`;
  if (policy.scenario === 'hyperliquid_perps')
    return locale === 'zh'
      ? `用户风险上限（由你设定）：杠杆不超过 ${policy.maxEffectiveLeverage}×；单笔名义金额不超过 $${policy.maxOrderNotionalUsd}`
      : `Your caller limits: leverage at or below ${policy.maxEffectiveLeverage}×; order notional at or below $${policy.maxOrderNotionalUsd}`;
  return locale === 'zh'
    ? `DEX 用户上限：价格影响 ≤ ${policy.maxPriceImpactBps} bps；TWAP 偏差 ≤ ${policy.maxTwapDeviationBps} bps；参考价格偏差 ≤ ${policy.maxReferenceDeviationBps} bps；报价年龄 ≤ ${policy.maxQuoteAgeSeconds} 秒；Jupiter 路线 ≤ ${policy.maxRouteSteps} 跳`
    : `Your DEX limits: price impact ≤ ${policy.maxPriceImpactBps} bps; TWAP deviation ≤ ${policy.maxTwapDeviationBps} bps; reference deviation ≤ ${policy.maxReferenceDeviationBps} bps; quote age ≤ ${policy.maxQuoteAgeSeconds}s; Jupiter route ≤ ${policy.maxRouteSteps} steps`;
}

export function callerPolicyResultSummary(
  policy: TelegramPreTradeCallerPolicy,
  result: TelegramPreTradePolicyResult,
  locale: 'en' | 'zh'
): string[] {
  const checks = Array.isArray(result.checks) ? result.checks.filter(isRecord) : [];
  if (result.scenario !== policy.scenario) throw new Error('CALLER_POLICY_RESULT_MISMATCH');
  const formatValue = (value: unknown, unit: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value))
      return locale === 'zh' ? '不可计算' : 'not evaluable';
    if (unit === 'percent') return `${value.toFixed(2)}%`;
    if (unit === 'x') return `${value.toFixed(2)}×`;
    if (unit === 'usd') return `$${value.toFixed(2)}`;
    if (unit === 'bps') return `${value.toFixed(2)} bps`;
    if (unit === 'seconds') return `${value.toFixed(1)}s`;
    return String(value);
  };
  const lines = checks.map((check) => {
    const names: Record<string, [string, string]> = {
      projected_ltv: ['预测 LTV', 'Projected LTV'],
      effective_leverage: ['有效杠杆', 'Effective leverage'],
      order_notional: ['单笔名义金额', 'Order notional'],
      slippage_bps: ['最大滑点', 'Maximum slippage'],
      price_impact_bps: ['价格影响', 'Price impact'],
      twap_deviation_bps: ['TWAP 偏差', 'TWAP deviation'],
      reference_deviation_bps: ['参考价格偏差', 'Reference deviation'],
      quote_age_seconds: ['报价年龄', 'Quote age'],
      route_steps: ['聚合路线跳数', 'Aggregator route steps'],
    };
    const [nameZh, nameEn] = names[String(check.name)] ?? ['用户策略指标', 'Caller policy metric'];
    const name = locale === 'zh' ? nameZh : nameEn;
    const status =
      check.status === 'within_limit'
        ? locale === 'zh'
          ? '符合上限'
          : 'within limit'
        : check.status === 'limit_exceeded'
          ? locale === 'zh'
            ? '超过上限'
            : 'limit exceeded'
          : check.status === 'not_enforced'
            ? locale === 'zh'
              ? '未绑定到本模式'
              : 'not enforced in this mode'
            : locale === 'zh'
              ? '无法核验'
              : 'not evaluable';
    return `${name}: ${formatValue(check.observed, check.unit)} / ${formatValue(check.limit, check.unit)} · ${status}`;
  });
  const policyVerdict =
    result.policyVerdict === 'BLOCK'
      ? locale === 'zh'
        ? '阻断'
        : 'BLOCK'
      : result.policyVerdict === 'CAUTION'
        ? locale === 'zh'
          ? '有未执行或无法核验的上限'
          : 'CAUTION: some limits are not enforced or evaluable'
        : locale === 'zh'
          ? '符合上限'
          : 'ALLOW';
  return [
    `${locale === 'zh' ? '用户策略评估' : 'Caller policy check'}: ${policyVerdict}`,
    ...lines,
    policy.scenario === 'dex_swap'
      ? locale === 'zh'
        ? 'DEX 用户上限随请求纳入 Insight 签名；Telegram Bot 在验证签名后单独计算各项上限结果。'
        : 'DEX limits are included in Insight’s signed request; the Telegram bot computes their result separately after signature verification.'
      : locale === 'zh'
        ? '此用户策略结果由 Telegram Bot 在核验 Insight 签名评估后单独计算，不属于 Insight 签名字段。'
        : 'The bot computed this user policy separately after verifying Insight’s signature; it is not part of Insight’s signed fields.',
  ];
}
