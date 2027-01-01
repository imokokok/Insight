import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';
import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import {
  HYPERCORE_L1_READ,
  HYPERCORE_RESERVE_METHOD,
  HYPERCORE_RESERVE_SCHEMA,
} from '../hypercore/hypercoreEvmEvidence.ts';
import { parseHypercoreEarnAssetRef } from '../hypercore/hypercoreReviewedMarkets.ts';
import {
  JUPITER_LEND_BORROW_MARKETS,
  JUPITER_LEND_CLUSTER,
  JUPITER_LEND_EARN_MARKETS,
} from '../lending/jupiterLendReviewedMarkets.ts';
import { SPARKLEND_ETHEREUM_MARKET } from '../lending/multichainEvmLendingProtocols.ts';
import { XYZ_REFERENCES } from '../perps/perpBenchmarks.ts';
import { isXyzMacroAsset } from '../perps/xyzMacroMarkets.ts';

import {
  buildEvidenceBindingDiagnostics,
  evidenceBindingError,
} from './evidence-binding-diagnostics.ts';
import {
  genericBaseLendingSourceIdentityMatches,
  hasGenericBaseLendingDeployment,
} from './genericLendingEvidence.ts';
import { krakenBenchmarkProvider } from './kraken-benchmark.ts';
import {
  aaveBenchmarkIdentityMatches,
  dexProfileSourceIdentityMatches,
  hasReviewedReplayRow,
  reviewedAaveBenchmarkFamily,
  reviewedConsumerPointers,
  reviewedProfileCoverage,
} from './reviewed-evidence-profiles.ts';
import { SOLANA_KAMINO_PILOT_IDENTITY } from './solana-kamino-identity.ts';

const isoDateTime = z.string().datetime({ offset: true });

const TelegramAssessmentEvidenceContractV2Schema = z
  .object({
    schema: z.literal('insight.telegram-assessment-evidence.v2'),
    version: z.literal(2),
    requestHash: z.string().regex(/^0x[\da-f]{64}$/i),
    request: z.record(z.string(), z.unknown()),
    evaluatedAt: isoDateTime,
    inputSources: z
      .array(
        z
          .object({
            path: z.string().min(1).max(120),
            kind: z.enum(['user_declared', 'user_selected', 'reviewed_configuration']),
          })
          .strict()
      )
      .min(1)
      .max(32),
    observations: z
      .array(
        z
          .object({
            kind: z.enum([
              'protocol_parameters',
              'oracle_assessment',
              'venue_market',
              'onchain_quote',
              'account_state',
            ]),
            provider: z.string().min(1).max(100),
            status: z.enum(['observed', 'unavailable']),
            retrievedAt: isoDateTime,
            observedAt: isoDateTime.nullable(),
            freshnessSeconds: z.number().finite().nonnegative().nullable(),
            chain: z
              .object({
                chainId: z.number().int().nonnegative(),
                blockNumber: z
                  .string()
                  .regex(/^(0|[1-9][0-9]*)$/)
                  .nullable(),
                blockHash: z
                  .string()
                  .regex(/^0x[\da-f]{64}$/i)
                  .nullable(),
                readWindow: z
                  .object({
                    startBlock: z
                      .string()
                      .regex(/^(0|[1-9][0-9]*)$/)
                      .nullable(),
                    endBlock: z
                      .string()
                      .regex(/^(0|[1-9][0-9]*)$/)
                      .nullable(),
                  })
                  .strict()
                  .nullable(),
              })
              .strict()
              .nullable(),
            attestation: z
              .object({
                uid: z.string().min(1).max(200),
                attester: z.string().min(1).max(200),
              })
              .strict()
              .nullable(),
          })
          .strict()
      )
      .min(1)
      .max(24),
    accountState: z.enum(['not_read', 'public_read', 'unavailable']),
    transactionAuthority: z.literal('none'),
  })
  .strict();

type TelegramAssessmentEvidenceContractV2 = z.infer<
  typeof TelegramAssessmentEvidenceContractV2Schema
>;

const TelegramEvidenceStatusSchema = z.enum([
  'VERIFIED',
  'SOURCE_REPORTED',
  'UNAVAILABLE',
  'STALE',
  'UNMAPPED',
  'CONFLICT',
]);
export type TelegramAssessmentEvidenceStatus = z.infer<typeof TelegramEvidenceStatusSchema>;

function isSafeEvidenceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      ![...url.searchParams.keys()].some((key) =>
        /token|secret|signature|authorization|api[_-]?key/i.test(key)
      )
    );
  } catch {
    return false;
  }
}

const TelegramEvidenceSourceSchema = z
  .object({
    sourceType: z.enum(['http_api', 'evm_rpc', 'solana_rpc', 'signed_attestation', 'unknown']),
    sourceId: z.string().min(1).max(100),
    endpoint: z.string().url().max(512).refine(isSafeEvidenceUrl).nullable(),
    contractAddress: z.string().min(1).max(160).nullable(),
    method: z.string().min(1).max(160).nullable(),
    schemaVersion: z.string().min(1).max(80).nullable(),
    marketId: z.string().min(1).max(256).nullable(),
    assetIds: z.array(z.string().min(1).max(256)).max(16),
  })
  .strict();

const TelegramEvidenceRawPayloadSchema = z
  .object({
    locator: z.string().url().max(512).refine(isSafeEvidenceUrl).nullable(),
    payload: z.string().min(1).max(8_192).nullable(),
    digestAlgorithm: z.literal('keccak256'),
    digest: z
      .string()
      .regex(/^0x[\da-f]{64}$/i)
      .nullable(),
  })
  .strict()
  .refine(
    (value) =>
      (value.payload !== null && value.digest !== null) ||
      (value.payload === null &&
        (value.digest === null || (value.digest !== null && value.locator !== null)))
  );

const TelegramEvidenceVerificationSchema = z
  .object({
    method: z.enum([
      'none',
      'chain_state_replay',
      'api_payload_replay',
      'independent_benchmark',
      'provider_attestation',
    ]),
    status: z.enum(['not_attempted', 'passed', 'failed']),
    reference: z.string().min(1).max(512).nullable(),
    independent: z.boolean(),
  })
  .strict();

const TelegramEvidenceV3ObservationSchema =
  TelegramAssessmentEvidenceContractV2Schema.shape.observations.element
    .extend({
      status: TelegramEvidenceStatusSchema,
      source: TelegramEvidenceSourceSchema,
      rawEvidence: TelegramEvidenceRawPayloadSchema,
      maxAgeSeconds: z
        .number()
        .int()
        .nonnegative()
        .max(30 * 86_400)
        .nullable(),
      verification: TelegramEvidenceVerificationSchema,
      requiredForAllow: z.boolean(),
      // Optional for backward compatibility with already-signed v3 contracts;
      // validV3Contract requires it on every verdict-relevant observation.
      consumers: z
        .array(z.string().regex(/^\/(?:input|callerPolicy)(?:\/[^/]+)*$/))
        .min(1)
        .max(16)
        .optional(),
    })
    .strict();

const TelegramAssessmentEvidenceContractV3Schema =
  TelegramAssessmentEvidenceContractV2Schema.extend({
    schema: z.literal('insight.telegram-assessment-evidence.v3'),
    version: z.literal(3),
    observations: z.array(TelegramEvidenceV3ObservationSchema).min(1).max(24),
  }).strict();

export const TelegramAssessmentEvidenceContractSchema = z.union([
  TelegramAssessmentEvidenceContractV3Schema,
  TelegramAssessmentEvidenceContractV2Schema,
]);

export type TelegramAssessmentEvidenceContractV3 = z.infer<
  typeof TelegramAssessmentEvidenceContractV3Schema
>;
export type TelegramAssessmentEvidenceContract = z.infer<
  typeof TelegramAssessmentEvidenceContractSchema
>;

const TelegramAssessmentSourceEvidenceInputSchema = z
  .object({
    kind: TelegramAssessmentEvidenceContractV2Schema.shape.observations.element.shape.kind,
    provider: z.string().min(1).max(100),
    retrievedAt: isoDateTime,
    observedAt: isoDateTime.nullable(),
    source: TelegramEvidenceSourceSchema,
    rawPayload: z.string().min(1).max(8_192).nullable(),
    payloadLocator: z.string().url().max(512).refine(isSafeEvidenceUrl).nullable(),
    payloadDigest: z
      .string()
      .regex(/^0x[\da-f]{64}$/i)
      .nullable(),
    maxAgeSeconds: z
      .number()
      .int()
      .nonnegative()
      .max(30 * 86_400)
      .nullable(),
    verification: TelegramEvidenceVerificationSchema,
  })
  .strict()
  .refine(
    (value) =>
      (value.rawPayload !== null && value.payloadDigest !== null) ||
      (value.rawPayload === null && (value.payloadDigest === null || value.payloadLocator !== null))
  );

const REQUIRED_FOR_ALLOW_KINDS = new Set([
  'protocol_parameters',
  'oracle_assessment',
  'venue_market',
  'onchain_quote',
]);

/** Registered candidate perp venue providers. None has identity-bound replay yet. */
const PERP_ADAPTER_VENUE_PROVIDERS = new Set([
  'lighter-orderbook-api',
  'hyperliquid-info-api',
  'aster-fapi',
]);
const MAX_INLINE_EVIDENCE_BYTES = 24 * 1_024;

/** Resolve the reviewed benchmark family actually present in Aave oracle rows. */
function aaveBenchmarkProvidersFromRows(
  rows: TelegramAssessmentEvidenceContractV3['observations']
): [string, string] | [] {
  const families = new Set(
    rows
      .map((row) => reviewedAaveBenchmarkFamily(row.provider))
      .filter((family): family is 'redstone' | 'kraken' => family !== null)
  );
  if (families.size !== 1) return [];
  const [family] = [...families];
  if (family === 'redstone')
    return ['redstone-primary-prod:collateral', 'redstone-primary-prod:loan'];
  return [krakenBenchmarkProvider('collateral'), krakenBenchmarkProvider('loan')];
}

function hasCompleteCriticalObservationCoverage(
  contract: TelegramAssessmentEvidenceContractV3
): boolean {
  const reviewed = reviewedProfileCoverage(contract);
  if (reviewed !== null) return reviewed;
  const scenario = contract.request.scenario;
  const input = isRecord(contract.request.input) ? contract.request.input : {};
  const criticalRows = contract.observations.filter((row) =>
    REQUIRED_FOR_ALLOW_KINDS.has(row.kind)
  );
  const rowsOfKind = (kind: TelegramAssessmentEvidenceContractV3['observations'][number]['kind']) =>
    criticalRows.filter((row) => row.kind === kind);
  const hasExactProviders = (
    kind: TelegramAssessmentEvidenceContractV3['observations'][number]['kind'],
    providers: string[]
  ) => {
    const rows = rowsOfKind(kind);
    return (
      rows.length === providers.length &&
      providers.every((provider) => rows.filter((row) => row.provider === provider).length === 1)
    );
  };

  if (scenario === 'base_lending') {
    if (typeof input.protocolId !== 'string') return false;
    const isAavePilot = input.protocolId === 'aave-v3-ethereum';
    const isAaveBasePilot = input.protocolId === 'aave-v3-base';
    const isSparkPilot = input.protocolId === 'spark-lend-ethereum';
    const isKaminoPilot = input.protocolId === 'kamino-lend-main-usdc';
    const aaveOraclePrefix =
      isAaveBasePilot &&
      criticalRows.some(
        (row) => row.kind === 'oracle_assessment' && row.provider.startsWith('aave-v3-base-oracle:')
      )
        ? 'aave-v3-base-oracle'
        : isAavePilot
          ? 'aave-v3-ethereum-oracle'
          : null;
    const oracleProviders = [
      ...(isKaminoPilot
        ? ['kamino-main-usdc-reserve:cached-price', 'coinbase-public-trades:usdc']
        : isSparkPilot
          ? [
              'sparklend-ethereum-oracle:collateral',
              'sparklend-ethereum-oracle:loan',
              'coinbase-public-trades:collateral',
              'coinbase-public-trades:loan',
            ]
          : aaveOraclePrefix
            ? [
                `${aaveOraclePrefix}:collateral`,
                `${aaveOraclePrefix}:loan`,
                ...aaveBenchmarkProvidersFromRows(rowsOfKind('oracle_assessment')),
              ]
            : ['insight-oracle:collateral', 'insight-oracle:loan']),
    ];
    return (
      criticalRows.length === oracleProviders.length + 1 &&
      rowsOfKind('protocol_parameters').length === 1 &&
      hasExactProviders('oracle_assessment', oracleProviders)
    );
  }

  if (scenario === 'hyperliquid_perps') {
    const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
    const venueRows = rowsOfKind('venue_market');
    const oracleRows = rowsOfKind('oracle_assessment');
    const legacyCoverage =
      venueRows.some((row) => row.provider === protocolId) &&
      hasExactProviders('oracle_assessment', ['insight-oracle:collateral', 'insight-oracle:loan']);
    // Adapter-backed candidates bind the venue source directly; a missing
    // independent benchmark may legitimately leave no oracle observation, but
    // it can never make the route allow-eligible (see summarize...).
    const adapterCoverage =
      venueRows.some((row) => PERP_ADAPTER_VENUE_PROVIDERS.has(row.provider)) &&
      oracleRows.length <= 1;
    return (
      protocolId !== null &&
      (legacyCoverage || adapterCoverage) &&
      criticalRows.every((row) => row.kind === 'venue_market' || row.kind === 'oracle_assessment')
    );
  }

  if (scenario === 'dex_swap') {
    return criticalRows.length === 1 && rowsOfKind('onchain_quote').length === 1;
  }

  return false;
}

export function hasRequiredTelegramEvidenceCoverage(value: unknown): boolean {
  const parsed = TelegramAssessmentEvidenceContractV3Schema.safeParse(value);
  return parsed.success && hasCompleteCriticalObservationCoverage(parsed.data);
}

export type TelegramAssessmentEvidenceReview = {
  status: TelegramAssessmentEvidenceStatus;
  allowEligible: boolean;
  required: number;
  verified: number;
  reasons: Array<{
    provider: string;
    marketId: string | null;
    status: TelegramAssessmentEvidenceStatus;
  }>;
};

type Scenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sourceIdentityMatchesRequest(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  request: JsonRecord
): boolean {
  const input = isRecord(request.input) ? request.input : {};
  const { source } = observation;
  const dexIdentity = dexProfileSourceIdentityMatches(observation, input);
  if (dexIdentity !== null) return dexIdentity;
  const aaveBenchmarkIdentity = aaveBenchmarkIdentityMatches(observation, input);
  if (aaveBenchmarkIdentity !== null) return aaveBenchmarkIdentity;
  const weth = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase();
  const usdc = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase();
  const aaveMarketId = `eip155:1/aave-v3:${AaveV3Ethereum.POOL.toLowerCase()}:${weth}:${usdc}`;
  const baseWeth = AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase();
  const baseUsdc = AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase();
  const aaveBaseMarketId = `eip155:8453/aave-v3:${AaveV3Base.POOL.toLowerCase()}:${baseWeth}:${baseUsdc}`;
  if (isKaminoUsdcRequest(input)) return kaminoSourceIdentityMatches(observation);
  if (input.protocolId === 'hypercore-earn')
    return hypercoreEarnSourceIdentityMatches(observation, input);
  if (input.protocolId === 'morpho-blue-ethereum')
    return morphoBlueSourceIdentityMatches(observation, input);
  if (
    input.protocolId === 'jupiter-lend-earn-solana' ||
    input.protocolId === 'jupiter-lend-borrow-solana'
  )
    return jupiterLendSourceIdentityMatches(observation, input);
  if (isSparkWethUsdcRequest(input)) return sparkSourceIdentityMatches(observation);
  if (isAaveWethUsdcRequest(input) && source.marketId === aaveMarketId) {
    return aaveSourceIdentityMatches(observation, {
      chainId: 1,
      pool: AaveV3Ethereum.POOL,
      oracle: AaveV3Ethereum.ORACLE,
      weth,
      usdc,
    });
  }
  if (isAaveBaseWethUsdcRequest(input) && source.marketId === aaveBaseMarketId) {
    return aaveSourceIdentityMatches(observation, {
      chainId: 8453,
      pool: AaveV3Base.POOL,
      oracle: AaveV3Base.ORACLE,
      weth: baseWeth,
      usdc: baseUsdc,
    });
  }
  // Generic lending requests do not carry explicit marketId/assetIds; keep the
  // selected-identity path for callers that supply them explicitly.
  if (
    typeof input.protocolId === 'string' &&
    hasGenericBaseLendingDeployment(input.protocolId) &&
    (typeof input.marketId !== 'string' || !Array.isArray(input.assetIds))
  )
    return genericBaseLendingSourceIdentityMatches(observation, input);
  if (request.scenario === 'hyperliquid_perps')
    return perpSourceIdentityMatches(observation, input);
  return selectedSourceIdentityMatches(observation, input);
}

function perpSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  input: JsonRecord
): boolean {
  const { source } = observation;
  const asset = typeof input.assetSymbol === 'string' ? input.assetSymbol.toUpperCase() : null;
  const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
  if (asset === null || protocolId === null || source.marketId === null) return false;

  if (observation.kind === 'venue_market') {
    if (!PERP_ADAPTER_VENUE_PROVIDERS.has(observation.provider)) return false;
    if (protocolId === 'hyperliquid-hip3-perps-mainnet') {
      return (
        isXyzMacroAsset(asset) &&
        observation.provider === 'hyperliquid-info-api' &&
        source.marketId.startsWith(`xyz:perp:xyz:${asset}:`) &&
        source.assetIds.includes(`xyz:asset:${asset}`)
      );
    }
    const provider =
      protocolId === 'lighter-perps-mainnet'
        ? 'lighter-orderbook-api'
        : protocolId === 'aster-perps-bnb-mainnet'
          ? 'aster-fapi'
          : 'hyperliquid-info-api';
    return (
      observation.provider === provider &&
      source.marketId.includes(asset) &&
      source.assetIds.some((id) => id === `${provider.split('-')[0]}:asset:${asset}`)
    );
  }

  if (observation.kind === 'oracle_assessment') {
    const expected =
      protocolId === 'hyperliquid-hip3-perps-mainnet' && isXyzMacroAsset(asset)
        ? {
            provider: XYZ_REFERENCES[asset].provider,
            marketId: XYZ_REFERENCES[asset].marketId,
            assetIds: [...XYZ_REFERENCES[asset].assetIds],
          }
        : asset === 'HYPE'
          ? {
              provider: 'coingecko-simple-price:hyperliquid',
              marketId: 'coingecko:asset:hyperliquid',
              assetIds: ['coingecko:asset:hyperliquid'],
            }
          : {
              provider: `coinbase-exchange-ticker:${asset}-USD`,
              marketId: `coinbase:spot:${asset}-USD`,
              assetIds: [`coinbase:product:${asset}-USD`],
            };
    return (
      observation.provider === expected.provider &&
      source.marketId === expected.marketId &&
      JSON.stringify(source.assetIds) === JSON.stringify(expected.assetIds)
    );
  }
  return false;
}

const MORPHO_BLUE_ETHEREUM_DEPLOYMENT = '0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb';
const MORPHO_BLUE_ETHEREUM_METHOD =
  'eth_call idToMarketParams(bytes32) + market(bytes32) at pinned block';

function morphoBlueSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  input: JsonRecord
): boolean {
  const { source } = observation;
  const marketId = typeof input.marketId === 'string' ? input.marketId.toLowerCase() : null;
  if (
    marketId === null ||
    observation.kind !== 'protocol_parameters' ||
    observation.provider !== 'morpho-blue-ethereum-rpc'
  )
    return false;
  const assetPattern = /^eip155:1\/erc20:0x[\da-f]{40}$/;
  return (
    source.sourceType === 'evm_rpc' &&
    source.contractAddress?.toLowerCase() === MORPHO_BLUE_ETHEREUM_DEPLOYMENT &&
    source.method === MORPHO_BLUE_ETHEREUM_METHOD &&
    source.schemaVersion === 'morpho-blue-market-v1' &&
    source.marketId === `eip155:1/morpho-blue:${MORPHO_BLUE_ETHEREUM_DEPLOYMENT}:${marketId}` &&
    source.assetIds.length === 2 &&
    new Set(source.assetIds).size === 2 &&
    source.assetIds.every((id) => assetPattern.test(id))
  );
}

function hypercoreEarnSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  input: JsonRecord
): boolean {
  const { source } = observation;
  if (
    observation.kind !== 'protocol_parameters' ||
    observation.provider !== 'hypercore-l1-read-precompile' ||
    source.sourceType !== 'evm_rpc' ||
    source.sourceId !== 'hypercore-l1-read-precompile'
  )
    return false;
  const asset =
    typeof input.assetMint === 'string' ? parseHypercoreEarnAssetRef(input.assetMint) : null;
  const tokenIndex = typeof input.tokenIndex === 'string' ? input.tokenIndex : null;
  if (asset === null || tokenIndex === null) return false;
  const marketId = `hypercore:hyperliquid-l1/earn:${asset}:${tokenIndex}`;
  return (
    source.contractAddress?.toLowerCase() === HYPERCORE_L1_READ.borrowLendReserveState &&
    source.method === HYPERCORE_RESERVE_METHOD &&
    source.schemaVersion === HYPERCORE_RESERVE_SCHEMA &&
    source.marketId === marketId &&
    JSON.stringify(source.assetIds) ===
      JSON.stringify([`hypercore:hyperliquid-l1/token:${tokenIndex}:${asset}`])
  );
}

function jupiterLendSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  input: JsonRecord
): boolean {
  const { source } = observation;
  if (
    observation.kind !== 'protocol_parameters' ||
    observation.provider !== 'jupiter-lend-api' ||
    source.sourceType !== 'http_api' ||
    source.sourceId !== 'jupiter-lend-api'
  )
    return false;
  let endpoint: URL;
  try {
    endpoint = new URL(source.endpoint ?? '');
  } catch {
    return false;
  }
  if (endpoint.origin !== 'https://api.jup.ag') return false;
  if (input.protocolId === 'jupiter-lend-earn-solana') {
    const assetMint = typeof input.assetMint === 'string' ? input.assetMint : null;
    const market = assetMint === null ? null : (JUPITER_LEND_EARN_MARKETS[assetMint] ?? null);
    if (!market || assetMint === null) return false;
    return (
      endpoint.pathname === '/lend/v1/earn/tokens' &&
      source.method ===
        `GET https://api.jup.ag/lend/v1/earn/tokens reserve ${market.marketId} on Solana ${JUPITER_LEND_CLUSTER}` &&
      source.schemaVersion === 'jupiter-lend-earn-v1' &&
      source.marketId === `${JUPITER_LEND_CLUSTER}/jupiter-lend-earn:${assetMint}` &&
      JSON.stringify(source.assetIds) ===
        JSON.stringify([
          `solana:${JUPITER_LEND_CLUSTER}/token:${market.assetMint}`,
          `solana:${JUPITER_LEND_CLUSTER}/token:${market.shareMint}`,
        ])
    );
  }
  const vaultId = typeof input.vaultId === 'string' ? input.vaultId : null;
  const vault = vaultId === null ? null : (JUPITER_LEND_BORROW_MARKETS[vaultId] ?? null);
  if (!vault || vaultId === null) return false;
  return (
    endpoint.pathname === '/lend/v1/borrow/vaults' &&
    endpoint.searchParams.get('market') === vault.market &&
    source.method ===
      `GET https://api.jup.ag/lend/v1/borrow/vaults?market=${vault.market} vault ${vault.vaultId} on Solana ${JUPITER_LEND_CLUSTER}` &&
    source.schemaVersion === 'jupiter-lend-borrow-v1' &&
    source.marketId === `${JUPITER_LEND_CLUSTER}/jupiter-lend-borrow:${vault.market}:${vaultId}` &&
    JSON.stringify(source.assetIds) ===
      JSON.stringify([
        `solana:${JUPITER_LEND_CLUSTER}/token:${vault.collateralMint}`,
        `solana:${JUPITER_LEND_CLUSTER}/token:${vault.debtMint}`,
      ])
  );
}

function isKaminoUsdcRequest(input: JsonRecord): boolean {
  return (
    input.protocolId === 'kamino-lend-main-usdc' &&
    input.chainId === 0 &&
    input.action === 'supply' &&
    typeof input.collateralSymbol === 'string' &&
    input.collateralSymbol.toUpperCase() === 'USDC' &&
    typeof input.loanSymbol === 'string' &&
    input.loanSymbol.toUpperCase() === 'USDC'
  );
}

function kaminoSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  const { source } = observation;
  const expectedMarketId = `solana:${SOLANA_KAMINO_PILOT_IDENTITY.genesisHash}/kamino-lend:${SOLANA_KAMINO_PILOT_IDENTITY.marketAddress}:${SOLANA_KAMINO_PILOT_IDENTITY.reserveAddress}`;
  const expectedAssetId = `solana:${SOLANA_KAMINO_PILOT_IDENTITY.genesisHash}/spl-token:${SOLANA_KAMINO_PILOT_IDENTITY.usdcMint}`;
  const assetIdentityMatches =
    JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId]);
  if (
    observation.provider === 'kamino-main-usdc-reserve' ||
    observation.provider === 'kamino-main-usdc-reserve:cached-price'
  ) {
    return (
      source.marketId === expectedMarketId &&
      assetIdentityMatches &&
      source.sourceType === 'solana_rpc' &&
      source.contractAddress === SOLANA_KAMINO_PILOT_IDENTITY.programId &&
      source.method ===
        'finalized getMultipleAccounts; fixed-layout account-byte identity and replay' &&
      source.schemaVersion === 'kamino-klend-reserve-main-usdc-v1' &&
      (observation.provider !== 'kamino-main-usdc-reserve' ||
        observation.kind === 'protocol_parameters') &&
      (observation.provider !== 'kamino-main-usdc-reserve:cached-price' ||
        observation.kind === 'oracle_assessment')
    );
  }
  if (observation.provider !== 'coinbase-public-trades:usdc') return false;
  let endpoint: URL;
  try {
    endpoint = new URL(source.endpoint ?? '');
  } catch {
    return false;
  }
  const start = endpoint.searchParams.get('start');
  const end = endpoint.searchParams.get('end');
  return (
    assetIdentityMatches &&
    observation.kind === 'oracle_assessment' &&
    source.sourceType === 'http_api' &&
    endpoint.origin === 'https://api.coinbase.com' &&
    endpoint.pathname === '/api/v3/brokerage/market/products/USDC-USD/ticker' &&
    start !== null &&
    /^(0|[1-9][0-9]*)$/.test(start) &&
    end !== null &&
    /^(0|[1-9][0-9]*)$/.test(end) &&
    Number(end) >= Number(start) &&
    Number(end) - Number(start) <= MAX_COINBASE_WINDOW_SECONDS &&
    endpoint.searchParams.get('limit') === '5' &&
    source.method === 'GET public USDC-USD market trades; bounded 60 second window' &&
    source.schemaVersion === 'coinbase-public-market-trades-v1' &&
    source.marketId === 'coinbase:spot:USDC-USD'
  );
}

const MAX_COINBASE_WINDOW_SECONDS = 60;

function isSparkWethUsdcRequest(input: JsonRecord): boolean {
  return (
    input.protocolId === 'spark-lend-ethereum' &&
    input.chainId === 1 &&
    typeof input.collateralSymbol === 'string' &&
    input.collateralSymbol.toUpperCase() === 'WETH' &&
    typeof input.loanSymbol === 'string' &&
    input.loanSymbol.toUpperCase() === 'USDC'
  );
}

function isAaveWethUsdcRequest(input: JsonRecord): boolean {
  return input.protocolId === 'aave-v3-ethereum' && input.chainId === 1 && isWethUsdcPair(input);
}

function isAaveBaseWethUsdcRequest(input: JsonRecord): boolean {
  return input.protocolId === 'aave-v3-base' && input.chainId === 8453 && isWethUsdcPair(input);
}

function isWethUsdcPair(input: JsonRecord): boolean {
  return (
    typeof input.collateralSymbol === 'string' &&
    input.collateralSymbol.toUpperCase() === 'WETH' &&
    typeof input.loanSymbol === 'string' &&
    input.loanSymbol.toUpperCase() === 'USDC'
  );
}

function sparkSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  const { source } = observation;
  const sparkWeth = SPARKLEND_ETHEREUM_MARKET.weth;
  const sparkUsdc = SPARKLEND_ETHEREUM_MARKET.usdc;
  const sparkMarketId = `eip155:1/sparklend:${SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider}:${SPARKLEND_ETHEREUM_MARKET.pool}:${sparkWeth}:${sparkUsdc}`;
  const wethId = `eip155:1/erc20:${sparkWeth}`;
  const usdcId = `eip155:1/erc20:${sparkUsdc}`;

  if (observation.provider === 'sparklend-ethereum-pool')
    return (
      observation.kind === 'protocol_parameters' &&
      source.marketId === sparkMarketId &&
      source.sourceType === 'evm_rpc' &&
      source.contractAddress?.toLowerCase() === SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider &&
      source.method ===
        'PoolAddressesProvider.getPool/getPriceOracle/getMarketId; Pool.getReservesList/getConfiguration' &&
      source.schemaVersion === 'sparklend-ethereum-pool-config-v1' &&
      JSON.stringify(source.assetIds) === JSON.stringify([wethId, usdcId])
    );
  if (
    observation.provider === 'sparklend-ethereum-oracle:collateral' ||
    observation.provider === 'sparklend-ethereum-oracle:loan'
  ) {
    const expectedAssetId = observation.provider.endsWith(':collateral') ? wethId : usdcId;
    return (
      observation.kind === 'oracle_assessment' &&
      source.marketId === sparkMarketId &&
      source.sourceType === 'evm_rpc' &&
      source.contractAddress?.toLowerCase() === SPARKLEND_ETHEREUM_MARKET.oracle &&
      source.method ===
        'AaveOracle source + Aggor round/quorum or FixedPriceOracle answer; pinned WETH9 code hash' &&
      source.schemaVersion === 'sparklend-ethereum-oracle-source-v1' &&
      JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId])
    );
  }
  if (
    observation.provider === 'coinbase-public-trades:collateral' ||
    observation.provider === 'coinbase-public-trades:loan'
  )
    return coinbaseSparkSourceIdentityMatches(observation, wethId, usdcId);
  return false;
}

function coinbaseSparkSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  wethId: string,
  usdcId: string
): boolean {
  const { source } = observation;
  const collateral = observation.provider.endsWith(':collateral');
  const expectedProductId = collateral ? 'ETH-USD' : 'USDC-USD';
  const expectedMarketId = collateral
    ? 'coinbase:spot:ETH-USD:canonical-weth9-1-to-1'
    : 'coinbase:spot:USDC-USD';
  const expectedAssetId = collateral ? wethId : usdcId;
  let endpoint: URL;
  try {
    endpoint = new URL(source.endpoint ?? '');
  } catch {
    return false;
  }
  const path = `/api/v3/brokerage/market/products/${expectedProductId}/ticker`;
  const start = endpoint.searchParams.get('start');
  const end = endpoint.searchParams.get('end');
  const limit = endpoint.searchParams.get('limit');
  return (
    observation.kind === 'oracle_assessment' &&
    source.sourceType === 'http_api' &&
    endpoint.origin === 'https://api.coinbase.com' &&
    endpoint.pathname === path &&
    start !== null &&
    /^(0|[1-9][0-9]*)$/.test(start) &&
    end !== null &&
    /^(0|[1-9][0-9]*)$/.test(end) &&
    Number(end) >= Number(start) &&
    Number(end) - Number(start) <= 150 &&
    limit === '5' &&
    source.method === 'GET public market trades; bounded Unix time window' &&
    source.schemaVersion === 'coinbase-public-market-trades-v1' &&
    source.marketId === expectedMarketId &&
    JSON.stringify(source.assetIds) === JSON.stringify([expectedAssetId])
  );
}

type AaveIdentity = {
  chainId: number;
  pool: string;
  oracle: string;
  weth: string;
  usdc: string;
};

function aaveSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  identity: AaveIdentity
): boolean {
  const { source } = observation;
  const { chainId, pool, oracle } = identity;
  const wethId = `eip155:${chainId}/erc20:${identity.weth}`;
  const usdcId = `eip155:${chainId}/erc20:${identity.usdc}`;
  const prefix = `aave-v3-${chainId === 1 ? 'ethereum' : 'base'}`;
  if (observation.provider === `${prefix}-pool`)
    return (
      observation.kind === 'protocol_parameters' &&
      source.contractAddress !== null &&
      source.contractAddress.toLowerCase() === pool.toLowerCase() &&
      JSON.stringify(source.assetIds) === JSON.stringify([wethId, usdcId])
    );
  if (observation.provider === `${prefix}-oracle:collateral`)
    return (
      observation.kind === 'oracle_assessment' &&
      source.contractAddress !== null &&
      source.contractAddress.toLowerCase() === oracle.toLowerCase() &&
      JSON.stringify(source.assetIds) === JSON.stringify([wethId])
    );
  if (observation.provider === `${prefix}-oracle:loan`)
    return (
      observation.kind === 'oracle_assessment' &&
      source.contractAddress !== null &&
      source.contractAddress.toLowerCase() === oracle.toLowerCase() &&
      JSON.stringify(source.assetIds) === JSON.stringify([usdcId])
    );
  if (observation.provider === 'redstone-primary-prod:collateral')
    return redstoneAaveSourceIdentityMatches(observation, wethId);
  if (observation.provider === 'redstone-primary-prod:loan')
    return redstoneAaveSourceIdentityMatches(observation, usdcId);
  return false;
}

function redstoneAaveSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  assetId: string
): boolean {
  const { source } = observation;
  return (
    observation.kind === 'oracle_assessment' &&
    source.sourceType === 'signed_attestation' &&
    source.endpoint === 'https://oracle-gateway.a.redstone.finance' &&
    source.method === 'signed data packages / median' &&
    source.schemaVersion === 'redstone-primary-prod-signed-packages-v1' &&
    JSON.stringify(source.assetIds) === JSON.stringify([assetId])
  );
}

function selectedSourceIdentityMatches(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  input: JsonRecord
): boolean {
  const { source } = observation;
  const selectedMarketId =
    typeof input.marketId === 'string'
      ? input.marketId
      : typeof input.marketAddress === 'string'
        ? input.marketAddress
        : null;
  const selectedAssetIds = Array.isArray(input.assetIds)
    ? input.assetIds.filter((item): item is string => typeof item === 'string')
    : null;
  return (
    selectedMarketId !== null &&
    selectedAssetIds !== null &&
    selectedAssetIds.length > 0 &&
    source.marketId !== null &&
    source.marketId.toLowerCase() === selectedMarketId.toLowerCase() &&
    JSON.stringify(source.assetIds) === JSON.stringify(selectedAssetIds)
  );
}

function expectedConsumerPointers(
  row: Pick<TelegramAssessmentEvidenceContractV3['observations'][number], 'kind' | 'provider'>,
  request: JsonRecord
): string[] {
  const reviewed = reviewedConsumerPointers(row, request);
  if (reviewed !== null) return reviewed;
  if (request.scenario === 'base_lending') {
    if (row.kind === 'protocol_parameters') {
      const input = isRecord(request.input) ? request.input : {};
      return [
        '/input/protocolId',
        '/input/chainId',
        '/input/collateralSymbol',
        '/input/loanSymbol',
        ...(input.protocolId === 'jupiter-lend-earn-solana' ? ['/input/assetMint'] : []),
        ...(input.protocolId === 'jupiter-lend-borrow-solana' ? ['/input/vaultId'] : []),
        ...(input.protocolId === 'hypercore-earn' ? ['/input/assetMint', '/input/tokenIndex'] : []),
      ];
    }
    if (row.kind === 'oracle_assessment') {
      if (row.provider === 'kamino-main-usdc-reserve:cached-price')
        return ['/input/collateralSymbol', '/input/loanSymbol'];
      if (row.provider.endsWith(':collateral')) return ['/input/collateralSymbol'];
      if (row.provider.endsWith(':loan')) return ['/input/loanSymbol'];
      return ['/input/collateralSymbol', '/input/loanSymbol'];
    }
  }
  if (request.scenario === 'hyperliquid_perps') {
    if (row.kind === 'venue_market')
      return ['/input/protocolId', '/input/assetSymbol', '/input/action'];
    if (row.kind === 'oracle_assessment') return ['/input/assetSymbol', '/input/marginAssetSymbol'];
  }
  if (request.scenario === 'dex_swap' && row.kind === 'onchain_quote')
    return [
      '/input/profileId',
      '/input/direction',
      '/input/amountIn',
      '/input/deadlineUnixSeconds',
    ];
  return [];
}

/** A critical observation must name the exact signed request fields that its verdict consumes. */
export function hasTelegramEvidenceConsumers(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  request: JsonRecord
): boolean {
  if (!row.requiredForAllow) return true;
  const expected = expectedConsumerPointers(row, request);
  const actual = row.consumers ?? [];
  if (expected.length === 0 || actual.length !== expected.length) return false;
  const allowed = new Set(expected);
  return (
    actual.every((pointer) => allowed.has(pointer)) &&
    expected.every((pointer) => resolveJsonPointer(request, pointer) !== undefined)
  );
}

function hasChainAnchor(
  chain: TelegramAssessmentEvidenceContractV3['observations'][number]['chain']
): boolean {
  return (
    chain !== null &&
    (Boolean(chain.blockNumber && chain.blockHash) ||
      Boolean(chain.readWindow?.startBlock && chain.readWindow?.endBlock))
  );
}

/** Source identity is mandatory for VERIFIED and SOURCE_REPORTED rows, regardless of kind. */
function hasSourceIdentityProof(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  const { source } = observation;
  if (
    source.sourceId !== observation.provider ||
    source.sourceType === 'unknown' ||
    !source.marketId ||
    source.assetIds.length === 0 ||
    !source.schemaVersion
  )
    return false;
  if (source.sourceType === 'http_api') return source.endpoint !== null;
  if (source.sourceType === 'evm_rpc' || source.sourceType === 'solana_rpc')
    return (
      source.contractAddress !== null && source.method !== null && hasChainAnchor(observation.chain)
    );
  return source.sourceType === 'signed_attestation' && observation.attestation !== null;
}

/** A hash alone is not replayable: require inline bytes or a locator to retrieve them. */
function hasRetrievableEvidence(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  const { payload, locator, digest } = observation.rawEvidence;
  if (digest === null) return false;
  if (payload !== null) return keccak256(toBytes(payload)).toLowerCase() === digest.toLowerCase();
  return locator !== null;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('Telegram assessment request is not canonical JSON');
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function finiteAge(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const MAX_ATTESTATION_SECONDS = 30 * 86_400;
const MAX_CLOCK_SKEW_SECONDS = 30;
const V3_SCENARIOS = new Set(['base_lending', 'hyperliquid_perps', 'dex_swap']);
// Reviewed market verifiers decide runtime replay support; the static contract
// only enforces identity-bound source proof, freshness, and independent checks.
export function normalizeInsightScenarioRequest(value: unknown): JsonRecord | null {
  if (!isRecord(value) || !isRecord(value.input) || typeof value.scenario !== 'string') return null;
  const input = { ...value.input };
  if (typeof input.accountAddress === 'string') {
    input.accountAddressHash = keccak256(toBytes(input.accountAddress.toLowerCase()));
    delete input.accountAddress;
  }
  return { ...value, input };
}

function contractMatchesRequest(
  contract: TelegramAssessmentEvidenceContractV2 | TelegramAssessmentEvidenceContractV3,
  request: JsonRecord,
  nowMs: number
): boolean {
  const requestJson = canonical(request);
  const contractRequestJson = canonical(contract.request);
  const requestDigest = keccak256(toBytes(contractRequestJson));
  if (
    requestJson !== contractRequestJson ||
    requestDigest.toLowerCase() !== contract.requestHash.toLowerCase() ||
    contract.transactionAuthority !== 'none'
  )
    return false;

  const evaluatedAt = Date.parse(contract.evaluatedAt);
  return (
    Number.isFinite(evaluatedAt) &&
    evaluatedAt <= nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000 &&
    evaluatedAt >= nowMs - MAX_ATTESTATION_SECONDS * 1_000
  );
}

function hasVerifiedSourceProof(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  const { source, verification } = observation;
  if (
    !hasSourceIdentityProof(observation) ||
    !hasRetrievableEvidence(observation) ||
    observation.maxAgeSeconds === null ||
    !observation.observedAt ||
    verification.status !== 'passed' ||
    verification.method === 'none'
  )
    return false;

  const needsIndependentReference =
    observation.kind === 'oracle_assessment' ||
    observation.kind === 'venue_market' ||
    observation.kind === 'onchain_quote';
  if (needsIndependentReference && (!verification.independent || !verification.reference))
    return false;

  if (source.sourceType === 'http_api') return verification.method === 'api_payload_replay';
  if (source.sourceType === 'evm_rpc' || source.sourceType === 'solana_rpc')
    return verification.method === 'chain_state_replay';
  return verification.method === 'provider_attestation';
}

/** Exported for the Telegram verifier's per-observation static review. */
export function hasVerifiedTelegramObservationProof(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  return hasVerifiedSourceProof(observation);
}

// Static replay registration by reviewed source family. Runtime dispatch in
// evidence-replay-adapters.ts remains fail-closed for any VERIFIED row whose
// provider has no registered adapter.
function hasReviewedReplayPath(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number]
): boolean {
  return hasReviewedReplayRow(observation);
}

function v3ObservationFailure(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  request: JsonRecord,
  nowMs: number
): string | null {
  if (observation.requiredForAllow !== REQUIRED_FOR_ALLOW_KINDS.has(observation.kind))
    return 'REQUIRED_FLAG';
  if (observation.source.sourceId !== observation.provider) return 'SOURCE_ID';
  if (!hasTelegramEvidenceConsumers(observation, request)) return 'CONSUMERS';

  if (
    (observation.status === 'VERIFIED' || observation.status === 'SOURCE_REPORTED') &&
    (!hasSourceIdentityProof(observation) ||
      (observation.requiredForAllow &&
        (observation.maxAgeSeconds === null || !hasRetrievableEvidence(observation))))
  )
    return 'SOURCE_PROOF';

  const retrievedAt = Date.parse(observation.retrievedAt);
  const observedAt = observation.observedAt === null ? null : Date.parse(observation.observedAt);
  if (
    !Number.isFinite(retrievedAt) ||
    retrievedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000 ||
    (observedAt !== null &&
      (!Number.isFinite(observedAt) ||
        observedAt > retrievedAt ||
        observation.freshnessSeconds === null ||
        Math.abs(observation.freshnessSeconds - (retrievedAt - observedAt) / 1_000) > 2))
  )
    return 'TIME';

  const payload = observation.rawEvidence.payload;
  if (
    (payload !== null && new TextEncoder().encode(payload).byteLength > 8_192) ||
    (payload !== null &&
      keccak256(toBytes(payload)).toLowerCase() !== observation.rawEvidence.digest?.toLowerCase())
  )
    return 'PAYLOAD';

  const ageAtVerification = observedAt === null ? null : (nowMs - observedAt) / 1_000;
  const maxAgeSeconds = observation.maxAgeSeconds;
  if (
    observation.status === 'STALE' &&
    (maxAgeSeconds === null ||
      observation.freshnessSeconds === null ||
      observation.freshnessSeconds <= maxAgeSeconds)
  )
    return 'STALE';
  if (
    (observation.status === 'VERIFIED' || observation.status === 'SOURCE_REPORTED') &&
    (observedAt === null ||
      maxAgeSeconds === null ||
      ageAtVerification === null ||
      ageAtVerification > maxAgeSeconds)
  )
    return 'FRESHNESS';
  if (
    observation.status === 'VERIFIED' &&
    (!hasVerifiedSourceProof(observation) || !hasReviewedReplayPath(observation))
  )
    return 'REPLAY_PROOF';
  if (
    (observation.status === 'VERIFIED' || observation.status === 'SOURCE_REPORTED') &&
    !sourceIdentityMatchesRequest(observation, request)
  )
    return 'SOURCE_IDENTITY';
  if (
    observation.status === 'CONFLICT' &&
    (!observation.verification.independent || !observation.verification.reference)
  )
    return 'CONFLICT';
  return null;
}

function validV3Observation(
  observation: TelegramAssessmentEvidenceContractV3['observations'][number],
  request: JsonRecord,
  nowMs: number
): boolean {
  return v3ObservationFailure(observation, request, nowMs) === null;
}

function validV2Contract(
  contract: TelegramAssessmentEvidenceContractV2,
  request: JsonRecord,
  nowMs: number
): boolean {
  if (!contractMatchesRequest(contract, request, nowMs)) return false;
  for (const observation of contract.observations) {
    const retrievedAt = Date.parse(observation.retrievedAt);
    if (!Number.isFinite(retrievedAt) || retrievedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000)
      return false;
  }
  const accountRows = contract.observations.filter((row) => row.kind === 'account_state');
  if (contract.accountState === 'not_read') return accountRows.length === 0;
  return (
    accountRows.length === 1 &&
    accountRows[0]?.status ===
      (contract.accountState === 'public_read' ? 'observed' : 'unavailable')
  );
}

function validV3Contract(
  contract: TelegramAssessmentEvidenceContractV3,
  request: JsonRecord,
  nowMs: number
): boolean {
  const observationKeys = contract.observations.map((row) => `${row.kind}\u0000${row.provider}`);
  if (
    !V3_SCENARIOS.has(String(request.scenario)) ||
    new Set(observationKeys).size !== observationKeys.length ||
    !hasCompleteCriticalObservationCoverage(contract) ||
    !contractMatchesRequest(contract, request, nowMs) ||
    !contract.inputSources.every(
      (source) => resolveJsonPointer(contract.request, source.path) !== undefined
    ) ||
    contract.observations.some((row) => !validV3Observation(row, contract.request, nowMs))
  )
    return false;

  const inlineBytes = contract.observations.reduce(
    (total, row) =>
      total +
      (row.rawEvidence.payload === null
        ? 0
        : new TextEncoder().encode(row.rawEvidence.payload).byteLength),
    0
  );
  if (inlineBytes > MAX_INLINE_EVIDENCE_BYTES) return false;

  const accountRows = contract.observations.filter((row) => row.kind === 'account_state');
  if (contract.accountState === 'not_read') return accountRows.length === 0;
  return (
    accountRows.length === 1 &&
    (contract.accountState === 'public_read'
      ? accountRows[0]?.status !== 'UNAVAILABLE'
      : accountRows[0]?.status === 'UNAVAILABLE')
  );
}

function resolveJsonPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) return undefined;
  return pointer
    .slice(1)
    .split('/')
    .reduce<unknown>((current, segment) => {
      const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
      return current !== null && typeof current === 'object'
        ? (current as Record<string, unknown>)[key]
        : undefined;
    }, value);
}

/** Bind an evidence review summary to the statuses of verdict-relevant observations. */
export function summarizeTelegramAssessmentEvidence(
  value: unknown
): TelegramAssessmentEvidenceReview | null {
  const parsed = TelegramAssessmentEvidenceContractV3Schema.safeParse(value);
  if (!parsed.success || !hasCompleteCriticalObservationCoverage(parsed.data)) return null;
  const required = parsed.data.observations.filter((row) => row.requiredForAllow);
  const unverified = required.filter((row) => row.status !== 'VERIFIED');
  // Adapter-backed perp venues must also carry one independent oracle
  // benchmark row; a venue-only contract is never allow-eligible.
  const benchmarkMissing =
    parsed.data.request.scenario === 'hyperliquid_perps' &&
    parsed.data.observations.some(
      (row) => row.kind === 'venue_market' && PERP_ADAPTER_VENUE_PROVIDERS.has(row.provider)
    ) &&
    !parsed.data.observations.some((row) => row.kind === 'oracle_assessment');
  const eligibilityReasons = benchmarkMissing
    ? [{ provider: 'independent-benchmark', marketId: null, status: 'UNAVAILABLE' as const }]
    : [];
  const priority: TelegramAssessmentEvidenceStatus[] = [
    'CONFLICT',
    'UNAVAILABLE',
    'STALE',
    'UNMAPPED',
    'SOURCE_REPORTED',
    'VERIFIED',
  ];
  const status =
    required.length === 0
      ? 'UNAVAILABLE'
      : (priority.find((candidate) => unverified.some((row) => row.status === candidate)) ??
        'VERIFIED');
  return {
    status,
    allowEligible: required.length > 0 && unverified.length === 0 && !benchmarkMissing,
    required: required.length,
    verified: required.length - unverified.length,
    reasons: [
      ...eligibilityReasons,
      ...unverified.slice(0, 12).map((row) => ({
        provider: row.provider,
        marketId: row.source.marketId,
        status: row.status,
      })),
    ],
  };
}

export type TelegramEvidenceGateReview = {
  allowEligible: boolean;
  status?: TelegramAssessmentEvidenceStatus;
  reasons?: Array<{
    provider: string;
    marketId: string | null;
    status: TelegramAssessmentEvidenceStatus;
  }>;
};
export type TelegramEvidenceGateResult = {
  verdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  reason: string | null;
  evidenceStatus: TelegramAssessmentEvidenceStatus;
};

const TELEGRAM_EVIDENCE_GATE_POLICY: Record<
  'base_lending' | 'hyperliquid_perps' | 'dex_swap',
  Partial<Record<TelegramAssessmentEvidenceStatus, 'CAUTION' | 'BLOCK'>>
> = {
  // SOURCE_REPORTED rows here apply only when the per-market policy allows the
  // downgrade (see TelegramEvidenceGateOptions.sourceReportedCautionAllowed);
  // otherwise the gate fails closed with BLOCK.
  base_lending: {
    SOURCE_REPORTED: 'CAUTION',
    CONFLICT: 'BLOCK',
    UNAVAILABLE: 'CAUTION',
    STALE: 'BLOCK',
    UNMAPPED: 'BLOCK',
  },
  hyperliquid_perps: {
    SOURCE_REPORTED: 'CAUTION',
    CONFLICT: 'BLOCK',
    UNAVAILABLE: 'CAUTION',
    STALE: 'BLOCK',
    UNMAPPED: 'BLOCK',
  },
  dex_swap: {
    SOURCE_REPORTED: 'CAUTION',
    CONFLICT: 'BLOCK',
    UNAVAILABLE: 'BLOCK',
    STALE: 'BLOCK',
    UNMAPPED: 'CAUTION',
  },
};

export type TelegramEvidenceGateOptions = {
  /** Explicit per-market policy: SOURCE_REPORTED critical inputs may downgrade to CAUTION. */
  sourceReportedCautionAllowed?: boolean;
};

/** Pure fail-closed verdict gate; weak evidence is downgraded with an explicit reason. */
export function evaluateTelegramEvidenceVerdictGate(
  verdict: 'ALLOW' | 'CAUTION' | 'BLOCK',
  review: TelegramEvidenceGateReview,
  scenario: 'base_lending' | 'hyperliquid_perps' | 'dex_swap' = 'base_lending',
  options: TelegramEvidenceGateOptions = {}
): TelegramEvidenceGateResult {
  const evidenceStatus = review.status ?? (review.allowEligible ? 'VERIFIED' : 'SOURCE_REPORTED');
  if (review.allowEligible) return { verdict, reason: null, evidenceStatus };
  const target =
    evidenceStatus === 'SOURCE_REPORTED' && options.sourceReportedCautionAllowed !== true
      ? 'BLOCK'
      : (TELEGRAM_EVIDENCE_GATE_POLICY[scenario][evidenceStatus] ?? 'BLOCK');
  const ranked = { ALLOW: 0, CAUTION: 1, BLOCK: 2 } as const;
  const gated = ranked[verdict] >= ranked[target] ? verdict : target;
  const detail = (review.reasons ?? [])
    .map((row) => `${row.status}: ${row.provider}${row.marketId ? ` (${row.marketId})` : ''}`)
    .join(', ');
  const reason =
    gated === 'ALLOW'
      ? null
      : `Evidence gate: ${evidenceStatus} critical observations cannot support ALLOW${detail ? ` (${detail})` : ''}.`;
  return { verdict: gated, reason, evidenceStatus };
}

/** Backward-compatible verdict-only wrapper around the pure gate. */
export function applyTelegramEvidenceVerdictGate(
  verdict: 'ALLOW' | 'CAUTION' | 'BLOCK',
  review: TelegramEvidenceGateReview,
  scenario: 'base_lending' | 'hyperliquid_perps' | 'dex_swap' = 'base_lending',
  options: TelegramEvidenceGateOptions = {}
): 'ALLOW' | 'CAUTION' | 'BLOCK' {
  return evaluateTelegramEvidenceVerdictGate(verdict, review, scenario, options).verdict;
}

/** Validate the bounded read-only evidence contract and bind it to the exact request. */
export function isValidInsightScenarioEvidenceContract(
  value: unknown,
  requestValue: unknown,
  nowMs = Date.now()
): boolean {
  const request = normalizeInsightScenarioRequest(requestValue);
  if (!request) return false;
  try {
    if (V3_SCENARIOS.has(String(request.scenario))) {
      const parsed = TelegramAssessmentEvidenceContractV3Schema.safeParse(value);
      return parsed.success && validV3Contract(parsed.data, request, nowMs);
    }
    const parsed = TelegramAssessmentEvidenceContractV2Schema.safeParse(value);
    return parsed.success && validV2Contract(parsed.data, request, nowMs);
  } catch {
    return false;
  }
}

function observedTime(value: unknown, retrievedAt: string) {
  const observedAt = validDate(value);
  if (!observedAt) return { observedAt: null, freshnessSeconds: null };
  const freshnessSeconds = (Date.parse(retrievedAt) - Date.parse(observedAt)) / 1_000;
  if (freshnessSeconds < 0) return { observedAt: null, freshnessSeconds: null };
  return { observedAt, freshnessSeconds };
}

function sourceRow(
  kind: TelegramAssessmentEvidenceContractV2['observations'][number]['kind'],
  provider: string,
  retrievedAt: string,
  fields: Partial<TelegramAssessmentEvidenceContractV2['observations'][number]> = {}
): TelegramAssessmentEvidenceContractV2['observations'][number] {
  return {
    kind,
    provider,
    status: fields.status ?? 'observed',
    retrievedAt,
    observedAt: fields.observedAt ?? null,
    freshnessSeconds: fields.freshnessSeconds ?? null,
    chain: fields.chain ?? null,
    attestation: fields.attestation ?? null,
  };
}

function oracleRows(value: unknown, retrievedAt: string, providerPrefix = 'insight-oracle:') {
  const checks = isRecord(value) ? value : {};
  return (['collateral', 'loan'] as const).map((name) => {
    const raw = checks[name];
    if (!isRecord(raw)) {
      return sourceRow('oracle_assessment', `${providerPrefix}${name}`, retrievedAt, {
        status: 'unavailable',
      });
    }
    const attestationUid = raw.attestationUid;
    const attester = raw.attester;
    return sourceRow('oracle_assessment', `${providerPrefix}${name}`, retrievedAt, {
      ...(typeof attestationUid === 'string' && typeof attester === 'string'
        ? { attestation: { uid: attestationUid, attester } }
        : {}),
    });
  });
}

function aaveOracleRows(
  assessment: JsonRecord,
  retrievedAt: string,
  chain: TelegramAssessmentEvidenceContractV2['observations'][number]['chain'],
  providerPrefix = 'aave-v3-ethereum-oracle'
): ObservationRows {
  const sourceEvidence = Array.isArray(assessment.sourceEvidence) ? assessment.sourceEvidence : [];
  return (['collateral', 'loan'] as const).map((name) => {
    const provider = `${providerPrefix}:${name}`;
    const available = sourceEvidence.some(
      (item) => isRecord(item) && item.kind === 'oracle_assessment' && item.provider === provider
    );
    return sourceRow('oracle_assessment', provider, retrievedAt, {
      status: available ? 'observed' : 'unavailable',
      chain,
    });
  });
}

function sparkPilotRows(
  assessment: JsonRecord,
  retrievedAt: string,
  chain: TelegramAssessmentEvidenceContractV2['observations'][number]['chain']
): ObservationRows {
  const evidence = Array.isArray(assessment.sourceEvidence) ? assessment.sourceEvidence : [];
  const poolEvidence = evidence.find(
    (item) =>
      isRecord(item) &&
      item.kind === 'protocol_parameters' &&
      item.provider === 'sparklend-ethereum-pool'
  );
  const poolVerification =
    isRecord(poolEvidence) && isRecord(poolEvidence.verification)
      ? poolEvidence.verification
      : null;
  const poolUnavailable =
    poolVerification?.status === 'not_attempted' ||
    (poolVerification?.status === 'failed' &&
      typeof poolVerification.reference === 'string' &&
      poolVerification.reference.startsWith('unavailable:'));
  const rows: ObservationRows = [
    sourceRow('protocol_parameters', 'sparklend-ethereum-pool', retrievedAt, {
      status: isRecord(poolEvidence) && !poolUnavailable ? 'observed' : 'unavailable',
      observedAt: validDate(assessment.evaluatedAt),
      chain,
    }),
  ];
  const evidenceRow = (
    kind: 'oracle_assessment',
    provider: string,
    rowChain: TelegramAssessmentEvidenceContractV2['observations'][number]['chain']
  ) => {
    const descriptor = evidence.find(
      (item) => isRecord(item) && item.kind === kind && item.provider === provider
    );
    if (!isRecord(descriptor))
      return sourceRow(kind, provider, retrievedAt, { status: 'unavailable' });
    const observedAt = validDate(descriptor.observedAt);
    const verification = isRecord(descriptor.verification) ? descriptor.verification : null;
    const verificationUnavailable =
      verification?.status === 'not_attempted' ||
      (verification?.status === 'failed' &&
        typeof verification.reference === 'string' &&
        verification.reference.startsWith('unavailable:'));
    return sourceRow(kind, provider, retrievedAt, {
      status:
        typeof descriptor.rawPayload === 'string' && observedAt && !verificationUnavailable
          ? 'observed'
          : 'unavailable',
      observedAt,
      freshnessSeconds:
        observedAt && Date.parse(retrievedAt) >= Date.parse(observedAt)
          ? (Date.parse(retrievedAt) - Date.parse(observedAt)) / 1_000
          : null,
      chain: rowChain,
    });
  };
  rows.push(
    evidenceRow('oracle_assessment', 'sparklend-ethereum-oracle:collateral', chain),
    evidenceRow('oracle_assessment', 'sparklend-ethereum-oracle:loan', chain),
    evidenceRow('oracle_assessment', 'coinbase-public-trades:collateral', null),
    evidenceRow('oracle_assessment', 'coinbase-public-trades:loan', null)
  );
  return rows;
}

function kaminoPilotRows(
  assessment: JsonRecord,
  retrievedAt: string,
  chain: TelegramAssessmentEvidenceContractV2['observations'][number]['chain']
): ObservationRows {
  const evidence = Array.isArray(assessment.sourceEvidence) ? assessment.sourceEvidence : [];
  const row = (
    kind: 'protocol_parameters' | 'oracle_assessment',
    provider: string,
    rowChain: TelegramAssessmentEvidenceContractV2['observations'][number]['chain'] = chain
  ) => {
    const descriptor = evidence.find(
      (item) => isRecord(item) && item.kind === kind && item.provider === provider
    );
    return sourceRow(kind, provider, retrievedAt, {
      status: isRecord(descriptor) ? 'observed' : 'unavailable',
      observedAt: isRecord(descriptor) ? validDate(descriptor.observedAt) : null,
      chain: rowChain,
    });
  };
  return [
    row('protocol_parameters', 'kamino-main-usdc-reserve'),
    row('oracle_assessment', 'kamino-main-usdc-reserve:cached-price'),
    row('oracle_assessment', 'coinbase-public-trades:usdc', null),
  ];
}

/** Bind benchmark rows to the reviewed family actually present in sourceEvidence. */
function aaveBenchmarkPilotRows(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const sourceEvidence = Array.isArray(assessment.sourceEvidence) ? assessment.sourceEvidence : [];
  const benchmarkDescriptors = sourceEvidence.filter(
    (item) =>
      isRecord(item) &&
      item.kind === 'oracle_assessment' &&
      typeof item.provider === 'string' &&
      reviewedAaveBenchmarkFamily(item.provider) !== null
  );
  if (benchmarkDescriptors.length > 0) {
    return benchmarkDescriptors.map((descriptor) => {
      const provider = String(descriptor.provider);
      const family = reviewedAaveBenchmarkFamily(provider);
      const observedAt = validDate(descriptor.observedAt);
      const rawPayload = descriptor.rawPayload;
      const digest = descriptor.payloadDigest;
      return sourceRow('oracle_assessment', provider, retrievedAt, {
        status: typeof rawPayload === 'string' && observedAt ? 'observed' : 'unavailable',
        observedAt,
        freshnessSeconds:
          observedAt && Date.parse(retrievedAt) >= Date.parse(observedAt)
            ? (Date.parse(retrievedAt) - Date.parse(observedAt)) / 1_000
            : null,
        attestation:
          family === 'redstone' && typeof digest === 'string'
            ? { uid: digest, attester: 'redstone-primary-prod' }
            : null,
      });
    });
  }
  return (['collateral', 'loan'] as const).map((asset) =>
    sourceRow('oracle_assessment', `redstone-primary-prod:${asset}`, retrievedAt, {
      status: 'unavailable',
    })
  );
}

function inputSources(
  scenario: Scenario,
  input: JsonRecord,
  callerPolicy?: unknown
): TelegramAssessmentEvidenceContractV2['inputSources'] {
  if (scenario === 'base_lending') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/chainId', kind: 'reviewed_configuration' },
      { path: '/input/action', kind: 'user_declared' },
      { path: '/input/collateralSymbol', kind: 'user_selected' },
      { path: '/input/loanSymbol', kind: 'user_selected' },
      { path: '/input/collateralValueUsd', kind: 'user_declared' },
      { path: '/input/debtValueUsd', kind: 'user_declared' },
      ...(typeof input.assetMint === 'string'
        ? [{ path: '/input/assetMint', kind: 'user_selected' as const }]
        : []),
      ...(typeof input.vaultId === 'string'
        ? [{ path: '/input/vaultId', kind: 'user_selected' as const }]
        : []),
      ...(typeof input.tokenIndex === 'string'
        ? [{ path: '/input/tokenIndex', kind: 'user_selected' as const }]
        : []),
      ...(typeof input.accountAddressHash === 'string'
        ? [{ path: '/input/accountAddressHash', kind: 'user_declared' as const }]
        : []),
      ...(isRecord(callerPolicy)
        ? [{ path: '/callerPolicy', kind: 'user_declared' as const }]
        : []),
    ];
  }
  if (scenario === 'hyperliquid_perps') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/assetSymbol', kind: 'user_selected' },
      { path: '/input/action', kind: 'user_declared' },
      { path: '/input/sizeUsd', kind: 'user_declared' },
      { path: '/input/marginValueUsd', kind: 'user_declared' },
      ...(typeof input.accountAddressHash === 'string'
        ? [{ path: '/input/accountAddressHash', kind: 'user_declared' as const }]
        : []),
      ...(isRecord(callerPolicy)
        ? [{ path: '/callerPolicy', kind: 'user_declared' as const }]
        : []),
    ];
  }
  return [
    { path: '/input/profileId', kind: 'reviewed_configuration' },
    { path: '/input/direction', kind: 'user_declared' },
    { path: '/input/amountIn', kind: 'user_declared' },
    ...(Object.hasOwn(input, 'maxSlippageBps')
      ? [{ path: '/input/maxSlippageBps', kind: 'user_declared' as const }]
      : []),
    { path: '/input/deadlineUnixSeconds', kind: 'user_declared' },
    ...(isRecord(callerPolicy) ? [{ path: '/callerPolicy', kind: 'user_declared' as const }] : []),
  ];
}

type ObservationRows = TelegramAssessmentEvidenceContractV2['observations'];

function lendingObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const market = isRecord(assessment.market) ? assessment.market : {};
  const provider =
    typeof market.parameterSource === 'string' ? market.parameterSource : 'unavailable';
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const readWindow = isRecord(assessment.chainReadWindow) ? assessment.chainReadWindow : null;
  const readBlock = isRecord(assessment.chainReadBlock) ? assessment.chainReadBlock : null;
  const chainId = typeof scope.chainId === 'number' ? scope.chainId : null;
  const chain =
    chainId === null
      ? null
      : {
          chainId,
          blockNumber:
            readBlock &&
            typeof readBlock.number === 'string' &&
            /^(0|[1-9][0-9]*)$/.test(readBlock.number)
              ? readBlock.number
              : null,
          blockHash:
            readBlock &&
            typeof readBlock.hash === 'string' &&
            /^0x[\da-f]{64}$/i.test(readBlock.hash)
              ? readBlock.hash
              : null,
          readWindow:
            readWindow && readWindow.chainId === chainId
              ? {
                  startBlock:
                    typeof readWindow.startBlock === 'string' ? readWindow.startBlock : null,
                  endBlock: typeof readWindow.endBlock === 'string' ? readWindow.endBlock : null,
                }
              : null,
        };
  const isSparkPilot = scope.protocolId === 'spark-lend-ethereum';
  const isAavePilot = scope.protocolId === 'aave-v3-ethereum';
  const sourceEvidence = Array.isArray(assessment.sourceEvidence) ? assessment.sourceEvidence : [];
  const hasBasePilotEvidence = sourceEvidence.some(
    (item) =>
      isRecord(item) &&
      typeof item.provider === 'string' &&
      (item.provider === 'aave-v3-base-pool' || item.provider.startsWith('aave-v3-base-oracle:'))
  );
  const isAaveBasePilot = scope.protocolId === 'aave-v3-base' && hasBasePilotEvidence;
  const isKaminoPilot = scope.protocolId === 'kamino-lend-main-usdc';
  const observations: ObservationRows = [
    sourceRow(
      'protocol_parameters',
      isKaminoPilot
        ? 'kamino-main-usdc-reserve'
        : isSparkPilot
          ? 'sparklend-ethereum-pool'
          : provider,
      retrievedAt,
      {
        status: isKaminoPilot
          ? Array.isArray(assessment.sourceEvidence) &&
            assessment.sourceEvidence.some(
              (item) =>
                isRecord(item) &&
                item.kind === 'protocol_parameters' &&
                item.provider === 'kamino-main-usdc-reserve'
            )
            ? 'observed'
            : 'unavailable'
          : isSparkPilot
            ? Array.isArray(assessment.sourceEvidence) &&
              assessment.sourceEvidence.some(
                (item) =>
                  isRecord(item) &&
                  item.kind === 'protocol_parameters' &&
                  item.provider === 'sparklend-ethereum-pool'
              )
              ? 'observed'
              : 'unavailable'
            : provider === 'unavailable' || provider === 'fallback'
              ? 'unavailable'
              : 'observed',
        chain,
      }
    ),
    ...(isKaminoPilot
      ? kaminoPilotRows(assessment, retrievedAt, chain).slice(1)
      : isSparkPilot
        ? sparkPilotRows(assessment, retrievedAt, chain).slice(1)
        : isAavePilot
          ? [
              ...aaveOracleRows(assessment, retrievedAt, chain),
              ...aaveBenchmarkPilotRows(assessment, retrievedAt),
            ]
          : isAaveBasePilot
            ? [
                ...aaveOracleRows(assessment, retrievedAt, chain, 'aave-v3-base-oracle'),
                ...aaveBenchmarkPilotRows(assessment, retrievedAt),
              ]
            : oracleRows(assessment.oracleChecks, retrievedAt)),
  ];
  if (isRecord(assessment.accountRead)) {
    observations.push(
      sourceRow('account_state', 'evm-protocol-contracts', retrievedAt, {
        status: assessment.accountRead.status === 'observed' ? 'observed' : 'unavailable',
        chain:
          chainId === null
            ? null
            : { chainId, blockNumber: null, blockHash: null, readWindow: null },
      })
    );
  }
  return observations;
}

function perpetualObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const descriptors = Array.isArray(assessment.sourceEvidence)
    ? assessment.sourceEvidence.filter(isRecord)
    : [];
  if (descriptors.length > 0) {
    const rows: ObservationRows = descriptors.map((descriptor) => {
      const kind =
        descriptor.kind === 'venue_market' || descriptor.kind === 'oracle_assessment'
          ? descriptor.kind
          : 'venue_market';
      const provider =
        typeof descriptor.provider === 'string' ? descriptor.provider : 'venue-market';
      const observed = observedTime(descriptor.observedAt, retrievedAt);
      return sourceRow(kind, provider, retrievedAt, {
        status: descriptor.rawPayload === null ? 'unavailable' : 'observed',
        observedAt: observed.observedAt,
        freshnessSeconds: observed.freshnessSeconds,
      });
    });
    if (isRecord(assessment.accountRead)) {
      rows.push(
        sourceRow(
          'account_state',
          typeof assessment.accountRead.provider === 'string'
            ? assessment.accountRead.provider
            : typeof assessment.scope === 'object' &&
                assessment.scope !== null &&
                typeof (assessment.scope as JsonRecord).protocolId === 'string'
              ? ((assessment.scope as JsonRecord).protocolId as string)
              : 'venue-public-account-api',
          retrievedAt,
          {
            status: assessment.accountRead.status === 'observed' ? 'observed' : 'unavailable',
          }
        )
      );
    }
    return rows;
  }

  const venue = isRecord(assessment.venue) ? assessment.venue : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const provider = typeof scope.protocolId === 'string' ? scope.protocolId : 'venue-market';
  const observations: ObservationRows = [
    sourceRow('venue_market', provider, retrievedAt, {
      status: venue.status === 'observed' ? 'observed' : 'unavailable',
      observedAt: validDate(venue.observedAt),
      freshnessSeconds: finiteAge(venue.sourceFreshnessSeconds),
    }),
    ...oracleRows(assessment.oracleChecks, retrievedAt),
  ];
  if (isRecord(assessment.accountRead)) {
    observations.push(
      sourceRow(
        'account_state',
        typeof assessment.accountRead.provider === 'string'
          ? assessment.accountRead.provider
          : scope.protocolId === 'hyperliquid-perps-mainnet'
            ? 'hyperliquid-info-api'
            : 'venue-public-account-api',
        retrievedAt,
        {
          status: assessment.accountRead.status === 'observed' ? 'observed' : 'unavailable',
        }
      )
    );
  }
  const liquidity = isRecord(assessment.liquidity) ? assessment.liquidity : null;
  if (liquidity && typeof liquidity.source === 'string') {
    observations.push(
      sourceRow('venue_market', liquidity.source, retrievedAt, {
        status: liquidity.status === 'observed' ? 'observed' : 'unavailable',
        observedAt: validDate(liquidity.observedAt),
        freshnessSeconds: finiteAge(liquidity.sourceFreshnessSeconds),
      })
    );
  }
  return observations;
}

function dexObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const quote = isRecord(assessment.quote) ? assessment.quote : {};
  const market = isRecord(assessment.market) ? assessment.market : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const block = isRecord(quote.block) ? quote.block : {};
  if (typeof market.profileId !== 'string') throw new Error('SCENARIO_EVIDENCE_INVALID');
  const blockHash =
    typeof block.hash === 'string' && /^0x[\da-f]{64}$/i.test(block.hash) ? block.hash : null;
  return [
    sourceRow(
      'onchain_quote',
      typeof scope.venue === 'string' ? scope.venue : 'unknown-dex',
      retrievedAt,
      {
        observedAt: validDate(quote.observedAt) ?? validDate(block.timestamp),
        freshnessSeconds: finiteAge(quote.sourceFreshnessSeconds),
        chain:
          typeof scope.chainId === 'number'
            ? {
                chainId: scope.chainId,
                blockNumber:
                  typeof block.number === 'string' && /^(0|[1-9][0-9]*)$/.test(block.number)
                    ? block.number
                    : null,
                blockHash,
                readWindow: null,
              }
            : null,
      }
    ),
  ];
}

function sourceObservations(
  scenario: Scenario,
  assessment: JsonRecord,
  retrievedAt: string
): ObservationRows {
  switch (scenario) {
    case 'base_lending':
      return lendingObservations(assessment, retrievedAt);
    case 'hyperliquid_perps':
      return perpetualObservations(assessment, retrievedAt);
    case 'dex_swap':
      return dexObservations(assessment, retrievedAt);
  }
}

function hasMappedEvidenceSource(
  row: TelegramAssessmentEvidenceContractV2['observations'][number],
  source: z.infer<typeof TelegramEvidenceSourceSchema>,
  maxAgeSeconds: number | null,
  identityBound: boolean
): boolean {
  return (
    identityBound &&
    source.sourceType !== 'unknown' &&
    source.marketId !== null &&
    source.assetIds.length > 0 &&
    source.schemaVersion !== null &&
    maxAgeSeconds !== null &&
    ((source.sourceType === 'http_api' && source.endpoint !== null) ||
      ((source.sourceType === 'evm_rpc' || source.sourceType === 'solana_rpc') &&
        source.contractAddress !== null &&
        source.method !== null &&
        row.chain !== null) ||
      (source.sourceType === 'signed_attestation' && row.attestation !== null))
  );
}

function resolveV3ObservationStatus(
  row: TelegramAssessmentEvidenceContractV2['observations'][number],
  candidate: TelegramAssessmentEvidenceContractV3['observations'][number],
  mapped: boolean
): TelegramAssessmentEvidenceStatus {
  if (row.status === 'unavailable') return 'UNAVAILABLE';
  if (
    candidate.maxAgeSeconds !== null &&
    candidate.freshnessSeconds !== null &&
    candidate.freshnessSeconds > candidate.maxAgeSeconds
  )
    return 'STALE';
  if (!mapped || candidate.observedAt === null) return 'UNMAPPED';
  if (
    candidate.verification.status === 'failed' &&
    candidate.verification.independent &&
    candidate.verification.reference !== null
  )
    return 'CONFLICT';
  if (
    hasVerifiedSourceProof({ ...candidate, status: 'VERIFIED' }) &&
    hasReviewedReplayPath(candidate)
  )
    return 'VERIFIED';
  return 'SOURCE_REPORTED';
}

function v3Observation(
  row: TelegramAssessmentEvidenceContractV2['observations'][number],
  descriptor: z.infer<typeof TelegramAssessmentSourceEvidenceInputSchema> | null,
  request: JsonRecord
): TelegramAssessmentEvidenceContractV3['observations'][number] {
  if (descriptor && descriptor.provider !== row.provider)
    throw new Error('SCENARIO_EVIDENCE_SOURCE_MISMATCH');

  const source =
    descriptor?.source ??
    TelegramEvidenceSourceSchema.parse({
      sourceType: 'unknown',
      sourceId: row.provider,
      endpoint: null,
      contractAddress: null,
      method: null,
      schemaVersion: null,
      marketId: null,
      assetIds: [],
    });
  if (source.sourceId !== row.provider) throw new Error('SCENARIO_EVIDENCE_SOURCE_MISMATCH');

  const rawPayload = descriptor?.rawPayload ?? null;
  if (rawPayload !== null && new TextEncoder().encode(rawPayload).byteLength > 8_192)
    throw new Error('SCENARIO_EVIDENCE_PAYLOAD_TOO_LARGE');
  const computedDigest = rawPayload === null ? null : keccak256(toBytes(rawPayload));
  if (
    computedDigest !== null &&
    descriptor?.payloadDigest &&
    computedDigest.toLowerCase() !== descriptor.payloadDigest.toLowerCase()
  )
    throw new Error('SCENARIO_EVIDENCE_DIGEST_MISMATCH');

  const rawEvidence = {
    locator: descriptor?.payloadLocator ?? null,
    payload: rawPayload,
    digestAlgorithm: 'keccak256' as const,
    digest: computedDigest ?? descriptor?.payloadDigest ?? null,
  };
  const maxAgeSeconds = descriptor?.maxAgeSeconds ?? (row.kind === 'onchain_quote' ? 60 : null);
  const verification =
    descriptor?.verification ??
    TelegramEvidenceVerificationSchema.parse({
      method: 'none',
      status: 'not_attempted',
      reference: null,
      independent: false,
    });
  const retrievedAt = descriptor?.retrievedAt ?? row.retrievedAt;
  const observedAt = descriptor ? descriptor.observedAt : row.observedAt;
  const ageSeconds =
    observedAt === null ? null : (Date.parse(retrievedAt) - Date.parse(observedAt)) / 1_000;
  const normalizedRow = {
    ...row,
    retrievedAt,
    observedAt: ageSeconds !== null && ageSeconds >= 0 ? observedAt : null,
    freshnessSeconds: ageSeconds !== null && ageSeconds >= 0 ? ageSeconds : null,
  };
  const consumers = expectedConsumerPointers(row, request);
  const candidate = {
    ...normalizedRow,
    status: 'UNMAPPED' as TelegramAssessmentEvidenceStatus,
    source,
    rawEvidence,
    maxAgeSeconds,
    verification,
    requiredForAllow: REQUIRED_FOR_ALLOW_KINDS.has(row.kind),
    ...(consumers.length > 0 ? { consumers } : {}),
  };
  const identityBound = sourceIdentityMatchesRequest({ ...candidate, source }, request);
  const mapped = hasMappedEvidenceSource(row, source, maxAgeSeconds, identityBound);
  const status = resolveV3ObservationStatus(row, candidate, mapped);

  return TelegramEvidenceV3ObservationSchema.parse({ ...candidate, status });
}

function buildV3Observations(
  rows: TelegramAssessmentEvidenceContractV2['observations'],
  assessment: JsonRecord,
  request: JsonRecord
): TelegramAssessmentEvidenceContractV3['observations'] {
  const descriptors: Array<z.infer<typeof TelegramAssessmentSourceEvidenceInputSchema>> = [];
  if (assessment.sourceEvidence !== undefined) {
    if (!Array.isArray(assessment.sourceEvidence)) throw new Error('SCENARIO_EVIDENCE_INVALID');
    for (const item of assessment.sourceEvidence) {
      const parsed = TelegramAssessmentSourceEvidenceInputSchema.safeParse(item);
      if (!parsed.success) throw new Error('SCENARIO_EVIDENCE_INVALID');
      if (
        new TextEncoder().encode(parsed.data.rawPayload ?? '').byteLength > 8_192 ||
        (parsed.data.rawPayload !== null && parsed.data.payloadDigest === null) ||
        (parsed.data.payloadLocator !== null && parsed.data.payloadDigest === null)
      )
        throw new Error('SCENARIO_EVIDENCE_INVALID');
      descriptors.push(parsed.data);
    }
  }

  const keys = descriptors.map((item) => `${item.kind}\u0000${item.provider}`);
  if (new Set(keys).size !== keys.length) throw new Error('SCENARIO_EVIDENCE_AMBIGUOUS');
  const used = new Set<string>();
  const result = rows.map((row) => {
    const key = `${row.kind}\u0000${row.provider}`;
    const descriptor =
      descriptors.find((item) => item.kind === row.kind && item.provider === row.provider) ?? null;
    if (descriptor) used.add(key);
    return v3Observation(row, descriptor, request);
  });
  if (used.size !== descriptors.length) {
    const evidenceBinding = buildEvidenceBindingDiagnostics(descriptors, used, assessment);
    const benchmarkDescriptors = descriptors.filter(
      (item) =>
        item.kind === 'oracle_assessment' && reviewedAaveBenchmarkFamily(item.provider) !== null
    );
    // A benchmark row can be fetched with a non-null payload and still fail
    // verification (CONFLICT, e.g. Aave vs Kraken price deviation beyond the
    // reviewed threshold). Keep that distinct from a genuine binding drop.
    const benchmarkConflict = benchmarkDescriptors.some(
      (item) => item.rawPayload !== null && item.verification.status === 'failed'
    );
    if (benchmarkConflict)
      throw evidenceBindingError('SCENARIO_BENCHMARK_CONFLICT', evidenceBinding);
    // When the reviewed benchmark family is unavailable (e.g. the Worker egress
    // could not fetch Kraken), surface that bounded cause instead of reporting
    // an evidence-binding bug as SOURCE_UNBOUND.
    const benchmarkUnavailable = benchmarkDescriptors.some(
      (item) => item.rawPayload === null && item.verification.status !== 'passed'
    );
    if (benchmarkUnavailable)
      throw evidenceBindingError('SCENARIO_BENCHMARK_UNAVAILABLE', evidenceBinding);
    throw evidenceBindingError('SCENARIO_EVIDENCE_SOURCE_UNBOUND', evidenceBinding);
  }
  const payloadBytes = result.reduce(
    (total, row) =>
      total +
      (row.rawEvidence.payload === null
        ? 0
        : new TextEncoder().encode(row.rawEvidence.payload).byteLength),
    0
  );
  if (payloadBytes > MAX_INLINE_EVIDENCE_BYTES)
    throw new Error('SCENARIO_EVIDENCE_PAYLOAD_TOO_LARGE');
  return result;
}

export function createTelegramAssessmentEvidenceContract(args: {
  scenario: Scenario;
  input: JsonRecord;
  callerPolicy?: unknown;
  assessment: JsonRecord;
}): TelegramAssessmentEvidenceContract {
  const retrievedAt = new Date().toISOString();
  const evaluatedAt = validDate(args.assessment.evaluatedAt) ?? retrievedAt;
  if (args.callerPolicy !== undefined && !isRecord(args.callerPolicy))
    throw new Error('SCENARIO_EVIDENCE_INVALID');
  const request = {
    scenario: args.scenario,
    input: args.input,
    ...(isRecord(args.callerPolicy) ? { callerPolicy: args.callerPolicy } : {}),
  };
  const contract = {
    schema: 'insight.telegram-assessment-evidence.v2' as const,
    version: 2 as const,
    requestHash: keccak256(toBytes(canonical(request))),
    request,
    evaluatedAt,
    inputSources: inputSources(args.scenario, args.input, args.callerPolicy),
    observations: sourceObservations(args.scenario, args.assessment, retrievedAt),
    accountState:
      args.assessment.accountRead && isRecord(args.assessment.accountRead)
        ? args.assessment.accountRead.status === 'observed'
          ? ('public_read' as const)
          : ('unavailable' as const)
        : ('not_read' as const),
    transactionAuthority: 'none' as const,
  };
  if (!V3_SCENARIOS.has(args.scenario))
    return TelegramAssessmentEvidenceContractV2Schema.parse(contract);

  return TelegramAssessmentEvidenceContractV3Schema.parse({
    ...contract,
    schema: 'insight.telegram-assessment-evidence.v3',
    version: 3,
    observations: buildV3Observations(contract.observations, args.assessment, request),
  });
}
