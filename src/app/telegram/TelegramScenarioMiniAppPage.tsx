import { useEffect, useState } from 'react';

import Script from 'next/script';

import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '@/lib/perps/synthetixMainnetConstants';
import {
  supportsTelegramPerpAccountRead,
  supportsTelegramLendingPositionRead,
  TELEGRAM_LENDING_CHAINS,
  TELEGRAM_LENDING_PROTOCOLS,
  TELEGRAM_PERP_VENUES,
} from '@/lib/telegram/scenario-capabilities';
import {
  TELEGRAM_DEX_NETWORKS,
  TELEGRAM_DEX_PROFILES,
  TELEGRAM_DEX_PROFILE_IDS,
  getTelegramDexCallerPolicyFields,
  type TelegramDexNetwork,
  type TelegramDexProfileId,
} from '@/lib/telegram/scenario-profiles';
import './base-lending-telegram.css';
import './telegram-defi-mini-app.css';

type Scenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
type TelegramWebApp = {
  platform?: string;
  initDataUnsafe?: { user?: { language_code?: string } };
  ready?: () => void;
  expand?: () => void;
  sendData?: (data: string) => void;
};

const LENDING_ASSET_SUGGESTIONS: Record<number, string[]> = {
  0: ['USDC'],
  8453: ['WETH', 'cbETH', 'cbBTC', 'USDC', 'USDbC', 'USDT', 'wstETH', 'weETH', 'EURC'],
  137: ['WETH', 'WBTC', 'WMATIC', 'USDC', 'USDT', 'DAI'],
  42161: ['WETH', 'WBTC', 'ARB', 'USDC', 'USDT', 'DAI', 'wstETH', 'weETH'],
  56: ['BNB', 'WBNB', 'BTCB', 'ETH', 'USDC', 'USDT', 'DAI'],
  999: ['WHYPE', 'USDC', 'USDT0', 'UBTC', 'UETH', 'WSTHYPE', 'KHYPE'],
};

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

const DEX_ROUTES = TELEGRAM_DEX_PROFILE_IDS.map(
  (id) => [id, TELEGRAM_DEX_PROFILES[id].label, TELEGRAM_DEX_PROFILES[id].network] as const
);
const DEX_NETWORKS = TELEGRAM_DEX_NETWORKS;
type DexNetwork = TelegramDexNetwork;
const LENDING_PROTOCOLS = TELEGRAM_LENDING_PROTOCOLS;
const LENDING_CHAINS = TELEGRAM_LENDING_CHAINS;
const PERP_VENUES = TELEGRAM_PERP_VENUES;
const copy = {
  en: {
    languageLabel: 'Mini App language',
    englishLabel: 'English',
    chineseLabel: '简体中文',
    eyebrow: 'INSIGHT TELEGRAM',
    title: 'Set up an assessment',
    intro:
      'Choose a scenario and enter your assumptions. The bot will show the inputs and credit cost before running the assessment.',
    mode: 'Read-only assessment',
    noWallet:
      'No wallet connection or transaction signing. If you opt in, a public position is read only after you confirm; you enter the address then.',
    lending: 'Lending',
    lendingSub: 'Check a hypothetical supply or borrow against current protocol limits.',
    perp: 'Perpetuals',
    perpSub: 'Review supported venues, leverage, oracle prices, funding, and market data.',
    swap: 'DEX swap',
    swapSub: 'Review a live quote and price impact for a supported route.',
    scenario: 'Scenario',
    protocol: 'Protocol',
    network: 'Network',
    action: 'Action',
    collateral: 'Collateral asset',
    loan: 'Borrow asset',
    collateralValue: 'Estimated collateral value after the action (USD)',
    debtValue: 'Estimated total debt after the action (USD)',
    policyHeading: 'Your risk limits',
    policyHint:
      'Optional as a group: leave every field blank to use Insight’s configured checks only. To add caller limits, complete the whole group; partial groups are rejected. These limits are yours and are checked separately from Insight’s oracle and protocol rules.',
    maxLtv: 'Maximum projected LTV (%)',
    maxLeverage: 'Maximum effective leverage (×)',
    maxNotional: 'Maximum order notional (USD)',
    policyInvalid:
      'Enter valid caller limits within the supported range, or leave the optional limits blank.',
    policyIncomplete:
      'Complete every optional limit in this group, or leave the whole group blank.',
    guardedPolicyRequired:
      'Guarded mode requires each supported caller limit below. Quote-only mode can leave them blank and use Insight’s configured checks only.',
    size: 'Position notional (USD)',
    margin: 'Margin amount (USD)',
    synthetixMarginReference: 'USD estimate · USDT settlement reference',
    accountAddress: 'Public account address',
    accountReadOptIn: 'Read one public position after confirmation',
    accountAddressPrompt: 'Enter a public address for this one-time read',
    accountReadHint:
      'The address is sent only after you confirm. It is used for this read and is not saved in the quote or report.',
    accountAddressInvalid: 'Enter a valid EVM public address.',
    addressSubmit: 'Use this address for the assessment',
    addressSent: 'Address received. It will be used for this assessment only.',
    market: 'Market',
    venue: 'Venue',
    side: 'Outcome / direction',
    route: 'Supported swap route',
    amount: 'Input amount',
    direction: 'Swap direction',
    forward: 'Asset 1 → Asset 2',
    reverse: 'Asset 2 → Asset 1',
    long: 'Long · benefits if price rises',
    short: 'Short · benefits if price falls',
    supply: 'Supply',
    borrow: 'Borrow',
    prepare: 'Send inputs to bot',
    notInTelegram:
      'Open this secure form from the Fill form button in your private chat with Insight Bot. It can send inputs back only from Telegram.',
    telegramConnecting: 'Connecting to Telegram…',
    telegramLoadError:
      'Telegram could not be loaded. Close this page and reopen the form from the bot.',
    sent: 'Inputs sent to Insight Bot. Review the parameters and credit cost in chat; the assessment starts only after you confirm.',
    amountHint:
      'Enter an amount greater than zero. USD values are your estimates; no wallet is read.',
    slippageHint: 'Enter a whole-number slippage limit within the supported range.',
    lendHint:
      'Enter your estimates for total collateral and debt after the action. These describe a hypothetical position. Where supported, you can request a public position separately.',
    kaminoPilotHint:
      'Kamino is limited to USDC supply in one Main Market reserve. Current finalized reserve, Scope oracle, and Coinbase evidence must replay and agree before ALLOW; no wallet or transaction is used.',
    marketId: 'Market ID (bytes32)',
    marketAddress: 'Market or vault address',
    collateralVaultAddress: 'Collateral vault address',
    collateralMarketId: 'Collateral market ID',
    loanMarketId: 'Borrow market ID',
    accountNumber: 'Dolomite account number',
    marketRefHint:
      'This protocol requires an exact market reference. Enter it here; the bot checks it against current on-chain data.',
    marketRefRequired: 'Enter the required market reference before continuing.',
    assetHint:
      'Enter an asset symbol or choose an example. Availability is checked against the selected protocol.',
    synthetixMarketsLoading: 'Loading currently open Synthetix Mainnet markets…',
    synthetixMarketsUnavailable: 'Could not load current Synthetix markets. Try again.',
    synthetixMarketRetry: 'Retry market list',
    perpHint:
      'Position size and margin are your estimates. Insight checks venue rules and oracle data; Synthetix Exchange also uses current Ethereum Mainnet market status, margin tiers, prices, funding, and visible order-book depth. A public account read is optional for Hyperliquid or Aster. No order is placed.',
    hip3Scope:
      'HIP-3 currently assesses only XYZ markets AAPL, AMZN, TSLA, GOOGL, NVDA, and COIN. It uses BNB Chain independent oracle coverage, a reviewed 3× cap, and a $250,000 notional ceiling. Missing deployer margin tiers or shallow books result in CAUTION. Other HIP-3 markets remain unavailable for assessment.',
    swapHint:
      'Quote-only reads the reviewed pool and TWAP. Guarded mode is available on selected Base and BNB routes and checks the exact recipient-bound calls against two oracle legs.',
    solanaQuoteLimit:
      'Jupiter also checks route coverage, quote slippage, price impact, freshness, and two oracle legs. It does not build a wallet transaction.',
    slippage: 'Maximum slippage (bps)',
    dexExecutionMode: 'Execution review',
    quoteOnly: 'Quote only',
    guardedMode: 'Guarded direct calls',
    dexPolicyHeading: 'DEX limits you set',
    maxImpact: 'Maximum price impact (bps)',
    maxTwapDeviation: 'Maximum TWAP deviation (bps)',
    maxReferenceDeviation: 'Maximum reference deviation (bps)',
    maxQuoteAge: 'Maximum quote age (seconds)',
    maxRouteSteps: 'Maximum Jupiter route steps',
    recipient: 'Recipient address',
    sourceDecisionPrice: 'Your source asset price (USD)',
    destinationDecisionPrice: 'Your destination asset price (USD)',
    guardedHint:
      'The two prices are your declared inputs and are checked against independent oracle evidence. Returned calls stay unsigned and require your own wallet review and confirmation.',
    guardInputInvalid:
      'Enter a valid EVM recipient and positive source and destination asset prices to use Guarded mode.',
    disclaimer:
      'Read-only assessment for information only. Not a prediction, financial advice, or approval to trade.',
  },
  zh: {
    languageLabel: '语言',
    englishLabel: 'English',
    chineseLabel: '简体中文',
    eyebrow: 'INSIGHT TELEGRAM',
    title: '填写评估信息',
    intro: '选择评估场景并填写你的假设参数。Bot 会先展示参数和积分费用，确认后才运行评估。',
    mode: '只读评估',
    noWallet: '不连接钱包、不签署交易。若你选择读取公开仓位，确认评估后再输入地址。',
    lending: '借贷',
    lendingSub: '根据协议当前风险参数，评估假设中的存入或借款操作。',
    perp: '永续合约',
    perpSub: '查看支持的平台、杠杆、预言机价格、资金费率和市场数据。',
    swap: 'DEX 兑换',
    swapSub: '查看支持路线的实时报价和价格影响。',
    scenario: '场景',
    protocol: '协议',
    network: '网络',
    action: '操作',
    collateral: '抵押资产',
    loan: '借款资产',
    collateralValue: '你估计的操作后抵押品总值（美元）',
    debtValue: '你估计的操作后债务总额（美元）',
    policyHeading: '你的风险上限',
    policyHint:
      '整组可选：全部留空时只检查 Insight 配置的规则。填写用户上限时请补齐整组；部分填写会被拒绝。这些上限由你设定，并与 Insight 的预言机和协议规则分开检查。',
    maxLtv: '最高预测 LTV（%）',
    maxLeverage: '最高有效杠杆（倍）',
    maxNotional: '单笔最高名义金额（美元）',
    policyInvalid: '请输入范围内的有效用户上限，或将可选上限留空。',
    policyIncomplete: '请填写此组中的全部可选上限，或将整组留空。',
    guardedPolicyRequired:
      'Guarded 模式需要填写下方所有受支持的用户上限。Quote-only 模式可以留空，只使用 Insight 配置的检查。',
    size: '仓位名义价值（美元）',
    margin: '保证金（美元）',
    synthetixMarginReference: '美元估值 · USDT 结算参考',
    accountAddress: '公开账户地址',
    accountReadOptIn: '确认后读取一次公开仓位',
    accountAddressPrompt: '输入本次读取使用的公开地址',
    accountReadHint: '只有确认后才会发送地址。地址仅用于本次读取，不会保存到报价或评估报告中。',
    accountAddressInvalid: '请输入有效的 EVM 公开地址。',
    addressSubmit: '使用此地址进行评估',
    addressSent: '已收到地址，仅用于本次评估。',
    market: '交易对',
    venue: '交易场所',
    side: '结果 / 方向',
    route: '支持的兑换路线',
    amount: '输入数量',
    direction: '兑换方向',
    forward: '资产 1 → 资产 2',
    reverse: '资产 2 → 资产 1',
    long: '做多 · 价格上涨时获益',
    short: '做空 · 价格下跌时获益',
    supply: '存入',
    borrow: '借款',
    prepare: '发送参数到 Bot',
    notInTelegram:
      '请从 Insight Bot 私聊中的“填写表单”按钮打开此安全表单。只有在 Telegram 中打开时，参数才能发送回 Bot。',
    telegramConnecting: '正在连接 Telegram…',
    telegramLoadError: 'Telegram 接口加载失败。请关闭此页，再从 Bot 对话中的表单按钮重新打开。',
    sent: '参数已发送到 Insight Bot。请在聊天中核对参数和积分费用；只有点击确认后才会开始评估。',
    amountHint: '请输入大于 0 的数值。美元估值由你填写；系统不会读取钱包。',
    slippageHint: '请输入支持范围内的整数滑点上限。',
    lendHint:
      '填写你估计的操作后抵押品总值和债务总额。这些数值用于假设仓位。支持的协议可单独选择读取公开仓位。',
    kaminoPilotHint:
      'Kamino 仅开放 Main Market 的单个 USDC 供应市场。只有当前 finalized reserve、Scope 预言机和 Coinbase 证据重放且一致时才可能 ALLOW；不会读取钱包或提交交易。',
    marketId: '市场 ID（bytes32）',
    marketAddress: '市场或金库地址',
    collateralVaultAddress: '抵押金库地址',
    collateralMarketId: '抵押市场 ID',
    loanMarketId: '借款市场 ID',
    accountNumber: 'Dolomite 账户编号',
    marketRefHint: '该协议要求指定具体市场。请填写市场标识，Bot 会读取当前链上数据进行校验。',
    marketRefRequired: '请先填写该协议要求的市场标识。',
    assetHint: '输入资产代码或选择常见示例。系统会根据所选协议检查该资产是否可用。',
    synthetixMarketsLoading: '正在读取 Synthetix Mainnet 当前开放市场…',
    synthetixMarketsUnavailable: '无法读取 Synthetix 当前市场，请重试。',
    synthetixMarketRetry: '重试读取市场',
    perpHint:
      '仓位和保证金使用你填写的估值。评估会核对平台规则和预言机数据；Synthetix Exchange 还会读取 Ethereum Mainnet 当前市场状态、保证金阶梯、价格、资金费率和可见订单簿。Hyperliquid 和 Aster 可选读取公开账户。不会提交订单。',
    hip3Scope:
      '目前 HIP-3 仅评估 XYZ 的 AAPL、AMZN、TSLA、GOOGL、NVDA 和 COIN；使用 BNB Chain 独立预言机覆盖，最高 3 倍杠杆，单笔名义金额上限 25 万美元。缺少部署方保证金阶梯或订单簿深度不足时会给出 CAUTION。其他 HIP-3 市场暂不支持评估。',
    swapHint:
      '只读报价模式读取经过审查的池和 TWAP。部分 Base、BNB 路线可选 Guard 模式，按收款地址绑定调用并核验两侧预言机。',
    solanaQuoteLimit:
      'Jupiter 还会检查路线覆盖、报价滑点、价格影响、时效和两侧预言机；不会构造钱包交易。',
    slippage: '最大滑点（bps）',
    dexExecutionMode: '评估模式',
    quoteOnly: '仅查看报价',
    guardedMode: 'Guard 直接调用',
    dexPolicyHeading: '你设定的 DEX 上限',
    maxImpact: '最大价格影响（bps）',
    maxTwapDeviation: '最大 TWAP 偏差（bps）',
    maxReferenceDeviation: '最大参考价格偏差（bps）',
    maxQuoteAge: '最大报价年龄（秒）',
    maxRouteSteps: 'Jupiter 路线最大跳数',
    recipient: '收款地址',
    sourceDecisionPrice: '你填写的输入资产价格（美元）',
    destinationDecisionPrice: '你填写的目标资产价格（美元）',
    guardedHint:
      '这两个价格由你填写，并会与独立预言机证据核验。返回的调用未签名；请自行在钱包中检查并确认。',
    guardInputInvalid: '使用 Guard 模式时，请输入有效 EVM 收款地址以及正数的输入、目标资产价格。',
    disclaimer: '只读评估仅供参考，不构成预测、投资建议或交易许可。',
  },
} as const;

function positive(value: string): number | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,9})?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function boundedNumber(value: string, minimum: number, maximum: number): number | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

type SynthetixMarketOption = { assetSymbol: string; symbol: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSynthetixMarketOptions(value: unknown): SynthetixMarketOption[] {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data))
    throw new Error('Invalid Synthetix market catalog response');
  const markets = value.data.markets;
  if (!Array.isArray(markets) || markets.length === 0 || markets.length > 100)
    throw new Error('Invalid Synthetix market catalog response');
  const seen = new Set<string>();
  return markets.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.assetSymbol !== 'string' ||
      typeof entry.symbol !== 'string'
    )
      throw new Error('Invalid Synthetix market catalog response');
    const assetSymbol = entry.assetSymbol.toUpperCase();
    const symbol = entry.symbol.toUpperCase();
    if (
      !/^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(assetSymbol) ||
      symbol !== `${assetSymbol}-USDT` ||
      seen.has(assetSymbol)
    ) {
      throw new Error('Invalid Synthetix market catalog response');
    }
    seen.add(assetSymbol);
    return { assetSymbol, symbol };
  });
}

function tenMinuteSwapDeadlineUnixSeconds(): number {
  return Math.floor(Date.now() / 1000) + 10 * 60;
}

function isEthereumFixedPairLendingPilot(protocolId: string): boolean {
  return protocolId === 'aave-v3-ethereum' || protocolId === 'spark-lend-ethereum';
}

function isKaminoMainUsdcPilot(protocolId: string): boolean {
  return protocolId === 'kamino-lend-main-usdc';
}

function isPairTokenSelectionLocked(protocolId: string): boolean {
  return isEthereumFixedPairLendingPilot(protocolId) || isKaminoMainUsdcPilot(protocolId);
}

function ethereumFixedPairPilotHelp(language: 'en' | 'zh', protocolId: string): string {
  const protocolName = protocolId === 'spark-lend-ethereum' ? 'SparkLend' : 'Aave';
  return language === 'zh'
    ? `Ethereum ${protocolName} 试点仅评估 WETH 抵押与 USDC 借款。`
    : `The Ethereum ${protocolName} pilot only evaluates WETH collateral and USDC debt.`;
}

// eslint-disable-next-line max-lines-per-function -- The Mini App is one controlled form whose scenario-specific fields share validation and submission state.
export function TelegramScenarioMiniAppPage() {
  const [language, setLanguage] = useState<'en' | 'zh'>('en');
  const [scenario, setScenario] = useState<Scenario>('base_lending');
  const [accountReadToken, setAccountReadToken] = useState<string | null>(null);
  const [protocolId, setProtocolId] = useState('aave-v3-base');
  const [chainId, setChainId] = useState(8453);
  const [action, setAction] = useState<'supply' | 'borrow'>('borrow');
  const [collateralSymbol, setCollateralSymbol] = useState('WETH');
  const [loanSymbol, setLoanSymbol] = useState('USDC');
  const [collateralValueUsd, setCollateralValueUsd] = useState('');
  const [debtValueUsd, setDebtValueUsd] = useState('');
  const [maxProjectedLtvPct, setMaxProjectedLtvPct] = useState('');
  const [includeAccountRead, setIncludeAccountRead] = useState(false);
  const [accountAddress, setAccountAddress] = useState('');
  const [marketId, setMarketId] = useState('');
  const [marketAddress, setMarketAddress] = useState('');
  const [collateralVaultAddress, setCollateralVaultAddress] = useState('');
  const [collateralMarketId, setCollateralMarketId] = useState('');
  const [loanMarketId, setLoanMarketId] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [assetSymbol, setAssetSymbol] = useState<string>('BTC');
  const [synthetixMarketOptions, setSynthetixMarketOptions] = useState<SynthetixMarketOption[]>([]);
  const [synthetixMarketsStatus, setSynthetixMarketsStatus] = useState<
    'idle' | 'loading' | 'ready' | 'unavailable'
  >('idle');
  const [perpVenueId, setPerpVenueId] = useState<(typeof PERP_VENUES)[number]['id']>(
    PERP_VENUES[0].id
  );
  const [perpAction, setPerpAction] = useState<'open_long' | 'open_short'>('open_long');
  const [sizeUsd, setSizeUsd] = useState('');
  const [marginValueUsd, setMarginValueUsd] = useState('');
  const [maxEffectiveLeverage, setMaxEffectiveLeverage] = useState('');
  const [maxOrderNotionalUsd, setMaxOrderNotionalUsd] = useState('');
  const [dexNetwork, setDexNetwork] = useState<DexNetwork>('base');
  const [profileId, setProfileId] = useState<TelegramDexProfileId>(DEX_ROUTES[0][0]);
  const [direction, setDirection] = useState<'token0-to-token1' | 'token1-to-token0'>(
    'token0-to-token1'
  );
  const [amountIn, setAmountIn] = useState('');
  const [maxSlippageBps, setMaxSlippageBps] = useState('');
  const [dexExecutionMode, setDexExecutionMode] = useState<'quote_only' | 'guarded'>('quote_only');
  const [dexRecipient, setDexRecipient] = useState('');
  const [sourceDecisionPriceUsd, setSourceDecisionPriceUsd] = useState('');
  const [destinationDecisionPriceUsd, setDestinationDecisionPriceUsd] = useState('');
  const [maxPriceImpactBps, setMaxPriceImpactBps] = useState('');
  const [maxTwapDeviationBps, setMaxTwapDeviationBps] = useState('');
  const [maxReferenceDeviationBps, setMaxReferenceDeviationBps] = useState('');
  const [maxQuoteAgeSeconds, setMaxQuoteAgeSeconds] = useState('');
  const [maxRouteSteps, setMaxRouteSteps] = useState('');
  const [notice, setNotice] = useState('');
  const [telegramBridgeStatus, setTelegramBridgeStatus] = useState<
    'loading' | 'ready' | 'unavailable' | 'error'
  >('loading');
  const t = copy[language];
  const selectedDexProfile = TELEGRAM_DEX_PROFILES[profileId];
  const dexCallerPolicyFields = getTelegramDexCallerPolicyFields(profileId, dexExecutionMode);
  const dexNeedsSlippage = dexExecutionMode === 'guarded' || selectedDexProfile.venue === 'jupiter';
  const { token0, token1 } = selectedDexProfile;
  const selectedProtocol =
    LENDING_PROTOCOLS.find((protocol) => protocol.id === protocolId) ?? LENDING_PROTOCOLS[0];
  const isEthereumFixedPairPilot = isEthereumFixedPairLendingPilot(protocolId);
  const isKaminoPilot = isKaminoMainUsdcPilot(protocolId);
  const selectedPerpVenue = PERP_VENUES.find((venue) => venue.id === perpVenueId) ?? PERP_VENUES[0];
  const { isSynthetixVenue, perpMarketOptions, selectedPerpAssetSymbol } =
    getTelegramPerpMarketState(selectedPerpVenue, synthetixMarketOptions, assetSymbol);
  const canReadLendingAccount = supportsTelegramLendingPositionRead(protocolId);
  const protocolsForChain = LENDING_PROTOCOLS.filter((protocol) => protocol.chainId === chainId);
  const dexRoutesForNetwork = DEX_ROUTES.filter(([, , network]) => network === dexNetwork);
  const miniApp = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;

  useEffect(() => {
    if (
      perpVenueId !== SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID ||
      (synthetixMarketsStatus !== 'idle' && synthetixMarketsStatus !== 'loading')
    ) {
      return;
    }
    const controller = new AbortController();
    void fetch('/api/telegram/synthetix/markets', {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('Synthetix market catalog unavailable');
        return parseSynthetixMarketOptions(await response.json());
      })
      .then((markets) => {
        setSynthetixMarketOptions(markets);
        setSynthetixMarketsStatus('ready');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setSynthetixMarketOptions([]);
        setSynthetixMarketsStatus('unavailable');
      });
    return () => controller.abort();
  }, [perpVenueId, synthetixMarketsStatus]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('scenario');
    setScenario(
      requested === 'hyperliquid_perps' || requested === 'dex_swap' ? requested : 'base_lending'
    );
    const accountToken = params.get('accountReadToken');
    setAccountReadToken(accountToken && /^[a-f0-9]{24}$/.test(accountToken) ? accountToken : null);
    const requestedLanguage = params.get('lang')?.toLowerCase();
    setLanguage(requestedLanguage === 'zh' ? 'zh' : 'en');
  }, []);

  function onTelegramScriptReady() {
    const webApp = window.Telegram?.WebApp;
    webApp?.ready?.();
    webApp?.expand?.();
    const openedFromReplyKeyboard =
      new URLSearchParams(window.location.search).get('tgLaunch') === 'keyboard';
    setTelegramBridgeStatus(
      openedFromReplyKeyboard &&
        webApp?.platform &&
        webApp.platform !== 'unknown' &&
        typeof webApp.sendData === 'function'
        ? 'ready'
        : 'unavailable'
    );
  }

  function buildDexSwapPayload(): Record<string, unknown> | null {
    const slippage = Number(maxSlippageBps);
    if (positive(amountIn) === null) {
      setNotice(t.amountHint);
      return null;
    }
    if (
      dexNeedsSlippage &&
      (!/^(?:0|[1-9][0-9]{0,3})$/.test(maxSlippageBps.trim()) ||
        !Number.isInteger(slippage) ||
        slippage < (profileId === 'solana-jupiter-sol-usdc' ? 1 : 0) ||
        slippage > 1000)
    ) {
      setNotice(t.slippageHint);
      return null;
    }
    const policyInputValues: Record<string, string> = {
      maxPriceImpactBps,
      maxTwapDeviationBps,
      maxReferenceDeviationBps,
      maxQuoteAgeSeconds,
      maxRouteSteps,
    };
    const policyValues = dexCallerPolicyFields.map((field) => policyInputValues[field] ?? '');
    const hasAnyCallerPolicy = policyValues.some((value) => value.trim().length > 0);
    const hasCompleteCallerPolicy = policyValues.every((value) => value.trim().length > 0);
    if (
      hasAnyCallerPolicy !== hasCompleteCallerPolicy ||
      (dexExecutionMode === 'guarded' && !hasAnyCallerPolicy)
    ) {
      setNotice(t.policyIncomplete);
      return null;
    }
    const policyBounds: Record<string, { min: number; max: number; integer?: boolean }> = {
      maxPriceImpactBps: { min: 0, max: 1000 },
      maxTwapDeviationBps: { min: 0, max: 1000 },
      maxReferenceDeviationBps: { min: 0, max: 1000 },
      maxQuoteAgeSeconds: { min: 1, max: 60, integer: true },
      maxRouteSteps: { min: 1, max: 16, integer: true },
    };
    const parsedPolicyValues = Object.fromEntries(
      dexCallerPolicyFields.map((field) => {
        const bounds = policyBounds[field];
        const value = bounds.integer
          ? Number(policyInputValues[field])
          : boundedNumber(policyInputValues[field] ?? '', bounds.min, bounds.max);
        return [field, value];
      })
    );
    if (
      hasAnyCallerPolicy &&
      dexCallerPolicyFields.some((field) => {
        const value = parsedPolicyValues[field];
        const bounds = policyBounds[field];
        return (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < bounds.min ||
          value > bounds.max ||
          (bounds.integer === true && !Number.isInteger(value))
        );
      })
    ) {
      setNotice(t.policyInvalid);
      return null;
    }
    const recipient = dexRecipient.trim();
    const sourcePrice = positive(sourceDecisionPriceUsd);
    const destinationPrice = positive(destinationDecisionPriceUsd);
    if (
      dexExecutionMode === 'guarded' &&
      (!selectedDexProfile.guardProfileId ||
        !/^0x[a-fA-F0-9]{40}$/.test(recipient) ||
        sourcePrice === null ||
        destinationPrice === null)
    ) {
      setNotice(t.guardInputInvalid);
      return null;
    }
    const callerPolicy = hasAnyCallerPolicy
      ? {
          scenario: 'dex_swap',
          owner: 'user',
          profileId,
          executionMode: dexExecutionMode,
          ...parsedPolicyValues,
        }
      : undefined;
    return {
      scenario: 'dex_swap',
      input: {
        profileId,
        direction,
        amountIn,
        ...(dexNeedsSlippage ? { maxSlippageBps: slippage } : {}),
        deadlineUnixSeconds: tenMinuteSwapDeadlineUnixSeconds(),
        executionMode: dexExecutionMode,
        ...(dexExecutionMode === 'guarded'
          ? {
              recipient,
              sourceDecisionPriceUsd: sourcePrice,
              destinationDecisionPriceUsd: destinationPrice,
            }
          : {}),
      },
      ...(callerPolicy ? { callerPolicy } : {}),
    };
  }

  function buildPerpPayload(): Record<string, unknown> | null {
    const size = positive(sizeUsd);
    const margin = positive(marginValueUsd);
    const maxNotionalUsd = selectedPerpVenue.maxNotionalUsd;
    if (isSynthetixVenue && synthetixMarketsStatus !== 'ready') {
      setNotice(
        synthetixMarketsStatus === 'unavailable'
          ? t.synthetixMarketsUnavailable
          : t.synthetixMarketsLoading
      );
      return null;
    }
    if (!selectedPerpAssetSymbol) {
      setNotice(t.synthetixMarketsUnavailable);
      return null;
    }
    if (
      size === null ||
      margin === null ||
      (maxNotionalUsd !== undefined && (size > maxNotionalUsd || margin > maxNotionalUsd))
    ) {
      setNotice(t.amountHint);
      return null;
    }
    const hasLeveragePolicy = maxEffectiveLeverage.trim().length > 0;
    const hasNotionalPolicy = maxOrderNotionalUsd.trim().length > 0;
    if (hasLeveragePolicy !== hasNotionalPolicy) {
      setNotice(t.policyIncomplete);
      return null;
    }
    const leveragePolicy = hasLeveragePolicy ? boundedNumber(maxEffectiveLeverage, 1, 40) : null;
    const notionalPolicy = hasNotionalPolicy
      ? boundedNumber(maxOrderNotionalUsd, 0.01, 1_000_000_000_000)
      : null;
    if (hasLeveragePolicy && (leveragePolicy === null || notionalPolicy === null)) {
      setNotice(t.policyInvalid);
      return null;
    }
    return {
      scenario,
      input: {
        protocolId: perpVenueId,
        ...(selectedPerpVenue.dex ? { dex: selectedPerpVenue.dex } : {}),
        action: perpAction,
        assetSymbol: selectedPerpAssetSymbol,
        marginAssetSymbol: selectedPerpVenue.marginAssetSymbol,
        sizeUsd: size,
        marginValueUsd: margin,
      },
      ...(leveragePolicy !== null && notionalPolicy !== null
        ? {
            callerPolicy: {
              scenario: 'hyperliquid_perps',
              owner: 'user',
              maxEffectiveLeverage: leveragePolicy,
              maxOrderNotionalUsd: notionalPolicy,
            },
          }
        : {}),
    };
  }

  function submit() {
    if (telegramBridgeStatus !== 'ready' || !miniApp?.sendData) {
      setNotice(telegramBridgeStatus === 'error' ? t.telegramLoadError : t.notInTelegram);
      return;
    }
    if (accountReadToken) {
      if (!/^0x[a-fA-F0-9]{40}$/.test(accountAddress.trim())) {
        setNotice(t.accountAddressInvalid);
        return;
      }
      miniApp.sendData(
        JSON.stringify({
          type: 'insight_telegram_scenario_account_address_v1',
          token: accountReadToken,
          accountAddress: accountAddress.trim(),
        })
      );
      setNotice(t.addressSent);
      return;
    }
    let payload: Record<string, unknown>;
    if (scenario === 'dex_swap') {
      const dexPayload = buildDexSwapPayload();
      if (!dexPayload) return;
      payload = dexPayload;
    } else if (scenario === 'base_lending') {
      const collateral = positive(collateralValueUsd);
      const debt = debtValueUsd === '0' ? 0 : positive(debtValueUsd);
      if (collateral === null || debt === null) {
        setNotice(t.amountHint);
        return;
      }
      const ltvPolicy = maxProjectedLtvPct.trim() ? boundedNumber(maxProjectedLtvPct, 0, 95) : null;
      if (maxProjectedLtvPct.trim() && ltvPolicy === null) {
        setNotice(t.policyInvalid);
        return;
      }
      if (
        (selectedProtocol.ref === 'marketId' && !/^0x[a-fA-F0-9]{64}$/.test(marketId.trim())) ||
        (selectedProtocol.ref === 'marketAddress' &&
          !/^0x[a-fA-F0-9]{40}$/.test(marketAddress.trim())) ||
        (selectedProtocol.ref === 'dolomite' &&
          ![collateralMarketId, loanMarketId, accountNumber].every((value) =>
            /^(?:0|[1-9][0-9]*)$/.test(value.trim())
          )) ||
        (selectedProtocol.collateralVaultRequiredForBorrow &&
          action === 'borrow' &&
          !/^0x[a-fA-F0-9]{40}$/.test(collateralVaultAddress.trim()))
      ) {
        setNotice(t.marketRefRequired);
        return;
      }
      const input: Record<string, unknown> = {
        chainId,
        protocolId,
        action,
        collateralSymbol,
        loanSymbol,
        collateralValueUsd: collateral,
        debtValueUsd: debt,
      };
      if (selectedProtocol.ref === 'marketId') input.marketId = marketId.trim();
      if (selectedProtocol.ref === 'marketAddress') input.marketAddress = marketAddress.trim();
      if (selectedProtocol.collateralVaultRequiredForBorrow && action === 'borrow')
        input.collateralVaultAddress = collateralVaultAddress.trim();
      if (selectedProtocol.ref === 'dolomite')
        Object.assign(input, {
          collateralMarketId: collateralMarketId.trim(),
          loanMarketId: loanMarketId.trim(),
          accountNumber: accountNumber.trim(),
        });
      payload = {
        scenario,
        input,
        ...(ltvPolicy !== null
          ? {
              callerPolicy: {
                scenario: 'base_lending',
                owner: 'user',
                maxProjectedLtvPct: ltvPolicy,
              },
            }
          : {}),
      };
    } else {
      const perpPayload = buildPerpPayload();
      if (!perpPayload) return;
      payload = perpPayload;
    }
    const accountReadRequested =
      scenario === 'base_lending'
        ? includeAccountRead && canReadLendingAccount
        : scenario === 'hyperliquid_perps' &&
          includeAccountRead &&
          supportsTelegramPerpAccountRead(perpVenueId);
    if (accountReadRequested) payload.accountReadRequested = true;
    miniApp.sendData(JSON.stringify({ type: 'insight_telegram_scenario_v1', ...payload }));
    setNotice(t.sent);
  }

  return (
    <main id="main-content" className="telegram-scenario-standalone">
      <Script
        src="https://telegram.org/js/telegram-web-app.js?65"
        strategy="afterInteractive"
        onReady={onTelegramScriptReady}
        onError={() => setTelegramBridgeStatus('error')}
      />
      <div className="lending-mini-app telegram-defi-mini-app" data-telegram-mini-app="true">
        <header className="telegram-scenario-page-header">
          <div className="telegram-scenario-header-top">
            <p className="telegram-scenario-eyebrow">{t.eyebrow}</p>
            <div
              className="telegram-scenario-language-switch"
              role="group"
              aria-label={t.languageLabel}
            >
              <button
                type="button"
                aria-label={t.englishLabel}
                aria-pressed={language === 'en'}
                className={language === 'en' ? 'is-active' : undefined}
                onClick={() => setLanguage('en')}
              >
                {t.englishLabel}
              </button>
              <button
                type="button"
                aria-label={t.chineseLabel}
                aria-pressed={language === 'zh'}
                className={language === 'zh' ? 'is-active' : undefined}
                onClick={() => setLanguage('zh')}
              >
                {t.chineseLabel}
              </button>
            </div>
          </div>
          <h1>{t.title}</h1>
          <p>{t.intro}</p>
        </header>
        <div className="telegram-scenario-notices">
          <section className="telegram-scenario-info" role="status">
            <span className="telegram-scenario-info-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M12 3 5.5 6v5.1c0 4.5 2.7 8 6.5 9.9 3.8-1.9 6.5-5.4 6.5-9.9V6L12 3Z" />
                <path d="m9 12 2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <div className="telegram-scenario-info-copy">
              <strong>{t.mode}</strong>
              <p>{t.noWallet}</p>
            </div>
          </section>
          {telegramBridgeStatus !== 'ready' && (
            <p className="telegram-scenario-status" role="status">
              {telegramBridgeStatus === 'loading'
                ? t.telegramConnecting
                : telegramBridgeStatus === 'error'
                  ? t.telegramLoadError
                  : t.notInTelegram}
            </p>
          )}
        </div>
        {accountReadToken ? (
          <section
            className="telegram-scenario-panel lending-form telegram-scenario-form"
            aria-label={t.accountAddressPrompt}
          >
            <h2>{t.accountAddressPrompt}</h2>
            <p className="telegram-field-help">{t.accountReadHint}</p>
            <label>
              {t.accountAddress}
              <input
                value={accountAddress}
                onChange={(event) => setAccountAddress(event.target.value.trim())}
                placeholder="0x…"
                autoComplete="off"
                maxLength={42}
              />
            </label>
            <button
              type="button"
              className="telegram-scenario-submit"
              onClick={submit}
              disabled={telegramBridgeStatus !== 'ready'}
            >
              {t.addressSubmit}
            </button>
            {notice && (
              <p className="telegram-scenario-status" role="status">
                {notice}
              </p>
            )}
          </section>
        ) : (
          <>
            <section className="telegram-scenario-picker" aria-label={t.scenario}>
              {(['base_lending', 'hyperliquid_perps', 'dex_swap'] as const).map((item) => {
                const title =
                  item === 'base_lending'
                    ? t.lending
                    : item === 'hyperliquid_perps'
                      ? t.perp
                      : t.swap;
                const subtitle =
                  item === 'base_lending'
                    ? t.lendingSub
                    : item === 'hyperliquid_perps'
                      ? t.perpSub
                      : t.swapSub;
                return (
                  <button
                    type="button"
                    className={`telegram-scenario-card${scenario === item ? ' is-selected' : ''}`}
                    aria-pressed={scenario === item}
                    key={item}
                    onClick={() => {
                      setScenario(item);
                      setIncludeAccountRead(false);
                      setNotice('');
                    }}
                  >
                    <span>{title}</span>
                    <small>{subtitle}</small>
                  </button>
                );
              })}
            </section>
            <section className="telegram-scenario-panel lending-form telegram-scenario-form">
              {scenario === 'base_lending' && (
                <>
                  <h2>{t.lending}</h2>
                  <p className="telegram-field-help">{t.lendHint}</p>
                  <div className="lending-form-grid">
                    <label>
                      {t.network}
                      <select
                        value={chainId}
                        onChange={(event) => {
                          const nextChain = Number(event.target.value);
                          const nextProtocol = LENDING_PROTOCOLS.find(
                            (protocol) => protocol.chainId === nextChain
                          )!;
                          setChainId(nextChain);
                          setProtocolId(nextProtocol.id);
                          setAction(nextProtocol.supplyOnly ? 'supply' : 'borrow');
                          setIncludeAccountRead(false);
                          setCollateralSymbol(
                            nextChain === 0
                              ? 'USDC'
                              : nextChain === 999
                                ? 'WHYPE'
                                : nextChain === 56
                                  ? 'BNB'
                                  : 'WETH'
                          );
                          setLoanSymbol('USDC');
                          if (nextChain === 0) setDebtValueUsd('0');
                        }}
                      >
                        {LENDING_CHAINS.map(([id, label]) => (
                          <option value={id} key={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.protocol}
                      <select
                        value={protocolId}
                        onChange={(event) => {
                          const next = LENDING_PROTOCOLS.find(
                            (protocol) => protocol.id === event.target.value
                          )!;
                          setProtocolId(next.id);
                          setAction(next.supplyOnly ? 'supply' : 'borrow');
                          setIncludeAccountRead(false);
                          setCollateralSymbol(
                            next.chainId === 0
                              ? 'USDC'
                              : next.chainId === 999
                                ? 'WHYPE'
                                : next.chainId === 56
                                  ? 'BNB'
                                  : 'WETH'
                          );
                          setLoanSymbol('USDC');
                          if (isKaminoMainUsdcPilot(next.id)) setDebtValueUsd('0');
                        }}
                      >
                        {protocolsForChain.map((protocol) => (
                          <option value={protocol.id} key={protocol.id}>
                            {protocol.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.action}
                      <select
                        value={action}
                        onChange={(event) => setAction(event.target.value as 'supply' | 'borrow')}
                        disabled={Boolean(selectedProtocol.supplyOnly)}
                      >
                        <option value="borrow">{t.borrow}</option>
                        <option value="supply">{t.supply}</option>
                      </select>
                    </label>
                    <label>
                      {t.collateral}
                      <input
                        list="telegram-lending-assets"
                        value={collateralSymbol}
                        onChange={(event) => setCollateralSymbol(event.target.value.toUpperCase())}
                        maxLength={16}
                        autoComplete="off"
                        disabled={isPairTokenSelectionLocked(protocolId)}
                      />
                    </label>
                    <label>
                      {t.loan}
                      <input
                        list="telegram-lending-assets"
                        value={loanSymbol}
                        onChange={(event) => setLoanSymbol(event.target.value.toUpperCase())}
                        maxLength={16}
                        autoComplete="off"
                        disabled={isPairTokenSelectionLocked(protocolId)}
                      />
                    </label>
                    {isEthereumFixedPairPilot && (
                      <p className="telegram-field-help">
                        {ethereumFixedPairPilotHelp(language, protocolId)}
                      </p>
                    )}
                    {isKaminoPilot && <p className="telegram-field-help">{t.kaminoPilotHint}</p>}
                    <datalist id="telegram-lending-assets">
                      {LENDING_ASSET_SUGGESTIONS[chainId]?.map((symbol) => (
                        <option value={symbol} key={symbol} />
                      ))}
                    </datalist>
                    <p className="telegram-field-help">{t.assetHint}</p>
                    <label>
                      {t.collateralValue}
                      <input
                        inputMode="decimal"
                        value={collateralValueUsd}
                        onChange={(event) => setCollateralValueUsd(event.target.value)}
                      />
                    </label>
                    {canReadLendingAccount && (
                      <label className="telegram-account-read-opt-in">
                        <input
                          type="checkbox"
                          checked={includeAccountRead}
                          onChange={(event) => setIncludeAccountRead(event.target.checked)}
                        />
                        {t.accountReadOptIn}
                      </label>
                    )}
                    {selectedProtocol.ref && (
                      <p className="telegram-field-help">{t.marketRefHint}</p>
                    )}
                    {selectedProtocol.ref === 'marketId' && (
                      <label>
                        {t.marketId}
                        <input
                          value={marketId}
                          onChange={(event) => setMarketId(event.target.value)}
                          placeholder="0x…"
                          autoComplete="off"
                        />
                      </label>
                    )}
                    {selectedProtocol.ref === 'marketAddress' && (
                      <label>
                        {t.marketAddress}
                        <input
                          value={marketAddress}
                          onChange={(event) => setMarketAddress(event.target.value)}
                          placeholder="0x…"
                          autoComplete="off"
                        />
                      </label>
                    )}
                    {selectedProtocol.ref === 'marketAddress' &&
                      protocolId.startsWith('euler-v2-') &&
                      action === 'borrow' && (
                        <label>
                          {t.collateralVaultAddress}
                          <input
                            value={collateralVaultAddress}
                            onChange={(event) => setCollateralVaultAddress(event.target.value)}
                            placeholder="0x…"
                            autoComplete="off"
                          />
                        </label>
                      )}
                    {selectedProtocol.ref === 'dolomite' && (
                      <>
                        <label>
                          {t.collateralMarketId}
                          <input
                            inputMode="numeric"
                            value={collateralMarketId}
                            onChange={(event) => setCollateralMarketId(event.target.value)}
                          />
                        </label>
                        <label>
                          {t.loanMarketId}
                          <input
                            inputMode="numeric"
                            value={loanMarketId}
                            onChange={(event) => setLoanMarketId(event.target.value)}
                          />
                        </label>
                        <label>
                          {t.accountNumber}
                          <input
                            inputMode="numeric"
                            value={accountNumber}
                            onChange={(event) => setAccountNumber(event.target.value)}
                          />
                        </label>
                      </>
                    )}
                    <label>
                      {t.debtValue}
                      <input
                        inputMode="decimal"
                        value={debtValueUsd}
                        onChange={(event) => setDebtValueUsd(event.target.value)}
                        disabled={isKaminoPilot}
                      />
                    </label>
                    <h3>{t.policyHeading}</h3>
                    <p className="telegram-field-help">{t.policyHint}</p>
                    <label>
                      {t.maxLtv}
                      <input
                        inputMode="decimal"
                        min="0"
                        max="95"
                        value={maxProjectedLtvPct}
                        onChange={(event) => setMaxProjectedLtvPct(event.target.value)}
                      />
                    </label>
                  </div>
                </>
              )}
              {scenario === 'hyperliquid_perps' && (
                <>
                  <h2>{t.perp}</h2>
                  <p className="telegram-field-help">{t.perpHint}</p>
                  {selectedPerpVenue.dex && (
                    <p className="telegram-field-help" role="note">
                      {t.hip3Scope}
                    </p>
                  )}
                  <div className="lending-form-grid">
                    <label>
                      {t.venue}
                      <select
                        value={perpVenueId}
                        onChange={(event) => {
                          const venue =
                            PERP_VENUES.find((item) => item.id === event.target.value) ??
                            PERP_VENUES[0];
                          setPerpVenueId(venue.id);
                          setIncludeAccountRead(false);
                          setAssetSymbol(venue.assets[0] ?? '');
                          setSynthetixMarketsStatus(
                            venue.id === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID ? 'loading' : 'idle'
                          );
                        }}
                      >
                        {PERP_VENUES.map((venue) => (
                          <option value={venue.id} key={venue.id}>
                            {venue.label} · {venue.marginAssetSymbol}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.market}
                      <select
                        value={selectedPerpAssetSymbol}
                        disabled={isSynthetixVenue && synthetixMarketsStatus !== 'ready'}
                        onChange={(event) => setAssetSymbol(event.target.value)}
                      >
                        {isSynthetixVenue && synthetixMarketsStatus !== 'ready' && (
                          <option value="">
                            {synthetixMarketsStatus === 'unavailable'
                              ? t.synthetixMarketsUnavailable
                              : t.synthetixMarketsLoading}
                          </option>
                        )}
                        {perpMarketOptions.map((market) => (
                          <option value={market.assetSymbol} key={market.symbol}>
                            {isSynthetixVenue
                              ? market.symbol
                              : selectedPerpVenue.dex
                                ? `${selectedPerpVenue.dex}:${market.assetSymbol}-PERP`
                                : `${market.assetSymbol}-PERP`}
                          </option>
                        ))}
                      </select>
                    </label>
                    {isSynthetixVenue && synthetixMarketsStatus === 'unavailable' && (
                      <p className="telegram-field-help" role="status">
                        {t.synthetixMarketsUnavailable}{' '}
                        <button type="button" onClick={() => setSynthetixMarketsStatus('loading')}>
                          {t.synthetixMarketRetry}
                        </button>
                      </p>
                    )}
                    <label>
                      {t.side}
                      <select
                        value={perpAction}
                        onChange={(event) =>
                          setPerpAction(event.target.value as 'open_long' | 'open_short')
                        }
                      >
                        <option value="open_long">{t.long}</option>
                        <option value="open_short">{t.short}</option>
                      </select>
                    </label>
                    <label>
                      {t.size}
                      <input
                        inputMode="decimal"
                        value={sizeUsd}
                        onChange={(event) => setSizeUsd(event.target.value)}
                      />
                    </label>
                    <label>
                      {selectedPerpVenue.id === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID
                        ? t.synthetixMarginReference
                        : `${t.margin} (${selectedPerpVenue.marginAssetSymbol})`}
                      <input
                        inputMode="decimal"
                        value={marginValueUsd}
                        onChange={(event) => setMarginValueUsd(event.target.value)}
                      />
                    </label>
                    <h3>{t.policyHeading}</h3>
                    <p className="telegram-field-help">{t.policyHint}</p>
                    <label>
                      {t.maxLeverage}
                      <input
                        inputMode="decimal"
                        min="1"
                        max="40"
                        value={maxEffectiveLeverage}
                        onChange={(event) => setMaxEffectiveLeverage(event.target.value)}
                      />
                    </label>
                    <label>
                      {t.maxNotional}
                      <input
                        inputMode="decimal"
                        min="0.01"
                        value={maxOrderNotionalUsd}
                        onChange={(event) => setMaxOrderNotionalUsd(event.target.value)}
                      />
                    </label>
                    {supportsTelegramPerpAccountRead(perpVenueId) && (
                      <label className="telegram-account-read-opt-in">
                        <input
                          type="checkbox"
                          checked={includeAccountRead}
                          onChange={(event) => setIncludeAccountRead(event.target.checked)}
                        />
                        {t.accountReadOptIn}
                      </label>
                    )}
                  </div>
                </>
              )}
              {scenario === 'dex_swap' && (
                <>
                  <h2>{t.swap}</h2>
                  <p className="telegram-field-help">
                    {t.swapHint} {profileId === 'solana-jupiter-sol-usdc' ? t.solanaQuoteLimit : ''}
                  </p>
                  <div className="lending-form-grid">
                    <label>
                      {t.network}
                      <select
                        value={dexNetwork}
                        onChange={(event) => {
                          const nextNetwork = DEX_NETWORKS.find(
                            ([id]) => id === event.target.value
                          )?.[0];
                          if (!nextNetwork) return;
                          const nextRoute = DEX_ROUTES.find(
                            ([, , network]) => network === nextNetwork
                          );
                          if (!nextRoute) return;
                          setDexNetwork(nextNetwork);
                          setProfileId(nextRoute[0]);
                          setDirection('token0-to-token1');
                          setAmountIn('');
                          setMaxSlippageBps('');
                          setDexExecutionMode('quote_only');
                          setDexRecipient('');
                          setSourceDecisionPriceUsd('');
                          setDestinationDecisionPriceUsd('');
                          setNotice('');
                        }}
                      >
                        {DEX_NETWORKS.map(([id, label]) => (
                          <option value={id} key={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.route}
                      <select
                        value={profileId}
                        onChange={(event) => {
                          setProfileId(event.target.value as TelegramDexProfileId);
                          setDirection('token0-to-token1');
                          setAmountIn('');
                          setMaxSlippageBps('');
                          setDexExecutionMode('quote_only');
                          setDexRecipient('');
                          setSourceDecisionPriceUsd('');
                          setDestinationDecisionPriceUsd('');
                          setNotice('');
                        }}
                      >
                        {dexRoutesForNetwork.map(([id, label]) => (
                          <option value={id} key={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.direction}
                      <select
                        value={direction}
                        onChange={(event) =>
                          setDirection(
                            event.target.value as 'token0-to-token1' | 'token1-to-token0'
                          )
                        }
                      >
                        <option value="token0-to-token1">
                          {token0} → {token1}
                        </option>
                        <option value="token1-to-token0">
                          {token1} → {token0}
                        </option>
                      </select>
                    </label>
                    <label>
                      {t.amount} ({direction === 'token0-to-token1' ? token0 : token1})
                      <input
                        inputMode="decimal"
                        value={amountIn}
                        onChange={(event) => setAmountIn(event.target.value)}
                      />
                    </label>
                    {dexNeedsSlippage && (
                      <label>
                        {t.slippage}
                        <input
                          inputMode="numeric"
                          min={profileId === 'solana-jupiter-sol-usdc' ? '1' : '0'}
                          max="1000"
                          value={maxSlippageBps}
                          onChange={(event) => setMaxSlippageBps(event.target.value)}
                        />
                      </label>
                    )}
                    <label>
                      {t.dexExecutionMode}
                      <select
                        value={dexExecutionMode}
                        onChange={(event) =>
                          setDexExecutionMode(event.target.value as 'quote_only' | 'guarded')
                        }
                      >
                        <option value="quote_only">{t.quoteOnly}</option>
                        {selectedDexProfile.guardProfileId && (
                          <option value="guarded">{t.guardedMode}</option>
                        )}
                      </select>
                    </label>
                    <h3>{t.policyHeading}</h3>
                    <p className="telegram-field-help">
                      {dexExecutionMode === 'guarded' ? t.guardedPolicyRequired : t.policyHint}
                    </p>
                    <label>
                      {t.maxImpact}
                      <input
                        inputMode="decimal"
                        min="0"
                        max="1000"
                        value={maxPriceImpactBps}
                        onChange={(event) => setMaxPriceImpactBps(event.target.value)}
                      />
                    </label>
                    <label>
                      {t.maxQuoteAge}
                      <input
                        inputMode="numeric"
                        min="1"
                        max="60"
                        value={maxQuoteAgeSeconds}
                        onChange={(event) => setMaxQuoteAgeSeconds(event.target.value)}
                      />
                    </label>
                    {dexCallerPolicyFields.includes('maxTwapDeviationBps') && (
                      <label>
                        {t.maxTwapDeviation}
                        <input
                          inputMode="decimal"
                          min="0"
                          max="1000"
                          value={maxTwapDeviationBps}
                          onChange={(event) => setMaxTwapDeviationBps(event.target.value)}
                        />
                      </label>
                    )}
                    {dexCallerPolicyFields.includes('maxReferenceDeviationBps') && (
                      <label>
                        {t.maxReferenceDeviation}
                        <input
                          inputMode="numeric"
                          min="0"
                          max="1000"
                          value={maxReferenceDeviationBps}
                          onChange={(event) => setMaxReferenceDeviationBps(event.target.value)}
                        />
                      </label>
                    )}
                    {dexCallerPolicyFields.includes('maxRouteSteps') && (
                      <label>
                        {t.maxRouteSteps}
                        <input
                          inputMode="numeric"
                          min="1"
                          max="16"
                          value={maxRouteSteps}
                          onChange={(event) => setMaxRouteSteps(event.target.value)}
                        />
                      </label>
                    )}
                    {dexExecutionMode === 'guarded' && (
                      <>
                        <label>
                          {t.recipient}
                          <input
                            value={dexRecipient}
                            onChange={(event) => setDexRecipient(event.target.value.trim())}
                            placeholder="0x…"
                            autoComplete="off"
                            maxLength={42}
                          />
                        </label>
                        <label>
                          {t.sourceDecisionPrice} (
                          {direction === 'token0-to-token1' ? token0 : token1})
                          <input
                            inputMode="decimal"
                            value={sourceDecisionPriceUsd}
                            onChange={(event) => setSourceDecisionPriceUsd(event.target.value)}
                          />
                        </label>
                        <label>
                          {t.destinationDecisionPrice} (
                          {direction === 'token0-to-token1' ? token1 : token0})
                          <input
                            inputMode="decimal"
                            value={destinationDecisionPriceUsd}
                            onChange={(event) => setDestinationDecisionPriceUsd(event.target.value)}
                          />
                        </label>
                        <p className="telegram-field-help">{t.guardedHint}</p>
                      </>
                    )}
                  </div>
                </>
              )}
              <button
                type="button"
                className="telegram-scenario-submit"
                onClick={submit}
                disabled={telegramBridgeStatus !== 'ready'}
              >
                {telegramBridgeStatus === 'loading' ? t.telegramConnecting : t.prepare}
              </button>
              {notice && (
                <p className="telegram-scenario-status" role="status">
                  {notice}
                </p>
              )}
            </section>
          </>
        )}
        <p className="telegram-scenario-disclaimer">{t.disclaimer}</p>
      </div>
    </main>
  );
}

function getTelegramPerpMarketState(
  selectedVenue: (typeof PERP_VENUES)[number],
  synthetixMarkets: SynthetixMarketOption[],
  selectedAssetSymbol: string
) {
  const isSynthetixVenue = selectedVenue.id === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID;
  const marketOptions = isSynthetixVenue
    ? synthetixMarkets
    : selectedVenue.assets.map((asset) => ({ assetSymbol: asset, symbol: `${asset}-PERP` }));
  const currentAssetSymbol = marketOptions.some(
    (market) => market.assetSymbol === selectedAssetSymbol
  )
    ? selectedAssetSymbol
    : (marketOptions[0]?.assetSymbol ?? '');
  return {
    isSynthetixVenue,
    perpMarketOptions: marketOptions,
    selectedPerpAssetSymbol: currentAssetSymbol,
  };
}
