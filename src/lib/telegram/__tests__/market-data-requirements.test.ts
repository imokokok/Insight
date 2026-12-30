import { AaveV3Base } from '@aave-dao/aave-address-book';

import { MARKET_CONFIGS } from '../market-config';
import {
  buildMarketDataRequirementsReport,
  formatMarketDataRequirements,
  type MarketDataRequirementsReport,
} from '../market-data-requirements';

import { makeObservation, makeV3Contract } from './evidence-fixtures';

const BASE_POOL = AaveV3Base.POOL.toLowerCase();
const WETH = AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase();
const USDC = AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase();
const WETH_ASSET_ID = `eip155:8453/erc20:${WETH}`;
const USDC_ASSET_ID = `eip155:8453/erc20:${USDC}`;
const BASE_MARKET_ID = `eip155:8453/aave-v3-base:${BASE_POOL}:${WETH}:${USDC}`;

const BASE_CONFIG = MARKET_CONFIGS.find((row) => row.configId === 'aave-v3-base-weth-usdc');
if (!BASE_CONFIG) throw new Error('base aave market configuration missing');

const INPUT = {
  chainId: 8453,
  protocolId: 'aave-v3-base',
  action: 'borrow',
  collateralSymbol: 'WETH',
  loanSymbol: 'USDC',
  collateralValueUsd: 1000,
  debtValueUsd: 500,
};

const INPUT_SOURCES = [
  { path: '/input/protocolId', kind: 'reviewed_configuration' },
  { path: '/input/chainId', kind: 'reviewed_configuration' },
  { path: '/input/action', kind: 'user_declared' },
  { path: '/input/collateralSymbol', kind: 'user_selected' },
  { path: '/input/loanSymbol', kind: 'user_selected' },
  { path: '/input/collateralValueUsd', kind: 'user_declared' },
  { path: '/input/debtValueUsd', kind: 'user_declared' },
];

function protocolParametersObservation(overrides: Record<string, unknown> = {}) {
  return makeObservation({
    kind: 'protocol_parameters',
    provider: 'on-chain',
    status: 'SOURCE_REPORTED',
    sourceType: 'evm_rpc',
    contractAddress: BASE_POOL,
    method: 'Aave V3 Pool.getConfiguration(address) at pinned block',
    marketId: BASE_MARKET_ID,
    assetIds: [WETH_ASSET_ID, USDC_ASSET_ID],
    chainId: 8453,
    ...overrides,
  });
}

function oracleObservation(leg: 'collateral' | 'loan', overrides: Record<string, unknown> = {}) {
  return makeObservation({
    kind: 'oracle_assessment',
    provider: `insight-oracle:${leg}`,
    status: 'SOURCE_REPORTED',
    sourceType: 'signed_attestation',
    method: 'Insight pre-trade consensus attestation (schema v2)',
    marketId: BASE_MARKET_ID,
    assetIds: [leg === 'collateral' ? WETH_ASSET_ID : USDC_ASSET_ID],
    chainId: 8453,
    ...overrides,
  });
}

function build(args: {
  observations?: Array<Record<string, unknown>>;
  assessment?: Record<string, unknown>;
  input?: Record<string, unknown>;
  inputSources?: Array<{ path: string; kind: string }>;
}): MarketDataRequirementsReport {
  const contract = makeV3Contract(
    args.observations ?? [],
    { scenario: 'base_lending', input: args.input ?? INPUT },
    args.inputSources ?? INPUT_SOURCES
  );
  return buildMarketDataRequirementsReport({
    scenario: 'base_lending',
    input: args.input ?? INPUT,
    assessment: args.assessment ?? { verdict: 'BLOCK' },
    evidenceContract: contract,
    marketConfig: BASE_CONFIG,
  });
}

function check(report: MarketDataRequirementsReport, requirementId: string) {
  const found = report.checks.find((row) => row.requirementId === requirementId);
  if (!found) throw new Error(`requirement ${requirementId} missing from the report`);
  return found;
}

describe('market data requirement reconciliation', () => {
  it('reconciles every declared item of the Base Aave market', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'BLOCK',
        sameBlockOracle: { collateral: 3000, loan: 1 },
        oracleChecks: {
          collateral: { verdict: 'PASS', maxDeviationPct: 0.1 },
          loan: { verdict: 'PASS', maxDeviationPct: 0.02 },
        },
      },
    });

    expect(report.schema).toBe('insight.telegram-market-data-requirements.v1');
    expect(report.marketConfigId).toBe('aave-v3-base-weth-usdc');
    expect(report.checks.length).toBe(BASE_CONFIG?.dataRequirements.length ?? 0);

    const parameters = check(report, 'base_aave_v3.reserve_parameters');
    expect(parameters.status).toBe('SATISFIED');
    expect(parameters.actual.provider).toBe('on-chain');
    expect(parameters.actual.upstreamSource).toBe(
      'on-chain:eip155:8453:0xa238dd80c259a72e81d7e4664a9801593f98d1c5'
    );
    expect(parameters.actual.upstreamGroup).toBe(
      'onchain:eip155:8453:0xa238dd80c259a72e81d7e4664a9801593f98d1c5'
    );
    expect(parameters.actual.independence).toBe('independent');
    expect(parameters.actual.sourceTime).not.toBeNull();
    expect(parameters.actual.retrievedTime).not.toBeNull();

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('SATISFIED');
    expect(reference.actual.provider).toBe('insight-oracle:collateral');
    // The consensus layer relays registered feeds: it is a derived reference,
    // never a second independent source.
    expect(reference.actual.independence).toBe('derived');
    expect(reference.actual.duplicateChannel).toBe(false);

    const relation = check(report, 'base_aave_v3.asset_relation.collateral');
    expect(relation.status).toBe('SATISFIED');
    expect(relation.assetSymbol).toBe('WETH');

    const declared = check(report, 'base_aave_v3.user_declared.collateral');
    expect(declared.status).toBe('SATISFIED');
  });

  it('reports a missing source instead of assuming the data exists', () => {
    const report = build({
      observations: [protocolParametersObservation()],
      assessment: { verdict: 'BLOCK', sameBlockOracle: { collateral: 3000, loan: null } },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('MISSING');
    expect(reference.reasonCode).toBe('DATA_UNAVAILABLE');
    expect(report.summary.missing).toBeGreaterThan(0);
    expect(report.summary.status).not.toBe('SATISFIED');
  });

  it('marks data outside the freshness window as stale', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral', { freshnessSeconds: 5000 }),
        oracleObservation('loan', { freshnessSeconds: 5000 }),
      ],
      assessment: { verdict: 'BLOCK' },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('STALE');
    expect(reference.reasonCode).toBe('DATA_STALE');
    expect(report.summary.stale).toBe(2);
  });

  it('does not count two channels of one upstream as independent sources', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('collateral', {
          provider: 'insight-oracle:collateral-secondary',
        }),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK' },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('SATISFIED');
    expect(reference.actual.duplicateChannel).toBe(true);
    expect(reference.actual.independence).toBe('derived');
    expect(reference.actual.carrierCount).toBe(2);
    expect(report.summary.duplicateChannelCount).toBe(1);
  });

  it('rejects data that binds another asset or another chain', () => {
    const report = build({
      observations: [
        protocolParametersObservation({
          chainId: 1,
          contractAddress: AaveV3Base.POOL.toLowerCase(),
          marketId: 'eip155:1/aave-v3-ethereum:0xaaa:0xbbb:0xccc',
        }),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK' },
    });

    const parameters = check(report, 'base_aave_v3.reserve_parameters');
    expect(parameters.status).toBe('INAPPLICABLE');
    expect(parameters.reasonCode).toBe('WRONG_CHAIN_PARAMETERS');
  });

  it('reports a price conflict when the sources disagree', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral', { status: 'CONFLICT' }),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK' },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('CONFLICT');
    expect(reference.reasonCode).toBe('SOURCE_CONFLICT');
    expect(report.summary.conflict).toBe(1);
  });

  it('reports a deviation that crosses the reviewed per-asset limit', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'CAUTION', maxDeviationPct: 2.5 },
          loan: { verdict: 'PASS', maxDeviationPct: 0.02 },
        },
      },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('CONFLICT');
    expect(reference.reasonCode).toBe('PRICE_DEVIATION');
  });

  it('separates a protocol price value from a bound source identity', () => {
    const unbound = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK', sameBlockOracle: { collateral: 3000, loan: 1 } },
    });
    const price = check(unbound, 'base_aave_v3.protocol_price.collateral');
    expect(price.status).toBe('UNBOUND');
    expect(price.reasonCode).toBe('SOURCE_NOT_BOUND');

    const missing = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK', sameBlockOracle: { collateral: null, loan: null } },
    });
    expect(check(missing, 'base_aave_v3.protocol_price.collateral').status).toBe('MISSING');
  });

  it('satisfies a protocol price only when feed identity and aligned source time are bound', () => {
    const feed = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70';
    const bound = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'ALLOW',
        sameBlockOracle: {
          collateral: {
            aligned: true,
            targetBlockNumber: 30_000_000,
            observedBlockNumber: 30_000_000,
            price: 3000,
            sourceUpdatedAtMs: 1_800_000_000_000,
            reason: null,
            source: {
              provider: 'chainlink',
              contractAddress: feed,
              method: 'latestRoundData',
              chainId: 8453,
            },
          },
          loan: {
            aligned: true,
            targetBlockNumber: 30_000_000,
            observedBlockNumber: 30_000_000,
            price: 1,
            sourceUpdatedAtMs: 1_800_000_000_000,
            reason: null,
            source: {
              provider: 'chainlink',
              contractAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
              method: 'latestRoundData',
              chainId: 8453,
            },
          },
        },
      },
    });
    const price = check(bound, 'base_aave_v3.protocol_price.collateral');
    expect(price.status).toBe('SATISFIED');
    expect(price.reasonCode).toBeNull();
    expect(price.actual.contractAddress).toBe(feed);
    expect(price.actual.provider).toBe('chainlink');
    expect(price.actual.sourceTime).toBe(new Date(1_800_000_000_000).toISOString());
    expect(price.actual.chainScope).toBe('eip155:8453');
    expect(price.actual.upstreamGroup).toBe(`onchain:eip155:8453:${feed}`);
    expect(price.actual.independence).toBe('independent');
    expect(bound.summary.independenceBasis).toBe('upstream_group_only');

    const unaligned = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'ALLOW',
        sameBlockOracle: {
          collateral: {
            aligned: false,
            targetBlockNumber: 30_000_000,
            observedBlockNumber: 29_999_999,
            price: 3000,
            sourceUpdatedAtMs: 1_800_000_000_000,
            reason: 'block mismatch',
            source: {
              provider: 'chainlink',
              contractAddress: feed,
              method: 'latestRoundData',
              chainId: 8453,
            },
          },
        },
      },
    });
    expect(check(unaligned, 'base_aave_v3.protocol_price.collateral').status).toBe('UNBOUND');
  });

  it('counts one upstream group once when the same feed satisfies several requirements', () => {
    const feed = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70';
    const aligned = {
      aligned: true,
      targetBlockNumber: 30_000_000,
      observedBlockNumber: 30_000_000,
      price: 3000,
      sourceUpdatedAtMs: 1_800_000_000_000,
      reason: null,
      source: {
        provider: 'chainlink',
        contractAddress: feed,
        method: 'latestRoundData',
        chainId: 8453,
      },
    };
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'ALLOW', sameBlockOracle: { collateral: aligned, loan: aligned } },
    });

    const independentChecks = report.checks.filter(
      (row) => row.actual.independence === 'independent'
    );
    expect(independentChecks.length).toBeGreaterThan(report.summary.independentCount);
    expect(report.summary.independentCount).toBe(2);
    expect(report.summary.independentGroups).toEqual([
      `onchain:eip155:8453:${feed}`,
      `onchain:eip155:8453:${BASE_POOL}`,
    ]);
    expect(report.summary.independenceBasis).toBe('upstream_group_only');
  });

  it('requires a declared caller value to be registered as user declared', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      inputSources: INPUT_SOURCES.map((row) =>
        row.path === '/input/debtValueUsd'
          ? { path: row.path, kind: 'reviewed_configuration' }
          : row
      ),
      assessment: { verdict: 'BLOCK' },
    });

    const declared = check(report, 'base_aave_v3.user_declared.debt');
    expect(declared.status).toBe('INAPPLICABLE');
    expect(declared.reasonCode).toBe('ASSET_OR_MARKET_UNMAPPED');
  });

  it('does not accept an observation row whose source reported a failed price', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'BLOCK', maxDeviationPct: 0, participantCount: 0 },
          loan: { verdict: 'BLOCK', maxDeviationPct: 0, participantCount: 0 },
        },
      },
    });

    // The observation row says SOURCE_REPORTED, but the source itself
    // reported that no usable price was established.
    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('MISSING');
    expect(reference.reasonCode).toBe('DATA_UNAVAILABLE');
    expect(report.summary.satisfied).toBeLessThan(report.summary.total);
  });

  it('separates a failed price input from a deviation that crossed the limit', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'BLOCK', maxDeviationPct: 1.8, participantCount: 2 },
          loan: { verdict: 'PASS', maxDeviationPct: 0.02, participantCount: 3 },
        },
      },
    });

    const reference = check(report, 'base_aave_v3.reference_price.collateral');
    expect(reference.status).toBe('CONFLICT');
    expect(reference.reasonCode).toBe('PRICE_DEVIATION');
  });

  it('never lets one chain satisfy another chain that shares the pool address', () => {
    const polygonConfig = MARKET_CONFIGS.find(
      (row) => row.configId === 'aave-v3-polygon-weth-usdc'
    );
    const arbitrumConfig = MARKET_CONFIGS.find(
      (row) => row.configId === 'aave-v3-arbitrum-weth-usdc'
    );
    expect(polygonConfig).toBeDefined();
    expect(arbitrumConfig).toBeDefined();
    // Polygon and Arbitrum run the same Aave V3 Pool address.
    expect(polygonConfig?.poolOrReserveIdentity.id).toBe(arbitrumConfig?.poolOrReserveIdentity.id);

    const sharedPool = polygonConfig?.poolOrReserveIdentity.id ?? '';
    const polygonReport = buildMarketDataRequirementsReport({
      scenario: 'base_lending',
      input: {
        chainId: 42161,
        protocolId: 'aave-v3-arbitrum',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 1000,
        debtValueUsd: 500,
      },
      assessment: { verdict: 'BLOCK' },
      evidenceContract: makeV3Contract([
        makeObservation({
          kind: 'protocol_parameters',
          provider: 'aave-live',
          sourceType: 'evm_rpc',
          contractAddress: sharedPool,
          marketId: 'eip155:137/aave-v3-polygon:pool:collateral:loan',
          assetIds: ['eip155:137/erc20:weth', 'eip155:137/erc20:usdc'],
          chainId: 137,
        }),
      ]),
      marketConfig: arbitrumConfig ?? null,
    });

    const parameters = polygonReport.checks.find(
      (row) => row.requirementId === 'arbitrum_aave_v3.reserve_parameters'
    );
    expect(parameters?.status).toBe('INAPPLICABLE');
    expect(parameters?.reasonCode).toBe('WRONG_CHAIN_PARAMETERS');
  });

  it('renders a bounded one-line summary', () => {
    const report = build({
      observations: [
        protocolParametersObservation(),
        oracleObservation('collateral'),
        oracleObservation('loan'),
      ],
      assessment: { verdict: 'BLOCK' },
    });
    const rendered = formatMarketDataRequirements(report, 'zh');
    expect(rendered).toContain('逐项核对');
    expect((rendered ?? '').length).toBeLessThanOrEqual(300);
    expect(formatMarketDataRequirements(report, 'en')).toContain('Requirement check');
    expect(formatMarketDataRequirements({ schema: 'other' }, 'en')).toBeNull();
  });
});
