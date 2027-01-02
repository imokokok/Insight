import { AaveV3Base } from '@aave-dao/aave-address-book';
import { keccak256, toBytes } from 'viem';

import {
  aaveV3EvmMarket,
  aaveV3EvmUnderlyingForSymbol,
  COMPOUND_V3_ARBITRUM_COMET,
  COMPOUND_V3_ARBITRUM_USDC,
  compoundV3ArbitrumAssetForSymbol,
  VENUS_CORE_POOL_COMPTROLLER,
  type AaveV3EvmProtocolId,
} from '../lending/multichainEvmLendingProtocols.ts';

import type { TelegramAssessmentEvidenceContractV3 } from './evidence-contract';

type JsonRecord = Record<string, unknown>;
type V3Observation = TelegramAssessmentEvidenceContractV3['observations'][number];

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

/**
 * The symbol aliases the multichain guard resolves, so the identity binding
 * accepts exactly the same underlying the guard reviewed.
 */
const GUARD_SYMBOL_ALIASES = ['ETH', 'BNB', 'MATIC', 'POL', 'BTC', 'USDC'] as const;

/**
 * Underlyings of one Aave V3 EVM deployment, keyed by every symbol the guard
 * accepts. The same ticker on two chains never resolves to the same address.
 */
function aaveEvmUnderlyings(protocolId: AaveV3EvmProtocolId): Record<string, string> {
  const market = aaveV3EvmMarket(protocolId);
  const underlyings: Record<string, string> = {};
  for (const [symbol, asset] of Object.entries(market.assets)) {
    underlyings[symbol.toUpperCase()] = asset.UNDERLYING.toLowerCase();
  }
  for (const alias of GUARD_SYMBOL_ALIASES) {
    const resolved = aaveV3EvmUnderlyingForSymbol(protocolId, alias);
    if (resolved) underlyings[alias] = resolved;
  }
  return underlyings;
}

// Reviewed Base deployment addresses mirrored from baseLendingProtocols.ts.
// Kept as literals here because that module imports '@/lib/...' aliases which
// the Telegram worker's native node:test loader cannot resolve. A unit test
// pins these literals to the authoritative protocol registry.
const COMPOUND_V3_BASE_COMET = '0xb125e6687d4313864e53df431d5425969c15eb2f';
const COMPOUND_V3_BASE_WETH = '0x4200000000000000000000000000000000000006';
const COMPOUND_V3_BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const MOONWELL_BASE_COMPTROLLER = '0xfbb21d0380bee3312b33c4353c8936a0f13ef26c';
const MOONWELL_BASE_WETH = '0x628ff693426583d9a7fb391e54366292f509d457';
const MOONWELL_BASE_USDC = '0xedc817a28e8b93b03976fbd4a3ddbc9f7d176c22';

// Generic EVM lending markets with a reviewed on-chain deployment identity.
// Only markets listed here may emit identity-bound source descriptors; every
// other generic market stays UNMAPPED and therefore fails closed at the gate.
const GENERIC_BASE_LENDING_DEPLOYMENTS: Readonly<
  Record<
    string,
    {
      chainId: number;
      pool: string;
      /** The contract the parameter read actually touched. */
      contract: string;
      parameterProvider: string;
      method: string;
      schemaVersion: string;
      underlyings: Readonly<Record<string, string>>;
    }
  >
> = {
  'aave-v3-base': {
    chainId: 8453,
    pool: AaveV3Base.POOL.toLowerCase(),
    contract: AaveV3Base.POOL.toLowerCase(),
    parameterProvider: 'on-chain',
    method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
    schemaVersion: 'base-lending-protocol-params-v1',
    underlyings: Object.fromEntries(
      Object.entries(AaveV3Base.ASSETS).map(([symbol, asset]) => [
        symbol.toUpperCase(),
        asset.UNDERLYING.toLowerCase(),
      ])
    ),
  },
  // Polygon and Arbitrum share the same Aave V3 Pool address. The deployment
  // identity is therefore always chain scoped: the pool address alone never
  // identifies the upstream, and parameters of one chain can never stand in
  // for the other.
  'aave-v3-polygon': {
    chainId: 137,
    pool: aaveV3EvmMarket('aave-v3-polygon').pool.toLowerCase(),
    contract: aaveV3EvmMarket('aave-v3-polygon').pool.toLowerCase(),
    parameterProvider: 'aave-live',
    method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
    schemaVersion: 'aave-v3-evm-reserves-v1',
    underlyings: aaveEvmUnderlyings('aave-v3-polygon'),
  },
  'aave-v3-arbitrum': {
    chainId: 42161,
    pool: aaveV3EvmMarket('aave-v3-arbitrum').pool.toLowerCase(),
    contract: aaveV3EvmMarket('aave-v3-arbitrum').pool.toLowerCase(),
    parameterProvider: 'aave-live',
    method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
    schemaVersion: 'aave-v3-evm-reserves-v1',
    underlyings: aaveEvmUnderlyings('aave-v3-arbitrum'),
  },
  'aave-v3-bnb': {
    chainId: 56,
    pool: aaveV3EvmMarket('aave-v3-bnb').pool.toLowerCase(),
    contract: aaveV3EvmMarket('aave-v3-bnb').pool.toLowerCase(),
    parameterProvider: 'aave-live',
    method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
    schemaVersion: 'aave-v3-evm-reserves-v1',
    underlyings: aaveEvmUnderlyings('aave-v3-bnb'),
  },
  'venus-core-bnb': {
    chainId: 56,
    pool: VENUS_CORE_POOL_COMPTROLLER.toLowerCase(),
    contract: VENUS_CORE_POOL_COMPTROLLER.toLowerCase(),
    parameterProvider: 'venus-live',
    method: 'Venus Core Comptroller.markets(address) at pinned block',
    schemaVersion: 'venus-core-bnb-markets-v1',
    underlyings: {
      // BNB Chain wrapped native ETH and native USDC, the assets behind the
      // guard's vETH and vUSDC market entries.
      WETH: '0x2170ed0880ac9a755fd29b2688956bd959f933f8',
      USDC: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
    },
  },
  'compound-v3-base': {
    chainId: 8453,
    pool: COMPOUND_V3_BASE_COMET.toLowerCase(),
    contract: COMPOUND_V3_BASE_COMET.toLowerCase(),
    parameterProvider: 'compound-comet',
    method: 'Compound V3 Comet.getAssetInfoByAddress(address) at pinned block',
    schemaVersion: 'compound-v3-base-comet-v1',
    underlyings: {
      WETH: COMPOUND_V3_BASE_WETH.toLowerCase(),
      USDC: COMPOUND_V3_BASE_USDC.toLowerCase(),
    },
  },
  'compound-v3-arbitrum': {
    chainId: 42161,
    pool: COMPOUND_V3_ARBITRUM_COMET.toLowerCase(),
    contract: COMPOUND_V3_ARBITRUM_COMET.toLowerCase(),
    parameterProvider: 'compound-comet',
    method: 'Compound V3 Comet.getAssetInfoByAddress(address) at pinned block',
    schemaVersion: 'compound-v3-arbitrum-comet-v1',
    underlyings: {
      WETH: (compoundV3ArbitrumAssetForSymbol('WETH') ?? '').toLowerCase(),
      USDC: COMPOUND_V3_ARBITRUM_USDC.toLowerCase(),
    },
  },
  'moonwell-base': {
    chainId: 8453,
    pool: MOONWELL_BASE_COMPTROLLER.toLowerCase(),
    contract: MOONWELL_BASE_COMPTROLLER.toLowerCase(),
    parameterProvider: 'moonwell-market',
    method: 'Moonwell Comptroller.markets(address) at pinned block',
    schemaVersion: 'moonwell-base-markets-v1',
    underlyings: {
      WETH: MOONWELL_BASE_WETH.toLowerCase(),
      USDC: MOONWELL_BASE_USDC.toLowerCase(),
    },
  },
};
const GENERIC_ORACLE_METHOD = 'Insight pre-trade consensus attestation (schema v2)';
const GENERIC_ORACLE_SCHEMA_VERSION = 'insight-pretrade-consensus-v2';
const GENERIC_EVIDENCE_MAX_AGE_SECONDS = 900;

/** True when a protocol has a reviewed, identity-bound deployment registry. */
export function hasGenericBaseLendingDeployment(protocolId: string): boolean {
  return Object.hasOwn(GENERIC_BASE_LENDING_DEPLOYMENTS, protocolId);
}

function resolveGenericBaseLendingIdentity(
  input: JsonRecord,
  deployment: (typeof GENERIC_BASE_LENDING_DEPLOYMENTS)[string]
): {
  marketId: string;
  collateralAssetId: string;
  loanAssetId: string;
} | null {
  const collateralSymbol =
    typeof input.collateralSymbol === 'string' ? input.collateralSymbol.toUpperCase() : null;
  const loanSymbol = typeof input.loanSymbol === 'string' ? input.loanSymbol.toUpperCase() : null;
  if (!collateralSymbol || !loanSymbol) return null;
  const collateral = deployment.underlyings[collateralSymbol];
  const loan = deployment.underlyings[loanSymbol];
  if (!collateral || !loan) return null;
  const prefix = `eip155:${deployment.chainId}`;
  return {
    marketId: `${prefix}/${String(input.protocolId)}:${deployment.pool}:${collateral}:${loan}`,
    collateralAssetId: `${prefix}/erc20:${collateral}`,
    loanAssetId: `${prefix}/erc20:${loan}`,
  };
}

export function genericBaseLendingSourceIdentityMatches(
  observation: V3Observation,
  input: JsonRecord
): boolean {
  const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
  if (protocolId === null) return false;
  const deployment = GENERIC_BASE_LENDING_DEPLOYMENTS[protocolId];
  if (!deployment || input.chainId !== deployment.chainId) return false;
  const identity = resolveGenericBaseLendingIdentity(input, deployment);
  if (!identity) return false;
  const { source } = observation;
  if (
    observation.kind === 'protocol_parameters' &&
    observation.provider === deployment.parameterProvider
  )
    return (
      source.sourceType === 'evm_rpc' &&
      source.sourceId === deployment.parameterProvider &&
      source.contractAddress?.toLowerCase() === deployment.contract &&
      source.method === deployment.method &&
      source.schemaVersion === deployment.schemaVersion &&
      source.marketId === identity.marketId &&
      JSON.stringify(source.assetIds) ===
        JSON.stringify([identity.collateralAssetId, identity.loanAssetId])
    );
  if (
    observation.kind === 'oracle_assessment' &&
    (observation.provider === 'insight-oracle:collateral' ||
      observation.provider === 'insight-oracle:loan')
  ) {
    const expectedAssetId = observation.provider.endsWith(':collateral')
      ? identity.collateralAssetId
      : identity.loanAssetId;
    return (
      source.sourceType === 'signed_attestation' &&
      source.sourceId === observation.provider &&
      source.method === GENERIC_ORACLE_METHOD &&
      source.schemaVersion === GENERIC_ORACLE_SCHEMA_VERSION &&
      source.marketId === identity.marketId &&
      JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId])
    );
  }
  return false;
}

/**
 * Build identity-bound V3 source descriptors for generic EVM lending markets.
 * Descriptors are SOURCE_REPORTED (verification not attempted): they bind the
 * observed protocol parameters and Insight consensus attestations to the exact
 * request without claiming independent replay. Unreviewed markets and missing
 * attestation inputs return null and fail closed as UNMAPPED.
 */
export function buildGenericBaseLendingSourceEvidence(args: {
  input: JsonRecord;
  assessment: JsonRecord;
}): JsonRecord[] | null {
  const { input, assessment } = args;
  const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
  if (protocolId === null) return null;
  const deployment = GENERIC_BASE_LENDING_DEPLOYMENTS[protocolId];
  if (!deployment || input.chainId !== deployment.chainId) return null;
  const identity = resolveGenericBaseLendingIdentity(input, deployment);
  if (!identity) return null;

  const retrievedAt = new Date().toISOString();
  const observedAt = validDate(assessment.evaluatedAt) ?? retrievedAt;
  const verification = {
    method: 'none' as const,
    status: 'not_attempted' as const,
    reference: null,
    independent: false,
  };
  const market = isRecord(assessment.market) ? assessment.market : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const descriptors: JsonRecord[] = [];

  if (market.parameterSource === deployment.parameterProvider) {
    const rawPayload = JSON.stringify({
      protocolId,
      chainId: deployment.chainId,
      targetBlockNumber: scope.targetBlockNumber ?? null,
      collateralSymbol: input.collateralSymbol,
      loanSymbol: input.loanSymbol,
      maxLtv: market.maxLtv ?? null,
      liquidationLtv: market.liquidationLtv ?? null,
    });
    descriptors.push({
      kind: 'protocol_parameters',
      provider: deployment.parameterProvider,
      retrievedAt,
      observedAt,
      source: {
        sourceType: 'evm_rpc',
        sourceId: deployment.parameterProvider,
        endpoint: null,
        contractAddress: deployment.contract,
        method: deployment.method,
        schemaVersion: deployment.schemaVersion,
        marketId: identity.marketId,
        assetIds: [identity.collateralAssetId, identity.loanAssetId],
      },
      rawPayload,
      payloadLocator: null,
      payloadDigest: keccak256(toBytes(rawPayload)),
      maxAgeSeconds: GENERIC_EVIDENCE_MAX_AGE_SECONDS,
      verification,
    });
  }

  const oracleChecks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : {};
  for (const name of ['collateral', 'loan'] as const) {
    const check = oracleChecks[name];
    if (!isRecord(check)) continue;
    if (typeof check.attestationUid !== 'string' || typeof check.attester !== 'string') continue;
    const provider = `insight-oracle:${name}`;
    const assetId = name === 'collateral' ? identity.collateralAssetId : identity.loanAssetId;
    const rawPayload = JSON.stringify({
      protocolId,
      chainId: deployment.chainId,
      leg: name,
      assetSymbol: name === 'collateral' ? input.collateralSymbol : input.loanSymbol,
      assetId,
      verdict: check.verdict ?? null,
      maxDeviationPct: check.maxDeviationPct ?? null,
      staleDataRisk: check.staleDataRisk ?? null,
      participantCount: check.participantCount ?? null,
      attestationUid: check.attestationUid,
      attester: check.attester,
    });
    descriptors.push({
      kind: 'oracle_assessment',
      provider,
      retrievedAt,
      observedAt,
      source: {
        sourceType: 'signed_attestation',
        sourceId: provider,
        endpoint: null,
        contractAddress: null,
        method: GENERIC_ORACLE_METHOD,
        schemaVersion: GENERIC_ORACLE_SCHEMA_VERSION,
        marketId: identity.marketId,
        assetIds: [assetId],
      },
      rawPayload,
      payloadLocator: null,
      payloadDigest: keccak256(toBytes(rawPayload)),
      maxAgeSeconds: GENERIC_EVIDENCE_MAX_AGE_SECONDS,
      verification,
    });
  }
  return descriptors.length > 0 ? descriptors : null;
}
