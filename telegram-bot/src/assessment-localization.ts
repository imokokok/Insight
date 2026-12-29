import type { TelegramLocale } from './result-presentation.js';

// Presentation only. The service response and attached evidence remain unchanged.
const ZH_PROSE: Readonly<Record<string, string>> = {
  'Oracle checks passed and declared post-action LTV remains below the conservative guard band.':
    '预言机检查已通过，所填操作后贷款价值比（LTV）低于保守阈值。',
  'Oracle checks passed and declared post-action leverage remains below the conservative guard band.':
    '预言机检查已通过，所填操作后杠杆低于保守阈值。',
  'Oracle checks passed and declared post-action leverage remains below the band.':
    '预言机检查已通过，所填操作后杠杆低于阈值。',
  'At least one collateral or loan oracle assessment is DANGER or BLOCK.':
    '至少一项抵押或借款资产的预言机评估为 DANGER 或 BLOCK。',
  'At least one underlying or margin oracle assessment is DANGER or BLOCK.':
    '至少一项标的或保证金资产的预言机评估为 DANGER 或 BLOCK。',
  'At least one oracle assessment requires review before execution.':
    '至少一项预言机评估需要在操作前复核。',
  'The guard fails closed without consistent live lending parameters.':
    '实时借贷参数不一致时，评估不会给出通过结论。',
  'Declared post-action LTV is at or above the protocol risk threshold.':
    '所填操作后 LTV 已达到或超过协议风险阈值。',
  'Declared post-action LTV consumes at least 90% of the live maximum LTV.':
    '所填操作后 LTV 已达到实时最大 LTV 的至少 90%。',
  'No verified wallet position was used; USD values are user-declared. Token price integrity and depeg risk were not assessed.':
    '本次未使用经核实的钱包仓位，美元金额由你填写。未评估代币价格完整性和脱锚风险。',
  'Live protocol parameters and oracle checks are chain-specific; an unavailable or inconsistent source fails closed.':
    '实时协议参数和预言机检查因链而异。数据源不可用或不一致时，评估不会给出通过结论。',
  'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.':
    '本次读取交易场所和预言机证据，未读取钱包或现有仓位。仓位和保证金由你估算，评估不会预测交易场所的清算结果。',
  'This report does not construct, authorize, or submit an order. Any separate venue interaction happens outside this assessment.':
    '本报告不构建、授权或提交订单。与交易场所的其他交互在本次评估之外进行。',
  'Leverage bands come from a static reviewed profile capped by the freshly observed venue limit; Hyperliquid market parameters can change. Verify live venue configuration before execution.':
    '杠杆区间来自已审核的静态配置，并受最新观测到的平台上限约束。Hyperliquid 市场参数可能变化，操作前请核对实时配置。',
  'Hyperliquid venue evidence was unavailable; the verdict rests on oracle consensus and the declared leverage band only.':
    'Hyperliquid 平台证据不可用，本次结论仅依据预言机共识和所填杠杆区间。',
  'This is a current quote for a reviewed single-pool route. User slippage and quote-to-reference limits are not bound to a transaction in quote-only mode.':
    '这是已审核单池路线的当前报价。仅报价模式下，用户滑点和报价相对基准的限制未绑定到交易。',
  'The exact pool quote was cross-checked against an independent oracle-consensus benchmark.':
    '已将该池的实际报价与独立预言机共识基准交叉比对。',
  'Quote-only mode reads the selected pool and its TWAP; it does not construct, authorize, sign, submit, or settle a transaction.':
    '仅报价模式读取所选池及其时间加权平均价格（TWAP），不会构建、授权、签署、提交或结算交易。',
  'A passing benchmark check remains a read-only CAUTION observation, never an execution ALLOW.':
    '即使基准检查通过，仅报价评估仍为只读的 CAUTION，不提供执行许可。',
};

export function localizeAssessmentProse(text: string, locale: TelegramLocale): string {
  if (locale !== 'zh') return text;
  const exact = ZH_PROSE[text];
  if (exact) return exact;

  const venueBands =
    /^Leverage bands come from a static reviewed profile capped by the freshly observed (venue margin requirement|on-chain margin ratios); (.+?) market parameters can change\. Verify live venue configuration before execution\.$/.exec(
      text
    );
  if (venueBands) {
    const source =
      venueBands[1] === 'venue margin requirement' ? '平台保证金要求' : '链上保证金比率';
    return (
      '杠杆区间来自已审核的静态配置，并受最新观测到的' +
      source +
      '约束。' +
      venueBands[2] +
      ' 市场参数可能变化，操作前请核对实时配置。'
    );
  }

  const gate = /^Evidence gate: ([A-Z_]+) critical observations cannot support ALLOW(.*)$/.exec(
    text
  );
  if (gate) {
    const detail = gate[2].replace(/^ \(/, '').replace(/\)\.$/, '').trim();
    return (
      '证据准入：关键观察的状态为 ' +
      gate[1] +
      '，不足以支持 ALLOW。' +
      (detail && detail !== '.' ? ' 详情：' + detail : '')
    );
  }
  const divergence =
    /^Insight cross-oracle consensus diverges (\d+(?:\.\d+)?)% from the (.+?) (oracle price|index price|mark price), (above the reviewed|at or above the reviewed) (\d+(?:\.\d+)?)% (advisory band|backstop)\.$/.exec(
      text
    );
  if (divergence) {
    const [, deviation, venue, price, comparison, threshold, band] = divergence;
    const priceLabel =
      price === 'oracle price' ? '预言机价格' : price === 'index price' ? '指数价格' : '标记价格';
    return `Insight 跨预言机共识与 ${venue} ${priceLabel}的偏差为 ${deviation}%，${comparison === 'above the reviewed' ? '超过' : '达到或超过'}已审核的 ${threshold}% ${band === 'advisory band' ? '建议区间' : '保护阈值'}。`;
  }
  if (text.startsWith('The pinned Aave WETH/USDC pilot read or replay was unavailable')) {
    return '本次 Aave WETH/USDC 专项数据不可用，已使用常规检查。专项证据缺失，无法给出通过结论。';
  }
  if (text.startsWith('Live protocol risk parameters are unavailable or inconsistent:')) {
    return '实时协议风险参数不可用或不一致，无法给出通过结论。';
  }
  // Full service details remain available in the evidence attachment.
  return '服务返回了尚未翻译的补充说明，请查看完整证据附件。';
}
