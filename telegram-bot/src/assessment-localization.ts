import type { TelegramLocale } from './result-presentation.js';

// Presentation only. The service response and attached evidence remain unchanged.
const ZH_PROSE: Readonly<Record<string, string>> = {
  'Variational, THORChain and HyperCore remain outside this perp allowlist.':
    'Variational、THORChain 和 HyperCore 不在本次支持的永续场所范围内。',
  'Size and margin are caller-declared, and this assessment does not construct, authorize or submit an order.':
    '仓位和保证金由你填写。本次评估不会构建、授权或提交订单。',
  'The deployer halt state is not independently verified by the available HIP-3 Info response; verify operational status with the DEX before acting.':
    '现有 HIP-3 信息响应无法独立核实部署者的暂停状态，操作前请向 DEX 核对运行状态。',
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
  'Declared post-action LTV is at or above the protocol liquidation threshold.':
    '所填操作后 LTV 已达到或超过协议清算阈值。',
  'Declared post-action LTV consumes at least 90% of the live maximum LTV.':
    '所填操作后 LTV 已达到实时最大 LTV 的至少 90%。',
  'Declared post-action LTV consumes at least 90% of the protocol maximum LTV.':
    '所填操作后 LTV 已达到协议最大 LTV 的至少 90%。',
  'Drift venue evidence was unavailable; the verdict rests on oracle consensus and the declared leverage band only.':
    'Drift 平台证据不可用，本次结论仅依据预言机共识和所填杠杆区间。',
  'Aster venue evidence was unavailable; the verdict rests on oracle consensus and the declared leverage band only.':
    'Aster 平台证据不可用，本次结论仅依据预言机共识和所填杠杆区间。',
  'Hyperliquid metadata reports this HIP-3 market is halted or delisted; it is not treated as tradable.':
    'Hyperliquid 元数据报告该 HIP-3 市场已暂停或下架，不视为可交易。',
  'The underlying or USDC cross-oracle check is DANGER or BLOCK.':
    '标的或 USDC 跨预言机检查为 DANGER 或 BLOCK。',
  'An underlying or USDC oracle check requires review.': '标的或 USDC 预言机检查需要复核。',
  'The live HIP-3 response did not include a complete, validated margin tier schedule for the declared notional; only the reviewed leverage cap and live market maximum are applied.':
    '实时 HIP-3 响应未包含所填名义金额的完整有效保证金档位；评估仅使用已审核杠杆上限和实时市场最大值。',
  'Live HIP-3 market and order-book evidence was unavailable; no ALLOW verdict is issued.':
    '实时 HIP-3 市场与订单簿证据不可用，不返回 ALLOW。',
  'HIP-3 markets use deployer-operated oracles and independent margin settings; this assessment is not a liquidation prediction or execution approval.':
    'HIP-3 市场使用部署者运营的预言机和独立保证金设置；本评估不是清算预测或执行许可。',
  'A trustworthy HIP-3 trading status was unavailable; the market remains CAUTION until venue status can be checked.':
    '无法获得可信的 HIP-3 交易状态；在核实平台状态前市场保持 CAUTION。',
  'Funding, open interest, and 24-hour volume are disclosed market context only; they do not change this guard verdict.':
    '资金费率、未平仓量和 24 小时成交额仅作市场背景披露，不改变本检查结论。',
  'Exact direct call, program-owned accounts, live protocol simulation, and both oracle checks passed.':
    '精确直接调用、程序所有账户、实时协议模拟与两项预言机检查均已通过。',
  'No venue oracle price is available to cross-check the order notional (fail closed)':
    '没有可用的平台预言机价格来交叉核对订单名义金额（按 fail-closed 处理）。',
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

  const blockAlignment =
    /^On-chain market reads were pinned to block (\d+), but block-pinned oracle price alignment was incomplete; see sameBlockOracle\.$/.exec(
      text
    );
  if (blockAlignment) {
    return `链上市场读取固定在区块 ${blockAlignment[1]}，但同一区块的预言机价格对齐不完整。详情见 sameBlockOracle。`;
  }

  const candidatePrefixes = [
    [
      'HYPE opens only with a fresh independent CoinGecko HYPE-USD reference; a missing, stale or venue-circular reference cannot support ALLOW. ',
      'HYPE 仅在存在新鲜、独立的 CoinGecko HYPE-USD 基准时开放。基准缺失、过期或循环引用平台价格时无法支持 ALLOW。 ',
    ],
    [
      'xyz HIP-3 macro markets open only with a fresh independent public benchmark (CNBC index bar or front-month futures quote) and, for commodities, an exchange holiday calendar covering the local date; missing, stale, closed-session or conflicting references fail closed. ',
      'xyz HIP-3 宏观市场需要新鲜、独立的公开基准（CNBC 指数行情或近月期货报价）。商品还需要覆盖当地日期的交易所节假日日历。基准缺失、过期、处于休市时段或存在冲突时，评估不会给出通过结论。 ',
    ],
  ] as const;
  for (const [source, translation] of candidatePrefixes) {
    if (text.startsWith(source)) {
      const remainder = localizeAssessmentProse(text.slice(source.length), locale);
      if (!remainder.startsWith('服务返回了尚未翻译的补充说明')) return translation + remainder;
    }
  }

  const candidate =
    /^(The perps adapter reported ([A-Z_]+); critical inputs failed closed and ALLOW is withheld\. )?These candidate observations are evidence-v3 SOURCE_REPORTED until identity-bound replay is registered; the Telegram evidence gate downgrades ALLOW to CAUTION and escalates unavailable\/stale\/conflicting sources\.$/.exec(
      text
    );
  if (candidate) {
    const status = candidate[2]
      ? `永续数据适配器报告 ${candidate[2]}，关键输入不足，因此不返回 ALLOW。 `
      : '';
    return (
      status +
      '这些候选观察在完成绑定市场身份的重放登记前为 SOURCE_REPORTED。Telegram 证据检查会将 ALLOW 降为 CAUTION，并提高不可用、过期或冲突来源的风险等级。'
    );
  }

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
  if (text.startsWith('The pinned Aave WETH/USDC source reads were collected')) {
    return '已采集 Aave WETH/USDC 源数据，但储备/预言机重放或独立 RedStone 价格校验未全部通过。专项数值未用于风控输入，已回退常规检查，证据不足以支持 ALLOW。';
  }
  if (text.startsWith('This pilot is limited to Aave V3 Base WETH collateral and USDC debt.')) {
    return '本次专项仅覆盖 Aave V3 Base 的 WETH 抵押与 USDC 借款。储备参数、预言机来源、喂价描述、更新时间、精度与美元价格均在固定区块重放；价格会与至少 3 个授权签名的 RedStone 主网中位数校验，WETH 偏差超过 0.5% 或 USDC 偏差超过 0.25% 时不支持 ALLOW。偏差阈值来自 2026-12-18 的 Aave 储备概览快照，并非链上单独读取；仓位美元金额仍由你填写。';
  }
  if (text.startsWith('This pilot is limited to Aave V3 Ethereum WETH collateral and USDC debt.')) {
    return '本次专项仅覆盖 Aave V3 Ethereum 的 WETH 抵押与 USDC 借款。储备参数、预言机来源、喂价描述、更新时间、精度与美元价格均在固定区块重放；价格会与至少 3 个授权签名的 RedStone 主网中位数校验，WETH 偏差超过 0.5% 或 USDC 偏差超过 0.25% 时不支持 ALLOW。偏差阈值来自 2026-12-18 的 Aave 储备概览快照，并非链上单独读取；仓位美元金额仍由你填写。';
  }
  if (text.startsWith('The pinned SparkLend WETH/USDC read or replay was unavailable')) {
    return '本次 SparkLend WETH/USDC 专项读取或重放不可用，已使用常规检查，证据不足以支持 ALLOW。Spark USDC 使用无更新时间的固定 1.00 价格，需要新鲜的独立 Coinbase USDC-USD 校验；美元金额由你填写。';
  }
  if (text.startsWith('SparkLend chain reads were collected')) {
    return '已采集 SparkLend 链上数据，但储备/预言机重放或独立 Coinbase 基准校验未全部通过。专项数值未用于风控输入，已回退常规检查，证据不足以支持 ALLOW。';
  }
  if (
    text.startsWith('This SparkLend adapter is limited to Ethereum WETH collateral and USDC debt.')
  ) {
    return '本适配器仅覆盖 Ethereum 的 WETH 抵押与 USDC 借款。WETH 价格、来源人数与链上时限在固定区块重放，USDC 固定为 1.00，因此必须校验新鲜独立的 Coinbase USDC-USD 交易窗口。0.5% / 0.25% 偏差界限为 Insight 策略，非 Spark 储备参数；美元金额由你填写。';
  }
  if (text.startsWith('This assessment covers only the pinned Kamino Main Market USDC reserve.')) {
    return '本次仅覆盖固定区块的 Kamino Main Market USDC 储备。储备参数、价格、Scope 来源与铸造/程序身份均从最终确认的 Solana 账户数据读取并重放；USDC 价格另以 Coinbase USDC-USD 新鲜交易窗口按 0.25% 偏差校验。';
  }
  if (text.startsWith('The on-chain reserve price is the value used by Kamino')) {
    return '链上储备价格是 Kamino 在该市场快照中实际使用的价格，已与储备的 Scope 喂价及新鲜 Coinbase USDC-USD 交易校验；偏差、过期或重放不一致时不支持 ALLOW。';
  }
  if (text.startsWith('The Kamino Main Market USDC reserve and Scope feed must be confirmed')) {
    return 'Kamino Main Market USDC 储备与 Scope 喂价需通过当前最终确认的 Solana 账户读取确认；RPC 不可用时无法证明实时市场身份。';
  }
  if (text.startsWith('Live protocol risk parameters are unavailable or inconsistent:')) {
    return '实时协议风险参数不可用或不一致，无法给出通过结论。';
  }
  const dynamicPrefixes: ReadonlyArray<readonly [string, string]> = [
    [
      'Required oracle safety evidence is unavailable: ',
      '所需的预言机安全证据不可用，评估无法给出通过结论：',
    ],
    [
      'Reviewed protocol accounts could not be verified live: ',
      '无法实时核实已审核协议账户，评估无法给出通过结论：',
    ],
    [
      'Reviewed Drift accounts could not be verified live: ',
      '无法实时核实已审核 Drift 账户，评估无法给出通过结论：',
    ],
    ['Reviewed-profile enforcement ', '已审核配置约束未满足：'],
  ];
  for (const [source, translation] of dynamicPrefixes) {
    if (text.startsWith(source)) {
      return translation + text.slice(source.length);
    }
  }
  // Full service details remain available in the evidence attachment.
  return '服务返回了尚未翻译的补充说明，请查看完整证据附件。';
}
