import { getConsensusPrice } from '@/lib/api/services/consensusPriceService';
import { signAttestationV2 } from '@/lib/attestations/oracleSafetyAttestationV2';
import { signAttestationV3 } from '@/lib/attestations/oracleSafetyAttestationV3';
import { assertVeritasJointRun1800Admission } from '@/lib/attestations/veritasJointRunValidity';
import { getReviewedUniswapV3PreTradeEvidence } from '@/lib/dex/preTradeUniswapV3';
import { UnsupportedSymbolError } from '@/lib/errors';
import { getManipCostAdvisory, type ManipCostAdvisory } from '@/lib/manipCost/baseline';
import { fetchChainlinkMarketReference } from '@/lib/marketReference/chainlink';
import { computeMarketReferenceContext, getMarketReference } from '@/lib/marketReference/client';
import { fetchRedStoneMarketReference } from '@/lib/marketReference/redstone';
import { getModelStatus, scorePreTradeMultiHorizon } from '@/lib/ml/inference';
import { getFeedStalenessBaselineMap } from '@/lib/oracles/feedCadence';
import { getProtocolByIdWithDynamicData } from '@/lib/protocols/dynamicData';
import { calculateAllStablecoinSnapshots } from '@/lib/stablecoins/monitor';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  CONTEXT_ATTESTATION_MANIFEST,
  signContextAttestation,
  tokenSecurityViewSha256,
  type ContextAttestation,
} from '@/lib/tokenSecurity/contextAttestation';
import { fetchGoPlusTokenSecurity, type GoPlusRawResult } from '@/lib/tokenSecurity/goplus';
import { Blockchain, type OracleProvider } from '@/types/oracle';

import { preTradeSafetyCheck, type PreTradeSafetyInput } from '../preTradeSafetyService';

import type { ConsensusPriceResponse, ConsensusProviderPrice } from '../consensusPriceService';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('@/lib/api/services/consensusPriceService', () => ({
  getConsensusPrice: jest.fn(),
}));

jest.mock('@/lib/stablecoins/monitor', () => ({
  calculateAllStablecoinSnapshots: jest.fn(),
}));

jest.mock('@/lib/protocols/dynamicData', () => ({
  getProtocolByIdWithDynamicData: jest.fn(),
}));

// The audit path (and the ML velocity fetch) dynamically import
// createServiceRoleClient. Mocking the module here intercepts those imports so
// no real Supabase client is built. The velocity query chains .select()/.eq()
// off the mocked { from: () => ({ insert }) }, which throws -> the service's
// fetchDeviationVelocity catches it and returns 0 (its documented fallback).
jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: jest.fn(),
}));

// Mock only the baseline LOOKUP; keep isCadenceStale (and the K/floor constants)
// real so the service tests exercise the actual cadence-relative logic. Default
// to an empty map (no baselines -> no staleness) so unrelated tests don't crash;
// individual staleness tests override with mockResolvedValue.
jest.mock('@/lib/oracles/feedCadence', () => ({
  ...jest.requireActual('@/lib/oracles/feedCadence'),
  getFeedStalenessBaselineMap: jest.fn(() => Promise.resolve(new Map())),
}));

// Manipulation-cost advisory (foundation block ②): default OFF (null → field
// omitted) so unrelated tests are unaffected; the advisory describe block
// overrides per-case.
jest.mock('@/lib/manipCost/baseline', () => ({
  ...jest.requireActual('@/lib/manipCost/baseline'),
  getManipCostAdvisory: jest.fn(() => Promise.resolve(null)),
}));

// Token-security evidence lane (decision-input expansion): default OFF (null
// fetch → both fields omitted) so unrelated tests are unaffected; the
// evidence-lane describe block overrides per-case. The canonical digest /
// parser stay real via requireActual.
jest.mock('@/lib/tokenSecurity/goplus', () => ({
  ...jest.requireActual('@/lib/tokenSecurity/goplus'),
  fetchGoPlusTokenSecurity: jest.fn(() => Promise.resolve(null)),
}));

jest.mock('@/lib/tokenSecurity/contextAttestation', () => ({
  ...jest.requireActual('@/lib/tokenSecurity/contextAttestation'),
  signContextAttestation: jest.fn(() => Promise.resolve(null)),
}));

// The cadence-relative CAUTION path is opt-in via ENABLE_CADENCE_CAUTION (default
// OFF until every provider reports a trustworthy oracle age). These service
// tests exercise that path, so enable it for the whole file. resolveOracleAgeSeconds
// still returns null for off-chain aggregators without a reliable signal, so the
// REDSTONE rows above never fabricate staleness — only on-chain feeds with a real
// age + baseline reach the CAUTION/BLOCK thresholds.
process.env.ENABLE_CADENCE_CAUTION = 'true';

// Mock the ML scorer so service tests assert against the rule-based fallback
// (stable, model-independent) rather than the current baked-in model's scores.
// The ML math itself is covered by src/lib/ml/__tests__/inference.test.ts. By
// default scorePreTradeMultiHorizon returns null (no model) -> rule fallback.
jest.mock('@/lib/ml/inference', () => ({
  ...jest.requireActual('@/lib/ml/inference'),
  scorePreTradeMultiHorizon: jest.fn(),
  getModelStatus: jest.fn(() => ({ active: false, trainedAt: null, metrics: {} })),
}));

// The v4 oracle-vs-market divergence feature is fetched only when a model is
// active; mock the reference client so a model-active test can assert the
// feature passes through without hitting Supabase.
jest.mock('@/lib/marketReference/client', () => ({
  computeMarketReferenceContext: jest.fn(),
  getMarketReference: jest.fn(() => Promise.resolve(null)),
}));

// Mock the v2/v3 signers so v2/v3 service tests assert the ROUTING/PLUMBING
// (CAIP-19 ids, provider observations, quorum gate) without a live attester
// key. Everything else in the modules stays real — the gate constants drive the
// quorum/independence gates, and v3 builds its type layout from v2's field
// list, so a hand-rolled partial mock would break the plumbing under test.
jest.mock('@/lib/attestations/oracleSafetyAttestationV2', () => ({
  ...jest.requireActual('@/lib/attestations/oracleSafetyAttestationV2'),
  signAttestationV2: jest.fn(),
}));

jest.mock('@/lib/attestations/oracleSafetyAttestationV3', () => ({
  ...jest.requireActual('@/lib/attestations/oracleSafetyAttestationV3'),
  signAttestationV3: jest.fn(),
}));
jest.mock('@/lib/attestations/veritasJointRunValidity', () => ({
  assertVeritasJointRun1800Admission: jest.fn(),
}));

// The reviewed DEX evidence lane is mocked so venue-liquidity calibration tests
// assert the sizing math without RPC access. The optional decision-input
// reference fetchers are stubbed to null (their normal unavailable fallback) so
// the lane tests stay hermetic and fast.
jest.mock('@/lib/dex/preTradeUniswapV3', () => ({
  getReviewedUniswapV3PreTradeEvidence: jest.fn(),
}));

jest.mock('@/lib/marketReference/chainlink', () => ({
  ...jest.requireActual('@/lib/marketReference/chainlink'),
  fetchChainlinkMarketReference: jest.fn(() => Promise.resolve(null)),
}));

jest.mock('@/lib/marketReference/redstone', () => ({
  ...jest.requireActual('@/lib/marketReference/redstone'),
  fetchRedStoneMarketReference: jest.fn(() => Promise.resolve(null)),
}));

const mockedGetConsensusPrice = getConsensusPrice as jest.MockedFunction<typeof getConsensusPrice>;
const mockedSnapshots = calculateAllStablecoinSnapshots as jest.MockedFunction<
  typeof calculateAllStablecoinSnapshots
>;
const mockedCreateServiceRoleClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;
const mockedGetProtocolByIdWithDynamicData = getProtocolByIdWithDynamicData as jest.MockedFunction<
  typeof getProtocolByIdWithDynamicData
>;
const mockedScorePreTradeMultiHorizon = scorePreTradeMultiHorizon as jest.MockedFunction<
  typeof scorePreTradeMultiHorizon
>;
const mockedGetModelStatus = getModelStatus as jest.MockedFunction<typeof getModelStatus>;
const mockedMarketContext = computeMarketReferenceContext as jest.MockedFunction<
  typeof computeMarketReferenceContext
>;
const mockedSignAttestationV2 = signAttestationV2 as jest.MockedFunction<typeof signAttestationV2>;
const mockedSignAttestationV3 = signAttestationV3 as jest.MockedFunction<typeof signAttestationV3>;
const mockedVeritasAdmission = assertVeritasJointRun1800Admission as jest.MockedFunction<
  typeof assertVeritasJointRun1800Admission
>;
const mockedGetFeedStalenessBaselineMap = getFeedStalenessBaselineMap as jest.MockedFunction<
  typeof getFeedStalenessBaselineMap
>;
const mockedGetManipCostAdvisory = getManipCostAdvisory as jest.MockedFunction<
  typeof getManipCostAdvisory
>;
const mockedFetchGoPlusTokenSecurity = fetchGoPlusTokenSecurity as jest.MockedFunction<
  typeof fetchGoPlusTokenSecurity
>;
const mockedSignContextAttestation = signContextAttestation as jest.MockedFunction<
  typeof signContextAttestation
>;
const mockedReviewedUniswapV3Evidence = getReviewedUniswapV3PreTradeEvidence as jest.MockedFunction<
  typeof getReviewedUniswapV3PreTradeEvidence
>;
const mockedFetchChainlinkReference = fetchChainlinkMarketReference as jest.MockedFunction<
  typeof fetchChainlinkMarketReference
>;
const mockedFetchRedStoneReference = fetchRedStoneMarketReference as jest.MockedFunction<
  typeof fetchRedStoneMarketReference
>;
const mockedGetMarketReference = getMarketReference as jest.MockedFunction<
  typeof getMarketReference
>;

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

function makeProvider(overrides: Partial<ConsensusProviderPrice> = {}): ConsensusProviderPrice {
  return {
    provider: 'chainlink' as OracleProvider,
    symbol: 'ETH',
    chain: 'ethereum' as Blockchain,
    price: 1860,
    deviationPct: 0.1,
    isOutlier: false,
    confidence: 0.95,
    timestamp: Date.now(),
    dataAgeSeconds: 5,
    countsTowardOracleQuorum: true,
    reputationScore: 90,
    status: 'success',
    ...overrides,
  };
}

function makeConsensus(
  providers: ConsensusProviderPrice[],
  overrides: Partial<ConsensusPriceResponse> = {}
): ConsensusPriceResponse {
  return {
    symbol: 'ETH',
    consensusPrice: 1860,
    method: 'median',
    recommendedMethod: 'median',
    confidence: 0.95,
    confidenceLevel: 'high',
    agreement: 0.99,
    participantCount: providers.length,
    excludedCount: 0,
    excludedProviders: [],
    priceRange: { min: 1859, max: 1861 },
    methodResults: {
      median: 1860,
      trimmed_mean: 1860,
      weighted_median: 1860,
      iqr_filtered: 1860,
    },
    providers,
    recommendedProvider: 'chainlink' as OracleProvider,
    ...overrides,
  };
}

function makeInput(overrides: Partial<PreTradeSafetyInput> = {}): PreTradeSafetyInput {
  return {
    asset: 'ETH',
    chainId: 1,
    action: 'swap',
    tradeAmountUsd: 1000,
    ...overrides,
  };
}

/** A mock Aave V3 ethereum protocol with real published risk params for ETH.
 *  LT=1.2048 (=1/0.83), maxLtv=0.8 → critical deviation = (1 − 1.2048×0.8)×100 = 3.616%. */
function makeMockProtocol(overrides: Record<string, unknown> = {}): never {
  return {
    id: 'aave-v3-ethereum',
    name: 'Aave V3',
    chain: 'ethereum',
    protocolType: 'lending',
    assets: [
      {
        symbol: 'ETH',
        category: 'major',
        oracleProvider: 'chainlink',
        collateralFactor: 0.8,
        liquidationThreshold: 1.2048,
        maxLtv: 0.8,
        exchangeRate: 1,
        liquidationCollateralRatio: 1.2048,
      },
    ],
    dynamicData: { assets: {} },
    ...overrides,
  } as never;
}

/** Wire up a default audit client that resolves successfully. */
function stubAuditClient() {
  const insert = jest.fn().mockResolvedValue({ error: null });
  const from = jest.fn().mockReturnValue({ insert });
  mockedCreateServiceRoleClient.mockReturnValue({ from } as never);
  return { insert, from };
}

/** Allow any unrelated background work to settle before assertions. */
const flushAudit = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  jest.clearAllMocks();
  stubAuditClient();
  // By default the monitor returned a healthy snapshot, not missing evidence.
  mockedSnapshots.mockResolvedValue([
    { symbol: 'USDC', maxDeviationPercent: 0, riskLevel: 'normal' } as never,
  ]);
  // By default no ML model -> rule-based fallback for manipulationRiskScore.
  mockedScorePreTradeMultiHorizon.mockReturnValue(null);
  // resetMocks wipes the factory default; re-establish so getModelStatus()
  // returns a valid object (mlModelVersion = null) instead of undefined.
  mockedGetModelStatus.mockReturnValue({ active: false, trainedAt: null, metrics: {} });
  mockedMarketContext.mockResolvedValue(null);
  // Decision-input reference evidence: unavailable-by-default (null) so lane
  // tests stay hermetic; resetMocks wipes the factory implementations above.
  mockedFetchChainlinkReference.mockResolvedValue(null);
  mockedFetchRedStoneReference.mockResolvedValue(null);
  mockedGetMarketReference.mockResolvedValue(null);
  // Default: v2 signer returns a stub so result.attestation is non-null when
  // schemaVersion=2 is exercised. The stub echoes the resolved CAIP-19 ids and
  // derives coverageStatus from the quorum participant count (mirroring the real
  // attestation) so provenance assertions can target realistic values. Individual
  // tests override as needed.
  mockedSignAttestationV2.mockImplementation(
    (input: { participantCount?: number; sourceAssetId?: string; destinationAssetId?: string }) =>
      ({
        uid: '0xV2STUB',
        schemaVersion: 2,
        attester: '0xV2ATTESTER',
        data: {
          coverageStatus: (input.participantCount ?? 0) >= 3 ? 'SUFFICIENT' : 'INSUFFICIENT',
          sourceAssetId: input.sourceAssetId,
          destinationAssetId: input.destinationAssetId,
        },
      }) as never
  );
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('preTradeSafetyCheck — verdict engine', () => {
  it('returns PASS when all oracles agree, data is fresh, and no depeg', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('PASS');
    expect(result.staleDataRisk).toBe(false);
    expect(result.crossProviderAgreement).toBeCloseTo(0.99, 2);
    expect(result.manipulationRiskScore).toBeLessThan(0.1);
    expect(result.participantCount).toBe(3);
    expect(result.warnings).toEqual(['No oracle risk signals detected.']);
    expect(result.contributingFactors).toHaveLength(0);
  });

  it('returns BLOCK when the asset has no oracle coverage (UnsupportedSymbolError)', async () => {
    mockedGetConsensusPrice.mockRejectedValue(
      new UnsupportedSymbolError('No active feeds for WIDGET on ethereum')
    );

    const result = await preTradeSafetyCheck(makeInput({ asset: 'WIDGET', tradeAmountUsd: 500 }));

    expect(result.verdict).toBe('BLOCK');
    expect(result.consensusPrice).toBe(0);
    expect(result.manipulationRiskScore).toBe(1);
    expect(result.recommendedMaxPositionUsd).toBe(0);
    expect(result.participantCount).toBe(0);
    expect(result.contributingFactors[0].rule).toBe('oracle_coverage');
  });

  it('rethrows unexpected (non-UnsupportedSymbol) errors from consensus', async () => {
    mockedGetConsensusPrice.mockRejectedValue(new Error('RPC down'));

    await expect(preTradeSafetyCheck(makeInput())).rejects.toThrow('RPC down');
  });

  it('returns CAUTION when max provider deviation is between 1.0% and 3.0%', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 1.5 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860, deviationPct: 0.1 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1860, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('CAUTION');
    expect(result.maxDeviationPct).toBeCloseTo(1.5, 1);
    const factor = result.contributingFactors.find((f) => f.rule === 'max_provider_deviation_pct');
    expect(factor?.triggeredVerdict).toBe('CAUTION');
  });

  it('returns DANGER when max provider deviation is between 3.0% and 8.0%', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, deviationPct: 4.2 }),
      makeProvider({ provider: 'redstone' as OracleProvider, deviationPct: 0.1 }),
      makeProvider({ provider: 'api3' as OracleProvider, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('DANGER');
  });

  it('returns BLOCK when max provider deviation >= 8.0%', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, deviationPct: 9.5 }),
      makeProvider({ provider: 'redstone' as OracleProvider, deviationPct: 0.1 }),
      makeProvider({ provider: 'api3' as OracleProvider, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('BLOCK');
  });
});

describe('preTradeSafetyCheck — staleness rule (cadence-relative)', () => {
  it('does NOT flag staleness when no observed cadence baseline exists', async () => {
    // Absence of evidence is not staleness: without a baseline we never block.
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(new Map());
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, dataAgeSeconds: 650 }),
      makeProvider({ provider: 'redstone' as OracleProvider, dataAgeSeconds: 5 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).not.toBe('BLOCK');
    expect(result.staleDataRisk).toBe(false);
    expect(result.contributingFactors.find((f) => f.rule === 'data_stale_seconds')).toBeUndefined();
  });

  it('does NOT flag a slow-but-healthy source within its own cadence', async () => {
    // API3-like ~24h cadence; a normal 24h-old reading is well within rhythm.
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(
      new Map<string, number | null>([['api3', 86_400]])
    );
    const providers = [
      makeProvider({ provider: 'api3' as OracleProvider, dataAgeSeconds: 86_400 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).not.toBe('BLOCK');
    expect(result.staleDataRisk).toBe(false);
  });

  it('returns a soft CAUTION when a feed falls ~8x behind its own cadence', async () => {
    // Chainlink-like ~15min cadence; 8000s is ~9x the p90 -> stale.
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(
      new Map<string, number | null>([['chainlink', 900]])
    );
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, dataAgeSeconds: 8000 }),
      makeProvider({ provider: 'redstone' as OracleProvider, dataAgeSeconds: 5 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('CAUTION');
    expect(result.staleDataRisk).toBe(true);
    expect(result.contributingFactors.find((f) => f.rule === 'data_stale_seconds')).toBeDefined();
  });

  it('returns BLOCK only when data age is >= 7 days AND the price diverges from consensus (genuinely dead)', async () => {
    // The 7d hard backstop is fail-closed for genuinely dead data: the feed is
    // both >=7d old AND its price is well off the fresh consensus.
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(
      new Map<string, number | null>([['chainlink', 900]])
    );
    const providers = [
      makeProvider({
        provider: 'chainlink' as OracleProvider,
        dataAgeSeconds: 700_000,
        price: 1900,
      }),
      makeProvider({ provider: 'redstone' as OracleProvider, dataAgeSeconds: 5, price: 1860 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('BLOCK');
    expect(result.staleDataRisk).toBe(true);
    expect(
      result.contributingFactors.find(
        (f) => f.rule === 'data_stale_seconds' && f.triggeredVerdict === 'BLOCK'
      )
    ).toBeDefined();
  });

  it('does NOT hard-block a 7d-stale timestamp when the price agrees with consensus (timestamp anomaly)', async () => {
    // Mirrors the real API3 communal-dAPI behavior: the dAPI reports a 7-120d-old
    // `updatedAt` while serving a current price within <1% of fresh providers.
    // Such a stale timestamp must surface as a soft CAUTION, never a BLOCK —
    // otherwise BTC/ETH/USDC/SOL would falsely block on every chain API3 covers.
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(new Map());
    const providers = [
      makeProvider({ provider: 'api3' as OracleProvider, dataAgeSeconds: 700_000, price: 1860 }),
      makeProvider({ provider: 'chainlink' as OracleProvider, dataAgeSeconds: 5, price: 1860 }),
      makeProvider({ provider: 'redstone' as OracleProvider, dataAgeSeconds: 5, price: 1860 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).not.toBe('BLOCK');
    expect(result.verdict).toBe('CAUTION');
    expect(result.providerPrices.api3.timestampAnomaly).toBe(true);
    expect(result.providerPrices.chainlink.timestampAnomaly).toBe(false);
    expect(
      result.contributingFactors.find((f) => f.rule === 'data_stale_timestamp_anomaly')
    ).toBeDefined();
  });

  it('does not call a total source outage a corroborated timestamp anomaly', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus(
        ['chainlink', 'api3', 'redstone'].map((provider) =>
          makeProvider({
            provider: provider as OracleProvider,
            dataAgeSeconds: 8 * 86_400,
            price: 1860,
            isStale: false,
          })
        )
      )
    );
    const result = await preTradeSafetyCheck(makeInput());
    expect(result.verdict).toBe('BLOCK');
    expect(Object.values(result.providerPrices).every((p) => p.timestampAnomaly === false)).toBe(
      true
    );
    expect(result.contributingFactors.some((f) => f.rule === 'data_stale_timestamp_anomaly')).toBe(
      false
    );
  });
});

describe('preTradeSafetyCheck — agreement & depeg rules', () => {
  it('returns BLOCK when cross-provider agreement <= 0.7', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider }),
      makeProvider({ provider: 'redstone' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers, { agreement: 0.65 }));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('BLOCK');
    expect(result.crossProviderAgreement).toBeCloseTo(0.65, 2);
    expect(
      result.contributingFactors.find((f) => f.rule === 'cross_provider_agreement')
    ).toBeDefined();
  });

  it('returns BLOCK when a stablecoin depeg >= 3.0% is active', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedSnapshots.mockResolvedValue([
      {
        symbol: 'USDT',
        maxDeviationPercent: 3.5,
        riskLevel: 'critical',
      } as never,
    ]);

    const result = await preTradeSafetyCheck(makeInput({ asset: 'USDT' }));

    expect(result.verdict).toBe('BLOCK');
    expect(result.depegWarnings).toHaveLength(1);
    expect(result.contributingFactors.find((f) => f.rule === 'stablecoin_depeg_pct')).toBeDefined();
    expect(mockedSnapshots).toHaveBeenCalledWith({
      symbols: ['USDT'],
      signal: undefined,
      chain: 'ethereum',
    });
  });

  it('ignores depeg deviations below the 0.3% caution threshold', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedSnapshots.mockResolvedValue([
      {
        symbol: 'USDC',
        maxDeviationPercent: 0.1,
        riskLevel: 'normal',
      } as never,
    ]);

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.depegWarnings).toHaveLength(0);
    expect(result.verdict).toBe('PASS');
  });
});

describe('preTradeSafetyCheck — position size ratio', () => {
  it('returns CAUTION when trade size exceeds recommended max by 1.5x', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput({ tradeAmountUsd: 1_700_000 }));

    const factor = result.contributingFactors.find((f) => f.rule === 'position_to_liquidity_ratio');
    expect(factor?.triggeredVerdict).toBe('CAUTION');
    expect(result.verdict).toBe('CAUTION');
  });

  it('returns DANGER when trade size far exceeds recommended max (3x)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput({ tradeAmountUsd: 3_500_000 }));

    const factor = result.contributingFactors.find((f) => f.rule === 'position_to_liquidity_ratio');
    expect(factor?.triggeredVerdict).toBe('DANGER');
    expect(result.verdict).toBe('DANGER');
  });
});

describe('preTradeSafetyCheck — worst verdict aggregation', () => {
  it('picks the worst verdict across multiple triggered rules', async () => {
    // deviation 9.5% -> BLOCK; chainlink 8000s vs 900s cadence -> CAUTION (soft)
    mockedGetFeedStalenessBaselineMap.mockResolvedValue(
      new Map<string, number | null>([['chainlink', 900]])
    );
    const providers = [
      makeProvider({
        provider: 'chainlink' as OracleProvider,
        deviationPct: 9.5,
        dataAgeSeconds: 8000,
      }),
      makeProvider({
        provider: 'redstone' as OracleProvider,
        deviationPct: 0.1,
        dataAgeSeconds: 5,
      }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('BLOCK');
    const rules = result.contributingFactors.map((f) => f.rule);
    expect(rules).toContain('max_provider_deviation_pct');
    expect(rules).toContain('data_stale_seconds');
  });
});

describe('preTradeSafetyCheck — targetProviders filter', () => {
  it('only considers targetProviders when computing deviation & spread', async () => {
    // redstone deviates 5% but is excluded via targetProviders -> should NOT trigger.
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.1 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860, deviationPct: 5.0 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1860, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ targetProviders: ['chainlink', 'api3'] }));

    expect(mockedGetConsensusPrice).toHaveBeenCalledWith('ETH', 'ethereum', undefined, [
      'chainlink',
      'api3',
    ]);
    expect(result.maxDeviationPct).toBeCloseTo(0.1, 1);
    expect(result.verdict).toBe('PASS');
  });
});

describe('preTradeSafetyCheck — resilience (non-blocking paths)', () => {
  it('does not return a verdict when the audit log write rejects', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    // Audit insert rejects.
    const insert = jest.fn().mockRejectedValue(new Error('DB down'));
    mockedCreateServiceRoleClient.mockReturnValue({
      from: jest.fn().mockReturnValue({ insert }),
    } as never);

    await expect(preTradeSafetyCheck(makeInput())).rejects.toThrow(
      'Pre-trade audit persistence failed'
    );
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('does not return a zero-coverage BLOCK when its audit write fails', async () => {
    mockedGetConsensusPrice.mockRejectedValue(new UnsupportedSymbolError('unavailable'));
    const insert = jest.fn().mockResolvedValue({ error: { message: 'DB down' } });
    mockedCreateServiceRoleClient.mockReturnValue({
      from: jest.fn().mockReturnValue({ insert }),
    } as never);

    await expect(preTradeSafetyCheck(makeInput())).rejects.toThrow(
      'Pre-trade audit persistence failed'
    );
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('does not fail the check when stablecoin snapshot fetch rejects', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedSnapshots.mockRejectedValue(new Error('snapshot service down'));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('PASS');
    expect(result.depegWarnings).toEqual([]);
  });
});

describe('preTradeSafetyCheck — output invariants', () => {
  it('always clamps manipulationRiskScore to [0, 1] and floors position at $10k', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.manipulationRiskScore).toBeGreaterThanOrEqual(0);
    expect(result.manipulationRiskScore).toBeLessThanOrEqual(1);
    expect(result.recommendedMaxPositionUsd).toBeGreaterThanOrEqual(10_000);
  });

  it('records latency and an ISO timestamp', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(() => new Date(result.evaluatedAt).toISOString()).not.toThrow();
  });

  it('writes an audit row with the verdict and asset', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput({ asset: 'ETH', action: 'borrow' }));
    await flushAudit();

    expect(insert).toHaveBeenCalledTimes(1);
    const payload = insert.mock.calls[0][0];
    expect(payload.asset).toBe('ETH');
    expect(payload.action).toBe('borrow');
    expect(payload.verdict).toBe('PASS');
    expect(payload.chain_id).toBe(1);
  });
});

describe('preTradeSafetyCheck — protocol safety context', () => {
  it('leaves protocolSafety null when no protocolId is provided (backward compat)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.protocolSafety).toBeNull();
  });

  it('returns null protocolSafety and does not fail when protocolId is unknown', async () => {
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(undefined);
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput({ protocolId: 'nope' }));

    expect(result.protocolSafety).toBeNull();
    expect(result.verdict).toBe('PASS');
    expect(
      result.contributingFactors.find((f) => f.rule === 'protocol_buffer_consumed')
    ).toBeUndefined();
  });

  it('returns null protocolSafety when the asset is not in the protocol', async () => {
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(
      makeMockProtocol({
        assets: [
          {
            symbol: 'WBTC',
            liquidationThreshold: 1.2821,
            maxLtv: 0.73,
            collateralFactor: 0.73,
            exchangeRate: 1,
            liquidationCollateralRatio: 1.2821,
          },
        ],
      })
    );
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput({ protocolId: 'aave-v3-ethereum' }));

    expect(result.protocolSafety).toBeNull();
  });

  it('escalates to DANGER on a borrow when oracle deviation consumes >=80% of the protocol buffer', async () => {
    // Aave ETH critical deviation = 3.616%. deviation 2.9% → buffer 80.2% → DANGER.
    // The deviation rule alone (2.9% < 3.0%) would only yield CAUTION, so a DANGER
    // verdict proves the protocol rule escalated it.
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(makeMockProtocol());
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 2.9 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860, deviationPct: 0.1 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1860, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(
      makeInput({ action: 'borrow', protocolId: 'aave-v3-ethereum' })
    );

    expect(result.protocolSafety).not.toBeNull();
    expect(result.protocolSafety?.criticalDeviationPct).toBeCloseTo(3.62, 1);
    expect(result.protocolSafety?.bufferConsumedPct).toBeGreaterThanOrEqual(80);
    const factor = result.contributingFactors.find((f) => f.rule === 'protocol_buffer_consumed');
    expect(factor?.triggeredVerdict).toBe('DANGER');
    expect(result.verdict).toBe('DANGER');
  });

  it('keeps protocol context informational for swaps (no verdict escalation)', async () => {
    // Same 2.9% deviation on a swap: protocol buffer is consumed but the rule
    // does NOT escalate (swap is not a lending action). Verdict stays CAUTION.
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(makeMockProtocol());
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 2.9 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860, deviationPct: 0.1 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1860, deviationPct: 0.1 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(
      makeInput({ action: 'swap', protocolId: 'aave-v3-ethereum' })
    );

    expect(result.protocolSafety).not.toBeNull();
    expect(result.protocolSafety?.bufferConsumedPct).toBeGreaterThanOrEqual(80);
    expect(
      result.contributingFactors.find((f) => f.rule === 'protocol_buffer_consumed')
    ).toBeUndefined();
    expect(result.verdict).toBe('CAUTION');
  });

  it('writes protocol_id and protocol_safety to the audit row when protocolId is provided', async () => {
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(makeMockProtocol());
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput({ protocolId: 'aave-v3-ethereum' }));
    await flushAudit();

    const payload = insert.mock.calls[0][0];
    expect(payload.protocol_id).toBe('aave-v3-ethereum');
    expect(payload.protocol_safety).not.toBeNull();
    expect(payload.protocol_safety.protocolName).toBe('Aave V3');
  });
});

describe('preTradeSafetyCheck — ML score plumbing', () => {
  it('uses the ML combined score as manipulationRiskScore and exposes both horizons', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider(),
        makeProvider({ provider: 'pyth' as OracleProvider, isOutlier: true, reputationScore: 70 }),
      ])
    );
    mockedScorePreTradeMultiHorizon.mockReturnValue({
      combined: 0.42,
      score1h: 0.005,
      score6h: 0.42,
      riskLevel: 'high',
      mediumThreshold: 0.5,
      highThreshold: 0.6,
    });

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.mlScore).toBe(0.42);
    expect(result.mlScore1h).toBe(0.005);
    expect(result.mlScore6h).toBe(0.42);
    expect(result.mlRiskLevel).toBe('high');
    expect(result.manipulationRiskScore).toBe(0.42);
    // getModelStatus is mocked to return trainedAt: null.
    expect(result.mlModelVersion).toBeNull();
    // The scorer received the 11-feature set (incl. the v2 temporal features).
    expect(mockedScorePreTradeMultiHorizon).toHaveBeenCalledTimes(1);
    const [features, opts] = mockedScorePreTradeMultiHorizon.mock.calls[0];
    expect(features).toEqual(
      expect.objectContaining({
        meanDeviationPct: expect.any(Number),
        staleRatio: expect.any(Number),
        deviationVelocity1h: expect.any(Number),
        rollingVolatility6h: expect.any(Number),
        deviationVelocity3h: expect.any(Number),
        participantCountDelta1h: expect.any(Number),
        maxDeviationZscore24h: expect.any(Number),
      })
    );
    // v3 governance features must carry REAL live values (train/serve skew
    // guard): the model was trained on them, so scoring at the neutral prior
    // would silently degrade pre-trade relative to Oracle Watch.
    expect(features.agreement).toEqual(expect.any(Number));
    expect(features.outlierCount).toBe(1); // pyth flagged outlier
    expect(features.minReputation).toBeCloseTo(0.7, 5); // min(90,70)/100
    expect(features.avgReputation).toBeCloseTo(0.8, 5); // mean(90,70)/100
    // Asset class routing: the input asset flows through for calibration.
    expect(opts).toEqual({ assetClass: 'ETH' });
  });

  it('surfaces stale model freshness without changing the advisory score', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedGetModelStatus.mockReturnValue({
      active: true,
      trainedAt: new Date(Date.now() - 32 * 24 * 60 * 60 * 1_000).toISOString(),
      metrics: {},
    });
    mockedScorePreTradeMultiHorizon.mockReturnValue({
      combined: 0.42,
      score1h: 0.005,
      score6h: 0.42,
    });

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.mlScore).toBe(0.42);
    expect(result.manipulationRiskScore).toBe(0.42);
    expect(result.mlModelFreshness).toBe('stale');
    expect(result.mlModelAgeDays).toBeGreaterThan(30);
    expect(result.mlModelReviewAfterDays).toBe(30);
  });

  it('passes the v4 oracle-vs-market divergence feature when a model is active', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedGetModelStatus.mockReturnValue({
      active: true,
      trainedAt: '2026-08-30T00:00:00Z',
      metrics: {},
    });
    mockedMarketContext.mockResolvedValue({
      divergencePct: 2.5,
      exchangeCount: 3,
      crossExchangeSpreadPct: 0.1,
      medianBidAskSpreadPct: 0.02,
      logVolume: 8,
    });
    mockedScorePreTradeMultiHorizon.mockReturnValue({
      combined: 0.5,
      score1h: 0.4,
      score6h: 0.5,
    });

    await preTradeSafetyCheck(makeInput());

    // The external-truth feature is only fetched when the model is active
    // (hot path unchanged under the rules-only fallback) and flows through.
    expect(mockedMarketContext).toHaveBeenCalledWith('ETH', expect.any(Number));
    const [features] = mockedScorePreTradeMultiHorizon.mock.calls[0];
    expect(features.oracleVsMarketDeviationPct).toBe(2.5);
  });

  it('falls back to the rule-based score when no ML model is active (multi-horizon null)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedScorePreTradeMultiHorizon.mockReturnValue(null);

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.mlScore).toBeNull();
    expect(result.mlScore1h).toBeNull();
    expect(result.mlScore6h).toBeNull();
    // Rule-based fallback still produces a valid score in [0, 0.1] for a clean case.
    expect(result.manipulationRiskScore).toBeLessThan(0.1);
    expect(result.manipulationRiskScore).toBeGreaterThanOrEqual(0);
    // No 24h history available (supabase mocked) -> anomaly layer degrades to 0.
    expect(result.anomalyScore).toBe(0);
  });
});

describe('preTradeSafetyCheck — v2 schema', () => {
  it('quorum gate: <3 providers escalates to BLOCK + INSUFFICIENT_COVERAGE (v2 only)', async () => {
    // 1 provider — would PASS under v1, but v2's quorum gate forces BLOCK.
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('BLOCK');
    const factor = result.contributingFactors.find((f) => f.rule === 'oracle_coverage');
    expect(factor).toBeDefined();
    expect(factor?.triggeredVerdict).toBe('BLOCK');
    expect(factor?.value).toBe(1);
    expect(factor?.threshold).toBe(3);
  });

  it('quorum gate: ≥3 providers stays PASS (no INSUFFICIENT_COVERAGE factor)', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider }),
      makeProvider({ provider: 'redstone' as OracleProvider }),
      makeProvider({ provider: 'api3' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('PASS');
    expect(result.contributingFactors.find((f) => f.rule === 'oracle_coverage')).toBeUndefined();
  });

  it('v1 (default) does NOT apply the quorum gate — 1 provider still PASS', async () => {
    // Proves the gate is v2-only: same 1-provider input, no schemaVersion → PASS.
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('PASS');
    expect(mockedSignAttestationV2).not.toHaveBeenCalled();
  });

  it('v2 routes to signAttestationV2 with CAIP-19 source/destination ids + observations', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(
      makeInput({ schemaVersion: 2, destinationAsset: 'USDC' })
    );

    expect(mockedSignAttestationV2).toHaveBeenCalledTimes(1);
    const arg = mockedSignAttestationV2.mock.calls[0][0];
    // CAIP-19 pair binding (real resolution, not mocked).
    expect(arg.sourceAssetId).toBe('eip155:1/slip44:60'); // ETH native
    expect(arg.destinationAssetId).toBe(
      'eip155:1/erc20:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    ); // USDC
    expect(arg.subjectChainId).toBe(1);
    expect(arg.participantCount).toBe(3);
    // Provider observations are built from consensus.providers.
    expect(arg.providerObservations).toHaveLength(3);
    expect(arg.providerObservations[0].provider).toBe('chainlink');
    // Stubbed v2 attestation flows into the result.
    expect(result.attestation?.schemaVersion).toBe(2);
  });

  it('commits a Stork shadow observation with its feed ID but excludes it from v2 gates', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, feedId: 'chainlink-eth' }),
      makeProvider({ provider: 'redstone' as OracleProvider, feedId: 'redstone-eth' }),
      makeProvider({ provider: 'api3' as OracleProvider, feedId: 'api3-eth' }),
      makeProvider({
        provider: 'stork' as OracleProvider,
        price: 1,
        deviationPct: -99,
        isOutlier: true,
        countsTowardOracleQuorum: false,
        feedId: '0xstorketh',
      }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers, { participantCount: 3 }));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('PASS');
    expect(result.maxDeviationPct).toBe(0.1);
    const observations = mockedSignAttestationV2.mock.calls[0][0].providerObservations;
    expect(observations).toContainEqual(
      expect.objectContaining({
        provider: 'stork',
        feedId: '0xstorketh',
        included: false,
        exclusionReason: 'SHADOW_ONLY',
      })
    );
  });

  it('v2 destinationAsset defaults to the source asset when omitted (degenerate pair)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'redstone' as OracleProvider }),
        makeProvider({ provider: 'api3' as OracleProvider }),
      ])
    );

    await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    const arg = mockedSignAttestationV2.mock.calls[0][0];
    expect(arg.sourceAssetId).toBe(arg.destinationAssetId);
    expect(arg.sourceAssetId).toBe('eip155:1/slip44:60');
  });

  it('v2 independence gate: a fake quorum (3 same-operator participants) BLOCKs with INSUFFICIENT_INDEPENDENCE', async () => {
    // Quorum clears (3 providers) but all chainlink → 1 distinct non-derived
    // group → independence gate must BLOCK (v2 only).
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'chainlink' as OracleProvider }),
      ])
    );

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('BLOCK');
    const factor = result.contributingFactors.find((f) => f.rule === 'oracle_independence');
    expect(factor).toBeDefined();
    expect(factor?.triggeredVerdict).toBe('BLOCK');
    expect(factor?.value).toBe(1);
    expect(factor?.threshold).toBe(2);
  });

  it('v2 independence gate: ≥2 distinct non-derived groups passes (no oracle_independence factor)', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider }),
      makeProvider({ provider: 'redstone' as OracleProvider }),
      makeProvider({ provider: 'api3' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('PASS');
    expect(
      result.contributingFactors.find((f) => f.rule === 'oracle_independence')
    ).toBeUndefined();
  });

  it('v2 independence gate: a derived source (TWAP) does NOT satisfy the group count', async () => {
    // chainlink + TWAP + flare → 2 non-derived groups → ASSESSED (passes).
    // Proves TWAP is excluded from the independence count (Raul 16:09).
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider }),
      makeProvider({ provider: 'twap' as OracleProvider }),
      makeProvider({ provider: 'flare' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('PASS');
    expect(
      result.contributingFactors.find((f) => f.rule === 'oracle_independence')
    ).toBeUndefined();
  });

  it('v2: a 2-group asset (VVV-like) is stopped by the quorum gate, NOT independence', async () => {
    // 2 distinct non-derived groups (dia + flare) clear independence, but
    // the participant count (2) fails the quorum → BLOCK via INSUFFICIENT_COVERAGE.
    // Independence must NOT fire (it would be a false INSUFFICIENT_INDEPENDENCE).
    const providers = [
      makeProvider({ provider: 'dia' as OracleProvider }),
      makeProvider({ provider: 'flare' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));

    expect(result.verdict).toBe('BLOCK');
    expect(result.contributingFactors.find((f) => f.rule === 'oracle_coverage')).toBeDefined();
    expect(
      result.contributingFactors.find((f) => f.rule === 'oracle_independence')
    ).toBeUndefined();
  });

  it('v3 routes the same evidence to the v3 signer (not v2)', async () => {
    // v3 is v2's evidence + the signed independence threshold. The gates are
    // identical; only the signer differs, and it must be the v3 one.
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'api3' as OracleProvider }),
        makeProvider({ provider: 'redstone' as OracleProvider }),
      ])
    );

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 3 }));

    expect(mockedSignAttestationV3).toHaveBeenCalledTimes(1);
    expect(mockedSignAttestationV2).not.toHaveBeenCalled();

    // The input handed to the signer carries the same evidence v2 would get.
    const input = mockedSignAttestationV3.mock.calls[0][0];
    expect(input.verdict).toBe(result.verdict);
    expect(input.participantCount).toBe(3);
  });

  it('routes only a policy-admitted VERITAS gate to 1800-second signing', async () => {
    mockedSignAttestationV3.mockResolvedValue(null);
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'api3' as OracleProvider }),
        makeProvider({ provider: 'redstone' as OracleProvider }),
      ])
    );
    await preTradeSafetyCheck(
      makeInput({
        asset: 'WETH',
        destinationAsset: 'USDC',
        chainId: 1,
        tradeAmountUsd: 50_000,
        schemaVersion: 3,
      }),
      {
        apiKeyId: 'veritas-temporary-key',
        veritasJointRunPolicyId: 'candidate-policy',
      }
    );
    expect(mockedVeritasAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        partnerId: 'veritas',
        policyId: 'candidate-policy',
        apiKeyId: 'veritas-temporary-key',
      }),
      'sign'
    );
    expect(mockedSignAttestationV3).toHaveBeenCalledWith(expect.any(Object), {
      validForSeconds: 1800,
    });
  });

  it('v3 applies both gates exactly as v2 does', async () => {
    // 2 distinct groups (dia + flare) clear independence; 2 participants
    // fail the quorum → BLOCK via INSUFFICIENT_COVERAGE, independence silent.
    // This is the same shape as the VVV production record.
    const providers = [
      makeProvider({ provider: 'dia' as OracleProvider }),
      makeProvider({ provider: 'flare' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ schemaVersion: 3 }));

    expect(result.verdict).toBe('BLOCK');
    expect(result.contributingFactors.find((f) => f.rule === 'oracle_coverage')).toBeDefined();
    expect(
      result.contributingFactors.find((f) => f.rule === 'oracle_independence')
    ).toBeUndefined();
  });

  it('v1 (default) does NOT apply the independence gate', async () => {
    // Same 3 chainlink participants, no schemaVersion → v1 passes (no gate).
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'chainlink' as OracleProvider }),
      ])
    );

    const result = await preTradeSafetyCheck(makeInput());

    expect(result.verdict).toBe('PASS');
  });

  it('v2 signs the attestation with an explicit unresolved marker when the source asset is unresolvable to CAIP-19 (rule #10)', async () => {
    // Exotic symbol with oracle coverage but no token-registry entry → CAIP-19
    // null. Per Raul's rule #10 (every BLOCK / verdict path must be signed), we
    // do NOT skip the signature — we sign with an explicit
    // `unresolved:<symbol>@<chain>` marker so the binding gap is visible inside
    // the signed artifact instead of silently dropping the signature (which
    // would leave it fail-open downstream). This removes the unsigned-BLOCK
    // residual at the structural level.
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus(
        [
          makeProvider({ provider: 'chainlink' as OracleProvider }),
          makeProvider({ provider: 'redstone' as OracleProvider }),
          makeProvider({ provider: 'api3' as OracleProvider }),
        ],
        { symbol: 'EXOTIC' }
      )
    );

    const result = await preTradeSafetyCheck(makeInput({ asset: 'EXOTIC', schemaVersion: 2 }));

    // The v2 attestation IS issued (never skipped), carrying the unresolved marker.
    expect(mockedSignAttestationV2).toHaveBeenCalledTimes(1);
    const arg = mockedSignAttestationV2.mock.calls[0][0];
    expect(arg.sourceAssetId).toBe('unresolved:EXOTIC@1');
    // destinationAsset omitted → falls back to the source symbol → same marker.
    expect(arg.destinationAssetId).toBe('unresolved:EXOTIC@1');
    expect(result.attestation?.schemaVersion).toBe(2);
    // Verdict still computed normally (quorum passes with 3 providers).
    expect(result.verdict).toBe('PASS');
  });
});

describe('preTradeSafetyCheck — attestation provenance audit (0026)', () => {
  it('writes signed=true + uid + attester + schema_version=2 + coverage_status to the audit row on a v2 PASS', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider }),
      makeProvider({ provider: 'redstone' as OracleProvider }),
      makeProvider({ provider: 'api3' as OracleProvider }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));
    await flushAudit();

    expect(insert).toHaveBeenCalledTimes(1);
    const payload = insert.mock.calls[0][0];
    expect(payload.signed).toBe(true);
    expect(payload.attestation_uid).toBe('0xV2STUB');
    expect(payload.attester).toBe('0xV2ATTESTER');
    expect(payload.schema_version).toBe(2);
    expect(payload.coverage_status).toBe('SUFFICIENT');
    expect(payload.unresolved_asset).toBeNull();
  });

  it('records coverage_status=INSUFFICIENT for a v2 quorum-gated BLOCK', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput({ schemaVersion: 2 }));
    await flushAudit();

    const payload = insert.mock.calls[0][0];
    expect(payload.signed).toBe(true);
    expect(payload.verdict).toBe('BLOCK');
    expect(payload.coverage_status).toBe('INSUFFICIENT');
  });

  it('captures the unresolved:<symbol>@<chain> marker in unresolved_asset (v2 registry gap)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus(
        [
          makeProvider({ provider: 'chainlink' as OracleProvider }),
          makeProvider({ provider: 'redstone' as OracleProvider }),
          makeProvider({ provider: 'api3' as OracleProvider }),
        ],
        { symbol: 'EXOTIC' }
      )
    );
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput({ asset: 'EXOTIC', schemaVersion: 2 }));
    await flushAudit();

    const payload = insert.mock.calls[0][0];
    expect(payload.signed).toBe(true);
    expect(payload.unresolved_asset).toBe('unresolved:EXOTIC@1');
  });

  it('writes signed=false + null uid + schema_version=1 when no attester key is configured (v1 default)', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    const { insert } = stubAuditClient();

    await preTradeSafetyCheck(makeInput());
    await flushAudit();

    const payload = insert.mock.calls[0][0];
    expect(payload.signed).toBe(false);
    expect(payload.attestation_uid).toBeNull();
    expect(payload.attester).toBeNull();
    expect(payload.schema_version).toBe(1);
    expect(payload.coverage_status).toBeNull();
    expect(payload.unresolved_asset).toBeNull();
  });
});

describe('workflow assessment scope and action semantics', () => {
  beforeEach(() => mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()])));
  it('rejects an unknown explicit chain without querying cross-chain consensus', async () => {
    await expect(preTradeSafetyCheck(makeInput({ chainId: 999999 }))).rejects.toThrow(
      'cross-chain fallback'
    );
    expect(mockedGetConsensusPrice).not.toHaveBeenCalled();
  });

  it('uses reviewed Base price evidence for Base Sepolia while preserving v3 subject identity', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus(
        [
          makeProvider({ provider: 'chainlink' as OracleProvider }),
          makeProvider({ provider: 'redstone' as OracleProvider }),
          makeProvider({ provider: 'api3' as OracleProvider }),
        ],
        { chain: Blockchain.BASE, symbol: 'WETH' }
      )
    );

    await preTradeSafetyCheck(
      makeInput({
        asset: 'WETH',
        destinationAsset: 'USDC',
        chainId: 84532,
        schemaVersion: 3,
      })
    );

    expect(mockedGetConsensusPrice).toHaveBeenCalledWith(
      'WETH',
      Blockchain.BASE,
      undefined,
      undefined
    );
    const signedInput = mockedSignAttestationV3.mock.calls[0][0];
    expect(signedInput.subjectChainId).toBe(84532);
    expect(signedInput.sourceAssetId).toBe(
      'eip155:84532/erc20:0x4200000000000000000000000000000000000006'
    );
    expect(signedInput.destinationAssetId).toBe(
      'eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e'
    );
  });

  it('reports an unavailable requested protocol and an honest sizing basis', async () => {
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(null);
    const result = await preTradeSafetyCheck(makeInput({ protocolId: 'missing' }));
    expect(result.assessmentScope?.unavailableDimensions).toContainEqual({
      dimension: 'protocol_parameters',
      reason: 'UNKNOWN_PROTOCOL',
    });
    expect(result.assessmentScope?.evaluatedDimensions).not.toContain('protocol_parameters');
    expect(result.sizingBasis?.executionCapacityVerified).toBe(false);
    expect(result.sizingBasis?.inputsMissing).toContain('venue_liquidity');
  });

  it('does not evaluate a protocol on a different chain', async () => {
    mockedGetProtocolByIdWithDynamicData.mockResolvedValue(makeMockProtocol({ chain: 'base' }));
    const result = await preTradeSafetyCheck(makeInput({ protocolId: 'aave-v3-base' }));
    expect(result.assessmentScope?.unavailableDimensions).toContainEqual({
      dimension: 'protocol_parameters',
      reason: 'PROTOCOL_CHAIN_MISMATCH',
    });
    expect(result.protocolSafety).toBeNull();
  });

  it.each(['repay', 'lend', 'liquidate'] as const)(
    '%s keeps oracle gates but never applies a new-borrow buffer freeze',
    async (action) => {
      mockedGetProtocolByIdWithDynamicData.mockResolvedValue(makeMockProtocol());
      mockedGetConsensusPrice.mockResolvedValue(
        makeConsensus([
          makeProvider({ provider: 'chainlink' as OracleProvider, deviationPct: 2.9 }),
          makeProvider({ provider: 'api3' as OracleProvider, deviationPct: 0 }),
        ])
      );
      const result = await preTradeSafetyCheck(
        makeInput({ action, protocolId: 'aave-v3-ethereum', schemaVersion: 3 })
      );
      expect(result.protocolSafety?.bufferConsumedPct).toBeGreaterThanOrEqual(80);
      expect(result.recommendedActions.some((a) => a.type === 'freeze_borrow')).toBe(false);
      expect(result.contributingFactors.some((f) => f.rule.startsWith('protocol_buffer'))).toBe(
        false
      );
      expect(result.verdict).toBe('BLOCK'); // unchanged 3-provider evidence gate
      expect(result.contributingFactors.some((f) => f.rule === 'oracle_coverage')).toBe(true);
    }
  );

  it('preserves source timestamps and marks monitor failure as unavailable', async () => {
    mockedSnapshots.mockRejectedValue(new Error('monitor unavailable'));
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([makeProvider({ timestamp: 1000, dataAgeSeconds: null })])
    );
    const result = await preTradeSafetyCheck(makeInput({ asset: 'USDC' }));
    expect(result.providerPrices.chainlink.timestamp).toBe(1000);
    expect(result.providerPrices.chainlink.freshnessKnown).toBe(false);
    expect(result.assessmentScope?.unavailableDimensions).toContainEqual({
      dimension: 'stablecoin_peg',
      reason: 'PEG_MONITOR_UNAVAILABLE',
    });
  });

  it.each([
    { name: 'empty results', snapshots: [] },
    {
      name: 'only another coin',
      snapshots: [{ symbol: 'USDT', maxDeviationPercent: 0, riskLevel: 'normal' }],
    },
    {
      name: 'invalid deviation',
      snapshots: [{ symbol: 'USDC', maxDeviationPercent: Number.NaN, riskLevel: 'normal' }],
    },
  ])(
    'does not treat missing or invalid target peg evidence as evaluated: $name',
    async ({ snapshots }) => {
      mockedSnapshots.mockResolvedValue(snapshots as never);
      const result = await preTradeSafetyCheck(makeInput({ asset: 'USDC' }));
      expect(result.assessmentScope?.requestedDimensions).toContain('stablecoin_peg');
      expect(result.assessmentScope?.evaluatedDimensions).not.toContain('stablecoin_peg');
      expect(result.assessmentScope?.unavailableDimensions).toContainEqual({
        dimension: 'stablecoin_peg',
        reason: 'PEG_MONITOR_UNAVAILABLE',
      });
    }
  );

  it('evaluates a healthy target peg even when it produces no depeg warnings', async () => {
    mockedSnapshots.mockResolvedValue([
      { symbol: 'USDC', maxDeviationPercent: 0, riskLevel: 'normal' } as never,
    ]);
    const result = await preTradeSafetyCheck(makeInput({ asset: 'USDC' }));
    expect(result.depegWarnings).toEqual([]);
    expect(result.assessmentScope?.evaluatedDimensions).toContain('stablecoin_peg');
    expect(result.assessmentScope?.unavailableDimensions).not.toContainEqual({
      dimension: 'stablecoin_peg',
      reason: 'PEG_MONITOR_UNAVAILABLE',
    });
  });

  it('does not claim target peg evaluation for an asset outside the stablecoin monitor', async () => {
    const result = await preTradeSafetyCheck(makeInput({ asset: 'ETH' }));
    expect(result.assessmentScope?.requestedDimensions).not.toContain('stablecoin_peg');
    expect(result.assessmentScope?.evaluatedDimensions).not.toContain('stablecoin_peg');
  });

  it('records baseline and workflow metadata without adding it to signed trade input', async () => {
    const { insert } = stubAuditClient();
    await preTradeSafetyCheck(makeInput(), {
      requestId: 'req_example',
      workflowTag: 'treasury.swap',
      baselineVerdict: 'allow',
      baselineVersion: 'policy-v7',
    });
    await flushAudit();
    expect(insert.mock.calls[0][0]).toMatchObject({
      request_id: 'req_example',
      workflow_tag: 'treasury.swap',
      baseline_verdict: 'allow',
      baseline_version: 'policy-v7',
    });
  });
});

describe('operator-enabled WAK signed validity', () => {
  afterEach(() => {
    delete process.env.WAK_P1_SIGNED_TTL_SECONDS;
    delete process.env.WAK_P1_EXTENDED_VALIDITY_UNTIL;
  });
  it.each([
    [900, 'WETH', 'USDC'],
    [900, 'USDC', 'WETH'],
    [1800, 'WETH', 'USDC'],
    [1800, 'USDC', 'WETH'],
  ])(
    'passes the %s-second policy to the signer for %s/%s',
    async (ttl, asset, destinationAsset) => {
      process.env.WAK_P1_SIGNED_TTL_SECONDS = String(ttl);
      process.env.WAK_P1_EXTENDED_VALIDITY_UNTIL = String(Math.floor(Date.now() / 1000) + 3600);
      mockedSignAttestationV3.mockResolvedValue(null);
      mockedGetConsensusPrice.mockResolvedValue(
        makeConsensus([
          makeProvider({ provider: 'chainlink' as OracleProvider }),
          makeProvider({ provider: 'api3' as OracleProvider }),
          makeProvider({ provider: 'redstone' as OracleProvider }),
        ])
      );
      await preTradeSafetyCheck(
        makeInput({
          asset: String(asset),
          destinationAsset: String(destinationAsset),
          chainId: 84532,
          schemaVersion: 3,
          tradeAmountUsd: 4,
        }),
        {
          apiKeyId: 'test-key-id',
          workflowTag: 'wak.insight-priorseal.p1.v1',
        }
      );
      expect(mockedSignAttestationV3).toHaveBeenCalledWith(expect.any(Object), {
        validForSeconds: ttl,
      });
    }
  );
  it('keeps default signing without authenticated audit attribution', async () => {
    process.env.WAK_P1_SIGNED_TTL_SECONDS = '900';
    mockedSignAttestationV3.mockResolvedValue(null);
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([
        makeProvider({ provider: 'chainlink' as OracleProvider }),
        makeProvider({ provider: 'api3' as OracleProvider }),
        makeProvider({ provider: 'redstone' as OracleProvider }),
      ])
    );
    await preTradeSafetyCheck(
      makeInput({
        asset: 'WETH',
        destinationAsset: 'USDC',
        chainId: 84532,
        schemaVersion: 3,
        tradeAmountUsd: 4,
      }),
      {
        workflowTag: 'wak.insight-priorseal.p1.v1',
      }
    );
    expect(mockedSignAttestationV3.mock.calls[0]).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Manipulation-cost advisory (foundation block ②) — advisory only, never a
// verdict gate and never in the signed attestation (collector discipline).
// ---------------------------------------------------------------------------

function makeAdvisory(overrides: Partial<ManipCostAdvisory> = {}): ManipCostAdvisory {
  return {
    symbol: 'ETH',
    referenceChain: 'ethereum',
    advisoryOnly: true,
    pools: [
      {
        poolKey: 'uniswap-v3-eth-usdc-005',
        dex: 'uniswap-v3',
        feeTier: '0.0005',
        snapshotTs: new Date().toISOString(),
        blockNumber: 26_000_000,
        midPrice: 0.0004,
        tvlUsd: 154_000_000,
        curve: [
          {
            movePct: 1,
            upUsd: 600_000,
            downUsd: 620_000,
            minUsd: 600_000,
            minRoundtripFeeUsd: 600,
            withinRangeAssumed: true,
          },
        ],
      },
    ],
    cheapestMove1PctUsd: 600_000,
    freshestSnapshotTs: new Date().toISOString(),
    note: 'advisory',
    ...overrides,
  };
}

describe('preTradeSafetyCheck — manipulation-cost advisory', () => {
  it('attaches the advisory to an Ethereum check without affecting the verdict', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedGetManipCostAdvisory.mockResolvedValue(makeAdvisory());

    const result = await preTradeSafetyCheck(makeInput({ asset: 'ETH', chainId: 1 }));

    expect(mockedGetManipCostAdvisory).toHaveBeenCalledWith(undefined, 'ETH');
    expect(result.manipulationCost).toBeDefined();
    expect(result.manipulationCost?.cheapestMove1PctUsd).toBe(600_000);
    expect(result.manipulationCost?.advisoryOnly).toBe(true);
    // Advisory must not gate the verdict.
    expect(result.verdict).toBe('PASS');
    expect(result.warnings).toEqual(['No oracle risk signals detected.']);
    expect(result.contributingFactors).toHaveLength(0);
    // Advisory must not enter the signed attestation input.
    const attestationInput = mockedSignAttestationV2.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    if (attestationInput) {
      expect(attestationInput).not.toHaveProperty('manipulationCost');
    }
  });

  it('omits the field (undefined, not null) when no advisory is available', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedGetManipCostAdvisory.mockResolvedValue(null);

    const result = await preTradeSafetyCheck(makeInput({ asset: 'APE' }));

    expect(result.manipulationCost).toBeUndefined();
    // The API response serializes to JSON: an undefined advisory must drop out
    // of the payload entirely (absent, not null).
    expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty('manipulationCost');
    expect(result.verdict).toBe('PASS');
  });

  it('never fetches the advisory for non-Ethereum chains (v0 scope guard)', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    await preTradeSafetyCheck(makeInput({ asset: 'ETH', chainId: 8453 }));

    expect(mockedGetManipCostAdvisory).not.toHaveBeenCalled();
  });

  it('skips the advisory database read for an uncovered Ethereum asset', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(makeInput({ asset: 'APE', chainId: 1 }));

    expect(mockedGetManipCostAdvisory).not.toHaveBeenCalled();
    expect(result.manipulationCost).toBeUndefined();
  });

  it('an advisory fetch failure does not block or degrade the verdict', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1860, deviationPct: 0.05 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1860.5, deviationPct: 0.03 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 1859.8, deviationPct: 0.02 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedGetManipCostAdvisory.mockRejectedValue(new Error('advisory backend down'));

    const result = await preTradeSafetyCheck(makeInput({ asset: 'ETH', chainId: 1 }));

    expect(result.verdict).toBe('PASS');
    expect(result.manipulationCost).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Token-security evidence lane (decision-input expansion) — advisory only,
// signed capture + parsed view, fail-closed omission, never a verdict gate.
// ---------------------------------------------------------------------------

const USDC_MAINNET = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const CONTEXT_RAW_BODY = '{"code":1,"result":{"is_honeypot":"0"}}';

function makeRawResult(overrides: Partial<GoPlusRawResult> = {}): GoPlusRawResult {
  return {
    contractAddress: USDC_MAINNET,
    rawBody: CONTEXT_RAW_BODY,
    record: {
      token_symbol: 'USD Coin',
      is_honeypot: '0',
      buy_tax: '0',
      sell_tax: '0',
      is_open_source: '1',
      is_proxy: '1',
      holder_count: '11072602',
      is_in_cex: '1',
      trust_list: '1',
    },
    fetchedAt: '2026-10-12T15:00:00.000Z',
    latencyMs: 123,
    ...overrides,
  };
}

function makeSignedContext(
  entryOverrides: Partial<ContextAttestation['entries'][0]> = {}
): ContextAttestation {
  return {
    schemaVersion: 2,
    capturedAt: '2026-10-12T15:00:00.000Z',
    entries: [
      {
        kind: 'third_party_token_scan',
        source: 'gopluslabs',
        request: { chainId: 1, contractAddress: USDC_MAINNET },
        rawResponseSha256: `0x${'ab'.repeat(32)}`,
        normalizedResultSha256: `0x${'cd'.repeat(32)}`,
        retrievedAt: '2026-10-12T15:00:00.000Z',
        toolVersion: 'goplus.token_security.v1',
        authorization: 'public-source.advisory-only.v1',
        latencyMs: 123,
        transactionContext: '0xverdictuid',
        priorSeal: {
          manifest: CONTEXT_ATTESTATION_MANIFEST,
          signature: '0xsigned',
          keyId: '0x0000000000000000000000000000000000000001',
        },
        ...entryOverrides,
      },
    ],
  };
}

describe('preTradeSafetyCheck — token-security evidence lane (advisory)', () => {
  it('reports GoPlus app credentials as keyed in the debug surface', async () => {
    const originalAppKey = process.env.GOPLUS_APP_KEY;
    const originalAppSecret = process.env.GOPLUS_APP_SECRET;
    const originalLegacyKey = process.env.GOPLUS_API_KEY;
    process.env.GOPLUS_APP_KEY = 'test-app-key';
    process.env.GOPLUS_APP_SECRET = 'test-app-secret';
    delete process.env.GOPLUS_API_KEY;

    try {
      const providers = [
        makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
        makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
        makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
      ];
      mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
      mockedFetchGoPlusTokenSecurity.mockImplementation(
        async (_chainId, _address, _fetch, onOutcome) => {
          onOutcome?.('fetched');
          return makeRawResult();
        }
      );
      mockedSignContextAttestation.mockImplementation(async (input) =>
        makeSignedContext({
          rawResponseSha256: input.entries[0].rawResponseSha256,
          normalizedResultSha256: input.entries[0].normalizedResultSha256,
          retrievedAt: input.entries[0].retrievedAt,
          transactionContext: input.transactionContext,
        })
      );

      const result = await preTradeSafetyCheck(
        makeInput({
          asset: 'USDC',
          chainId: 1,
          tokenAddress: USDC_MAINNET,
          debugTokenSecurity: true,
        })
      );

      expect(result.tokenSecurityDebug).toEqual({
        requested: true,
        outcome: 'fetched',
        latencyMs: 123,
        keyed: true,
      });
    } finally {
      if (originalAppKey === undefined) delete process.env.GOPLUS_APP_KEY;
      else process.env.GOPLUS_APP_KEY = originalAppKey;
      if (originalAppSecret === undefined) delete process.env.GOPLUS_APP_SECRET;
      else process.env.GOPLUS_APP_SECRET = originalAppSecret;
      if (originalLegacyKey === undefined) delete process.env.GOPLUS_API_KEY;
      else process.env.GOPLUS_API_KEY = originalLegacyKey;
    }
  });

  it('attaches signed evidence for an explicit tokenAddress without affecting the verdict', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedFetchGoPlusTokenSecurity.mockResolvedValue(makeRawResult());
    // Mirror the real signer: both the source response and normalized view
    // digests are carried in the canned signed entry.
    mockedSignContextAttestation.mockImplementation(async (input) =>
      makeSignedContext({
        rawResponseSha256: input.entries[0].rawResponseSha256,
        normalizedResultSha256: input.entries[0].normalizedResultSha256,
        retrievedAt: input.entries[0].retrievedAt,
        transactionContext: input.transactionContext,
      })
    );

    const result = await preTradeSafetyCheck(
      makeInput({ asset: 'USDC', chainId: 1, tokenAddress: USDC_MAINNET })
    );

    expect(mockedFetchGoPlusTokenSecurity.mock.calls[0]?.slice(0, 2)).toEqual([1, USDC_MAINNET]);
    expect(result.contextAttestation).toBeDefined();
    expect(result.tokenSecurity).toBeDefined();
    expect(result.tokenSecurity?.advisory).toBe(true);
    expect(result.tokenSecurity?.isHoneypot).toBe(false);
    expect(result.tokenSecurity?.holderCount).toBe(11_072_602);
    // The returned view links to the signed source hash and signed view digest.
    expect(result.tokenSecurity?.rawHash).toBe(
      result.contextAttestation?.entries[0].rawResponseSha256
    );
    expect(result.contextAttestation?.entries[0].normalizedResultSha256).toBe(
      tokenSecurityViewSha256(result.tokenSecurity!)
    );
    // Evidence never gates the verdict.
    expect(result.verdict).toBe('PASS');
    // Evidence never enters the signed oracle attestation input.
    const attestationInput = mockedSignAttestationV2.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    if (attestationInput) {
      expect(attestationInput).not.toHaveProperty('contextAttestation');
      expect(attestationInput).not.toHaveProperty('tokenSecurity');
    }
  });

  it('uses the built-in Ethereum symbol map when tokenAddress is omitted', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedFetchGoPlusTokenSecurity.mockResolvedValue(null);

    await preTradeSafetyCheck(makeInput({ asset: 'USDC', chainId: 1 }));

    expect(mockedFetchGoPlusTokenSecurity.mock.calls[0]?.slice(0, 2)).toEqual([1, USDC_MAINNET]);
  });

  it('does not resolve symbols on non-mainnet chains without an explicit address', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));

    const result = await preTradeSafetyCheck(
      makeInput({ asset: 'USDC', chainId: 8453, schemaVersion: 3 })
    );

    expect(mockedFetchGoPlusTokenSecurity).not.toHaveBeenCalled();
    expect(result.contextAttestation).toBeUndefined();
    expect(result.tokenSecurity).toBeUndefined();
  });

  it('omits both fields (absent from JSON, not null) when the scan fails', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedFetchGoPlusTokenSecurity.mockResolvedValue(null);

    const result = await preTradeSafetyCheck(makeInput({ asset: 'USDC', chainId: 1 }));

    expect(result.contextAttestation).toBeUndefined();
    expect(result.tokenSecurity).toBeUndefined();
    const serialized = JSON.parse(JSON.stringify(result));
    expect(serialized).not.toHaveProperty('contextAttestation');
    expect(serialized).not.toHaveProperty('tokenSecurity');
    expect(result.verdict).toBe('PASS');
  });

  it('emits nothing when signing is unavailable (fail-closed, no unsigned evidence lookalikes)', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedFetchGoPlusTokenSecurity.mockResolvedValue(makeRawResult());
    mockedSignContextAttestation.mockResolvedValue(null);

    const result = await preTradeSafetyCheck(makeInput({ asset: 'USDC', chainId: 1 }));

    expect(mockedFetchGoPlusTokenSecurity).toHaveBeenCalled();
    expect(result.contextAttestation).toBeUndefined();
    expect(result.tokenSecurity).toBeUndefined();
    expect(result.verdict).toBe('PASS');
  });

  it('reports a flagged token verbatim but never lets it gate the verdict (禁合成/禁判断)', async () => {
    const providers = [
      makeProvider({ provider: 'chainlink' as OracleProvider, price: 1, deviationPct: 0.01 }),
      makeProvider({ provider: 'redstone' as OracleProvider, price: 1.0001, deviationPct: 0.01 }),
      makeProvider({ provider: 'api3' as OracleProvider, price: 0.9999, deviationPct: 0.01 }),
    ];
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus(providers));
    mockedFetchGoPlusTokenSecurity.mockResolvedValue(
      makeRawResult({
        record: {
          is_honeypot: '1',
          buy_tax: '0.99',
          sell_tax: '0.99',
          is_open_source: '0',
          trust_list: '0',
        },
      })
    );
    mockedSignContextAttestation.mockImplementation(async (input) =>
      makeSignedContext({
        rawResponseSha256: input.entries[0].rawResponseSha256,
        normalizedResultSha256: input.entries[0].normalizedResultSha256,
        retrievedAt: input.entries[0].retrievedAt,
      })
    );

    const result = await preTradeSafetyCheck(
      makeInput({ asset: 'SCAM', chainId: 1, tokenAddress: USDC_MAINNET })
    );

    expect(result.tokenSecurity?.isHoneypot).toBe(true);
    expect(result.tokenSecurity?.buyTaxPct).toBe(99);
    expect(result.tokenSecurity?.sellTaxPct).toBe(99);
    expect(result.tokenSecurity?.isOpenSource).toBe(false);
    expect(result.verdict).toBe('PASS');
    expect(result.warnings).toEqual(['No oracle risk signals detected.']);
  });
});

// ---------------------------------------------------------------------------
// Venue-liquidity calibration of the recommended max position (short-coming ④)
// ---------------------------------------------------------------------------

describe('preTradeSafetyCheck — reviewed venue liquidity cap', () => {
  const nowIso = () => new Date().toISOString();

  function reviewedLaneEvidence(overrides: Record<string, unknown> = {}) {
    return {
      profile: 'base-weth-usdc',
      venue: 'uniswap-v3',
      market: 'WETH/USDC',
      direction: 'token0-to-token1',
      sourceFreshnessSeconds: 2,
      observedAt: nowIso(),
      block: {
        number: '53410059',
        hash: `0x${'11'.repeat(32)}`,
        timestamp: nowIso(),
      },
      contracts: {
        factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
        pool: '0x6c561B446416E1A00E8E93E221854d6eA4171372',
        quoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
        feeTier: 3_000,
        codeIdentity: {
          factory: `0x${'aa'.repeat(32)}`,
          quoterV2: `0x${'bb'.repeat(32)}`,
          pool: `0x${'cc'.repeat(32)}`,
        },
      },
      quote: {
        direction: 'token0-to-token1',
        amountIn: 1.25,
        amountInRaw: '1250000000000000000',
        amountOut: 2323,
        amountOutRaw: '2323000000',
        effectiveToken1PerToken0: 1858,
        initializedTicksCrossed: 1,
        priceImpactBps: 6,
      },
      spotToken1PerToken0: 1860,
      twapToken1PerToken0: 1859,
      twapDeviationBpsFromSpot: 5,
      poolBalances: {
        token0Raw: '10000000000000000000',
        token0: 10,
        token1Raw: '18600000000',
        token1: 18_600,
      },
      ...overrides,
    } as never;
  }

  function laneInput(overrides: Record<string, unknown> = {}) {
    return makeInput({
      asset: 'WETH',
      chainId: 8453,
      action: 'swap',
      tradeAmountUsd: 100,
      decisionInput: {
        decisionPriceUsd: 1860,
        quotePriceUsd: 1858,
        quoteObservedAt: nowIso(),
        maxReferenceDeviationBps: 50,
        maxSlippageBps: 50,
        maxQuoteAgeSeconds: 60,
        reviewedUniswapV3: { amountIn: '1.25', maxQuoteDeviationBps: 50, maxTwapDeviationBps: 50 },
      },
      ...overrides,
    } as never);
  }

  it('caps the recommended position at 1% of reviewed pool depth in the forward direction', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    // consensus $1860; pool input side holds 10 WETH ($18,600) and the quote's
    // 6bp impact implies $3.875M of depth, so the balance binds: cap = $186.
    mockedReviewedUniswapV3Evidence.mockResolvedValue(reviewedLaneEvidence());

    const result = await preTradeSafetyCheck(laneInput());

    expect(mockedReviewedUniswapV3Evidence).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 8453, asset: 'WETH', amountIn: '1.25' })
    );
    expect(result.recommendedMaxPositionUsd).toBe(186);
    expect(
      result.warnings.some((warning) => warning.startsWith('Reviewed venue liquidity cap applied'))
    ).toBe(true);
  });

  it('selects the input-side balance in the reverse direction', async () => {
    mockedGetConsensusPrice.mockResolvedValue(
      makeConsensus([makeProvider({ price: 1, deviationPct: 0.01 })], {
        symbol: 'USDC',
        consensusPrice: 1,
        methodResults: {
          median: 1,
          trimmed_mean: 1,
          weighted_median: 1,
          iqr_filtered: 1,
        },
        priceRange: { min: 1, max: 1 },
        recommendedProvider: 'chainlink' as OracleProvider,
      })
    );
    // USDT→USDC reverse lane: the input token is token1, so the 20,000 USDT
    // balance (not the token0 balance) bounds depth. 2bp impact implies far
    // more depth than the balance, so cap = 20,000 × 1 × 1% = $200.
    mockedReviewedUniswapV3Evidence.mockResolvedValue(
      reviewedLaneEvidence({
        profile: 'base-pancakeswap-v3-usdc-usdt',
        market: 'USDC/USDT',
        direction: 'token1-to-token0',
        quote: {
          direction: 'token1-to-token0',
          amountIn: 500,
          amountInRaw: '500000000',
          amountOut: 499.9,
          amountOutRaw: '499900000',
          effectiveToken0PerToken1: 0.9998,
          initializedTicksCrossed: 0,
          priceImpactBps: 2,
        },
        poolBalances: {
          token0Raw: '20000000000',
          token0: 20_000,
          token1Raw: '20000000000',
          token1: 20_000,
        },
      })
    );

    const result = await preTradeSafetyCheck(
      laneInput({
        asset: 'USDT',
        decisionInput: {
          decisionPriceUsd: 1,
          quotePriceUsd: 0.9998,
          quoteObservedAt: nowIso(),
          maxReferenceDeviationBps: 50,
          maxSlippageBps: 50,
          maxQuoteAgeSeconds: 60,
          reviewedUniswapV3: {
            amountIn: '500',
            maxQuoteDeviationBps: 50,
            maxTwapDeviationBps: 50,
          },
        },
      })
    );

    expect(result.recommendedMaxPositionUsd).toBe(200);
    expect(
      result.warnings.some((warning) => warning.startsWith('Reviewed venue liquidity cap applied'))
    ).toBe(true);
  });

  it('keeps the oracle-only advisory cap when the lane evidence cannot support a venue cap', async () => {
    mockedGetConsensusPrice.mockResolvedValue(makeConsensus([makeProvider()]));
    mockedReviewedUniswapV3Evidence.mockResolvedValue(
      reviewedLaneEvidence({
        poolBalances: {
          token0Raw: '0',
          token0: 0,
          token1Raw: '18600000000',
          token1: 18_600,
        },
      })
    );

    const result = await preTradeSafetyCheck(laneInput());

    expect(result.recommendedMaxPositionUsd).toBeGreaterThanOrEqual(10_000);
    expect(
      result.warnings.some((warning) => warning.startsWith('Reviewed venue liquidity cap applied'))
    ).toBe(false);
  });
});
