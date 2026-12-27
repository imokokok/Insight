import { AaveV3Base } from '@aave-dao/aave-address-book';
import { keccak256, toBytes } from 'viem';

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

// Generic EVM lending markets with a reviewed on-chain deployment identity.
// Only markets listed here may emit identity-bound source descriptors; every
// other generic market stays UNMAPPED and therefore fails closed at the gate.
const GENERIC_BASE_LENDING_DEPLOYMENTS: Readonly<
  Record<
    string,
    {
      chainId: number;
      pool: string;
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
};
const GENERIC_ORACLE_METHOD = 'Insight pre-trade consensus attestation (schema v2)';
const GENERIC_ORACLE_SCHEMA_VERSION = 'insight-pretrade-consensus-v2';
const GENERIC_EVIDENCE_MAX_AGE_SECONDS = 900;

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
      source.contractAddress?.toLowerCase() === deployment.pool &&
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
        contractAddress: deployment.pool,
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
