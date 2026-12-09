import { useEffect, useState } from 'react';
import './base-lending-telegram.css';
import './telegram-defi-mini-app.css';

type Scenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
type TelegramWebApp = {
  initDataUnsafe?: { user?: { language_code?: string } };
  ready?: () => void;
  expand?: () => void;
  sendData?: (data: string) => void;
};

type LendingProtocol = {
  id: string;
  chainId: number;
  label: string;
  ref?: 'marketId' | 'marketAddress' | 'dolomite';
  supplyOnly?: boolean;
};
const LENDING_PROTOCOLS: readonly LendingProtocol[] = [
  { id: 'aave-v3-base', chainId: 8453, label: 'Aave V3 · Base' },
  { id: 'morpho-blue-base', chainId: 8453, label: 'Morpho Blue · Base', ref: 'marketId' },
  { id: 'compound-v3-base', chainId: 8453, label: 'Compound V3 · Base' },
  { id: 'moonwell-base', chainId: 8453, label: 'Moonwell · Base' },
  { id: 'aave-v3-polygon', chainId: 137, label: 'Aave V3 · Polygon' },
  { id: 'morpho-blue-polygon', chainId: 137, label: 'Morpho Blue · Polygon', ref: 'marketId' },
  { id: 'aave-v3-arbitrum', chainId: 42161, label: 'Aave V3 · Arbitrum' },
  { id: 'compound-v3-arbitrum', chainId: 42161, label: 'Compound V3 · Arbitrum' },
  { id: 'morpho-blue-arbitrum', chainId: 42161, label: 'Morpho Blue · Arbitrum', ref: 'marketId' },
  { id: 'euler-v2-arbitrum', chainId: 42161, label: 'Euler V2 · Arbitrum', ref: 'marketAddress' },
  { id: 'dolomite-arbitrum', chainId: 42161, label: 'Dolomite · Arbitrum', ref: 'dolomite' },
  {
    id: 'fluid-vault-t1-arbitrum',
    chainId: 42161,
    label: 'Fluid T1 · Arbitrum',
    ref: 'marketAddress',
    supplyOnly: true,
  },
  { id: 'aave-v3-bnb', chainId: 56, label: 'Aave V3 · BNB Chain' },
  { id: 'venus-core-bnb', chainId: 56, label: 'Venus Core · BNB Chain' },
  { id: 'lista-moolah-bnb', chainId: 56, label: 'Lista Moolah · BNB Chain', ref: 'marketId' },
  { id: 'euler-v2-base', chainId: 8453, label: 'Euler V2 · Base', ref: 'marketAddress' },
  {
    id: 'fluid-vault-t1-base',
    chainId: 8453,
    label: 'Fluid T1 · Base',
    ref: 'marketAddress',
    supplyOnly: true,
  },
  { id: 'morpho-blue-hyperevm', chainId: 999, label: 'Morpho Blue · HyperEVM', ref: 'marketId' },
  { id: 'euler-v2-hyperevm', chainId: 999, label: 'Euler V2 · HyperEVM', ref: 'marketAddress' },
  { id: 'hyperlend-core-hyperevm', chainId: 999, label: 'HyperLend Core · HyperEVM' },
] as const;
const LENDING_CHAINS = [
  [8453, 'Base'],
  [137, 'Polygon'],
  [42161, 'Arbitrum'],
  [56, 'BNB Chain'],
  [999, 'HyperEVM'],
] as const;
const LENDING_ASSET_SUGGESTIONS: Record<number, string[]> = {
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

const DEX_ROUTES = [
  ['base-aerodrome-slipstream-weth-usdc-cl100', 'Aerodrome · WETH / USDC', 'base'],
  ['base-aerodrome-slipstream-usdc-usdt-cl1', 'Aerodrome · USDC / USDT', 'base'],
  ['base-weth-usdc', 'Uniswap · WETH / USDC', 'base'],
  ['base-uniswap-v3-weth-usdc-500', 'Uniswap · WETH / USDC · 0.05% pool', 'base'],
  ['base-pancakeswap-v3-usdc-usdt', 'PancakeSwap · USDC / USDT', 'base'],
  ['bnb-pancakeswap-v3-usdt-usdc', 'PancakeSwap · USDT / USDC', 'bnb'],
  ['bnb-pancakeswap-v3-usdt-wbnb', 'PancakeSwap · USDT / WBNB', 'bnb'],
  ['hyperevm-hyperswap-v3-whype-usdc-500', 'HyperSwap · WHYPE / USDC · 0.05%', 'hyperevm'],
  ['solana-jupiter-sol-usdc', 'Jupiter · SOL / USDC', 'solana'],
] as const;
const DEX_NETWORKS = [
  ['base', 'Base'],
  ['bnb', 'BNB Chain'],
  ['hyperevm', 'HyperEVM'],
  ['solana', 'Solana'],
] as const;
type DexNetwork = (typeof DEX_NETWORKS)[number][0];
const PERP_VENUES = [
  {
    id: 'hyperliquid-perps-mainnet',
    label: 'Hyperliquid · Mainnet',
    margin: 'USDC',
    assets: ['BTC', 'ETH'],
  },
  {
    id: 'synthetix-perps-v3-base',
    label: 'Synthetix · Base',
    margin: 'USDC',
    assets: ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'],
  },
  {
    id: 'aster-perps-bnb-mainnet',
    label: 'Aster · BNB Chain',
    margin: 'USDT',
    assets: ['BTC', 'ETH'],
  },
] as const;
const DEX_ASSETS: Record<(typeof DEX_ROUTES)[number][0], [string, string]> = {
  'base-aerodrome-slipstream-weth-usdc-cl100': ['WETH', 'USDC'],
  'base-aerodrome-slipstream-usdc-usdt-cl1': ['USDC', 'USDT'],
  'base-weth-usdc': ['WETH', 'USDC'],
  'base-uniswap-v3-weth-usdc-500': ['WETH', 'USDC'],
  'base-pancakeswap-v3-usdc-usdt': ['USDC', 'USDT'],
  'bnb-pancakeswap-v3-usdt-usdc': ['USDT', 'USDC'],
  'bnb-pancakeswap-v3-usdt-wbnb': ['USDT', 'WBNB'],
  'hyperevm-hyperswap-v3-whype-usdc-500': ['WHYPE', 'USDC'],
  'solana-jupiter-sol-usdc': ['SOL', 'USDC'],
};

const copy = {
  en: {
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
      'The prefilled values are editable examples, not Insight recommendations. These limits belong to you and are checked separately from Insight’s oracle and protocol rules.',
    maxLtv: 'Maximum projected LTV (%)',
    maxLeverage: 'Maximum effective leverage (×)',
    maxNotional: 'Maximum order notional (USD)',
    policyInvalid: 'Enter a valid caller limit within the supported range.',
    size: 'Position notional (USD)',
    margin: 'Margin amount (USD)',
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
    prepare: 'Review in Telegram',
    notInTelegram: 'Open this page from the bot menu in Telegram to send your choices to the bot.',
    sent: 'Sent to Telegram. Review your inputs and credit cost, then confirm to run the assessment.',
    amountHint:
      'Enter an amount greater than zero. USD values are your estimates; no wallet is read.',
    lendHint:
      'Enter the estimated collateral and total debt after the action. The assessment checks current on-chain protocol limits and, where supported, can also read a public position.',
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
    perpHint:
      'Position size and margin are checked against venue rules and oracle data. You may opt in to a public account read for Hyperliquid or Aster; other venues use your estimates. No order is placed.',
    swapHint:
      'The assessment reviews the route, input amount, maximum slippage, and quote expiry. It does not connect to a wallet or create or submit a transaction.',
    solanaQuoteLimit:
      'Jupiter provides a live aggregator quote, not a single-pool simulation. Quote access may be rate-limited.',
    slippage: 'Maximum slippage (bps)',
    disclaimer:
      'Read-only assessment for information only. Not a prediction, financial advice, or approval to trade.',
  },
  zh: {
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
    collateralValue: '操作后的抵押品估值（美元）',
    debtValue: '操作后的债务总额估值（美元）',
    policyHeading: '你的风险上限',
    policyHint:
      '预填值只是可编辑示例，不是 Insight 的建议。这些上限由你设定，并与 Insight 的预言机和协议规则分开检查。',
    maxLtv: '最高预测 LTV（%）',
    maxLeverage: '最高有效杠杆（倍）',
    maxNotional: '单笔最高名义金额（美元）',
    policyInvalid: '请输入支持范围内的有效用户风险上限。',
    size: '仓位名义价值（美元）',
    margin: '保证金（美元）',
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
    prepare: '返回 Telegram 审核',
    notInTelegram: '请从 Telegram Bot 菜单打开此页面，再将选项发送回 Bot。',
    sent: '已发送到 Telegram。请核对参数和积分费用，再确认运行评估。',
    amountHint: '请输入大于 0 的数值。美元估值由你填写；系统不会读取钱包。',
    lendHint:
      '填写操作后的抵押品估值和债务总额。评估会读取当前链上协议风险参数；支持的协议还可读取公开仓位。',
    marketId: '市场 ID（bytes32）',
    marketAddress: '市场或金库地址',
    collateralVaultAddress: '抵押金库地址',
    collateralMarketId: '抵押市场 ID',
    loanMarketId: '借款市场 ID',
    accountNumber: 'Dolomite 账户编号',
    marketRefHint: '该协议要求指定具体市场。请填写市场标识，Bot 会读取当前链上数据进行校验。',
    marketRefRequired: '请先填写该协议要求的市场标识。',
    assetHint: '输入资产代码或选择常见示例。系统会根据所选协议检查该资产是否可用。',
    perpHint:
      '评估会结合平台规则和预言机数据检查仓位与保证金。Hyperliquid 和 Aster 可选读取公开账户；其他平台使用你填写的估值。不会提交订单。',
    swapHint: '评估会检查兑换路线、输入数量、最大滑点和报价有效期；不会连接钱包、生成或提交交易。',
    solanaQuoteLimit:
      '报价由 Jupiter 聚合器提供，不是对单一流动性池的模拟；报价访问可能受到频率限制。',
    slippage: '最大滑点（bps）',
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
  const [collateralValueUsd, setCollateralValueUsd] = useState('5000');
  const [debtValueUsd, setDebtValueUsd] = useState('1200');
  const [maxProjectedLtvPct, setMaxProjectedLtvPct] = useState('70');
  const [includeAccountRead, setIncludeAccountRead] = useState(false);
  const [accountAddress, setAccountAddress] = useState('');
  const [marketId, setMarketId] = useState('');
  const [marketAddress, setMarketAddress] = useState('');
  const [collateralVaultAddress, setCollateralVaultAddress] = useState('');
  const [collateralMarketId, setCollateralMarketId] = useState('');
  const [loanMarketId, setLoanMarketId] = useState('');
  const [accountNumber, setAccountNumber] = useState('0');
  const [assetSymbol, setAssetSymbol] = useState<string>('BTC');
  const [perpVenueId, setPerpVenueId] = useState<(typeof PERP_VENUES)[number]['id']>(
    PERP_VENUES[0].id
  );
  const [perpAction, setPerpAction] = useState<'open_long' | 'open_short'>('open_long');
  const [sizeUsd, setSizeUsd] = useState('600');
  const [marginValueUsd, setMarginValueUsd] = useState('300');
  const [maxEffectiveLeverage, setMaxEffectiveLeverage] = useState('5');
  const [maxOrderNotionalUsd, setMaxOrderNotionalUsd] = useState('10000');
  const [dexNetwork, setDexNetwork] = useState<DexNetwork>('base');
  const [profileId, setProfileId] = useState<(typeof DEX_ROUTES)[number][0]>(DEX_ROUTES[0][0]);
  const [direction, setDirection] = useState<'token0-to-token1' | 'token1-to-token0'>(
    'token0-to-token1'
  );
  const [amountIn, setAmountIn] = useState('0.01');
  const [maxSlippageBps, setMaxSlippageBps] = useState('50');
  const [notice, setNotice] = useState('');
  const t = copy[language];
  const [token0, token1] = DEX_ASSETS[profileId];
  const selectedProtocol =
    LENDING_PROTOCOLS.find((protocol) => protocol.id === protocolId) ?? LENDING_PROTOCOLS[0];
  const selectedPerpVenue = PERP_VENUES.find((venue) => venue.id === perpVenueId) ?? PERP_VENUES[0];
  const canReadLendingAccount = new Set([
    'aave-v3-base',
    'aave-v3-polygon',
    'aave-v3-arbitrum',
    'compound-v3-base',
    'compound-v3-arbitrum',
    'morpho-blue-base',
    'venus-core-bnb',
  ]).has(protocolId);
  const protocolsForChain = LENDING_PROTOCOLS.filter((protocol) => protocol.chainId === chainId);
  const dexRoutesForNetwork = DEX_ROUTES.filter(([, , network]) => network === dexNetwork);
  const miniApp = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get('scenario');
    setScenario(
      requested === 'hyperliquid_perps' || requested === 'dex_swap' ? requested : 'base_lending'
    );
    const accountToken = params.get('accountReadToken');
    setAccountReadToken(accountToken && /^[a-f0-9]{24}$/.test(accountToken) ? accountToken : null);
    const code = window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code ?? navigator.language;
    setLanguage(code.toLowerCase().startsWith('zh') ? 'zh' : 'en');
    window.Telegram?.WebApp?.ready?.();
    window.Telegram?.WebApp?.expand?.();
  }, []);

  function submit() {
    if (!miniApp?.sendData) {
      setNotice(t.notInTelegram);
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
    if (scenario === 'base_lending') {
      const collateral = positive(collateralValueUsd);
      const debt = debtValueUsd === '0' ? 0 : positive(debtValueUsd);
      if (collateral === null || debt === null) {
        setNotice(t.amountHint);
        return;
      }
      const ltvPolicy = boundedNumber(maxProjectedLtvPct, 0, 95);
      if (ltvPolicy === null) {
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
        (protocolId.startsWith('euler-v2-') &&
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
      if (
        selectedProtocol.ref === 'marketAddress' &&
        protocolId.startsWith('euler-v2-') &&
        action === 'borrow'
      )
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
        callerPolicy: {
          scenario: 'base_lending',
          owner: 'user',
          maxProjectedLtvPct: ltvPolicy,
        },
      };
    } else if (scenario === 'hyperliquid_perps') {
      const size = positive(sizeUsd);
      const margin = positive(marginValueUsd);
      if (size === null || margin === null) {
        setNotice(t.amountHint);
        return;
      }
      const leveragePolicy = boundedNumber(maxEffectiveLeverage, 1, 40);
      const notionalPolicy = boundedNumber(maxOrderNotionalUsd, 0.01, 1_000_000_000_000);
      if (leveragePolicy === null || notionalPolicy === null) {
        setNotice(t.policyInvalid);
        return;
      }
      payload = {
        scenario,
        input: {
          protocolId: perpVenueId,
          action: perpAction,
          assetSymbol,
          marginAssetSymbol: selectedPerpVenue.margin,
          sizeUsd: size,
          marginValueUsd: margin,
        },
        callerPolicy: {
          scenario: 'hyperliquid_perps',
          owner: 'user',
          maxEffectiveLeverage: leveragePolicy,
          maxOrderNotionalUsd: notionalPolicy,
        },
      };
    } else {
      const slippage = Number(maxSlippageBps);
      if (
        positive(amountIn) === null ||
        !Number.isInteger(slippage) ||
        slippage < (profileId === 'solana-jupiter-sol-usdc' ? 1 : 0) ||
        slippage > 1000
      ) {
        setNotice(t.amountHint);
        return;
      }
      payload = {
        scenario,
        input: {
          profileId,
          direction,
          amountIn,
          maxSlippageBps: slippage,
          deadlineUnixSeconds: Math.floor(Date.now() / 1000) + 10 * 60,
        },
      };
    }
    const accountReadRequested =
      scenario === 'base_lending'
        ? includeAccountRead && canReadLendingAccount
        : scenario === 'hyperliquid_perps' &&
          includeAccountRead &&
          ['hyperliquid-perps-mainnet', 'aster-perps-bnb-mainnet'].includes(perpVenueId);
    if (accountReadRequested) payload.accountReadRequested = true;
    miniApp.sendData(JSON.stringify({ type: 'insight_telegram_scenario_v1', ...payload }));
    setNotice(t.sent);
  }

  return (
    <main id="main-content" className="telegram-scenario-standalone">
      <div className="lending-mini-app telegram-defi-mini-app" data-telegram-mini-app="true">
        <header className="telegram-scenario-page-header">
          <p className="telegram-scenario-eyebrow">{t.eyebrow}</p>
          <h1>{t.title}</h1>
          <p>{t.intro}</p>
        </header>
        <div className="telegram-scenario-notices">
          <section className="telegram-scenario-info" role="status">
            <strong>{t.mode}</strong>
            <p>{t.noWallet}</p>
          </section>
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
            <button type="button" className="telegram-scenario-submit" onClick={submit}>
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
                            nextChain === 999 ? 'WHYPE' : nextChain === 56 ? 'BNB' : 'WETH'
                          );
                          setLoanSymbol('USDC');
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
                            next.chainId === 999 ? 'WHYPE' : next.chainId === 56 ? 'BNB' : 'WETH'
                          );
                          setLoanSymbol('USDC');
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
                      />
                    </label>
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
                          setAssetSymbol(venue.assets[0]);
                        }}
                      >
                        {PERP_VENUES.map((venue) => (
                          <option value={venue.id} key={venue.id}>
                            {venue.label} · {venue.margin}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.market}
                      <select
                        value={assetSymbol}
                        onChange={(event) => setAssetSymbol(event.target.value)}
                      >
                        {selectedPerpVenue.assets.map((asset) => (
                          <option value={asset} key={asset}>
                            {asset}-PERP
                          </option>
                        ))}
                      </select>
                    </label>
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
                      {t.margin} ({selectedPerpVenue.margin})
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
                    {['hyperliquid-perps-mainnet', 'aster-perps-bnb-mainnet'].includes(
                      perpVenueId
                    ) && (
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
                          setMaxSlippageBps('50');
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
                          setProfileId(event.target.value as (typeof DEX_ROUTES)[number][0]);
                          setDirection('token0-to-token1');
                          setAmountIn('');
                          setMaxSlippageBps('50');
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
                  </div>
                </>
              )}
              <button type="button" className="telegram-scenario-submit" onClick={submit}>
                {t.prepare}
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
