import {
  AaveV3Arbitrum,
  AaveV3Base,
  AaveV3Ethereum,
  AaveV3Polygon,
} from '@aave-dao/aave-address-book';
import { IUiPoolDataProvider_ABI } from '@aave-dao/aave-address-book/abis';
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, getEventSelector } from 'viem';

import type { RpcBlockTag } from '@/lib/oracles/utils/rpcClientWithFallback';
import { getChainId } from '@/lib/protocols/importer/chainId';
import { getLogs, readContract } from '@/lib/protocols/importer/rpcClient';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger } from '@/lib/utils/logger';

import { PROTOCOL_REGISTRY, type ProtocolConfig } from '../protocolRegistry';
import { getProtocolRiskD1BaseAsset, type CompoundRiskBaseIdentity } from '../protocolRiskScope';

const logger = createLogger('protocol-risk-params-service');

// Aave reserves use WETH/WPOL/etc. but the registry uses ETH/MATIC/etc.
const SYMBOL_NORMALIZATION: Record<string, string> = {
  WETH: 'ETH',
  WPOL: 'MATIC',
  USDCn: 'USDC',
  USDT0: 'USDT',
  USDbC: 'USDC',
  WBTC: 'WBTC',
  cbETH: 'cbETH',
  wstETH: 'wstETH',
  DAI: 'DAI',
  USDT: 'USDT',
  USDC: 'USDC',
  LINK: 'LINK',
  ARB: 'ARB',
  // Compound V2 style market (Venus)
  vBTC: 'BTCB',
  vETH: 'ETH',
  vBNB: 'BNB',
  vUSDC: 'USDC',
  vUSDT: 'USDT',
  vDAI: 'DAI',
  vLINK: 'LINK',
};

function normalizeSymbol(rawSymbol: string): string {
  return SYMBOL_NORMALIZATION[rawSymbol] ?? rawSymbol;
}

export interface AssetRiskParam {
  symbol: string;
  liquidationThreshold: number;
  maxLtv: number;
  collateralFactor: number;
  // cToken/aToken to underlying exchange rate. 1 for standard tokens;
  // fetched on-chain for the configured Compound V2 style market (Venus).
  exchangeRate: number;
}

/** Immutable Morpho market parameters from the corresponding CreateMarket event. */
export interface MorphoMarketRiskIdentity {
  chainId: number;
  morpho: string;
  marketId: `0x${string}`;
  collateralToken: `0x${string}`;
  loanToken: `0x${string}`;
  oracle: `0x${string}`;
  irm: `0x${string}`;
  /** Decimal representation of the original 18-decimal LLTV mantissa. */
  lltvWad: string;
  collateralSymbol: string;
}

export interface ProtocolRiskParamsResult {
  protocolId: string;
  params: AssetRiskParam[];
  source: 'on-chain' | 'fallback' | 'unsupported';
  error?: string;
  /** Available for supported Morpho markets read from creation events. */
  morphoMarkets?: MorphoMarketRiskIdentity[];
  /** Verified Comet base identity; base risk factors are not collateral factors. */
  compoundBaseIdentity?: CompoundRiskBaseIdentity;
}

interface AaveReserveConfig {
  symbol: string;
  baseLTVasCollateral: bigint;
  reserveLiquidationThreshold: bigint;
}

const AAVE_V3_RESERVE_CONFIGURATION_ABI = [
  {
    type: 'function',
    name: 'getConfiguration',
    stateMutability: 'view',
    inputs: [{ name: 'asset', type: 'address' }],
    outputs: [
      {
        name: 'configuration',
        type: 'tuple',
        components: [{ name: 'data', type: 'uint256' }],
      },
    ],
  },
] as const;

const AAVE_V3_RESERVES_LIST_ABI = [
  {
    type: 'function',
    name: 'getReservesList',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address[]' }],
  },
] as const;

const AAVE_POOL_ASSETS: Readonly<
  Record<string, Readonly<Record<string, { UNDERLYING: string }>> | undefined>
> = {
  'aave-v3-ethereum': AaveV3Ethereum.ASSETS,
  'aave-v3-arbitrum': {
    ...AaveV3Arbitrum.ASSETS,
    // Aave ARFC identifies the Arbitrum token; the live Pool list must still
    // confirm it is a reserve before any configuration is accepted.
    // https://governance.aave.com/t/arfc-onboard-cbbtc-to-arbitrum-instance/19938
    cbBTC: { UNDERLYING: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf' },
  },
  'aave-v3-polygon': AaveV3Polygon.ASSETS,
};

/** Read the existing registry's assets from the Pool, checking reserve identity first. */
async function fetchAaveV3PoolRiskParams(
  protocol: ProtocolConfig,
  assets: Readonly<Record<string, { UNDERLYING: string }>>
): Promise<ProtocolRiskParamsResult> {
  const pool = protocol.contracts?.pool;
  if (!pool) return buildFallbackResult(protocol, 'Missing Aave V3 Pool address');
  try {
    const chainId = getChainId(protocol.chain);
    const listCall = encodeFunctionData({
      abi: AAVE_V3_RESERVES_LIST_ABI,
      functionName: 'getReservesList',
    });
    const listResult = await readContract(chainId, pool, listCall);
    const reserves = decodeFunctionResult({
      abi: AAVE_V3_RESERVES_LIST_ABI,
      functionName: 'getReservesList',
      data: listResult as `0x${string}`,
    });
    if (!Array.isArray(reserves) || !reserves.length || reserves.length > 512)
      throw new Error('Invalid Aave V3 reserve list');
    const active = new Set(reserves.map((address) => address.toLowerCase()));
    if (active.size !== reserves.length) throw new Error('Duplicate Aave V3 reserve');

    // Prefer an exact registry symbol when the address book also contains
    // aliases. Multiple non-exact aliases cannot establish a unique identity.
    const entries = Object.entries(assets);
    const seen = new Set<string>();
    const selected = protocol.assets.map(({ symbol }) => {
      const candidates = entries.filter(([raw]) => normalizeSymbol(raw) === symbol);
      const exact = candidates.filter(([raw]) => raw === symbol);
      const matches = exact.length ? exact : candidates;
      if (matches.length !== 1) throw new Error('Missing or ambiguous Aave V3 reserve identity');
      const address = matches[0]![1].UNDERLYING;
      if (
        !/^0x[0-9a-fA-F]{40}$/.test(address) ||
        !active.has(address.toLowerCase()) ||
        seen.has(address.toLowerCase())
      )
        throw new Error('Aave V3 reserve identity is unavailable or duplicated');
      seen.add(address.toLowerCase());
      return { symbol, address: address as `0x${string}` };
    });
    if (!selected.length) throw new Error('No supported Aave V3 reserve identities');

    const params = await mapWithConcurrency(selected, 3, async ({ symbol, address }) => {
      const callData = encodeFunctionData({
        abi: AAVE_V3_RESERVE_CONFIGURATION_ABI,
        functionName: 'getConfiguration',
        args: [address],
      });
      const result = await readContract(chainId, pool, callData);
      const decoded = decodeFunctionResult({
        abi: AAVE_V3_RESERVE_CONFIGURATION_ABI,
        functionName: 'getConfiguration',
        data: result as `0x${string}`,
      });
      const packed = decoded.data;
      const maxLtvBps = Number(packed & 0xffffn);
      const liquidationThresholdBps = Number((packed >> 16n) & 0xffffn);
      if ((packed & (1n << 56n)) === 0n || maxLtvBps > 10_000 || liquidationThresholdBps > 10_000)
        throw new Error('Invalid or inactive Aave V3 reserve configuration');
      const maxLtv = maxLtvBps / 10_000;
      const liquidationThresholdRatio = liquidationThresholdBps / 10_000;
      return {
        symbol,
        maxLtv,
        liquidationThreshold: liquidationThresholdRatio > 0 ? 1 / liquidationThresholdRatio : 0,
        collateralFactor: maxLtv,
        exchangeRate: 1,
      };
    });
    return { protocolId: protocol.id, params, source: 'on-chain' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Aave V3 Pool risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

/**
 * Base's current UI pool data provider return layout is not compatible with
 * the bundled Aave V3 UI provider ABI. Read the canonical packed reserve
 * configuration from Pool instead; LTV and liquidation threshold are the
 * first two uint16 fields in Aave's ReserveConfigurationMap.
 */
async function fetchAaveV3BaseRiskParams(
  protocol: ProtocolConfig,
  requestedSymbols?: readonly string[],
  blockTag?: RpcBlockTag
): Promise<ProtocolRiskParamsResult> {
  const pool = protocol.contracts?.pool;
  if (!pool) return buildFallbackResult(protocol, 'Missing Aave V3 Pool address');

  try {
    const assetsBySymbol = new Map<
      string,
      (typeof AaveV3Base.ASSETS)[keyof typeof AaveV3Base.ASSETS]
    >();
    for (const [rawSymbol, asset] of Object.entries(AaveV3Base.ASSETS)) {
      const symbol = normalizeSymbol(rawSymbol);
      const current = assetsBySymbol.get(symbol);
      // Prefer the exact canonical token (USDC over the legacy USDbC alias).
      if (!current || rawSymbol.toUpperCase() === symbol.toUpperCase()) {
        assetsBySymbol.set(symbol, asset);
      }
    }

    const chainId = getChainId(protocol.chain);
    const requested =
      requestedSymbols === undefined
        ? null
        : new Set(requestedSymbols.map((symbol) => normalizeSymbol(symbol)));
    const assetsToRead = protocol.assets.filter(
      ({ symbol }) => requested === null || requested.has(normalizeSymbol(symbol))
    );
    const results = await Promise.allSettled(
      assetsToRead.map(async ({ symbol }) => {
        const asset = assetsBySymbol.get(symbol);
        if (!asset) return null;
        const callData = encodeFunctionData({
          abi: AAVE_V3_RESERVE_CONFIGURATION_ABI,
          functionName: 'getConfiguration',
          args: [asset.UNDERLYING],
        });
        const result = await readContract(chainId, pool, callData, blockTag);
        const decoded = decodeFunctionResult({
          abi: AAVE_V3_RESERVE_CONFIGURATION_ABI,
          functionName: 'getConfiguration',
          data: result as `0x${string}`,
        });
        const packed = decoded.data;
        const maxLtvBps = Number(packed & 0xffffn);
        const liquidationThresholdBps = Number((packed >> 16n) & 0xffffn);
        if (maxLtvBps > 10_000 || liquidationThresholdBps > 10_000) {
          throw new Error('Invalid Aave V3 Base reserve configuration');
        }

        const maxLtv = maxLtvBps / 10_000;
        const liquidationThresholdRatio = liquidationThresholdBps / 10_000;
        return {
          symbol,
          maxLtv,
          liquidationThreshold: liquidationThresholdRatio > 0 ? 1 / liquidationThresholdRatio : 0,
          collateralFactor: maxLtv,
          exchangeRate: 1,
        };
      })
    );

    const params = results.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : []
    );
    if (params.length === 0) {
      return buildFallbackResult(
        protocol,
        'No supported Aave V3 Base reserve configs found on-chain'
      );
    }

    return { protocolId: protocol.id, params, source: 'on-chain' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Aave V3 Base risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

async function fetchAaveV3RiskParams(protocol: ProtocolConfig): Promise<ProtocolRiskParamsResult> {
  if (protocol.id === 'aave-v3-base') {
    return fetchAaveV3BaseRiskParams(protocol);
  }
  const poolAssets = AAVE_POOL_ASSETS[protocol.id];
  if (poolAssets) return fetchAaveV3PoolRiskParams(protocol, poolAssets);
  if (!protocol.contracts?.poolDataProvider || !protocol.contracts.poolAddressesProvider) {
    return buildFallbackResult(protocol, 'Missing Aave V3 contract addresses');
  }

  try {
    const chainId = getChainId(protocol.chain);
    const dataProvider = protocol.contracts.poolDataProvider;
    const provider = protocol.contracts.poolAddressesProvider;

    const aaveCallData = encodeFunctionData({
      abi: IUiPoolDataProvider_ABI,
      functionName: 'getReservesData',
      args: [provider],
    });
    const aaveResult = await readContract(chainId, dataProvider, aaveCallData);
    const [reservesResult] = decodeFunctionResult({
      abi: IUiPoolDataProvider_ABI,
      functionName: 'getReservesData',
      data: aaveResult as `0x${string}`,
    }) as [readonly unknown[], unknown];

    const configBySymbol = new Map<string, AaveReserveConfig>();
    for (const raw of reservesResult) {
      const r = raw as Record<string, unknown>;
      const rawSymbol = String(r.symbol ?? '');
      const symbol = normalizeSymbol(rawSymbol);
      configBySymbol.set(symbol, {
        symbol,
        baseLTVasCollateral: BigInt(r.baseLTVasCollateral as bigint | number | string),
        reserveLiquidationThreshold: BigInt(
          r.reserveLiquidationThreshold as bigint | number | string
        ),
      });
    }

    const supportedSymbols = new Set(protocol.assets.map((a) => a.symbol));
    const params: AssetRiskParam[] = [];

    for (const symbol of supportedSymbols) {
      const config = configBySymbol.get(symbol);
      if (!config) continue;

      // Aave values are in basis points (10000 = 100%)
      const maxLtv = Number(config.baseLTVasCollateral) / 10000;
      const liquidationThresholdBp = Number(config.reserveLiquidationThreshold) / 10000;

      // In our registry model: liquidationThreshold = 1 / actualLT
      // e.g. Aave LT=80% => registry liquidationThreshold = 1.25
      const liquidationThreshold = liquidationThresholdBp > 0 ? 1 / liquidationThresholdBp : 0;
      const collateralFactor = maxLtv;

      params.push({
        symbol,
        liquidationThreshold,
        maxLtv,
        collateralFactor,
        // Aave V3 uses aTokens priced in underlying units; exchange rate is 1.
        exchangeRate: 1,
      });
    }

    if (params.length === 0) {
      return buildFallbackResult(protocol, 'No supported asset configs found on-chain');
    }

    return {
      protocolId: protocol.id,
      params,
      source: 'on-chain',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Aave V3 risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

function buildFallbackResult(protocol: ProtocolConfig, error?: string): ProtocolRiskParamsResult {
  return {
    protocolId: protocol.id,
    params: protocol.assets.map((a) => ({
      symbol: a.symbol,
      liquidationThreshold: a.liquidationThreshold,
      maxLtv: a.maxLtv,
      collateralFactor: a.collateralFactor,
      exchangeRate: a.exchangeRate,
    })),
    source: 'fallback',
    error,
  };
}

// The deployed Comet exposes asset information. getConfiguration(address)
// belongs to the Configurator and can describe a different configuration.
const COMET_ABI = [
  {
    inputs: [],
    name: 'baseToken',
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [],
    name: 'numAssets',
    outputs: [{ name: '', type: 'uint8' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: 'i', type: 'uint8' }],
    name: 'getAssetInfo',
    outputs: [
      {
        components: [
          { name: 'offset', type: 'uint8' },
          { name: 'asset', type: 'address' },
          { name: 'priceFeed', type: 'address' },
          { name: 'scale', type: 'uint64' },
          { name: 'borrowCollateralFactor', type: 'uint64' },
          { name: 'liquidateCollateralFactor', type: 'uint64' },
          { name: 'liquidationFactor', type: 'uint64' },
          { name: 'supplyCap', type: 'uint128' },
        ],
        name: '',
        type: 'tuple',
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const ERC20_SYMBOL_ABI = [
  {
    inputs: [],
    name: 'symbol',
    outputs: [{ name: '', type: 'string' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

async function fetchCompoundV3RiskParams(
  protocol: ProtocolConfig,
  includeBaseIdentity = false
): Promise<ProtocolRiskParamsResult> {
  const comet = protocol.contracts?.comet;
  if (!comet) {
    return buildFallbackResult(protocol, 'Missing Compound V3 Comet address');
  }

  try {
    const chainId = getChainId(protocol.chain);

    const countCall = encodeFunctionData({ abi: COMET_ABI, functionName: 'numAssets' });
    const countResult = await readContract(chainId, comet, countCall);
    const count = decodeFunctionResult({
      abi: COMET_ABI,
      functionName: 'numAssets',
      data: countResult as `0x${string}`,
    });
    // Comet's extended asset list supports at most 24 collateral assets.
    if (!Number.isInteger(count) || count < 0 || count > 24) {
      throw new Error('Invalid Compound V3 asset count');
    }

    const supportedSymbols = new Set(protocol.assets.map((a) => a.symbol));
    const params: AssetRiskParam[] = [];
    const seenSymbols = new Set<string>();
    const expectedBase = includeBaseIdentity ? getProtocolRiskD1BaseAsset(protocol.id) : undefined;
    if (includeBaseIdentity && !expectedBase)
      throw new Error('Compound base configuration is unavailable');
    let compoundBaseIdentity: CompoundRiskBaseIdentity | undefined;
    if (expectedBase) {
      if (
        chainId !== expectedBase.chainId ||
        comet.toLowerCase() !== expectedBase.comet ||
        !supportedSymbols.has(expectedBase.symbol)
      )
        throw new Error('Compound base configuration differs');
      const baseCall = encodeFunctionData({ abi: COMET_ABI, functionName: 'baseToken' });
      const baseResult = await readContract(chainId, comet, baseCall);
      const baseToken = decodeFunctionResult({
        abi: COMET_ABI,
        functionName: 'baseToken',
        data: baseResult as `0x${string}`,
      });
      if (baseToken.toLowerCase() !== expectedBase.baseToken)
        throw new Error('Compound base token differs');
      const symbolCall = encodeFunctionData({ abi: ERC20_SYMBOL_ABI, functionName: 'symbol' });
      const symbolResult = await readContract(chainId, baseToken, symbolCall);
      const baseSymbol = decodeFunctionResult({
        abi: ERC20_SYMBOL_ABI,
        functionName: 'symbol',
        data: symbolResult as `0x${string}`,
      });
      if (baseSymbol !== expectedBase.symbol) throw new Error('Compound base symbol differs');
      compoundBaseIdentity = {
        chainId,
        comet: comet.toLowerCase(),
        baseToken: baseToken.toLowerCase(),
        symbol: baseSymbol,
      };
    }

    for (let i = 0; i < count; i++) {
      const infoCall = encodeFunctionData({
        abi: COMET_ABI,
        functionName: 'getAssetInfo',
        args: [i],
      });
      const infoResult = await readContract(chainId, comet, infoCall);
      const assetConfig = decodeFunctionResult({
        abi: COMET_ABI,
        functionName: 'getAssetInfo',
        data: infoResult as `0x${string}`,
      });
      const symbolCallData = encodeFunctionData({
        abi: ERC20_SYMBOL_ABI,
        functionName: 'symbol',
      });
      const symbolResult = await readContract(chainId, assetConfig.asset, symbolCallData);
      const rawSymbol = decodeFunctionResult({
        abi: ERC20_SYMBOL_ABI,
        functionName: 'symbol',
        data: symbolResult as `0x${string}`,
      }) as string;

      if (expectedBase && assetConfig.asset.toLowerCase() === expectedBase.baseToken)
        throw new Error('Compound base token also appears as collateral');
      const symbol =
        includeBaseIdentity && supportedSymbols.has(rawSymbol)
          ? rawSymbol
          : normalizeSymbol(rawSymbol);
      if (!supportedSymbols.has(symbol)) continue;
      if (includeBaseIdentity && (seenSymbols.has(symbol) || symbol === expectedBase?.symbol))
        throw new Error('Duplicate Compound asset symbol');
      seenSymbols.add(symbol);

      // Compound V3 factors are 18-decimal mantissas (1e18 = 100%).
      const maxLtv = Number(assetConfig.borrowCollateralFactor) / 1e18;
      const liquidateFactor = Number(assetConfig.liquidateCollateralFactor) / 1e18;

      // Registry model: liquidationThreshold = 1 / actualLiquidationThreshold.
      // e.g. liquidateFactor=86% => registry liquidationThreshold ≈ 1.1628.
      const liquidationThreshold = liquidateFactor > 0 ? 1 / liquidateFactor : 0;
      const collateralFactor = maxLtv;

      params.push({
        symbol,
        liquidationThreshold,
        maxLtv,
        collateralFactor,
        // Compound V3 uses direct collateral tokens; exchange rate is 1.
        exchangeRate: 1,
      });
    }

    if (params.length === 0) {
      return buildFallbackResult(protocol, 'No supported asset configs found on-chain');
    }
    if (compoundBaseIdentity) {
      // The base token is a borrow asset. Zero denotes no collateral parameters.
      params.push({
        symbol: compoundBaseIdentity.symbol,
        liquidationThreshold: 0,
        maxLtv: 0,
        collateralFactor: 0,
        exchangeRate: 1,
      });
    }

    return {
      protocolId: protocol.id,
      params,
      source: 'on-chain',
      ...(compoundBaseIdentity ? { compoundBaseIdentity } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Compound V3 risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

// Compound V2 style ABI (Venus)
const COMPTROLLER_ABI = [
  {
    inputs: [],
    name: 'getAllMarkets',
    outputs: [{ name: '', type: 'address[]' }],
    stateMutability: 'view',
    type: 'function',
  },
  {
    inputs: [{ name: 'vToken', type: 'address' }],
    name: 'markets',
    outputs: [
      { name: 'isListed', type: 'bool' },
      { name: 'collateralFactorMantissa', type: 'uint256' },
      { name: 'isVenus', type: 'bool' },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const CTOKEN_UNDERLYING_ABI = [
  {
    inputs: [],
    name: 'underlying',
    outputs: [{ name: '', type: 'address' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const CTOKEN_EXCHANGE_RATE_ABI = [
  {
    inputs: [],
    name: 'exchangeRateCurrent',
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'nonpayable',
    type: 'function',
  },
] as const;

async function fetchVenusRiskParams(protocol: ProtocolConfig): Promise<ProtocolRiskParamsResult> {
  const comptroller = protocol.contracts?.comptroller;
  if (!comptroller) {
    return buildFallbackResult(protocol, 'Missing Venus comptroller address');
  }

  try {
    const chainId = getChainId(protocol.chain);

    const marketsCallData = encodeFunctionData({
      abi: COMPTROLLER_ABI,
      functionName: 'getAllMarkets',
    });
    const marketsResult = await readContract(chainId, comptroller, marketsCallData);
    const markets = decodeFunctionResult({
      abi: COMPTROLLER_ABI,
      functionName: 'getAllMarkets',
      data: marketsResult as `0x${string}`,
    }) as `0x${string}`[];

    const supportedSymbols = new Set(protocol.assets.map((a) => a.symbol));
    const params: AssetRiskParam[] = [];

    const marketResults = await Promise.allSettled(
      markets.map(async (market) => {
        try {
          const marketCallData = encodeFunctionData({
            abi: COMPTROLLER_ABI,
            functionName: 'markets',
            args: [market],
          });
          const marketResult = await readContract(chainId, comptroller, marketCallData);
          const [, collateralFactorMantissa] = decodeFunctionResult({
            abi: COMPTROLLER_ABI,
            functionName: 'markets',
            data: marketResult as `0x${string}`,
          }) as [boolean, bigint, boolean];

          // Try to read underlying; the native vBNB market token can revert.
          let underlyingAddress: `0x${string}` | null = null;
          try {
            const underlyingCallData = encodeFunctionData({
              abi: CTOKEN_UNDERLYING_ABI,
              functionName: 'underlying',
            });
            const underlyingResult = await readContract(chainId, market, underlyingCallData);
            underlyingAddress = decodeFunctionResult({
              abi: CTOKEN_UNDERLYING_ABI,
              functionName: 'underlying',
              data: underlyingResult as `0x${string}`,
            }) as `0x${string}`;
          } catch {
            underlyingAddress = null;
          }

          const symbolSource = underlyingAddress ?? market;
          const symbolCallData = encodeFunctionData({
            abi: ERC20_SYMBOL_ABI,
            functionName: 'symbol',
          });
          const symbolResult = await readContract(chainId, symbolSource, symbolCallData);
          const rawSymbol = decodeFunctionResult({
            abi: ERC20_SYMBOL_ABI,
            functionName: 'symbol',
            data: symbolResult as `0x${string}`,
          }) as string;

          // Read cToken exchange rate (cToken -> underlying). Reverts for some
          // markets are treated as 1 (standard token / already in underlying units).
          let exchangeRateMantissa = 0n;
          try {
            const exchangeRateCallData = encodeFunctionData({
              abi: CTOKEN_EXCHANGE_RATE_ABI,
              functionName: 'exchangeRateCurrent',
            });
            const exchangeRateResult = await readContract(chainId, market, exchangeRateCallData);
            exchangeRateMantissa = decodeFunctionResult({
              abi: CTOKEN_EXCHANGE_RATE_ABI,
              functionName: 'exchangeRateCurrent',
              data: exchangeRateResult as `0x${string}`,
            }) as bigint;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(
              `Failed to read Venus exchange rate for ${market}, defaulting to 1`,
              new Error(message)
            );
            exchangeRateMantissa = 10n ** 18n;
          }

          const symbol = normalizeSymbol(rawSymbol);
          return {
            symbol,
            collateralFactorMantissa,
            exchangeRateMantissa,
            market,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn(`Failed to read Venus market ${market}`, new Error(message));
          return null;
        }
      })
    );

    const seenSymbols = new Set<string>();
    for (const result of marketResults) {
      if (result.status !== 'fulfilled' || !result.value) continue;
      const { symbol, collateralFactorMantissa, exchangeRateMantissa } = result.value;
      if (!supportedSymbols.has(symbol) || seenSymbols.has(symbol)) continue;

      seenSymbols.add(symbol);

      // Compound V2 collateral factor is an 18-decimal mantissa.
      const collateralFactor = Number(collateralFactorMantissa) / 1e18;
      const maxLtv = collateralFactor;
      // In Compound V2 style protocols, liquidation threshold = collateral factor.
      // Registry model uses the reciprocal: liquidationThreshold = 1 / CF.
      const liquidationThreshold = collateralFactor > 0 ? 1 / collateralFactor : 0;
      // cToken exchange rate is an 18-decimal mantissa (1e18 = 1:1).
      const exchangeRate = exchangeRateMantissa > 0n ? Number(exchangeRateMantissa) / 1e18 : 1;

      params.push({
        symbol,
        liquidationThreshold,
        maxLtv,
        collateralFactor,
        exchangeRate,
      });
    }

    if (params.length === 0) {
      return buildFallbackResult(protocol, 'No supported asset configs found on-chain');
    }

    return {
      protocolId: protocol.id,
      params,
      source: 'on-chain',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Venus risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

const MORPHO_CREATE_MARKET_ABI = [
  {
    anonymous: false,
    inputs: [
      { indexed: true, name: 'id', type: 'bytes32' },
      {
        components: [
          { name: 'loanToken', type: 'address' },
          { name: 'collateralToken', type: 'address' },
          { name: 'oracle', type: 'address' },
          { name: 'irm', type: 'address' },
          { name: 'lltv', type: 'uint256' },
        ],
        indexed: false,
        name: 'marketParams',
        type: 'tuple',
      },
    ],
    name: 'CreateMarket',
    type: 'event',
  },
] as const;

const MORPHO_CREATE_MARKET_TOPIC = getEventSelector(
  'CreateMarket(bytes32,(address,address,address,address,uint256))'
);

async function readTokenSymbol(chainId: number, token: `0x${string}`): Promise<string | null> {
  try {
    const symbolCallData = encodeFunctionData({
      abi: ERC20_SYMBOL_ABI,
      functionName: 'symbol',
    });
    const symbolResult = await readContract(chainId, token, symbolCallData);
    return decodeFunctionResult({
      abi: ERC20_SYMBOL_ABI,
      functionName: 'symbol',
      data: symbolResult as `0x${string}`,
    }) as string;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to read token symbol ${token}`, new Error(message));
    return null;
  }
}

async function fetchMorphoBlueRiskParams(
  protocol: ProtocolConfig,
  includeMarkets = false
): Promise<ProtocolRiskParamsResult> {
  const morpho = protocol.contracts?.morpho;
  if (!morpho) {
    return buildFallbackResult(protocol, 'Missing Morpho Blue contract address');
  }

  try {
    const chainId = getChainId(protocol.chain);

    // Morpho Blue market params are immutable and emitted in CreateMarket events.
    // We replay these logs to reconstruct the collateral token -> LLTV mapping.
    const logs = await getLogs(chainId, {
      address: morpho,
      fromBlock: 'earliest',
      toBlock: 'latest',
      topics: [MORPHO_CREATE_MARKET_TOPIC],
    });

    const supportedSymbols = new Set(protocol.assets.map((a) => a.symbol));
    const markets: {
      id: `0x${string}`;
      collateralToken: `0x${string}`;
      loanToken: `0x${string}`;
      oracle: `0x${string}`;
      irm: `0x${string}`;
      lltv: bigint;
    }[] = [];

    for (const log of logs) {
      try {
        const rawLog = log as { topics: string[]; data: string };
        const decoded = decodeEventLog({
          abi: MORPHO_CREATE_MARKET_ABI,
          data: rawLog.data as `0x${string}`,
          topics: rawLog.topics as [`0x${string}`, ...`0x${string}`[]],
          eventName: 'CreateMarket',
        });
        const params = decoded.args.marketParams as {
          loanToken: `0x${string}`;
          collateralToken: `0x${string}`;
          oracle: `0x${string}`;
          irm: `0x${string}`;
          lltv: bigint;
        };
        markets.push({
          id: decoded.args.id,
          collateralToken: params.collateralToken,
          loanToken: params.loanToken,
          oracle: params.oracle,
          irm: params.irm,
          lltv: params.lltv,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(
          `Failed to decode Morpho CreateMarket log for ${protocol.id}`,
          new Error(message)
        );
      }
    }

    // Read each unique collateral token symbol once.
    const uniqueCollateralTokens = [...new Set(markets.map((m) => m.collateralToken))];
    const symbolResults = await Promise.allSettled(
      uniqueCollateralTokens.map(async (token) => {
        const symbol = await readTokenSymbol(chainId, token);
        return { token, symbol: symbol ? normalizeSymbol(symbol) : null };
      })
    );

    const symbolByToken = new Map<`0x${string}`, string>();
    for (const result of symbolResults) {
      if (result.status !== 'fulfilled' || !result.value.symbol) continue;
      symbolByToken.set(result.value.token, result.value.symbol);
    }

    // Preserve distinct markets for consumers that need exact loan, oracle and IRM
    // identities. The legacy symbol projection below remains unchanged.
    const morphoMarkets: MorphoMarketRiskIdentity[] = [];
    for (const market of includeMarkets ? markets : []) {
      const collateralSymbol = symbolByToken.get(market.collateralToken);
      if (!collateralSymbol || !supportedSymbols.has(collateralSymbol)) continue;
      morphoMarkets.push({
        chainId,
        morpho,
        marketId: market.id,
        collateralToken: market.collateralToken,
        loanToken: market.loanToken,
        oracle: market.oracle,
        irm: market.irm,
        lltvWad: market.lltv.toString(),
        collateralSymbol,
      });
    }

    // Keep the highest LLTV per supported collateral symbol to match registry defaults.
    const lltvBySymbol = new Map<string, bigint>();
    for (const { collateralToken, lltv } of markets) {
      const symbol = symbolByToken.get(collateralToken);
      if (!symbol || !supportedSymbols.has(symbol)) continue;
      const current = lltvBySymbol.get(symbol);
      if (!current || lltv > current) {
        lltvBySymbol.set(symbol, lltv);
      }
    }

    const params: AssetRiskParam[] = [];
    for (const symbol of supportedSymbols) {
      const lltv = lltvBySymbol.get(symbol);
      if (!lltv) continue;

      // LLTV is an 18-decimal mantissa (1e18 = 100%).
      const maxLtv = Number(lltv) / 1e18;
      // Registry model: liquidationThreshold = 1 / LLTV.
      const liquidationThreshold = maxLtv > 0 ? 1 / maxLtv : 0;
      const collateralFactor = maxLtv;

      params.push({
        symbol,
        liquidationThreshold,
        maxLtv,
        collateralFactor,
        // Morpho Blue uses direct loan/collateral tokens; exchange rate is 1.
        exchangeRate: 1,
      });
    }

    if (params.length === 0) {
      return buildFallbackResult(protocol, 'No supported Morpho market configs found on-chain');
    }

    return {
      protocolId: protocol.id,
      params,
      source: 'on-chain',
      ...(includeMarkets ? { morphoMarkets } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to fetch Morpho Blue risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

async function fetchProtocolRiskParams(
  protocol: ProtocolConfig,
  options: { includeMorphoMarkets?: boolean; includeCompoundBaseIdentity?: boolean } = {}
): Promise<ProtocolRiskParamsResult> {
  try {
    if (protocol.id.startsWith('aave-v3')) {
      return await fetchAaveV3RiskParams(protocol);
    }
    if (protocol.id.startsWith('compound-v3')) {
      return await fetchCompoundV3RiskParams(
        protocol,
        options.includeCompoundBaseIdentity === true
      );
    }
    if (protocol.id.startsWith('morpho-blue')) {
      return await fetchMorphoBlueRiskParams(protocol, options.includeMorphoMarkets === true);
    }
    if (protocol.id === 'venus-bnb-chain') {
      return await fetchVenusRiskParams(protocol);
    }
    return {
      protocolId: protocol.id,
      params: [],
      source: 'unsupported',
      error: 'On-chain risk param fetch not supported for this protocol type',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Unexpected error fetching risk params for ${protocol.id}`, new Error(message));
    return buildFallbackResult(protocol, message);
  }
}

/**
 * Fetch a single protocol's current risk parameters without fanning out to
 * every integration. For Base Aave, callers may scope on-chain reads to the
 * assets used by one decision instead of reading every reserve.
 */
export async function fetchProtocolRiskParamsForId(
  protocolId: string,
  options: {
    assetSymbols?: readonly string[];
    includeMorphoMarkets?: boolean;
    includeCompoundBaseIdentity?: boolean;
    blockTag?: RpcBlockTag;
  } = {}
): Promise<ProtocolRiskParamsResult> {
  const protocol = PROTOCOL_REGISTRY.find((candidate) => candidate.id === protocolId);
  if (!protocol) {
    return {
      protocolId,
      params: [],
      source: 'unsupported',
      error: 'Unknown protocol id',
    };
  }
  if (protocolId === 'aave-v3-base' && options.assetSymbols !== undefined) {
    return fetchAaveV3BaseRiskParams(protocol, options.assetSymbols, options.blockTag);
  }
  return fetchProtocolRiskParams(protocol, options);
}

// Bound parallel on-chain RPC fetches so concurrent protocols don't
// saturate RPC provider rate limits. Each protocol internally fans out
// to multiple contract reads (markets, symbols, exchange rates), so a
// modest concurrency keeps total RPC volume manageable while still
// cutting total wall-time vs. a fully sequential loop.
const RISK_PARAMS_FETCH_CONCURRENCY = 3;

export async function fetchAllProtocolRiskParams(
  options: { includeMorphoMarkets?: boolean; includeCompoundBaseIdentity?: boolean } = {}
): Promise<ProtocolRiskParamsResult[]> {
  const lendingProtocols = PROTOCOL_REGISTRY.filter((p) => p.protocolType === 'lending');

  return mapWithConcurrency(lendingProtocols, RISK_PARAMS_FETCH_CONCURRENCY, (protocol) =>
    fetchProtocolRiskParams(protocol, options)
  );
}
