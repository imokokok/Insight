import {
  COMPOUND_V3_BASE_COLLATERAL_ASSETS,
  COMPOUND_V3_BASE_COMET,
  COMPOUND_V3_BASE_USDC,
  MOONWELL_BASE_COMPTROLLER,
  MOONWELL_BASE_MARKETS,
} from '../../lending/baseLendingProtocols';
import { aaveV3EvmMarket } from '../../lending/multichainEvmLendingProtocols';
import {
  createTelegramAssessmentEvidenceContract,
  evaluateTelegramEvidenceVerdictGate,
  hasRequiredTelegramEvidenceCoverage,
  isValidInsightScenarioEvidenceContract,
  summarizeTelegramAssessmentEvidence,
} from '../evidence-contract';
import {
  hasGenericBaseLendingDeployment,
  buildGenericBaseLendingSourceEvidence,
} from '../genericLendingEvidence';

describe('Generic base lending evidence identity', () => {
  it('maps generic Aave V3 Base observations to request-bound SOURCE_REPORTED evidence', () => {
    const input = {
      chainId: 8453,
      protocolId: 'aave-v3-base',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10_000,
      debtValueUsd: 2_500,
    };
    const assessment = {
      evaluatedAt: new Date().toISOString(),
      scope: { chainId: 8453, targetBlockNumber: 76_008_577, marketBlockAligned: true },
      chainReadWindow: { chainId: 8453, startBlock: '76008577', endBlock: '76008592' },
      market: {
        marketId: null,
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        maxLtv: 0.81,
        liquidationLtv: 0.84,
        parameterSource: 'on-chain',
        oracleAddress: null,
      },
      oracleChecks: {
        collateral: {
          verdict: 'BLOCK',
          maxDeviationPct: 0.1528,
          staleDataRisk: false,
          participantCount: 2,
          attestationUid: `0x${'1'.repeat(64)}`,
          attester: `0x${'a'.repeat(40)}`,
        },
        loan: {
          verdict: 'BLOCK',
          maxDeviationPct: 0.0084,
          staleDataRisk: false,
          participantCount: 2,
          attestationUid: `0x${'2'.repeat(64)}`,
          attester: `0x${'a'.repeat(40)}`,
        },
      },
    };
    const sourceEvidence = buildGenericBaseLendingSourceEvidence({ input, assessment });
    expect(sourceEvidence).toHaveLength(3);
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: { ...assessment, sourceEvidence },
    });
    const request = { scenario: 'base_lending', input };
    const nowMs = Date.now() + 2_000;

    expect(contract.schema).toBe('insight.telegram-assessment-evidence.v3');
    expect(contract.observations.map((row) => row.status)).toEqual([
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
    ]);
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);
    expect(hasRequiredTelegramEvidenceCoverage(contract)).toBe(true);
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      status: 'SOURCE_REPORTED',
      allowEligible: false,
      required: 3,
      verified: 0,
    });
    expect(
      evaluateTelegramEvidenceVerdictGate(
        'ALLOW',
        summarizeTelegramAssessmentEvidence(contract)!,
        'base_lending',
        {
          sourceReportedCautionAllowed: true,
        }
      )
    ).toMatchObject({ verdict: 'CAUTION', evidenceStatus: 'SOURCE_REPORTED' });

    const wrongAsset = {
      ...contract,
      observations: contract.observations.map((row) =>
        row.provider === 'insight-oracle:loan'
          ? { ...row, source: { ...row.source, assetIds: ['eip155:8453/erc20:0xwrong'] } }
          : row
      ),
    };
    expect(isValidInsightScenarioEvidenceContract(wrongAsset, request, nowMs)).toBe(false);
  });

  it('keeps generic base lending observations unmapped when an oracle attestation is missing', () => {
    const input = {
      chainId: 8453,
      protocolId: 'aave-v3-base',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10_000,
      debtValueUsd: 2_500,
    };
    const assessment = {
      evaluatedAt: new Date().toISOString(),
      scope: { chainId: 8453, targetBlockNumber: 76_008_577 },
      chainReadWindow: { chainId: 8453, startBlock: '76008577', endBlock: '76008592' },
      market: { parameterSource: 'on-chain', maxLtv: 0.81, liquidationLtv: 0.84 },
      oracleChecks: {
        collateral: {
          verdict: 'BLOCK',
          participantCount: 2,
          attestationUid: `0x${'1'.repeat(64)}`,
          attester: `0x${'a'.repeat(40)}`,
        },
        loan: { verdict: 'BLOCK', participantCount: 2, attestationUid: null, attester: null },
      },
    };
    const sourceEvidence = buildGenericBaseLendingSourceEvidence({ input, assessment });
    expect(sourceEvidence).toHaveLength(2);
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: { ...assessment, sourceEvidence },
    });
    const request = { scenario: 'base_lending', input };
    expect(isValidInsightScenarioEvidenceContract(contract, request, Date.now() + 2_000)).toBe(
      true
    );
    expect(contract.observations.map((row) => row.status)).toEqual([
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
      'UNMAPPED',
    ]);
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({ status: 'UNMAPPED' });
  });
  it('binds the other Aave V3 EVM deployments to their own chain identity', () => {
    const input = {
      chainId: 137,
      protocolId: 'aave-v3-polygon',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10_000,
      debtValueUsd: 2_500,
    };
    const assessment = {
      evaluatedAt: new Date().toISOString(),
      scope: { chainId: 137, targetBlockNumber: 71_000_000 },
      chainReadWindow: { chainId: 137, startBlock: '71000000', endBlock: '71000010' },
      market: {
        marketId: null,
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        maxLtv: 0.75,
        liquidationLtv: 0.8,
        parameterSource: 'aave-live',
        oracleAddress: null,
      },
      oracleChecks: {
        collateral: {
          verdict: 'BLOCK',
          maxDeviationPct: 0.11,
          staleDataRisk: false,
          participantCount: 2,
          attestationUid: `0x${'3'.repeat(64)}`,
          attester: `0x${'a'.repeat(40)}`,
        },
        loan: {
          verdict: 'BLOCK',
          maxDeviationPct: 0.02,
          staleDataRisk: false,
          participantCount: 2,
          attestationUid: `0x${'4'.repeat(64)}`,
          attester: `0x${'a'.repeat(40)}`,
        },
      },
    };
    const sourceEvidence = buildGenericBaseLendingSourceEvidence({ input, assessment });
    expect(sourceEvidence).toHaveLength(3);
    const parameters = sourceEvidence?.find((row) => row.kind === 'protocol_parameters');
    expect(parameters?.source?.contractAddress).toBe(
      aaveV3EvmMarket('aave-v3-polygon').pool.toLowerCase()
    );
    expect(parameters?.source?.method).toContain('Pool.getConfiguration');
    expect(parameters?.source?.marketId).toContain('eip155:137/aave-v3-polygon:');
    // The requested USDC on Polygon is the bridged asset, never the Ethereum
    // or Base contract with the same ticker.
    expect(String(parameters?.source?.assetIds?.[1])).toContain('eip155:137/erc20:');

    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: { ...assessment, sourceEvidence },
    });
    expect(contract.observations.map((row) => row.status)).toEqual([
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
    ]);
    expect(
      isValidInsightScenarioEvidenceContract(
        contract,
        { scenario: 'base_lending', input },
        Date.now() + 2_000
      )
    ).toBe(true);

    // The same evidence never satisfies the Arbitrum request of the same
    // protocol family, even though both chains run the same Pool address.
    const arbitrumRequest = { ...input, chainId: 42161, protocolId: 'aave-v3-arbitrum' };
    expect(
      isValidInsightScenarioEvidenceContract(contract, arbitrumRequest, Date.now() + 2_000)
    ).toBe(false);
  });

  it('maps Venus Core BNB live parameters and consensus attestations to SOURCE_REPORTED evidence', () => {
    const input = {
      chainId: 56,
      protocolId: 'venus-core-bnb',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10_000,
      debtValueUsd: 2_500,
    };
    const assessment = {
      evaluatedAt: new Date().toISOString(),
      scope: { chainId: 56, targetBlockNumber: 142_926_352, marketBlockAligned: true },
      chainReadWindow: { chainId: 56, startBlock: '142926352', endBlock: '142926356' },
      market: {
        marketId: null,
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        maxLtv: 0.8,
        liquidationLtv: 0.8,
        parameterSource: 'venus-live',
        oracleAddress: null,
      },
      oracleChecks: {
        collateral: {
          verdict: 'PASS',
          maxDeviationPct: 0.1469,
          staleDataRisk: false,
          participantCount: 3,
          attestationUid: `0x${'2'.repeat(64)}`,
          attester: `0x${'b'.repeat(40)}`,
        },
        loan: {
          verdict: 'PASS',
          maxDeviationPct: 0.0023,
          staleDataRisk: false,
          participantCount: 3,
          attestationUid: `0x${'3'.repeat(64)}`,
          attester: `0x${'b'.repeat(40)}`,
        },
      },
    };
    const sourceEvidence = buildGenericBaseLendingSourceEvidence({ input, assessment });
    expect(sourceEvidence).toHaveLength(3);
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: { ...assessment, sourceEvidence },
    });
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      status: 'SOURCE_REPORTED',
      allowEligible: false,
      required: 3,
      verified: 0,
    });
    expect(contract.observations.map((row) => row.status)).toEqual([
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
      'SOURCE_REPORTED',
    ]);
    expect(
      isValidInsightScenarioEvidenceContract(
        contract,
        { scenario: 'base_lending', input },
        Date.now() + 2_000
      )
    ).toBe(true);
    expect(
      isValidInsightScenarioEvidenceContract(
        contract,
        { scenario: 'base_lending', input: { ...input, chainId: 8453 } },
        Date.now() + 2_000
      )
    ).toBe(false);
  });

  it('pins the Base deployment literals to the authoritative protocol registry', () => {
    const compound = buildGenericBaseLendingSourceEvidence({
      input: {
        chainId: 8453,
        protocolId: 'compound-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
      },
      assessment: {
        evaluatedAt: new Date().toISOString(),
        market: { parameterSource: 'compound-comet', maxLtv: 0.8, liquidationLtv: 0.85 },
        oracleChecks: {},
      },
    });
    expect(compound?.[0]?.source?.contractAddress).toBe(COMPOUND_V3_BASE_COMET.toLowerCase());
    expect(compound?.[0]?.source?.assetIds).toEqual([
      `eip155:8453/erc20:${COMPOUND_V3_BASE_COLLATERAL_ASSETS.WETH.toLowerCase()}`,
      `eip155:8453/erc20:${COMPOUND_V3_BASE_USDC.toLowerCase()}`,
    ]);

    const moonwell = buildGenericBaseLendingSourceEvidence({
      input: {
        chainId: 8453,
        protocolId: 'moonwell-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
      },
      assessment: {
        evaluatedAt: new Date().toISOString(),
        market: { parameterSource: 'moonwell-market', maxLtv: 0.75, liquidationLtv: 0.8 },
        oracleChecks: {},
      },
    });
    expect(moonwell?.[0]?.source?.contractAddress).toBe(MOONWELL_BASE_COMPTROLLER.toLowerCase());
    expect(moonwell?.[0]?.source?.assetIds).toEqual([
      `eip155:8453/erc20:${MOONWELL_BASE_MARKETS.WETH.toLowerCase()}`,
      `eip155:8453/erc20:${MOONWELL_BASE_MARKETS.USDC.toLowerCase()}`,
    ]);
    expect(hasGenericBaseLendingDeployment('venus-core-bnb')).toBe(true);
  });
});
