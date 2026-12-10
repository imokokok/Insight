export type TelegramLocale = 'en' | 'zh';

export function predictionMarketConclusion(verdict: unknown, locale: TelegramLocale): string {
  if (verdict === 'ALLOW')
    return locale === 'zh'
      ? '市场结构与报价检查未发现已配置检查项的阻断。这不评估预言机风险、现实事件概率或最终结算。'
      : 'Market structure and quote checks found no configured blocking condition. This does not assess oracle risk, real-world event probability, or final settlement.';
  if (verdict === 'CAUTION')
    return locale === 'zh'
      ? '市场规则、结构或报价有需要复核的事项；这不是事件结果预测或结算判断。'
      : 'Market rules, structure, or quotes need review. This is not an outcome forecast or settlement determination.';
  if (verdict === 'BLOCK')
    return locale === 'zh'
      ? '本次市场结构与报价检查未通过已配置的检查项；这不代表对事件结果作出判断。'
      : 'This market structure and quote check did not pass the configured checks. It makes no determination about the event outcome.';
  return locale === 'zh'
    ? '信息不足，无法评估该市场结构或报价；未判断事件结果或最终结算。'
    : 'There is not enough information to assess this market structure or quote. No event-outcome or settlement determination was made.';
}

export function multiOutcomeQuoteCaveat(venue: unknown, locale: TelegramLocale): string {
  if (venue === 'hyperliquid_hip4')
    return locale === 'zh'
      ? 'HIP-4 数值来自批量上下文中间价，没有逐 outcome 时间戳和买卖价差；它不是可成交报价。'
      : 'HIP-4 values are bulk context midpoints without per-outcome timestamps or bid/ask spreads; they are not executable quotes.';
  if (venue === 'kalshi')
    return locale === 'zh'
      ? 'Kalshi 事件快照未提供可验证的报价源时间；本地读取时间不代表报价新鲜度。'
      : 'Kalshi event snapshots provide no verifiable quote-source time; local retrieval time does not establish quote freshness.';
  return '';
}

export function lendingBasisSummary(accountReadStatus: unknown, locale: TelegramLocale): string {
  if (accountReadStatus === 'observed')
    return locale === 'zh'
      ? '评估依据：你填写的变更后抵押与债务数值；已读取仓位仅作参考，不替代完整账户风险分析。'
      : 'Assessment basis: your entered post-action collateral and debt values. The observed position is context only, not a complete account-risk analysis.';
  if (accountReadStatus === 'unavailable')
    return locale === 'zh'
      ? '评估依据：公开仓位读取不可用，本次按你填写的抵押与债务数值进行情景评估。'
      : 'Assessment basis: the public position read was unavailable, so this scenario uses your entered collateral and debt values.';
  return locale === 'zh'
    ? '评估依据：你填写的抵押与债务数值进行情景评估；未读取钱包仓位。'
    : 'Assessment basis: a scenario using your entered collateral and debt values; no wallet position was read.';
}

export function scenarioFormPrompt(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '还没有发起评估。请在表单中补齐必要参数；提交后 Bot 会先显示费用和确认卡，只有确认后才读取本次评估所需数据。'
    : 'No assessment has been started. Complete the required fields in the form. The bot shows the cost and a confirmation card first, and reads assessment data only after you confirm.';
}

export function scenarioFormInvalid(locale: TelegramLocale): string {
  return locale === 'zh'
    ? '参数格式或数值不完整，未发起评估，也不会使用默认值。请改用场景表单补齐必要字段。'
    : 'The values are incomplete or invalid. No assessment was started and no defaults were applied. Use the scenario form to complete the required fields.';
}
