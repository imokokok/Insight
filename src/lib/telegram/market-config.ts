import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';

import { reviewedAerodromeSlipstreamProfile } from '../dex/aerodromeSlipstream';

export const MARKET_CONFIG_SCHEMA = 'insight.telegram-market-config.v1';
export const MARKET_CONFIG_VERSION = '2026-12-29.1';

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
    assetRelations: [],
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
  },
];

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
    const evidence = args.assessment?.evidenceContract;
    if (isRecord(evidence) && Array.isArray(evidence.observations)) {
      for (const row of evidence.observations) {
        if (!isRecord(row) || row.kind !== 'protocol_parameters') continue;
        const source = isRecord(row.source) ? row.source : null;
        const address =
          source && typeof source.contractAddress === 'string'
            ? source.contractAddress.toLowerCase()
            : null;
        if (address === AAVE_ETHEREUM_POOL) {
          return {
            ok: false,
            reasonCode: 'WRONG_CHAIN_PARAMETERS',
            reason:
              'A protocol parameter observation points at the Ethereum Aave Pool instead of the Base Aave Pool.',
          };
        }
      }
    }
  }
  return { ok: true, config };
}
