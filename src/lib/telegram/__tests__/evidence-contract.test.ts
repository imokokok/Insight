import { AaveV3Ethereum } from '@aave-dao/aave-address-book';
import { keccak256, toBytes } from 'viem';

import { SPARKLEND_ETHEREUM_MARKET } from '../../lending/multichainEvmLendingProtocols';
import {
  createTelegramAssessmentEvidenceContract,
  evaluateTelegramEvidenceVerdictGate,
  hasRequiredTelegramEvidenceCoverage,
  isValidInsightScenarioEvidenceContract,
  summarizeTelegramAssessmentEvidence,
} from '../evidence-contract';

function withOracleSourceReported(
  contract: ReturnType<typeof createTelegramAssessmentEvidenceContract>
) {
  return {
    ...contract,
    observations: contract.observations.map((row) =>
      row.provider === 'aave-v3-ethereum-oracle:collateral'
        ? { ...row, status: 'SOURCE_REPORTED' as const }
        : row
    ),
  };
}

function verifiedDexEvidence(maxAgeSeconds = 60) {
  const retrievedAt = new Date().toISOString();
  const observedAt = new Date(Date.now() - 1_000).toISOString();
  const blockHash = `0x${'2'.repeat(64)}`;
  const rawPayload = '{"amountIn":"1","blockNumber":"100"}';
  const input = {
    profileId: 'arbitrum-weth-usdc-v3-3000',
    direction: 'token0-to-token1',
    amountIn: '1',
    deadlineUnixSeconds: 1_800_000_000,
  };
  const contract = createTelegramAssessmentEvidenceContract({
    scenario: 'dex_swap',
    input,
    assessment: {
      evaluatedAt: retrievedAt,
      market: { profileId: input.profileId },
      scope: { chainId: 42161, venue: 'uniswap-v3' },
      quote: {
        observedAt,
        sourceFreshnessSeconds: 1,
        block: { number: '100', hash: blockHash },
      },
      sourceEvidence: [
        {
          kind: 'onchain_quote',
          provider: 'uniswap-v3',
          retrievedAt,
          observedAt,
          source: {
            sourceType: 'evm_rpc',
            sourceId: 'uniswap-v3',
            endpoint: null,
            contractAddress: `0x${'c'.repeat(40)}`,
            method: 'quoteExactInput',
            schemaVersion: '1',
            marketId: 'arbitrum:0xpool:3000',
            assetIds: [
              `eip155:42161/erc20:0x${'a'.repeat(40)}`,
              `eip155:42161/erc20:0x${'b'.repeat(40)}`,
            ],
          },
          rawPayload,
          payloadLocator: null,
          payloadDigest: keccak256(toBytes(rawPayload)),
          maxAgeSeconds,
          verification: {
            method: 'chain_state_replay',
            status: 'passed',
            reference: 'https://archive.example.test/evm/42161/block/100',
            independent: true,
          },
        },
      ],
    },
  });
  return {
    contract,
    request: { scenario: 'dex_swap', input },
    nowMs: Date.parse(retrievedAt) + 2_000,
  };
}

function aavePilotCase() {
  const instant = Date.now();
  const retrievedAt = new Date(instant).toISOString();
  const observedAt = new Date(instant - 1_000).toISOString();
  const weth = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase();
  const usdc = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase();
  const wethId = `eip155:1/erc20:${weth}`;
  const usdcId = `eip155:1/erc20:${usdc}`;
  const marketId = `eip155:1/aave-v3:${AaveV3Ethereum.POOL.toLowerCase()}:${weth}:${usdc}`;
  const descriptor = (
    kind: 'protocol_parameters' | 'oracle_assessment',
    provider: string,
    source: Record<string, unknown>,
    rawPayload: string,
    verification: Record<string, unknown>
  ) => ({
    kind,
    provider,
    retrievedAt,
    observedAt,
    source,
    rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toBytes(rawPayload)),
    maxAgeSeconds: 300,
    verification,
  });
  const evmSource = (
    sourceId: string,
    contractAddress: string,
    method: string,
    assetIds: string[]
  ) => ({
    sourceType: 'evm_rpc',
    sourceId,
    endpoint: null,
    contractAddress,
    method,
    schemaVersion: 'aave-v3-evidence-v1',
    marketId,
    assetIds,
  });
  const redstoneSource = (sourceId: string, assetId: string) => ({
    sourceType: 'signed_attestation',
    sourceId,
    endpoint: 'https://oracle-gateway.a.redstone.finance',
    contractAddress: null,
    method: 'signed data packages / median',
    schemaVersion: 'redstone-primary-prod-signed-packages-v1',
    marketId,
    assetIds: [assetId],
  });
  const chainVerification = (reference: string, independent: boolean) => ({
    method: 'chain_state_replay',
    status: 'passed',
    reference,
    independent,
  });
  const attestationVerification = {
    method: 'provider_attestation',
    status: 'passed',
    reference: 'redstone-primary-prod;3-of-12-authorized-signers',
    independent: true,
  };
  const sourceEvidence = [
    descriptor(
      'protocol_parameters',
      'aave-v3-ethereum-pool',
      evmSource(
        'aave-v3-ethereum-pool',
        AaveV3Ethereum.POOL.toLowerCase(),
        'Pool.getConfiguration(address)',
        [wethId, usdcId]
      ),
      '{"reserve":"WETH-USDC"}',
      chainVerification('eip155:1/block/100', false)
    ),
    descriptor(
      'oracle_assessment',
      'aave-v3-ethereum-oracle:collateral',
      evmSource(
        'aave-v3-ethereum-oracle:collateral',
        AaveV3Ethereum.ORACLE.toLowerCase(),
        'AaveOracle.getAssetsPrices',
        [wethId]
      ),
      '{"price":"3000"}',
      chainVerification('eip155:1/block/100', true)
    ),
    descriptor(
      'oracle_assessment',
      'aave-v3-ethereum-oracle:loan',
      evmSource(
        'aave-v3-ethereum-oracle:loan',
        AaveV3Ethereum.ORACLE.toLowerCase(),
        'AaveOracle.getAssetsPrices',
        [usdcId]
      ),
      '{"price":"1"}',
      chainVerification('eip155:1/block/100', true)
    ),
    descriptor(
      'oracle_assessment',
      'redstone-primary-prod:collateral',
      redstoneSource('redstone-primary-prod:collateral', wethId),
      '{"median":"3000"}',
      attestationVerification
    ),
    descriptor(
      'oracle_assessment',
      'redstone-primary-prod:loan',
      redstoneSource('redstone-primary-prod:loan', usdcId),
      '{"median":"1"}',
      attestationVerification
    ),
  ];
  const input = {
    protocolId: 'aave-v3-ethereum',
    chainId: 1,
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 5_000,
    debtValueUsd: 2_000,
  };
  const contract = createTelegramAssessmentEvidenceContract({
    scenario: 'base_lending',
    input,
    assessment: {
      evaluatedAt: retrievedAt,
      scope: { chainId: 1, protocolId: 'aave-v3-ethereum' },
      chainReadWindow: { chainId: 1, startBlock: '100', endBlock: '100' },
      chainReadBlock: { number: '100', hash: `0x${'4'.repeat(64)}` },
      market: { parameterSource: 'aave-v3-ethereum-pool' },
      oracleChecks: {},
      sourceEvidence,
    },
  });
  return {
    contract,
    input,
    request: { scenario: 'base_lending', input },
    nowMs: instant + 2_000,
  };
}

function sparkPilotCase() {
  const instant = Date.now();
  const retrievedAt = new Date(instant).toISOString();
  const observedAt = new Date(instant - 1_000).toISOString();
  const weth = SPARKLEND_ETHEREUM_MARKET.weth;
  const usdc = SPARKLEND_ETHEREUM_MARKET.usdc;
  const wethId = `eip155:1/erc20:${weth}`;
  const usdcId = `eip155:1/erc20:${usdc}`;
  const marketId = `eip155:1/sparklend:${SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider}:${SPARKLEND_ETHEREUM_MARKET.pool}:${weth}:${usdc}`;
  const descriptor = (
    kind: 'protocol_parameters' | 'oracle_assessment',
    provider: string,
    source: Record<string, unknown>,
    rawPayload: string,
    method: 'chain_state_replay' | 'api_payload_replay'
  ) => ({
    kind,
    provider,
    retrievedAt,
    observedAt,
    source,
    rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toBytes(rawPayload)),
    maxAgeSeconds: 300,
    verification: {
      method,
      status: 'passed',
      reference: 'replay-reference',
      independent: kind === 'oracle_assessment',
    },
  });
  const evmSource = (
    sourceId: string,
    contractAddress: string,
    method: string,
    assetIds: string[],
    schemaVersion: string
  ) => ({
    sourceType: 'evm_rpc',
    sourceId,
    endpoint: null,
    contractAddress,
    method,
    schemaVersion,
    marketId,
    assetIds,
  });
  const coinbaseSource = (
    sourceId: string,
    product: string,
    marketIdValue: string,
    assetId: string
  ) => {
    const start = Math.floor(instant / 1_000) - 60;
    const end = Math.floor(instant / 1_000);
    return {
      sourceType: 'http_api',
      sourceId,
      endpoint: `https://api.coinbase.com/api/v3/brokerage/market/products/${product}/ticker?start=${start}&end=${end}&limit=5`,
      contractAddress: null,
      method: 'GET public market trades; bounded Unix time window',
      schemaVersion: 'coinbase-public-market-trades-v1',
      marketId: marketIdValue,
      assetIds: [assetId],
    };
  };
  const sourceEvidence = [
    descriptor(
      'protocol_parameters',
      'sparklend-ethereum-pool',
      evmSource(
        'sparklend-ethereum-pool',
        SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider,
        'PoolAddressesProvider.getPool/getPriceOracle/getMarketId; Pool.getReservesList/getConfiguration',
        [wethId, usdcId],
        'sparklend-ethereum-pool-config-v1'
      ),
      '{"reserve":"WETH-USDC"}',
      'chain_state_replay'
    ),
    descriptor(
      'oracle_assessment',
      'sparklend-ethereum-oracle:collateral',
      evmSource(
        'sparklend-ethereum-oracle:collateral',
        SPARKLEND_ETHEREUM_MARKET.oracle,
        'AaveOracle source + Aggor round/quorum or FixedPriceOracle answer; pinned WETH9 code hash',
        [wethId],
        'sparklend-ethereum-oracle-source-v1'
      ),
      '{"price":"3000"}',
      'chain_state_replay'
    ),
    descriptor(
      'oracle_assessment',
      'sparklend-ethereum-oracle:loan',
      evmSource(
        'sparklend-ethereum-oracle:loan',
        SPARKLEND_ETHEREUM_MARKET.oracle,
        'AaveOracle source + Aggor round/quorum or FixedPriceOracle answer; pinned WETH9 code hash',
        [usdcId],
        'sparklend-ethereum-oracle-source-v1'
      ),
      '{"price":"1"}',
      'chain_state_replay'
    ),
    descriptor(
      'oracle_assessment',
      'coinbase-public-trades:collateral',
      coinbaseSource(
        'coinbase-public-trades:collateral',
        'ETH-USD',
        'coinbase:spot:ETH-USD:canonical-weth9-1-to-1',
        wethId
      ),
      '{"trade":"3000"}',
      'api_payload_replay'
    ),
    descriptor(
      'oracle_assessment',
      'coinbase-public-trades:loan',
      coinbaseSource('coinbase-public-trades:loan', 'USDC-USD', 'coinbase:spot:USDC-USD', usdcId),
      '{"trade":"1"}',
      'api_payload_replay'
    ),
  ];
  const input = {
    protocolId: 'spark-lend-ethereum',
    chainId: 1,
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 5_000,
    debtValueUsd: 2_000,
  };
  const contract = createTelegramAssessmentEvidenceContract({
    scenario: 'base_lending',
    input,
    assessment: {
      evaluatedAt: retrievedAt,
      scope: { chainId: 1, protocolId: 'spark-lend-ethereum' },
      chainReadWindow: { chainId: 1, startBlock: '100', endBlock: '100' },
      chainReadBlock: { number: '100', hash: `0x${'5'.repeat(64)}` },
      market: { parameterSource: 'sparklend-live' },
      oracleChecks: {},
      sourceEvidence,
    },
  });
  return {
    contract,
    input,
    request: { scenario: 'base_lending', input },
    nowMs: instant + 2_000,
  };
}

describe('Telegram assessment evidence contract', () => {
  it('points each declared input source at a value in the signed request', () => {
    const scenarios = [
      {
        scenario: 'polymarket_market' as const,
        input: { marketId: '123', outcome: 'Yes' },
        assessment: { market: { id: '123' } },
      },
      {
        scenario: 'polymarket_binary' as const,
        input: { protocolId: 'polymarket', marketSlug: 'btc', action: 'buy_yes' },
        assessment: { market: { marketSlug: 'btc' } },
      },
      {
        scenario: 'base_lending' as const,
        input: {
          protocolId: 'aave-v3-base',
          chainId: 8453,
          action: 'borrow',
          collateralSymbol: 'WETH',
          loanSymbol: 'USDC',
          collateralValueUsd: 5_000,
          debtValueUsd: 1_000,
        },
        assessment: { market: { parameterSource: 'aave-v3' }, scope: { chainId: 8453 } },
      },
      {
        scenario: 'hyperliquid_perps' as const,
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_long',
          assetSymbol: 'BTC',
          sizeUsd: 500,
          marginValueUsd: 250,
        },
        assessment: { venue: { status: 'observed' } },
      },
      {
        scenario: 'dex_swap' as const,
        input: {
          profileId: 'base-weth-usdc',
          direction: 'token0-to-token1',
          amountIn: '1',
          maxSlippageBps: 50,
          deadlineUnixSeconds: 1_800_000_000,
        },
        assessment: { market: { profileId: 'base-weth-usdc' }, scope: { chainId: 8453 } },
      },
    ];

    for (const scenario of scenarios) {
      const contract = createTelegramAssessmentEvidenceContract({
        ...scenario,
        assessment: {
          evaluatedAt: new Date().toISOString(),
          ...scenario.assessment,
        },
      });
      for (const source of contract.inputSources) {
        const value = source.path
          .split('/')
          .slice(1)
          .reduce<unknown>((current, part) => {
            const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
            return current !== null && typeof current === 'object'
              ? (current as Record<string, unknown>)[key]
              : undefined;
          }, contract.request);
        expect(value).not.toBeUndefined();
      }
    }
  });

  it('marks a provider timestamp in the future unavailable instead of fresh', () => {
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'polymarket_binary',
      input: { protocolId: 'polymarket', marketSlug: 'btc', action: 'buy_yes' },
      assessment: {
        market: { marketSlug: 'btc' },
        quotes: { orderBookTimestamp: new Date(Date.now() + 60_000).toISOString() },
      },
    });

    expect(contract.observations).toContainEqual(
      expect.objectContaining({
        provider: 'polymarket-clob',
        status: 'unavailable',
        observedAt: null,
        freshnessSeconds: null,
      })
    );
  });

  it('binds one-time account reads with a hash and distinguishes read status', () => {
    const addressHash = keccak256(toBytes(`0x${'1'.repeat(40)}`));
    const request = {
      protocolId: 'hyperliquid-perps-mainnet',
      action: 'open_long',
      assetSymbol: 'BTC',
      marginAssetSymbol: 'USDC',
      sizeUsd: 600,
      marginValueUsd: 300,
      accountAddressHash: addressHash,
    };
    const observed = createTelegramAssessmentEvidenceContract({
      scenario: 'hyperliquid_perps',
      input: request,
      assessment: {
        evaluatedAt: new Date().toISOString(),
        scope: { protocolId: 'hyperliquid-perps-mainnet' },
        venue: { status: 'observed' },
        accountRead: { status: 'observed', addressHash },
      },
    });

    expect(observed.accountState).toBe('public_read');
    expect(observed.inputSources).toContainEqual({
      path: '/input/accountAddressHash',
      kind: 'user_declared',
    });
    expect(observed.observations).toContainEqual(
      expect.objectContaining({
        kind: 'account_state',
        provider: 'hyperliquid-info-api',
        status: 'UNMAPPED',
      })
    );
    expect(JSON.stringify(observed)).not.toContain(`0x${'1'.repeat(40)}`);
    expect(observed.requestHash).toMatch(/^0x[\da-f]{64}$/i);
  });

  it('binds DEX caller policy into the signed request and input sources', () => {
    const callerPolicy = {
      scenario: 'dex_swap',
      owner: 'user',
      profileId: 'base-weth-usdc',
      executionMode: 'quote_only',
      maxPriceImpactBps: 100,
      maxTwapDeviationBps: 150,
      maxQuoteAgeSeconds: 30,
    };
    const request = {
      scenario: 'dex_swap',
      input: {
        profileId: 'base-weth-usdc',
        direction: 'token0-to-token1',
        amountIn: '1',
        deadlineUnixSeconds: 1_800_000_000,
      },
      callerPolicy,
    };
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'dex_swap',
      input: request.input,
      callerPolicy,
      assessment: {
        evaluatedAt: new Date().toISOString(),
        market: { profileId: 'base-weth-usdc' },
        scope: { chainId: 8453, venue: 'aerodrome' },
        quote: { observedAt: new Date().toISOString(), sourceFreshnessSeconds: 1 },
      },
    });

    expect(contract.request).toEqual(request);
    expect(contract.inputSources).toContainEqual({
      path: '/callerPolicy',
      kind: 'user_declared',
    });
    expect(isValidInsightScenarioEvidenceContract(contract, request)).toBe(true);
  });

  it('marks attempted but unavailable account reads explicitly', () => {
    const result = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input: {
        protocolId: 'aave-v3-base',
        chainId: 8453,
        accountAddressHash: `0x${'2'.repeat(64)}`,
      },
      assessment: {
        evaluatedAt: new Date().toISOString(),
        scope: { chainId: 8453 },
        market: { parameterSource: 'aave-v3' },
        accountRead: { status: 'unavailable' },
      },
    });

    expect(result.accountState).toBe('unavailable');
    expect(result.observations).toContainEqual(
      expect.objectContaining({ kind: 'account_state', status: 'UNAVAILABLE' })
    );
  });

  it('keeps ALLOW ineligible when collateral and loan oracle attestations are absent', () => {
    const retrievedAt = new Date().toISOString();
    const observedAt = new Date(Date.now() - 1_000).toISOString();
    const rawPayload = '{"blockNumber":"100","reserveConfiguration":"fixture"}';
    const weth = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase();
    const usdc = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase();
    const marketId = `eip155:1/aave-v3:${AaveV3Ethereum.POOL.toLowerCase()}:${weth}:${usdc}`;
    const request = {
      scenario: 'base_lending',
      input: {
        protocolId: 'aave-v3-ethereum',
        chainId: 1,
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
      },
    };
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input: request.input,
      assessment: {
        evaluatedAt: retrievedAt,
        scope: { chainId: 1, protocolId: 'aave-v3-ethereum' },
        chainReadWindow: { chainId: 1, startBlock: '100', endBlock: '100' },
        market: { parameterSource: 'aave-v3-ethereum-pool' },
        oracleChecks: {
          collateral: { verdict: 'SAFE', attestationUid: null, attester: null },
          loan: { verdict: 'SAFE', attestationUid: null, attester: null },
        },
        sourceEvidence: [
          {
            kind: 'protocol_parameters',
            provider: 'aave-v3-ethereum-pool',
            retrievedAt,
            observedAt,
            source: {
              sourceType: 'evm_rpc',
              sourceId: 'aave-v3-ethereum-pool',
              endpoint: 'https://eth.drpc.org',
              contractAddress: AaveV3Ethereum.POOL.toLowerCase(),
              method: 'Pool.getConfiguration(address)',
              schemaVersion: 'aave-v3-pool-configuration-v1',
              marketId,
              assetIds: [`eip155:1/erc20:${weth}`, `eip155:1/erc20:${usdc}`],
            },
            rawPayload,
            payloadLocator: null,
            payloadDigest: keccak256(toBytes(rawPayload)),
            maxAgeSeconds: 300,
            verification: {
              method: 'chain_state_replay',
              status: 'passed',
              reference: 'eip155:1/block/100',
              independent: true,
            },
          },
        ],
      },
    });

    expect(contract.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'aave-v3-ethereum-oracle:collateral',
          status: 'UNAVAILABLE',
          requiredForAllow: true,
        }),
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'aave-v3-ethereum-oracle:loan',
          status: 'UNAVAILABLE',
          requiredForAllow: true,
        }),
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'redstone-primary-prod:collateral',
          status: 'UNAVAILABLE',
          requiredForAllow: true,
        }),
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'redstone-primary-prod:loan',
          status: 'UNAVAILABLE',
          requiredForAllow: true,
        }),
      ])
    );
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      allowEligible: false,
      required: 5,
      verified: 1,
    });
    expect(isValidInsightScenarioEvidenceContract(contract, request)).toBe(true);

    const missingOracleRows = {
      ...contract,
      observations: contract.observations.filter((row) => row.kind !== 'oracle_assessment'),
    };
    expect(hasRequiredTelegramEvidenceCoverage(missingOracleRows)).toBe(false);
    expect(summarizeTelegramAssessmentEvidence(missingOracleRows)).toBeNull();
    expect(isValidInsightScenarioEvidenceContract(missingOracleRows, request)).toBe(false);
  });

  it('keeps non-pilot source adapters unmapped until their replay and request identity checks exist', () => {
    const { contract, request, nowMs } = verifiedDexEvidence();

    expect(contract.schema).toBe('insight.telegram-assessment-evidence.v3');
    expect(contract.observations[0]).toMatchObject({
      status: 'UNMAPPED',
      source: { marketId: 'arbitrum:0xpool:3000' },
      maxAgeSeconds: 60,
      verification: { method: 'chain_state_replay', status: 'passed' },
    });
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      status: 'UNMAPPED',
      allowEligible: false,
      required: 1,
      verified: 0,
    });

    const falselyVerified = {
      ...contract,
      observations: contract.observations.map((row) => ({ ...row, status: 'VERIFIED' as const })),
    };
    expect(isValidInsightScenarioEvidenceContract(falselyVerified, request, nowMs)).toBe(false);
  });

  it('fails closed when the raw evidence digest does not match the captured payload', () => {
    const rawPayload = '{"amountIn":"1"}';
    expect(() =>
      createTelegramAssessmentEvidenceContract({
        scenario: 'dex_swap',
        input: {
          profileId: 'arbitrum-weth-usdc-v3-3000',
          direction: 'token0-to-token1',
          amountIn: '1',
          deadlineUnixSeconds: 1_800_000_000,
        },
        assessment: {
          evaluatedAt: '2026-12-17T10:00:02.000Z',
          market: { profileId: 'arbitrum-weth-usdc-v3-3000' },
          scope: { chainId: 42161, venue: 'uniswap-v3' },
          quote: { observedAt: '2026-12-17T10:00:01.000Z', sourceFreshnessSeconds: 1 },
          sourceEvidence: [
            {
              kind: 'onchain_quote',
              provider: 'uniswap-v3',
              retrievedAt: '2026-12-17T10:00:02.000Z',
              observedAt: '2026-12-17T10:00:01.000Z',
              source: {
                sourceType: 'evm_rpc',
                sourceId: 'uniswap-v3',
                endpoint: null,
                contractAddress: `0x${'c'.repeat(40)}`,
                method: 'quoteExactInput',
                schemaVersion: '1',
                marketId: 'arbitrum:0xpool:3000',
                assetIds: [`eip155:42161/erc20:0x${'a'.repeat(40)}`],
              },
              rawPayload,
              payloadLocator: null,
              payloadDigest: `0x${'0'.repeat(64)}`,
              maxAgeSeconds: 60,
              verification: {
                method: 'chain_state_replay',
                status: 'passed',
                reference: 'https://archive.example.test/evm/42161/block/100',
                independent: true,
              },
            },
          ],
        },
      })
    ).toThrow('SCENARIO_EVIDENCE_DIGEST_MISMATCH');
  });

  it('labels current observations as unmapped until exact source evidence is supplied', () => {
    const { request, nowMs } = verifiedDexEvidence();
    const retrievedAt = new Date().toISOString();
    const observedAt = new Date(Date.now() - 1_000).toISOString();
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'dex_swap',
      input: request.input,
      assessment: {
        evaluatedAt: retrievedAt,
        market: { profileId: request.input.profileId },
        scope: { chainId: 42161, venue: 'uniswap-v3' },
        quote: {
          observedAt,
          sourceFreshnessSeconds: 1,
        },
      },
    });

    expect(contract.observations[0]?.status).toBe('UNMAPPED');
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      status: 'UNMAPPED',
      allowEligible: false,
    });
  });

  it('marks a mapped observation stale when its max age is exceeded', () => {
    const { contract, request, nowMs } = verifiedDexEvidence(0);

    expect(contract.observations[0]?.status).toBe('STALE');
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);
    expect(summarizeTelegramAssessmentEvidence(contract)).toMatchObject({
      status: 'STALE',
      allowEligible: false,
    });
  });

  it('rejects an otherwise verified observation after its source freshness deadline', () => {
    const { contract, request } = verifiedDexEvidence();
    const expiredAt = Date.parse('2026-12-17T10:01:02.000Z');

    expect(isValidInsightScenarioEvidenceContract(contract, request, expiredAt)).toBe(false);
  });

  it('binds every critical observation to an explicit verdict input path', () => {
    const { contract, request, nowMs } = aavePilotCase();
    const pool = contract.observations.find((row) => row.provider === 'aave-v3-ethereum-pool');
    const collateral = contract.observations.find(
      (row) => row.provider === 'aave-v3-ethereum-oracle:collateral'
    );

    expect(pool?.consumers).toEqual([
      '/input/protocolId',
      '/input/chainId',
      '/input/collateralSymbol',
      '/input/loanSymbol',
    ]);
    expect(collateral?.consumers).toEqual(['/input/collateralSymbol']);
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);

    const unbound = {
      ...contract,
      observations: contract.observations.map((row) => ({ ...row, consumers: undefined })),
    };
    expect(isValidInsightScenarioEvidenceContract(unbound, request, nowMs)).toBe(false);
  });

  it('rejects a tampered Aave pilot payload digest', () => {
    const { contract, request, nowMs } = aavePilotCase();
    const tampered = {
      ...contract,
      observations: contract.observations.map((row) =>
        row.provider === 'aave-v3-ethereum-pool'
          ? { ...row, rawEvidence: { ...row.rawEvidence, digest: `0x${'0'.repeat(64)}` } }
          : row
      ),
    };

    expect(summarizeTelegramAssessmentEvidence(contract)?.allowEligible).toBe(true);
    expect(isValidInsightScenarioEvidenceContract(tampered, request, nowMs)).toBe(false);
  });

  it('gates SOURCE_REPORTED critical inputs by the per-market caution policy', () => {
    const { contract, request, nowMs } = aavePilotCase();
    const sourceReported = withOracleSourceReported(contract);
    const review = summarizeTelegramAssessmentEvidence(sourceReported);
    expect(isValidInsightScenarioEvidenceContract(sourceReported, request, nowMs)).toBe(true);
    expect(review?.allowEligible).toBe(false);
    expect(
      evaluateTelegramEvidenceVerdictGate('ALLOW', review!, 'base_lending', {
        sourceReportedCautionAllowed: true,
      })
    ).toMatchObject({ verdict: 'CAUTION', evidenceStatus: 'SOURCE_REPORTED' });
    expect(evaluateTelegramEvidenceVerdictGate('ALLOW', review!, 'base_lending')).toMatchObject({
      verdict: 'BLOCK',
      evidenceStatus: 'SOURCE_REPORTED',
    });
  });

  it('rejects a Spark pilot with a wrong market or asset identity', () => {
    const { contract, request, nowMs } = sparkPilotCase();
    expect(isValidInsightScenarioEvidenceContract(contract, request, nowMs)).toBe(true);

    const wrongMarket = {
      ...contract,
      observations: contract.observations.map((row) =>
        row.provider === 'sparklend-ethereum-pool'
          ? { ...row, source: { ...row.source, marketId: 'eip155:1/sparklend:0xwrong' } }
          : row
      ),
    };
    const wrongAsset = {
      ...contract,
      observations: contract.observations.map((row) =>
        row.provider === 'coinbase-public-trades:loan'
          ? { ...row, source: { ...row.source, assetIds: ['eip155:1/erc20:0xwrong'] } }
          : row
      ),
    };

    expect(isValidInsightScenarioEvidenceContract(wrongMarket, request, nowMs)).toBe(false);
    expect(isValidInsightScenarioEvidenceContract(wrongAsset, request, nowMs)).toBe(false);
  });
});
