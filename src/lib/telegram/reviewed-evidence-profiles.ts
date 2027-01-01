import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';

import {
  AAVE_KRAKEN_BENCHMARK_FEEDS,
  isKrakenBenchmarkProvider,
  KRAKEN_OHLC_MAX_AGE_SECONDS,
  KRAKEN_OHLC_METHOD,
  KRAKEN_OHLC_SCHEMA_VERSION,
  krakenBenchmarkAssetFromProvider,
  krakenBenchmarkProvider,
} from './kraken-benchmark.ts';
import { TELEGRAM_DEX_PROFILES, type TelegramDexProfileId } from './scenario-profiles.ts';

import type { TelegramAssessmentEvidenceContractV3 } from './evidence-contract.ts';

type JsonRecord = Record<string, unknown>;

export type EvidenceRoleKind =
  | 'protocol_parameters'
  | 'oracle_assessment'
  | 'venue_market'
  | 'onchain_quote';

export type ReviewedSourceFamily = 'evm_rpc' | 'solana_rpc' | 'http_api' | 'signed_attestation';

export type ReviewedReplayAdapterId =
  | 'aave-pool-chain-state'
  | 'aave-oracle-chain-state'
  | 'redstone-provider-attestation'
  | 'coinbase-exchange-ticker'
  | 'kraken-ohlc-1m'
  | 'coinbase-public-trades'
  | 'hyperliquid-info-api'
  | 'solana-kamino-chain-state'
  | 'spark-chain-state';

export interface ReviewedEvidenceRole {
  kind: EvidenceRoleKind;
  provider: string;
  sourceFamily: ReviewedSourceFamily;
  /** Optional alternative provider in the same role (for reviewed fallback feeds). */
  alternativeProviders?: readonly string[];
  /** Consumer pointers derived into the signed contract and consumed by the verdict. */
  consumerPointers: readonly string[];
  verifier: ReviewedReplayAdapterId | null;
}

export interface ReviewedMarketEvidenceProfile {
  id: string;
  scenario: 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
  /** Exact route identity derived from the signed request input. */
  matches: (input: JsonRecord) => boolean;
  roles: readonly ReviewedEvidenceRole[];
}

const AAVE_ETHEREUM_WETH = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase();
const AAVE_ETHEREUM_USDC = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase();
const AAVE_BASE_WETH = AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase();
const AAVE_BASE_USDC = AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase();

export const AAVE_ETHEREUM_MARKET_ID = `eip155:1/aave-v3:${AaveV3Ethereum.POOL.toLowerCase()}:${AAVE_ETHEREUM_WETH}:${AAVE_ETHEREUM_USDC}`;
export const AAVE_BASE_MARKET_ID = `eip155:8453/aave-v3:${AaveV3Base.POOL.toLowerCase()}:${AAVE_BASE_WETH}:${AAVE_BASE_USDC}`;
export const AAVE_BASE_WETH_ASSET_ID = `eip155:8453/erc20:${AAVE_BASE_WETH}`;
export const AAVE_BASE_USDC_ASSET_ID = `eip155:8453/erc20:${AAVE_BASE_USDC}`;

function isWethUsdcPair(input: JsonRecord): boolean {
  return (
    typeof input.collateralSymbol === 'string' &&
    input.collateralSymbol.toUpperCase() === 'WETH' &&
    typeof input.loanSymbol === 'string' &&
    input.loanSymbol.toUpperCase() === 'USDC'
  );
}

/** Recognized Aave benchmark families: RedStone primary attestation or Kraken 1m OHLC. */
export function reviewedAaveBenchmarkFamily(provider: string): 'redstone' | 'kraken' | null {
  if (/^redstone-primary-prod:(collateral|loan)$/.test(provider)) return 'redstone';
  if (isKrakenBenchmarkProvider(provider)) return 'kraken';
  return null;
}

export function reviewedAaveBenchmarkProvider(
  asset: 'collateral' | 'loan',
  family: 'redstone' | 'kraken'
): string {
  return family === 'redstone' ? `redstone-primary-prod:${asset}` : krakenBenchmarkProvider(asset);
}

function aaveRoles(chain: 'ethereum' | 'base'): readonly ReviewedEvidenceRole[] {
  const prefix = chain === 'base' ? 'aave-v3-base' : 'aave-v3-ethereum';
  const poolProvider = `${prefix}-pool`;
  return [
    {
      kind: 'protocol_parameters',
      provider: poolProvider,
      sourceFamily: 'evm_rpc',
      consumerPointers: [
        '/input/protocolId',
        '/input/chainId',
        '/input/collateralSymbol',
        '/input/loanSymbol',
      ],
      verifier: 'aave-pool-chain-state',
    },
    {
      kind: 'oracle_assessment',
      provider: `${prefix}-oracle:collateral`,
      sourceFamily: 'evm_rpc',
      consumerPointers: ['/input/collateralSymbol'],
      verifier: 'aave-oracle-chain-state',
    },
    {
      kind: 'oracle_assessment',
      provider: `${prefix}-oracle:loan`,
      sourceFamily: 'evm_rpc',
      consumerPointers: ['/input/loanSymbol'],
      verifier: 'aave-oracle-chain-state',
    },
    {
      kind: 'oracle_assessment',
      provider: 'redstone-primary-prod:collateral',
      sourceFamily: 'signed_attestation',
      alternativeProviders: [krakenBenchmarkProvider('collateral')],
      consumerPointers: ['/input/collateralSymbol'],
      verifier: 'redstone-provider-attestation',
    },
    {
      kind: 'oracle_assessment',
      provider: 'redstone-primary-prod:loan',
      sourceFamily: 'signed_attestation',
      alternativeProviders: [krakenBenchmarkProvider('loan')],
      consumerPointers: ['/input/loanSymbol'],
      verifier: 'redstone-provider-attestation',
    },
  ];
}

const CRYPTO_PERP_ASSETS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE'] as const;
const COINBASE_PRODUCTS: Record<(typeof CRYPTO_PERP_ASSETS)[number], string> = {
  BTC: 'BTC-USD',
  ETH: 'ETH-USD',
  SOL: 'SOL-USD',
  XRP: 'XRP-USD',
  DOGE: 'DOGE-USD',
  PEPE: 'PEPE-USD',
};

export function reviewedPerpBenchmarkProvider(asset: string): string | null {
  const upper = asset.toUpperCase();
  if (upper === 'HYPE') return 'coingecko-simple-price:hyperliquid';
  if (Object.hasOwn(COINBASE_PRODUCTS, upper))
    return `coinbase-exchange-ticker:${COINBASE_PRODUCTS[upper as keyof typeof COINBASE_PRODUCTS]}`;
  return null;
}

/**
 * Reviewed market profiles that drive coverage, source identity, consumer
 * pointers, and replay-adapter dispatch for the admitted high-value routes.
 * Other reviewed markets keep their already-pinned identity functions until
 * migrated; no profile here relaxes independence, freshness, or deviation.
 */
export const REVIEWED_MARKET_EVIDENCE_PROFILES: readonly ReviewedMarketEvidenceProfile[] = [
  {
    id: 'aave-v3-ethereum-weth-usdc',
    scenario: 'base_lending',
    matches: (input) =>
      input.protocolId === 'aave-v3-ethereum' && input.chainId === 1 && isWethUsdcPair(input),
    roles: aaveRoles('ethereum'),
  },
  {
    id: 'aave-v3-base-weth-usdc',
    scenario: 'base_lending',
    matches: (input) =>
      input.protocolId === 'aave-v3-base' && input.chainId === 8453 && isWethUsdcPair(input),
    roles: aaveRoles('base'),
  },
  {
    id: 'hyperliquid-mainnet-crypto',
    scenario: 'hyperliquid_perps',
    matches: (input) =>
      input.protocolId === 'hyperliquid-perps-mainnet' &&
      typeof input.assetSymbol === 'string' &&
      Object.hasOwn(COINBASE_PRODUCTS, input.assetSymbol.toUpperCase()),
    roles: [],
  },
  {
    id: 'dex-reviewed-profile',
    scenario: 'dex_swap',
    matches: (input) =>
      typeof input.profileId === 'string' && Object.hasOwn(TELEGRAM_DEX_PROFILES, input.profileId),
    roles: [],
  },
];

export function resolveReviewedMarketProfile(
  scenario: string,
  input: JsonRecord
): ReviewedMarketEvidenceProfile | null {
  return (
    REVIEWED_MARKET_EVIDENCE_PROFILES.find(
      (profile) => profile.scenario === scenario && profile.matches(input)
    ) ?? null
  );
}

/** Static HTTP replay families registered with an actual verifier. */
export const REVIEWED_HTTP_REPLAY_PROVIDERS = new Set([
  'coinbase-public-trades:usdc',
  'coinbase-public-trades:collateral',
  'coinbase-public-trades:loan',
  krakenBenchmarkProvider('collateral'),
  krakenBenchmarkProvider('loan'),
]);

export function isReviewedHttpReplayProvider(provider: string): boolean {
  return (
    REVIEWED_HTTP_REPLAY_PROVIDERS.has(provider) ||
    /^coinbase-public-trades:[A-Z]+-USD$/.test(provider) ||
    isKrakenBenchmarkProvider(provider)
  );
}

/**
 * Row-level static replay registration. HTTP rows must pin the exact endpoint
 * shape of the registered adapter, so a provider prefix alone never upgrades
 * an unrelated source to VERIFIED.
 */
export function hasReviewedReplayRow(row: {
  provider: string;
  maxAgeSeconds?: number | null;
  source: {
    sourceType: string;
    endpoint: string | null;
    method: string | null;
    schemaVersion: string | null;
    marketId: string | null;
  };
  verification: { method: string };
}): boolean {
  const { source, verification } = row;
  if (source.sourceType === 'evm_rpc' || source.sourceType === 'solana_rpc')
    return verification.method === 'chain_state_replay';
  if (source.sourceType === 'signed_attestation')
    return verification.method === 'provider_attestation';
  if (source.sourceType !== 'http_api' || verification.method !== 'api_payload_replay')
    return false;
  if (row.provider === 'hyperliquid-info-api')
    return (
      source.endpoint === 'https://api.hyperliquid.xyz/info' &&
      (source.schemaVersion === 'hyperliquid-hyperliquid-perp-v1' ||
        source.schemaVersion === 'hyperliquid-xyz-perp-v1') &&
      source.method !== null &&
      source.method.includes('metaAndAssetCtxs') &&
      source.method.includes('l2Book') &&
      source.marketId !== null
    );
  const coinbaseTicker = /^coinbase-exchange-ticker:([A-Z0-9]+-USD)$/.exec(row.provider);
  if (coinbaseTicker) {
    let endpoint: URL;
    try {
      endpoint = new URL(source.endpoint ?? '');
    } catch {
      return false;
    }
    return (
      endpoint.origin === 'https://api.exchange.coinbase.com' &&
      endpoint.pathname === `/products/${coinbaseTicker[1]}/ticker` &&
      source.schemaVersion === 'coinbase-exchange-ticker-v1' &&
      source.method === 'GET /products/{product}/ticker; public last trade' &&
      source.marketId === `coinbase:spot:${coinbaseTicker[1]}`
    );
  }
  if (isKrakenBenchmarkProvider(row.provider)) {
    const asset = krakenBenchmarkAssetFromProvider(row.provider);
    const feed = asset ? AAVE_KRAKEN_BENCHMARK_FEEDS[asset] : null;
    let endpoint: URL;
    try {
      endpoint = new URL(source.endpoint ?? '');
    } catch {
      return false;
    }
    return (
      asset !== null &&
      feed !== null &&
      endpoint.origin === 'https://api.kraken.com' &&
      endpoint.pathname === '/0/public/OHLC' &&
      endpoint.searchParams.get('pair') === feed.pair &&
      endpoint.searchParams.get('interval') === '1' &&
      /^(0|[1-9][0-9]*)$/.test(endpoint.searchParams.get('since') ?? '') &&
      source.schemaVersion === KRAKEN_OHLC_SCHEMA_VERSION &&
      source.method === KRAKEN_OHLC_METHOD &&
      source.marketId === `kraken:spot:${feed.product}` &&
      row.maxAgeSeconds === KRAKEN_OHLC_MAX_AGE_SECONDS
    );
  }
  return isReviewedHttpReplayProvider(row.provider);
}

/** Static replay-path check used by the evidence v3 contract. */
export function hasReviewedReplayPathForSource(
  sourceType: 'evm_rpc' | 'solana_rpc' | 'http_api' | 'signed_attestation' | 'unknown',
  provider: string,
  method:
    | 'none'
    | 'chain_state_replay'
    | 'api_payload_replay'
    | 'independent_benchmark'
    | 'provider_attestation'
): boolean {
  if (sourceType === 'evm_rpc' || sourceType === 'solana_rpc')
    return method === 'chain_state_replay';
  if (sourceType === 'signed_attestation') return method === 'provider_attestation';
  if (sourceType === 'http_api')
    return method === 'api_payload_replay' && isReviewedHttpReplayProvider(provider);
  return false;
}

type Observation = TelegramAssessmentEvidenceContractV3['observations'][number];

/**
 * Derive exact critical-row coverage from the reviewed profile when one
 * matches; returns null when the route is governed by legacy identity pins.
 */
export function reviewedProfileCoverage(
  contract: TelegramAssessmentEvidenceContractV3
): boolean | null {
  const input =
    contract.request.input !== null &&
    typeof contract.request.input === 'object' &&
    !Array.isArray(contract.request.input)
      ? (contract.request.input as JsonRecord)
      : {};
  const profile = resolveReviewedMarketProfile(String(contract.request.scenario), input);
  if (!profile) return null;
  const criticalRows = contract.observations.filter(
    (row) =>
      row.kind === 'protocol_parameters' ||
      row.kind === 'oracle_assessment' ||
      row.kind === 'venue_market' ||
      row.kind === 'onchain_quote'
  );
  if (profile.id === 'aave-v3-ethereum-weth-usdc' || profile.id === 'aave-v3-base-weth-usdc') {
    const poolProvider = profile.roles[0]?.provider;
    const oraclePrefix = poolProvider?.replace('-pool', '-oracle');
    // Without pilot-shaped rows the route falls back to the generic lending
    // coverage below; the profile only governs full pilot evidence sets.
    if (
      criticalRows.length !== 5 ||
      poolProvider === undefined ||
      !criticalRows.some((row) => row.provider === poolProvider)
    )
      return null;
    const collateralOracleRows = criticalRows.filter(
      (row) => row.kind === 'oracle_assessment' && row.provider === `${oraclePrefix}:collateral`
    );
    const loanOracleRows = criticalRows.filter(
      (row) => row.kind === 'oracle_assessment' && row.provider === `${oraclePrefix}:loan`
    );
    const benchmarkRow = (asset: 'collateral' | 'loan') =>
      criticalRows.filter(
        (row) =>
          row.kind === 'oracle_assessment' &&
          (row.provider === reviewedAaveBenchmarkProvider(asset, 'redstone') ||
            row.provider === reviewedAaveBenchmarkProvider(asset, 'kraken'))
      );
    const collateralBenchmarkRows = benchmarkRow('collateral');
    const loanBenchmarkRows = benchmarkRow('loan');
    const collateralFamily = reviewedAaveBenchmarkFamily(
      collateralBenchmarkRows[0]?.provider ?? ''
    );
    const loanFamily = reviewedAaveBenchmarkFamily(loanBenchmarkRows[0]?.provider ?? '');
    return (
      criticalRows.length === 5 &&
      criticalRows.filter((row) => row.kind === 'protocol_parameters').length === 1 &&
      criticalRows.filter((row) => row.provider === poolProvider).length === 1 &&
      collateralOracleRows.length === 1 &&
      loanOracleRows.length === 1 &&
      collateralBenchmarkRows.length === 1 &&
      loanBenchmarkRows.length === 1 &&
      // Both benchmarks must come from the same reviewed family.
      collateralFamily !== null &&
      collateralFamily === loanFamily
    );
  }
  if (profile.id === 'hyperliquid-mainnet-crypto') {
    const venueRows = criticalRows.filter((row) => row.kind === 'venue_market');
    const oracleRows = criticalRows.filter((row) => row.kind === 'oracle_assessment');
    // Legacy guard contracts carry a different row shape; only adapter-backed
    // two-row contracts are governed by this profile.
    if (criticalRows.length !== 2 || venueRows.length !== 1) return null;
    const benchmarkProvider = reviewedPerpBenchmarkProvider(String(input.assetSymbol));
    const asset = String(input.assetSymbol).toUpperCase();
    return (
      criticalRows.length === 2 &&
      venueRows.length === 1 &&
      venueRows[0]?.provider === 'hyperliquid-info-api' &&
      oracleRows.length === 1 &&
      oracleRows[0]?.provider === benchmarkProvider &&
      oracleRows[0]?.source.marketId === `coinbase:spot:${asset}-USD`
    );
  }
  if (profile.id === 'dex-reviewed-profile') {
    // Provider identity is enforced by dexProfileSourceIdentityMatches for
    // SOURCE_REPORTED and VERIFIED rows; coverage only bounds the row shape.
    return criticalRows.length === 1 && criticalRows[0]?.kind === 'onchain_quote';
  }
  return null;
}

/** Exact DEX quote identity derived from the reviewed profile, never from request-supplied marketId. */
export function dexProfileSourceIdentityMatches(
  observation: Observation,
  input: JsonRecord
): boolean | null {
  if (typeof input.profileId !== 'string') return null;
  const profile = TELEGRAM_DEX_PROFILES[input.profileId as TelegramDexProfileId];
  if (!profile) return null;
  const { source } = observation;
  if (observation.kind !== 'onchain_quote' || observation.provider !== profile.venue) return false;
  if (profile.chainId === 0) {
    return (
      source.sourceType === 'solana_rpc' &&
      source.sourceId === profile.venue &&
      source.method !== null &&
      source.schemaVersion !== null &&
      source.marketId !== null &&
      source.assetIds.length > 0
    );
  }
  const pool = source.contractAddress?.toLowerCase();
  if (!pool || !/^0x[\da-f]{40}$/.test(pool)) return false;
  // EVM address identity is case-insensitive: collectors may emit checksummed
  // pool or asset addresses inside marketId and assetIds, so normalize both
  // sides before the exact-shape comparison. Normalization never widens the
  // match: the shapes, count and chain prefix stay exact.
  return (
    source.sourceType === 'evm_rpc' &&
    source.sourceId === profile.venue &&
    source.method === 'QuoterV2.quoteExactInputSingle' &&
    source.schemaVersion === 'v1' &&
    (source.marketId ?? '').toLowerCase() === `eip155:${profile.chainId}/v3-pool:${pool}` &&
    source.assetIds.length === 2 &&
    source.assetIds.every((id) => /^eip155:\d+\/erc20:0x[\da-f]{40}$/.test(id.toLowerCase()))
  );
}

/** Benchmark identity for the reviewed Aave fallback feeds (Kraken 1m OHLC, legacy Coinbase ticker). */
export function aaveBenchmarkIdentityMatches(
  observation: Observation,
  input: JsonRecord
): boolean | null {
  const isCoinbase =
    observation.provider === 'coinbase-exchange-ticker:ETH-USD' ||
    observation.provider === 'coinbase-exchange-ticker:USDC-USD';
  const isKraken = isKrakenBenchmarkProvider(observation.provider);
  if (!isCoinbase && !isKraken) return null;
  const isCollateral = observation.provider.endsWith(':ETH-USD');
  if (input.protocolId !== 'aave-v3-base' && input.protocolId !== 'aave-v3-ethereum') return false;
  const chainId = input.chainId === 8453 ? 8453 : 1;
  const weth = chainId === 8453 ? AAVE_BASE_WETH : AAVE_ETHEREUM_WETH;
  const usdc = chainId === 8453 ? AAVE_BASE_USDC : AAVE_ETHEREUM_USDC;
  const expectedAssetId = `eip155:${chainId}/erc20:${isCollateral ? weth : usdc}`;
  const { source } = observation;
  let endpoint: URL;
  try {
    endpoint = new URL(source.endpoint ?? '');
  } catch {
    return false;
  }
  const product = isCollateral ? 'ETH-USD' : 'USDC-USD';
  if (isKraken) {
    const asset = krakenBenchmarkAssetFromProvider(observation.provider);
    const feed = asset ? AAVE_KRAKEN_BENCHMARK_FEEDS[asset] : null;
    return (
      asset !== null &&
      feed !== null &&
      observation.kind === 'oracle_assessment' &&
      source.sourceType === 'http_api' &&
      endpoint.origin === 'https://api.kraken.com' &&
      endpoint.pathname === '/0/public/OHLC' &&
      endpoint.searchParams.get('pair') === feed.pair &&
      endpoint.searchParams.get('interval') === '1' &&
      /^(0|[1-9][0-9]*)$/.test(endpoint.searchParams.get('since') ?? '') &&
      source.method === KRAKEN_OHLC_METHOD &&
      source.schemaVersion === KRAKEN_OHLC_SCHEMA_VERSION &&
      source.marketId === `kraken:spot:${product}` &&
      observation.maxAgeSeconds === KRAKEN_OHLC_MAX_AGE_SECONDS &&
      JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId])
    );
  }
  return (
    observation.kind === 'oracle_assessment' &&
    source.sourceType === 'http_api' &&
    endpoint.origin === 'https://api.exchange.coinbase.com' &&
    endpoint.pathname === `/products/${product}/ticker` &&
    source.method === 'GET /products/{product}/ticker; public last trade' &&
    source.schemaVersion === 'coinbase-exchange-ticker-v1' &&
    source.marketId === `coinbase:spot:${product}` &&
    JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId])
  );
}

/** Reviewed consumer pointers derived from the active profile before legacy fallbacks. */
export function reviewedConsumerPointers(
  row: Pick<Observation, 'kind' | 'provider'>,
  request: JsonRecord
): string[] | null {
  const input =
    request.input !== null && typeof request.input === 'object' && !Array.isArray(request.input)
      ? (request.input as JsonRecord)
      : {};
  const profile = resolveReviewedMarketProfile(String(request.scenario), input);
  if (!profile) return null;
  if (profile.id === 'hyperliquid-mainnet-crypto') {
    if (row.kind === 'venue_market')
      return ['/input/protocolId', '/input/assetSymbol', '/input/action'];
    if (row.kind === 'oracle_assessment') return ['/input/assetSymbol', '/input/marginAssetSymbol'];
  }
  if (
    (profile.id === 'aave-v3-base-weth-usdc' || profile.id === 'aave-v3-ethereum-weth-usdc') &&
    row.kind === 'oracle_assessment'
  ) {
    const role = profile.roles.find(
      (candidate) =>
        candidate.provider === row.provider ||
        candidate.alternativeProviders?.includes(row.provider)
    );
    return role ? [...role.consumerPointers] : null;
  }
  return null;
}
