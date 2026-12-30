import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';

import { reviewedAerodromeSlipstreamProfile } from '../dex/aerodromeSlipstream';
import {
  aaveV3EvmMarket,
  aaveV3EvmUnderlyingForSymbol,
  type AaveV3EvmProtocolId,
} from '../lending/multichainEvmLendingProtocols.ts';

export const MARKET_CONFIG_SCHEMA = 'insight.telegram-market-config.v1';
export const MARKET_CONFIG_VERSION = '2026-12-30.1';

export type MarketScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
export type ProductScope = 'guarded_assessment' | 'quote_only';

export type AssetRelation = {
  symbol: string;
  assetId: string | null;
  contractAddress: string | null;
  decimals: number | null;
  /** native | wrapped | redeemable | unknown: identical ticker text is not proof of equivalence. */
  relation: 'native' | 'wrapped' | 'redeemable' | 'unknown';
};

/**
 * The five data roles the plan asks to reconcile one by one for a market:
 * the protocol parameters, the price the protocol itself uses, the
 * independent reference price, the asset relationship, and the value the
 * caller declared.
 */
export type RequirementCategory =
  | 'protocol_parameters'
  | 'protocol_used_price'
  | 'reference_price'
  | 'asset_relationship'
  | 'user_declared_value';

export type RequirementLeg = 'collateral' | 'loan' | 'market';

export type ObservationKind =
  | 'protocol_parameters'
  | 'oracle_assessment'
  | 'venue_market'
  | 'onchain_quote'
  | 'account_state';

/**
 * One declared data requirement of a versioned market configuration.
 *
 * A requirement names the evidence it may be satisfied by. The checker then
 * reconciles that declaration against what the signed evidence contract
 * actually carries, so the outcome follows the real data instead of a fixed
 * expectation.
 */
export type MarketDataRequirementSpec = {
  requirementId: string;
  category: RequirementCategory;
  label: string;
  leg: RequirementLeg;
  /** Symbol of the reviewed asset; null means the leg symbol is taken from the request. */
  assetSymbol: string | null;
  required: boolean;
  /** Required asset relationship for asset_relationship requirements. */
  expectedRelation: AssetRelation['relation'] | null;
  /** Observation kinds that may carry this requirement. Empty means no contract row can. */
  carrierKinds: ObservationKind[];
  /** Provider prefixes or exact names that may carry this requirement. Empty means any. */
  carrierProviders: string[];
  /** Caller-declared input path for user_declared_value requirements. */
  inputPath: string | null;
  /** Freshness window; null falls back to the market configuration freshness rule. */
  maxAgeSeconds: number | null;
};

export type MarketConfig = {
  configId: string;
  version: string;
  applicability: string;
  scenario: MarketScenario;
  protocol: string;
  network: string;
  chainId: number | null;
  poolOrReserveIdentity: {
    kind: 'pool' | 'reserve' | 'perp_market' | 'dex_pool';
    id: string | null;
    source: string;
  };
  assetRelations: AssetRelation[];
  requiredProtocolData: string[];
  referencePriceCategories: string[];
  freshnessRules: {
    maxAgeSeconds: number | null;
    scope: string;
  };
  deviationRules: {
    defaultMaxDeviationPct: number | null;
    perAssetMaxDeviationPct: Record<string, number>;
    scope: string;
  };
  productScope: ProductScope;
  scopeLimitations: string[];
  /** The data this market needs, declared item by item and reconciled by the checker. */
  dataRequirements: MarketDataRequirementSpec[];
};

const BASE_CHAIN_ID = 8453;
const ETHEREUM_CHAIN_ID = 1;
const AAVE_BASE_POOL = AaveV3Base.POOL.toLowerCase();
const AAVE_ETHEREUM_POOL = AaveV3Ethereum.POOL.toLowerCase();

function baseAaveAsset(symbol: 'WETH' | 'USDC'): AssetRelation {
  const asset = AaveV3Base.ASSETS[symbol];
  return {
    symbol,
    assetId: `eip155:${BASE_CHAIN_ID}/erc20:${asset.UNDERLYING.toLowerCase()}`,
    contractAddress: asset.UNDERLYING.toLowerCase(),
    decimals: symbol === 'WETH' ? 18 : 6,
    // Base WETH is the canonical wrapped native ETH (ERC-20), not native ETH;
    // USDC is the chain's native dollar token. Identical ticker text across
    // chains is never treated as equivalence.
    relation: symbol === 'WETH' ? 'wrapped' : 'native',
  };
}

function ethereumAaveAsset(symbol: 'WETH' | 'USDC'): AssetRelation {
  const asset = AaveV3Ethereum.ASSETS[symbol];
  return {
    symbol,
    assetId: `eip155:${ETHEREUM_CHAIN_ID}/erc20:${asset.UNDERLYING.toLowerCase()}`,
    contractAddress: asset.UNDERLYING.toLowerCase(),
    decimals: symbol === 'WETH' ? 18 : 6,
    // The same ticker on Ethereum is a different contract with a different
    // upstream; the relation is declared per chain, never inherited.
    relation: symbol === 'WETH' ? 'wrapped' : 'native',
  };
}

/**
 * Asset relations of one Aave V3 EVM deployment.
 *
 * The relation is derived from the reviewed deployment entry, never from the
 * ticker text: a bridged dollar token is redeemable, a chain-native dollar
 * token is native, and the wrapped native token is wrapped.
 */
function aaveEvmAssetRelations(
  protocolId: AaveV3EvmProtocolId,
  symbols: readonly string[]
): AssetRelation[] {
  const market = aaveV3EvmMarket(protocolId);
  const canonicalKey = (symbol: string): string | null => {
    const underlying = aaveV3EvmUnderlyingForSymbol(protocolId, symbol);
    if (!underlying) return null;
    for (const [key, asset] of Object.entries(market.assets)) {
      if (asset.UNDERLYING.toLowerCase() === underlying) return key;
    }
    return null;
  };
  const relationOf = (canonical: string): AssetRelation['relation'] => {
    if (canonical === 'WETH' || canonical === 'WBNB') return 'wrapped';
    if (canonical === 'USDC' || canonical === 'USDCn') return 'native';
    if (canonical === 'USDCe') return 'redeemable';
    return 'unknown';
  };
  const relations: AssetRelation[] = [];
  for (const symbol of symbols) {
    const underlying = aaveV3EvmUnderlyingForSymbol(protocolId, symbol);
    const canonical = canonicalKey(symbol);
    if (!underlying || !canonical) continue;
    relations.push({
      symbol,
      assetId: `eip155:${market.chainId}/erc20:${underlying}`,
      contractAddress: underlying,
      decimals: market.assets[canonical]?.decimals ?? null,
      relation: relationOf(canonical),
    });
  }
  return relations;
}

/**
 * The requirement set of an Aave V3 lending market.
 *
 * Every Aave deployment reconciles the same five data roles, so the declared
 * items are identical apart from the parameter provider and the labels. The
 * chain identity still differs per configuration, which is what keeps the
 * parameters of one chain from standing in for another.
 */
function aaveLendingRequirements(args: {
  prefix: string;
  marketLabel: string;
  parameterProvider: string | string[];
  maxAgeSeconds: number;
  referenceProvider: string | string[];
  referenceLabel: string;
}): MarketDataRequirementSpec[] {
  const { prefix, marketLabel } = args;
  const parameterProviders = Array.isArray(args.parameterProvider)
    ? args.parameterProvider
    : [args.parameterProvider];
  const referenceProviders = Array.isArray(args.referenceProvider)
    ? args.referenceProvider
    : [args.referenceProvider];
  const priceLeg = (leg: 'collateral' | 'loan', label: string, role: string) =>
    ({
      requirementId: `${prefix}.${role}.${leg}`,
      category: role === 'protocol_price' ? 'protocol_used_price' : 'reference_price',
      label: `${marketLabel} ${label}`,
      leg,
      assetSymbol: null,
      required: true,
      expectedRelation: null,
      carrierKinds: role === 'protocol_price' ? [] : ['oracle_assessment'],
      carrierProviders: role === 'protocol_price' ? [] : referenceProviders,
      inputPath: null,
      maxAgeSeconds: args.maxAgeSeconds,
    }) satisfies MarketDataRequirementSpec;
  return [
    {
      requirementId: `${prefix}.reserve_parameters`,
      category: 'protocol_parameters',
      label: `${marketLabel} 目标储备参数（LTV、清算阈值）与链上参数来源`,
      leg: 'market',
      assetSymbol: null,
      required: true,
      expectedRelation: null,
      carrierKinds: ['protocol_parameters'],
      carrierProviders: parameterProviders,
      inputPath: null,
      maxAgeSeconds: args.maxAgeSeconds,
    },
    priceLeg('collateral', '协议在目标区块使用的抵押品价格', 'protocol_price'),
    priceLeg('loan', '协议在目标区块使用的借入资产价格', 'protocol_price'),
    priceLeg('collateral', args.referenceLabel, 'reference_price'),
    priceLeg('loan', args.referenceLabel, 'reference_price'),
    {
      requirementId: `${prefix}.asset_relation.collateral`,
      category: 'asset_relationship',
      label: `${marketLabel} 抵押品资产关系`,
      leg: 'collateral',
      assetSymbol: null,
      required: true,
      expectedRelation: 'wrapped',
      carrierKinds: ['protocol_parameters'],
      carrierProviders: parameterProviders,
      inputPath: null,
      maxAgeSeconds: null,
    },
    {
      requirementId: `${prefix}.asset_relation.loan`,
      category: 'asset_relationship',
      label: `${marketLabel} 借入资产资产关系`,
      leg: 'loan',
      assetSymbol: null,
      required: true,
      expectedRelation: null,
      carrierKinds: ['protocol_parameters'],
      carrierProviders: parameterProviders,
      inputPath: null,
      maxAgeSeconds: null,
    },
    {
      requirementId: `${prefix}.user_declared.collateral`,
      category: 'user_declared_value',
      label: '调用方申报的抵押品后置 USD 估值',
      leg: 'collateral',
      assetSymbol: null,
      required: true,
      expectedRelation: null,
      carrierKinds: [],
      carrierProviders: [],
      inputPath: '/input/collateralValueUsd',
      maxAgeSeconds: null,
    },
    {
      requirementId: `${prefix}.user_declared.debt`,
      category: 'user_declared_value',
      label: '调用方申报的负债后置 USD 估值',
      leg: 'loan',
      assetSymbol: null,
      required: true,
      expectedRelation: null,
      carrierKinds: [],
      carrierProviders: [],
      inputPath: '/input/debtValueUsd',
      maxAgeSeconds: null,
    },
  ];
}

/**
 * Versioned market configuration. Base Aave LTV and liquidation parameters are
 * bound to the Base deployment; Ethereum Aave parameters are a separate config
 * and can never substitute for Base parameters.
 */
export const MARKET_CONFIGS: readonly MarketConfig[] = [
  {
    configId: 'aave-v3-base-weth-usdc',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Base Aave V3 WETH collateral / USDC debt lending scenario',
    scenario: 'base_lending',
    protocol: 'aave-v3-base',
    network: 'Base',
    chainId: BASE_CHAIN_ID,
    poolOrReserveIdentity: {
      kind: 'pool',
      id: AAVE_BASE_POOL,
      source: '@aave-dao/aave-address-book AaveV3Base.POOL',
    },
    assetRelations: [baseAaveAsset('WETH'), baseAaveAsset('USDC')],
    requiredProtocolData: [
      'Base Aave V3 Pool.getConfiguration(WETH) and getConfiguration(USDC)',
      'Base Aave V3 LTV and liquidationThreshold for the exact reserve',
      'Base Aave V3 oracle price actually used by the protocol',
      'User-declared post-action collateral and debt USD values',
    ],
    referencePriceCategories: [
      'ETH/USD market reference price (reviewed registered feed)',
      'USDC/USD market reference price (reviewed registered feed)',
    ],
    freshnessRules: {
      maxAgeSeconds: 900,
      scope: 'Protocol parameter read and reference prices used in the same assessment',
    },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: { WETH: 0.5, USDC: 0.25 },
      scope:
        'Aave reserve-overview snapshot dated 2026-12-18; protocol-used price vs independent reference price',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: [
      'Signature, replay and execution authorization are unchanged by this configuration.',
      'Ethereum Aave V3 parameters do not apply to this Base market.',
    ],
    dataRequirements: aaveLendingRequirements({
      prefix: 'base_aave_v3',
      marketLabel: 'Base Aave V3',
      parameterProvider: ['aave-v3-base-pool', 'on-chain'],
      maxAgeSeconds: 900,
      referenceProvider: ['redstone-primary-prod:', 'insight-oracle:'],
      referenceLabel: '参考价格（跨链已登记 feed / RedStone 共识层）',
    }),
  },
  {
    configId: 'aave-v3-ethereum-weth-usdc',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Ethereum Aave V3 WETH collateral / USDC debt lending scenario',
    scenario: 'base_lending',
    protocol: 'aave-v3-ethereum',
    network: 'Ethereum',
    chainId: ETHEREUM_CHAIN_ID,
    poolOrReserveIdentity: {
      kind: 'pool',
      id: AAVE_ETHEREUM_POOL,
      source: '@aave-dao/aave-address-book AaveV3Ethereum.POOL',
    },
    assetRelations: [ethereumAaveAsset('WETH'), ethereumAaveAsset('USDC')],
    requiredProtocolData: [
      'Ethereum Aave V3 Pool reserve configuration at the pinned block',
      'Ethereum Aave V3 oracle source identities and protocol-used USD prices',
      'User-declared post-action collateral and debt USD values',
    ],
    referencePriceCategories: ['ETH/USD and USDC/USD independent benchmark prices'],
    freshnessRules: { maxAgeSeconds: 900, scope: 'Pinned block replay and benchmark reads' },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope: 'Reported by the Ethereum Aave pilot replay; not inherited by Base',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: ['This config is Ethereum-only and must not be used for Base markets.'],
    dataRequirements: aaveLendingRequirements({
      prefix: 'ethereum_aave_v3',
      marketLabel: 'Ethereum Aave V3',
      parameterProvider: 'aave-v3-ethereum-pool',
      maxAgeSeconds: 900,
      referenceProvider: 'redstone-primary-prod:',
      referenceLabel: '独立参考价格（RedStone 基准）',
    }),
  },
  {
    configId: 'aave-v3-polygon-weth-usdc',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Polygon Aave V3 WETH collateral / USDC debt lending scenario',
    scenario: 'base_lending',
    protocol: 'aave-v3-polygon',
    network: 'Polygon',
    chainId: 137,
    poolOrReserveIdentity: {
      kind: 'pool',
      id: aaveV3EvmMarket('aave-v3-polygon').pool.toLowerCase(),
      source: '@aave-dao/aave-address-book AaveV3Polygon.POOL',
    },
    assetRelations: aaveEvmAssetRelations('aave-v3-polygon', ['WETH', 'ETH', 'USDC']),
    requiredProtocolData: [
      'Polygon Aave V3 reserve data read from the UiPoolDataProvider at the pinned block',
      'Polygon Aave V3 oracle address and protocol-used USD prices',
      'User-declared post-action collateral and debt USD values',
    ],
    referencePriceCategories: ['ETH/USD and USDC/USD independent benchmark prices'],
    freshnessRules: {
      maxAgeSeconds: 900,
      scope: 'Pinned block reserve read and benchmark prices',
    },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope:
        'No reviewed per-asset deviation snapshot is registered for this deployment yet; deviations are reported without a limit',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: [
      'Polygon and Arbitrum share the same Aave V3 Pool address; only the chain scope separates them.',
      'Signature, replay and execution authorization are unchanged by this configuration.',
    ],
    dataRequirements: aaveLendingRequirements({
      prefix: 'polygon_aave_v3',
      marketLabel: 'Polygon Aave V3',
      parameterProvider: 'aave-live',
      maxAgeSeconds: 900,
      referenceProvider: 'insight-oracle:',
      referenceLabel: '参考价格（已登记 feed 共识层）',
    }),
  },
  {
    configId: 'aave-v3-arbitrum-weth-usdc',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Arbitrum Aave V3 WETH collateral / USDC debt lending scenario',
    scenario: 'base_lending',
    protocol: 'aave-v3-arbitrum',
    network: 'Arbitrum',
    chainId: 42161,
    poolOrReserveIdentity: {
      kind: 'pool',
      id: aaveV3EvmMarket('aave-v3-arbitrum').pool.toLowerCase(),
      source: '@aave-dao/aave-address-book AaveV3Arbitrum.POOL',
    },
    assetRelations: aaveEvmAssetRelations('aave-v3-arbitrum', ['WETH', 'ETH', 'USDC']),
    requiredProtocolData: [
      'Arbitrum Aave V3 reserve data read from the UiPoolDataProvider at the pinned block',
      'Arbitrum Aave V3 oracle address and protocol-used USD prices',
      'User-declared post-action collateral and debt USD values',
    ],
    referencePriceCategories: ['ETH/USD and USDC/USD independent benchmark prices'],
    freshnessRules: {
      maxAgeSeconds: 900,
      scope: 'Pinned block reserve read and benchmark prices',
    },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope:
        'No reviewed per-asset deviation snapshot is registered for this deployment yet; deviations are reported without a limit',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: [
      'Polygon and Arbitrum share the same Aave V3 Pool address; only the chain scope separates them.',
      'Signature, replay and execution authorization are unchanged by this configuration.',
    ],
    dataRequirements: aaveLendingRequirements({
      prefix: 'arbitrum_aave_v3',
      marketLabel: 'Arbitrum Aave V3',
      parameterProvider: 'aave-live',
      maxAgeSeconds: 900,
      referenceProvider: 'insight-oracle:',
      referenceLabel: '参考价格（已登记 feed 共识层）',
    }),
  },
  {
    configId: 'aave-v3-bnb-wbnb-usdc',
    version: MARKET_CONFIG_VERSION,
    applicability: 'BNB Chain Aave V3 WBNB collateral / USDC debt lending scenario',
    scenario: 'base_lending',
    protocol: 'aave-v3-bnb',
    network: 'BNB Chain',
    chainId: 56,
    poolOrReserveIdentity: {
      kind: 'pool',
      id: aaveV3EvmMarket('aave-v3-bnb').pool.toLowerCase(),
      source: '@aave-dao/aave-address-book AaveV3BNB.POOL',
    },
    assetRelations: aaveEvmAssetRelations('aave-v3-bnb', ['WBNB', 'BNB', 'USDC']),
    requiredProtocolData: [
      'BNB Chain Aave V3 reserve data read from the UiPoolDataProvider at the pinned block',
      'BNB Chain Aave V3 oracle address and protocol-used USD prices',
      'User-declared post-action collateral and debt USD values',
    ],
    referencePriceCategories: ['BNB/USD and USDC/USD independent benchmark prices'],
    freshnessRules: {
      maxAgeSeconds: 900,
      scope: 'Pinned block reserve read and benchmark prices',
    },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope:
        'No reviewed per-asset deviation snapshot is registered for this deployment yet; deviations are reported without a limit',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: [
      'The BNB Chain deployment has its own Pool address and oracle sources.',
      'Signature, replay and execution authorization are unchanged by this configuration.',
    ],
    dataRequirements: aaveLendingRequirements({
      prefix: 'bnb_aave_v3',
      marketLabel: 'BNB Chain Aave V3',
      parameterProvider: 'aave-live',
      maxAgeSeconds: 900,
      referenceProvider: 'insight-oracle:',
      referenceLabel: '参考价格（已登记 feed 共识层）',
    }),
  },
  {
    configId: 'hyperliquid-perps-mainnet',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Hyperliquid mainnet perpetual market assessment',
    scenario: 'hyperliquid_perps',
    protocol: 'hyperliquid-perps-mainnet',
    network: 'Hyperliquid L1',
    chainId: null,
    poolOrReserveIdentity: {
      kind: 'perp_market',
      id: null,
      source: 'Hyperliquid Info metaAndAssetCtxs (exact market ID)',
    },
    assetRelations: [],
    requiredProtocolData: [
      'Venue market parameters (market ID, margin mode, max leverage, status)',
      'Venue platform price (mark / oracle)',
      'User-declared position size and margin',
    ],
    referencePriceCategories: ['Independent exchange reference price selected by reviewed market'],
    freshnessRules: { maxAgeSeconds: 120, scope: 'Venue data and independent reference price' },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope:
        'Reported by the active perp guard (maxDeviationPct); deviation is reported separately',
    },
    productScope: 'guarded_assessment',
    scopeLimitations: [
      'Price deviation is reported independently of evidence coverage.',
      'This report does not construct, authorize, or submit an order.',
    ],
    dataRequirements: [
      {
        requirementId: 'hyperliquid.venue_parameters',
        category: 'protocol_parameters',
        label: '场所市场参数（market ID、保证金模式、最大杠杆、状态）',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: ['venue_market'],
        carrierProviders: ['hyperliquid-perps-mainnet'],
        inputPath: null,
        maxAgeSeconds: 120,
      },
      {
        requirementId: 'hyperliquid.venue_price',
        category: 'protocol_used_price',
        label: '场所平台价格（mark / index）',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: ['venue_market'],
        carrierProviders: ['hyperliquid-perps-mainnet'],
        inputPath: null,
        maxAgeSeconds: 120,
      },
      {
        requirementId: 'hyperliquid.reference_price',
        category: 'reference_price',
        label: '独立交易所参考价格（共识层）',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: ['oracle_assessment'],
        carrierProviders: ['insight-oracle:'],
        inputPath: null,
        maxAgeSeconds: 120,
      },
      {
        requirementId: 'hyperliquid.user_declared.size',
        category: 'user_declared_value',
        label: '调用方申报的头寸规模 USD',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: [],
        carrierProviders: [],
        inputPath: '/input/sizeUsd',
        maxAgeSeconds: null,
      },
      {
        requirementId: 'hyperliquid.user_declared.margin',
        category: 'user_declared_value',
        label: '调用方申报的保证金 USD',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: [],
        carrierProviders: [],
        inputPath: '/input/marginValueUsd',
        maxAgeSeconds: null,
      },
    ],
  },
  {
    configId: 'base-aerodrome-slipstream-quote-only',
    version: MARKET_CONFIG_VERSION,
    applicability: 'Base Aerodrome Slipstream reviewed pools (WETH/USDC CL100, USDC/USDT CL1)',
    scenario: 'dex_swap',
    protocol: 'aerodrome-slipstream',
    network: 'Base',
    chainId: BASE_CHAIN_ID,
    poolOrReserveIdentity: {
      kind: 'dex_pool',
      id: reviewedAerodromeSlipstreamProfile('base-aerodrome-slipstream-weth-usdc-cl100').pool,
      source: 'src/lib/dex/aerodromeSlipstream.ts reviewed profile',
    },
    assetRelations: [],
    requiredProtocolData: [
      'Exact reviewed pool address and tick spacing',
      'Exact-input pool quote and route price impact',
    ],
    referencePriceCategories: ['Applicable USD reference price for the pool legs'],
    freshnessRules: { maxAgeSeconds: 120, scope: 'Reviewed pool quote and reference price' },
    deviationRules: {
      defaultMaxDeviationPct: null,
      perAssetMaxDeviationPct: {},
      scope: 'Reported by the reviewed DEX guard',
    },
    productScope: 'quote_only',
    scopeLimitations: [
      'Quote-only mode: a passing reference-price comparison does not authorize or guarantee a trade.',
      'Only reviewed pool profiles are in scope; arbitrary pool addresses are rejected.',
    ],
    dataRequirements: [
      {
        requirementId: 'aerodrome.pool_quote',
        category: 'protocol_used_price',
        label: '已审池的精确输入报价与价格影响',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: ['onchain_quote'],
        carrierProviders: [],
        inputPath: null,
        maxAgeSeconds: 120,
      },
      {
        requirementId: 'aerodrome.reference_price',
        category: 'reference_price',
        label: '池两腿的适用 USD 参考价格（仅报价范围内参考）',
        leg: 'market',
        assetSymbol: null,
        required: false,
        expectedRelation: null,
        carrierKinds: ['oracle_assessment'],
        carrierProviders: ['insight-oracle:'],
        inputPath: null,
        maxAgeSeconds: 120,
      },
      {
        requirementId: 'aerodrome.asset_relation',
        category: 'asset_relationship',
        label: '已审池的两腿资产身份（token0 / token1）',
        leg: 'market',
        assetSymbol: null,
        required: false,
        expectedRelation: null,
        carrierKinds: ['onchain_quote'],
        carrierProviders: [],
        inputPath: null,
        maxAgeSeconds: null,
      },
      {
        requirementId: 'aerodrome.user_declared.amount',
        category: 'user_declared_value',
        label: '调用方申报的输入金额',
        leg: 'market',
        assetSymbol: null,
        required: true,
        expectedRelation: null,
        carrierKinds: [],
        carrierProviders: [],
        inputPath: '/input/amountIn',
        maxAgeSeconds: null,
      },
    ],
  },
];

/**
 * Reviewed Aave contracts per chain. Two chains can share a deployment
 * address, so the address alone never identifies the upstream: only the chain
 * scope does.
 */
const AAVE_CHAIN_CONTRACTS: ReadonlyArray<{ chainId: number; contract: string; label: string }> = [
  { chainId: BASE_CHAIN_ID, contract: AAVE_BASE_POOL, label: 'Base Aave V3 Pool' },
  { chainId: ETHEREUM_CHAIN_ID, contract: AAVE_ETHEREUM_POOL, label: 'Ethereum Aave V3 Pool' },
  {
    chainId: 137,
    contract: aaveV3EvmMarket('aave-v3-polygon').uiPoolDataProvider.toLowerCase(),
    label: 'Polygon Aave V3 reserve data provider',
  },
  {
    chainId: 42161,
    contract: aaveV3EvmMarket('aave-v3-arbitrum').uiPoolDataProvider.toLowerCase(),
    label: 'Arbitrum Aave V3 reserve data provider',
  },
  {
    chainId: 56,
    contract: aaveV3EvmMarket('aave-v3-bnb').uiPoolDataProvider.toLowerCase(),
    label: 'BNB Chain Aave V3 reserve data provider',
  },
];

/** Label of a reviewed Aave contract that belongs to another chain, if any. */
function foreignAaveContractLabel(chainId: number | null, contract: string): string | null {
  const match = AAVE_CHAIN_CONTRACTS.find((row) => row.contract.toLowerCase() === contract);
  if (!match) return null;
  if (match.chainId === chainId) return null;
  return match.label;
}

export type MarketIdentityCheck =
  | { ok: true; config: MarketConfig }
  | { ok: false; reasonCode: string; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve the versioned market config for an assessment input, or fail closed. */
export function resolveMarketConfig(
  scenario: MarketScenario,
  input: Record<string, unknown>
): MarketConfig | null {
  const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
  const profileId = typeof input.profileId === 'string' ? input.profileId : null;
  if (scenario === 'dex_swap') {
    return profileId && profileId.startsWith('base-aerodrome-slipstream-')
      ? (MARKET_CONFIGS.find((c) => c.configId === 'base-aerodrome-slipstream-quote-only') ?? null)
      : null;
  }
  if (!protocolId) return null;
  if (scenario === 'hyperliquid_perps')
    return protocolId === 'hyperliquid-perps-mainnet'
      ? (MARKET_CONFIGS.find((c) => c.configId === 'hyperliquid-perps-mainnet') ?? null)
      : null;
  return MARKET_CONFIGS.find((c) => c.protocol === protocolId) ?? null;
}

/**
 * Enforce chain-scoped parameter identity. Ethereum Aave parameters are
 * explicitly rejected for Base Aave, and Base Aave assets outside the reviewed
 * Base deployment are rejected rather than silently mapped by ticker text.
 */
export function assertMarketConfigIdentity(args: {
  scenario: MarketScenario;
  input: Record<string, unknown>;
  assessment?: Record<string, unknown>;
}): MarketIdentityCheck {
  const config = resolveMarketConfig(args.scenario, args.input);
  if (!config) {
    return {
      ok: false,
      reasonCode: 'ASSET_OR_MARKET_UNMAPPED',
      reason: 'No versioned market configuration is registered for this exact market identity.',
    };
  }
  // Chain-scoped identity: a market configuration never applies to another
  // chain, so Ethereum parameters can never stand in for Base parameters.
  if (
    config.chainId !== null &&
    args.input.chainId !== undefined &&
    args.input.chainId !== config.chainId
  ) {
    return {
      ok: false,
      reasonCode: 'WRONG_CHAIN_PARAMETERS',
      reason: `${config.configId} applies to chainId ${config.chainId}; another chain was declared.`,
    };
  }
  if (config.configId === 'aave-v3-base-weth-usdc') {
    const symbols = ['collateralSymbol', 'loanSymbol'].map((key) =>
      typeof args.input[key] === 'string' ? (args.input[key] as string).toUpperCase() : null
    );
    for (const symbol of symbols) {
      if (symbol !== null && !AaveV3Base.ASSETS[symbol as keyof typeof AaveV3Base.ASSETS]) {
        return {
          ok: false,
          reasonCode: 'ASSET_OR_MARKET_UNMAPPED',
          reason: `${symbol} is not a reviewed asset in the Base Aave V3 deployment identity.`,
        };
      }
    }
    const market = isRecord(args.assessment?.market) ? args.assessment.market : null;
    const scope = isRecord(args.assessment?.scope) ? args.assessment.scope : null;
    const parameterSource =
      market && typeof market.parameterSource === 'string'
        ? market.parameterSource.toLowerCase()
        : '';
    if (
      parameterSource.includes('ethereum') ||
      parameterSource.includes('aavev3ethereum') ||
      (scope && scope.chainId !== undefined && scope.chainId !== BASE_CHAIN_ID)
    ) {
      return {
        ok: false,
        reasonCode: 'WRONG_CHAIN_PARAMETERS',
        reason: 'Ethereum Aave parameters cannot substitute for Base Aave V3 parameters.',
      };
    }
  }
  // A protocol parameter observation that points at another chain's reviewed
  // Aave contract can never satisfy this market, not even when two chains
  // share the same deployment address.
  const evidence = args.assessment?.evidenceContract;
  if (isRecord(evidence) && Array.isArray(evidence.observations)) {
    for (const row of evidence.observations) {
      if (!isRecord(row) || row.kind !== 'protocol_parameters') continue;
      const source = isRecord(row.source) ? row.source : null;
      const address =
        source && typeof source.contractAddress === 'string'
          ? source.contractAddress.toLowerCase()
          : null;
      if (!address) continue;
      const foreign = foreignAaveContractLabel(config.chainId, address);
      if (foreign) {
        return {
          ok: false,
          reasonCode: 'WRONG_CHAIN_PARAMETERS',
          reason: `A protocol parameter observation points at the ${foreign}; it cannot satisfy ${config.configId}.`,
        };
      }
    }
  }
  return { ok: true, config };
}
