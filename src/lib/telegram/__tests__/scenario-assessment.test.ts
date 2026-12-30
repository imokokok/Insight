import { privateKeyToAccount } from 'viem/accounts';

import { readHypercoreReserveAtPinnedBlock } from '@/lib/hypercore/hypercoreEvmEvidence';
import { readHypercoreNamedReserve } from '@/lib/hypercore/hypercoreMarketData';
import { readJupiterBorrowMarket } from '@/lib/lending/jupiterBorrowMarketData';
import { readJupiterLendEarnMarket } from '@/lib/lending/jupiterLendMarketData';
import { readMorphoBlueMarket } from '@/lib/lending/morphoBlueMarketData';

import { buildKeyRegistryConfig } from '../../attestations/keyRegistryConfig';
import { verifyInsightTelegramScenarioAssessment } from '../bot-verification';
import {
  aavePilotReplayPassed,
  aavePilotLimitations,
  applyTelegramEvidenceVerdictGate,
  createTelegramScenarioAssessment,
  readAsterAccount,
  TelegramScenarioInputSchema,
} from '../scenario-assessment';

jest.mock('@/lib/attestations/attesterAccount', () => {
  const { privateKeyToAccount: accountFromKey } = jest.requireActual('viem/accounts');
  const account = accountFromKey(`0x${'47'.repeat(32)}`);
  return {
    getAttesterAccount: async () => ({
      address: account.address,
      signTypedData: account.signTypedData.bind(account),
    }),
  };
});

jest.mock('@/lib/lending/baseLendingGuard', () => ({
  assessBaseLendingGuard: async () => ({
    verdict: 'ALLOW',
    reasons: ['guard ok'],
    market: { parameterSource: 'aave-v3-base' },
    scope: { protocolId: 'aave-v3-base', chainId: 8453, transactionAuthority: 'none' },
    oracleChecks: { collateral: { verdict: 'SAFE' }, loan: { verdict: 'SAFE' } },
    projected: { ltv: 0.4 },
  }),
}));

jest.mock('@/lib/telegram/aave-ethereum-pilot', () => ({
  ...jest.requireActual('@/lib/telegram/aave-ethereum-pilot'),
  collectAaveEthereumPilotEvidence: async () => null,
  collectAavePilotEvidence: async () => null,
  verifyTelegramEvidenceReplay: async () => true,
}));

jest.mock('@/lib/telegram/spark-ethereum-pilot', () => ({
  ...jest.requireActual('@/lib/telegram/spark-ethereum-pilot'),
  collectSparkEthereumPilotEvidence: async () => null,
  verifySparkEthereumPilotEvidence: async () => true,
}));

jest.mock('@/lib/telegram/solana-kamino-pilot', () => ({
  ...jest.requireActual('@/lib/telegram/solana-kamino-pilot'),
  collectSolanaKaminoPilotEvidence: async () => null,
  verifySolanaKaminoPilotEvidence: async () => true,
}));

jest.mock('@/lib/protocols/importer/rpcClient', () => ({
  getBlockNumber: async () => 100n,
}));

jest.mock('@/lib/hypercore/hypercoreEvmEvidence', () => ({
  ...jest.requireActual('@/lib/hypercore/hypercoreEvmEvidence'),
  readHypercoreReserveAtPinnedBlock: jest.fn(),
}));
jest.mock('@/lib/hypercore/hypercoreMarketData', () => ({
  ...jest.requireActual('@/lib/hypercore/hypercoreMarketData'),
  readHypercoreNamedReserve: jest.fn(),
}));

jest.mock('@/lib/lending/jupiterLendMarketData', () => ({
  readJupiterLendEarnMarket: jest.fn(),
}));
jest.mock('@/lib/lending/jupiterBorrowMarketData', () => ({
  readJupiterBorrowMarket: jest.fn(),
}));

jest.mock('@/lib/lending/morphoBlueMarketData', () => ({
  MORPHO_BLUE_DEPLOYMENTS: {
    1: {
      address: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
      rpc: 'https://ethereum.publicnode.com',
    },
    4663: {
      address: '0x9d53d5e3bd5e8d4cbfa6db1ca238aea02e651010',
      rpc: 'https://rpc.mainnet.chain.robinhood.com',
    },
  },
  MORPHO_BLUE_MARKET_METHOD: 'eth_call idToMarketParams(bytes32) + market(bytes32) at pinned block',
  readMorphoBlueMarket: jest.fn(),
}));

describe('Telegram scenario contract', () => {
  it('reports when the pinned Aave pilot fell back to the regular guard', () => {
    const limitation = aavePilotLimitations('aave-v3-ethereum', 'unavailable').join(' ');
    expect(limitation).toContain('was unavailable');
    expect(limitation).toContain('regular guard fallback');
    expect(limitation).toContain('ALLOW evidence gate remains unmet');
    expect(aavePilotLimitations('aave-v3-ethereum', 'replay_incomplete').join(' ')).toContain(
      'independent RedStone price checks did not pass'
    );
    expect(aavePilotLimitations('aave-v3-ethereum', 'verified').join(' ')).toContain(
      'not separately read from chain state'
    );
  });

  it('accepts pilot risk only after reserve, oracle and independent benchmark checks pass', () => {
    const pilot = (
      reserveStatus: string,
      oracleStatuses: string[],
      benchmarkStatuses = ['VERIFIED', 'VERIFIED']
    ) =>
      ({
        evidence: { verification: { status: reserveStatus } },
        oracleEvidence: oracleStatuses.map((status) => ({ verification: { status } })),
        benchmarkEvidence: benchmarkStatuses.map((status) => ({
          status,
          observation: { verification: { status: 'passed' } },
        })),
      }) as unknown as Parameters<typeof aavePilotReplayPassed>[0];

    expect(aavePilotReplayPassed(pilot('passed', ['passed', 'passed']))).toBe(true);
    expect(aavePilotReplayPassed(pilot('not_attempted', ['passed', 'passed']))).toBe(false);
    expect(aavePilotReplayPassed(pilot('passed', ['passed', 'not_attempted']))).toBe(false);
    expect(
      aavePilotReplayPassed(pilot('passed', ['passed', 'passed'], ['VERIFIED', 'CONFLICT']))
    ).toBe(false);
    expect(aavePilotReplayPassed(null)).toBe(false);
  });

  it('withholds ALLOW until every required source observation is replay-eligible', () => {
    expect(
      applyTelegramEvidenceVerdictGate('ALLOW', { allowEligible: false }, 'base_lending', {
        sourceReportedCautionAllowed: true,
      })
    ).toBe('CAUTION');
    expect(applyTelegramEvidenceVerdictGate('ALLOW', { allowEligible: false })).toBe('BLOCK');
    expect(applyTelegramEvidenceVerdictGate('ALLOW', { allowEligible: true })).toBe('ALLOW');
    expect(applyTelegramEvidenceVerdictGate('BLOCK', { allowEligible: false })).toBe('BLOCK');
  });

  it('reads only Aster perpetual positions from its public JSON-RPC response', async () => {
    const address = `0x${'1'.repeat(40)}`;
    const originalFetch = globalThis.fetch;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      result: {
        address,
        perpAssets: [{ asset: 'USDT', walletBalance: '1000' }],
        positions: [
          {
            tradingProduct: 'perps',
            positions: [
              {
                symbol: 'BTCUSDT',
                positionAmount: '0.02',
                notionalValue: '1200',
                unrealizedProfit: '12',
              },
            ],
          },
          {
            tradingProduct: 'spot',
            positions: [
              {
                symbol: 'BTCUSDT',
                positionAmount: '1',
                notionalValue: '60000',
                unrealizedProfit: '0',
              },
            ],
          },
        ],
      },
      id: 1,
    });
    let bodyRead = false;
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({
        'content-length': String(new TextEncoder().encode(payload).byteLength),
      }),
      body: {
        getReader: () => ({
          read: async () => {
            if (bodyRead) return { done: true, value: undefined };
            bodyRead = true;
            return { done: false, value: new TextEncoder().encode(payload) };
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });
    try {
      const account = await readAsterAccount(address);
      expect(account).toMatchObject({
        status: 'observed',
        provider: 'aster-public-info-rpc',
        openPositionCount: 1,
      });
      expect(account.positions).toEqual([
        expect.objectContaining({
          asset: 'BTCUSDT',
          size: 0.02,
          positionValueUsd: 1200,
          unrealizedPnlUsd: 12,
        }),
      ]);
      const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(requestBody).toMatchObject({
        jsonrpc: '2.0',
        method: 'aster_getBalance',
        params: [address, 'latest'],
      });
      expect(JSON.stringify(account)).not.toContain(address);
    } finally {
      if (originalFetch) {
        Object.defineProperty(globalThis, 'fetch', {
          configurable: true,
          writable: true,
          value: originalFetch,
        });
      } else {
        delete (globalThis as { fetch?: typeof fetch }).fetch;
      }
    }
  });

  it('accepts declared Base Aave what-if values', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'aave-v3-base',
          action: 'borrow',
          collateralSymbol: 'WETH',
          loanSymbol: 'USDC',
          collateralValueUsd: 5_000,
          debtValueUsd: 1_200,
        },
      }).success
    ).toBe(true);
  });

  it('exposes only the reviewed Ethereum Aave WETH/USDC pilot pair', () => {
    const input = {
      chainId: 1,
      protocolId: 'aave-v3-ethereum',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 1_200,
    };
    expect(TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input }).success).toBe(
      true
    );
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...input, collateralSymbol: 'WBTC' },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...input, loanSymbol: 'USDT' },
      }).success
    ).toBe(false);
  });

  it('accepts an optional public address only for supported account-read lanes', () => {
    const address = `0x${'1'.repeat(40)}`;
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'aave-v3-base',
          action: 'borrow',
          collateralSymbol: 'WETH',
          loanSymbol: 'USDC',
          collateralValueUsd: 5_000,
          debtValueUsd: 1_200,
          accountAddress: address,
        },
      }).success
    ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_long',
          assetSymbol: 'BTC',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
          accountAddress: address,
        },
      }).success
    ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'drift-v2-mainnet',
          action: 'open_long',
          assetSymbol: 'BTC',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
          accountAddress: address,
        },
      }).success
    ).toBe(false);
  });

  it('accepts Compound V3 Base what-if values', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'compound-v3-base',
          action: 'supply',
          collateralSymbol: 'WETH',
          loanSymbol: 'USDC',
          collateralValueUsd: 5_000,
          debtValueUsd: 0,
        },
      }).success
    ).toBe(true);
  });

  it('accepts lending on each reviewed chain and requires specific market references', () => {
    const common = {
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 1_200,
    };
    const valid = [
      { ...common, chainId: 137, protocolId: 'aave-v3-polygon' },
      {
        ...common,
        chainId: 42161,
        protocolId: 'dolomite-arbitrum',
        collateralMarketId: '1',
        loanMarketId: '2',
        accountNumber: '0',
      },
      {
        ...common,
        chainId: 999,
        protocolId: 'morpho-blue-hyperevm',
        marketId: `0x${'1'.repeat(64)}`,
      },
      { ...common, chainId: 56, protocolId: 'lista-moolah-bnb', marketId: `0x${'1'.repeat(64)}` },
      {
        ...common,
        chainId: 8453,
        protocolId: 'fluid-vault-t1-base',
        marketAddress: `0x${'1'.repeat(40)}`,
        action: 'supply',
      },
    ];
    for (const input of valid)
      expect(
        TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input }).success
      ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...common, chainId: 137, protocolId: 'aave-v3-base' },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...common, chainId: 8453, protocolId: 'morpho-blue-base' },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          ...common,
          chainId: 8453,
          protocolId: 'fluid-vault-t1-base',
          marketAddress: `0x${'1'.repeat(40)}`,
        },
      }).success
    ).toBe(false);
  });

  it('accepts supported Hyperliquid BTC and ETH what-if positions', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_long',
          assetSymbol: 'BTC',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
        },
      }).success
    ).toBe(true);
  });

  it('accepts each supported perpetual Guard venue only with its margin asset', () => {
    const common = { action: 'open_long', sizeUsd: 600, marginValueUsd: 300 };
    const cases = [
      { protocolId: 'aster-perps-bnb-mainnet', assetSymbol: 'BTC', marginAssetSymbol: 'USDT' },
    ];
    for (const input of cases)
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'hyperliquid_perps',
          input: { ...common, ...input },
        }).success
      ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          ...common,
          protocolId: 'aster-perps-bnb-mainnet',
          assetSymbol: 'BTC',
          marginAssetSymbol: 'USDC',
        },
      }).success
    ).toBe(false);
    for (const [protocolId, assetSymbol, marginAssetSymbol] of [
      ['synthetix-perps-mainnet', '1000PEPE', 'USDT'],
      ['drift-v2-mainnet', 'SOL', 'USDC'],
    ]) {
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'hyperliquid_perps',
          input: { ...common, protocolId, assetSymbol, marginAssetSymbol },
        }).success
      ).toBe(false);
    }
  });

  it('accepts reviewed Base Aerodrome read-only swap inputs', () => {
    const valid = {
      scenario: 'dex_swap',
      input: {
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        direction: 'token0-to-token1',
        amountIn: '0.01',
        deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
      },
    };
    expect(TelegramScenarioInputSchema.safeParse(valid).success).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        ...valid,
        input: {
          ...valid.input,
          recipient: '0x1111111111111111111111111111111111111111',
        },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        ...valid,
        input: { ...valid.input, maxSlippageBps: 50 },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        ...valid,
        input: {
          ...valid.input,
          transaction: { to: '0x1111111111111111111111111111111111111111', data: '0x' },
        },
      }).success
    ).toBe(false);
  });

  it('accepts Solana Jupiter exact-input quotes only with a nonzero slippage bound', () => {
    const valid = {
      scenario: 'dex_swap',
      input: {
        profileId: 'solana-jupiter-sol-usdc',
        direction: 'token0-to-token1',
        amountIn: '0.1',
        maxSlippageBps: 50,
        deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
      },
    };
    expect(TelegramScenarioInputSchema.safeParse(valid).success).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        ...valid,
        input: { ...valid.input, maxSlippageBps: 0 },
      }).success
    ).toBe(false);
  });

  it('accepts only the reviewed DEX routes exposed by the Telegram form', () => {
    const profiles = [
      'base-aerodrome-slipstream-weth-usdc-cl100',
      'base-aerodrome-slipstream-usdc-usdt-cl1',
      'base-weth-usdc',
      'base-uniswap-v3-weth-usdc-500',
      'base-pancakeswap-v3-usdc-usdt',
      'bnb-pancakeswap-v3-usdt-usdc',
      'bnb-pancakeswap-v3-usdt-wbnb',
      'ethereum-uniswap-v3-usdc-weth-3000',
      'ethereum-uniswap-v3-usdc-usdt-100',
      'arbitrum-uniswap-v3-weth-usdc-500',
      'base-uniswap-v3-usdc-cbbtc-500',
      'bnb-pancakeswap-v3-usdt-btcb-500',
      'hyperevm-hyperswap-v3-whype-usdc-500',
    ] as const;
    for (const profileId of profiles) {
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'dex_swap',
          input: {
            profileId,
            direction: 'token1-to-token0',
            amountIn: '0.01',
            deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          },
        }).success
      ).toBe(true);
    }
  });

  it('rejects unsupported networks, assets, protocols, and user-supplied expiry fields', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_short',
          assetSymbol: 'HYPE',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
          expiresAfter: 123,
        },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: 'open_short',
          assetSymbol: 'HYPE',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
        },
      }).success
    ).toBe(true);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'dex_swap',
        input: {
          profileId: 'ethereum-unreviewed-pool',
          direction: 'token0-to-token1',
          amountIn: '1',
        },
      }).success
    ).toBe(false);
  });
});

describe('Kamino Telegram pilot input', () => {
  it('limits the pilot to a zero-debt Solana USDC supply', () => {
    const input = {
      chainId: 0,
      protocolId: 'kamino-lend-main-usdc',
      action: 'supply',
      collateralSymbol: 'USDC',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 0,
    };
    expect(TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input }).success).toBe(
      true
    );
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...input, action: 'borrow' },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...input, collateralSymbol: 'SOL' },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...input, debtValueUsd: 1 },
      }).success
    ).toBe(false);
  });
});

describe('Telegram route to verifier integration', () => {
  it('signs a real assessment and rejects an ALLOW request when critical evidence is unmapped', async () => {
    const request = TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
      },
    });
    const decision = await createTelegramScenarioAssessment(request);
    const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);
    const verified = await verifyInsightTelegramScenarioAssessment({
      request,
      decision,
      keyRegistry: buildKeyRegistryConfig(signer.address),
      verifyEvidenceReplay: async () => true,
    });

    expect(verified.decision.assessment).toMatchObject({
      verdict: 'BLOCK',
      evidenceReview: { status: 'UNMAPPED', allowEligible: false },
    });
    expect(String(verified.decision.assessment.limitations)).toContain('Evidence gate');
  });
});

describe('Morpho Blue Ethereum candidate', () => {
  const morphoRead = readMorphoBlueMarket as jest.MockedFunction<typeof readMorphoBlueMarket>;
  const marketId = `0x${'11'.repeat(32)}`;
  const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);
  const morphoRequest = () =>
    TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 1,
        protocolId: 'morpho-blue-ethereum',
        action: 'supply',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 0,
        marketId,
      },
    });
  const read = (overrides: Record<string, unknown> = {}) => ({
    chainId: 1,
    marketId,
    deployment: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    loanToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    collateralToken: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    oracle: '0x0000000000000000000000000000000000000001',
    irm: '0x0000000000000000000000000000000000000002',
    lltvWad: '860000000000000000',
    state: {
      totalSupplyAssets: '1',
      totalSupplyShares: '1',
      totalBorrowAssets: '0',
      totalBorrowShares: '0',
      lastUpdate: '1',
      feeWad: '0',
    },
    blockNumber: '24000000',
    blockHash: `0x${'ab'.repeat(32)}`,
    observedAt: new Date(Date.now() - 5_000).toISOString(),
    oracleAssessment: 'unavailable',
    retrievedAt: new Date().toISOString(),
    ...overrides,
  });
  const verify = async (decision: Awaited<ReturnType<typeof createTelegramScenarioAssessment>>) =>
    verifyInsightTelegramScenarioAssessment({
      request: morphoRequest(),
      decision,
      keyRegistry: buildKeyRegistryConfig(signer.address),
      verifyEvidenceReplay: async () => true,
    });

  it('opens only as SOURCE_REPORTED with UNAVAILABLE oracles and verifies as CAUTION', async () => {
    morphoRead.mockResolvedValue(
      read() as unknown as Awaited<ReturnType<typeof readMorphoBlueMarket>>
    );
    const decision = await createTelegramScenarioAssessment(morphoRequest());
    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      evidenceReview: { status: 'UNAVAILABLE', allowEligible: false },
      scope: { protocolId: 'morpho-blue-ethereum', chainId: 1 },
      chainReadBlock: { number: '24000000' },
    });
    expect(decision.assessment.evidenceContract.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'protocol_parameters',
          provider: 'morpho-blue-ethereum-rpc',
          status: 'SOURCE_REPORTED',
        }),
        expect.objectContaining({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          status: 'UNAVAILABLE',
        }),
      ])
    );
    const verified = await verify(decision);
    expect(verified.decision.assessment.verdict).toBe('CAUTION');
  });

  it('blocks a stale pinned block and a failed read', async () => {
    morphoRead.mockResolvedValueOnce(
      read({ observedAt: new Date(Date.now() - 600_000).toISOString() }) as unknown as Awaited<
        ReturnType<typeof readMorphoBlueMarket>
      >
    );
    const stale = await createTelegramScenarioAssessment(morphoRequest());
    expect(stale.assessment).toMatchObject({
      verdict: 'BLOCK',
      evidenceReview: { status: 'UNAVAILABLE' },
    });
    expect((await verify(stale)).decision.assessment.verdict).toBe('BLOCK');

    morphoRead.mockRejectedValueOnce(new Error('MORPHO_MARKET_UNAVAILABLE'));
    const failed = await createTelegramScenarioAssessment(morphoRequest());
    expect(failed.assessment).toMatchObject({
      verdict: 'BLOCK',
      evidenceReview: { status: 'UNAVAILABLE' },
    });
    expect(String(failed.assessment.limitations)).toContain('MORPHO_MARKET_UNAVAILABLE');
    expect((await verify(failed)).decision.assessment.verdict).toBe('BLOCK');
  });

  it('blocks a deployment identity mismatch', async () => {
    morphoRead.mockResolvedValue(
      read({ deployment: '0x0000000000000000000000000000000000000009' }) as unknown as Awaited<
        ReturnType<typeof readMorphoBlueMarket>
      >
    );
    const decision = await createTelegramScenarioAssessment(morphoRequest());
    expect(decision.assessment).toMatchObject({
      verdict: 'BLOCK',
      evidenceReview: { status: 'UNAVAILABLE' },
    });
    expect((await verify(decision)).decision.assessment.verdict).toBe('BLOCK');
  });
});

describe('Jupiter Lend Solana candidates', () => {
  const earnRead = readJupiterLendEarnMarket as jest.MockedFunction<
    typeof readJupiterLendEarnMarket
  >;
  const borrowRead = readJupiterBorrowMarket as jest.MockedFunction<typeof readJupiterBorrowMarket>;
  const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);
  const earnMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const shareMint = '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D';

  const earnRequest = () =>
    TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 0,
        protocolId: 'jupiter-lend-earn-solana',
        action: 'supply',
        collateralSymbol: 'USDC',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 0,
        assetMint: earnMint,
      },
    });
  const borrowRequest = () =>
    TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 0,
        protocolId: 'jupiter-lend-borrow-solana',
        action: 'borrow',
        collateralSymbol: 'WSOL',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 400,
        vaultId: '1',
      },
    });
  const earnData = (overrides: Record<string, unknown> = {}) => ({
    marketId: 2,
    shareMint,
    assetMint: earnMint,
    assetDecimals: 6,
    shareDecimals: 6,
    totalAssetsRaw: '400308720410792',
    totalSupplyRaw: '399000000000000',
    convertToAssets: '1.0032',
    supplyRate: '370',
    rewardsRate: '0',
    totalRate: '370',
    liquiditySupplyRaw: '100',
    withdrawableRaw: '100',
    reserveLastUpdateTimestamp: String(Math.floor(Date.now() / 1_000) - 5),
    retrievedAt: new Date().toISOString(),
    source: 'https://api.jup.ag/lend/v1/earn/tokens',
    evidenceStatus: 'SOURCE_REPORTED' as const,
    ...overrides,
  });
  const borrowData = (overrides: Record<string, unknown> = {}) => ({
    market: 'main' as const,
    vaultId: 1,
    vaultAddress: 'FzYZoNRoRrLQuHgbdBaVjYk1rGcZfCqSE4iUvJnpF9x',
    collateral: {
      address: 'So11111111111111111111111111111111111111112',
      chainId: 'solana' as const,
      decimals: 9,
      symbol: 'WSOL',
    },
    debt: {
      address: earnMint,
      chainId: 'solana' as const,
      decimals: 6,
      symbol: 'USDC',
    },
    totalSupplyRaw: '100',
    totalBorrowRaw: '50',
    collateralFactorRaw: '800',
    liquidationThresholdRaw: '850',
    borrowRateRaw: '464',
    supplyRateRaw: '120',
    withdrawableRaw: '50',
    borrowableRaw: '25',
    oracleTimestampRaw: Date.now() - 5_000,
    totalPositions: 11609,
    source: 'https://api.jup.ag/lend/v1/borrow/vaults',
    retrievedAt: new Date().toISOString(),
    ...overrides,
  });
  const verify = async (
    request: ReturnType<typeof earnRequest> | ReturnType<typeof borrowRequest>,
    decision: Awaited<ReturnType<typeof createTelegramScenarioAssessment>>
  ) =>
    verifyInsightTelegramScenarioAssessment({
      request,
      decision,
      keyRegistry: buildKeyRegistryConfig(signer.address),
      verifyEvidenceReplay: async () => true,
    });

  beforeEach(() => {
    process.env.JUPITER_API_KEY = 'test-key';
    earnRead.mockReset();
    borrowRead.mockReset();
  });

  it('opens Earn as SOURCE_REPORTED CAUTION with identity-bound evidence', async () => {
    earnRead.mockResolvedValue(
      earnData() as unknown as Awaited<ReturnType<typeof readJupiterLendEarnMarket>>
    );
    const request = earnRequest();
    const decision = await createTelegramScenarioAssessment(request);

    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      evidenceReview: { status: 'UNAVAILABLE', allowEligible: false },
      scope: { protocolId: 'jupiter-lend-earn-solana', chainId: 0 },
    });
    expect(decision.assessment.evidenceContract.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'protocol_parameters',
          provider: 'jupiter-lend-api',
          status: 'SOURCE_REPORTED',
        }),
      ])
    );
    expect((await verify(request, decision)).decision.assessment.verdict).toBe('CAUTION');
  });

  it('opens Borrow as SOURCE_REPORTED CAUTION and binds the reviewed vault', async () => {
    borrowRead.mockResolvedValue(
      borrowData() as unknown as Awaited<ReturnType<typeof readJupiterBorrowMarket>>
    );
    const request = borrowRequest();
    const decision = await createTelegramScenarioAssessment(request);

    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      scope: { protocolId: 'jupiter-lend-borrow-solana', chainId: 0 },
    });
    expect(borrowRead).toHaveBeenCalledWith(
      {
        market: 'main',
        vaultId: 1,
        collateralMint: 'So11111111111111111111111111111111111111112',
        debtMint: earnMint,
      },
      'test-key'
    );
    expect((await verify(request, decision)).decision.assessment.verdict).toBe('CAUTION');
  });

  it('fails closed on stale provider timestamps, missing keys and identity mismatch', async () => {
    earnRead.mockResolvedValueOnce(
      earnData({
        reserveLastUpdateTimestamp: String(Math.floor(Date.now() / 1_000) - 1_800),
      }) as unknown as Awaited<ReturnType<typeof readJupiterLendEarnMarket>>
    );
    const stale = await createTelegramScenarioAssessment(earnRequest());
    expect(stale.assessment.verdict).toBe('BLOCK');

    delete process.env.JUPITER_API_KEY;
    const missingKey = await createTelegramScenarioAssessment(earnRequest());
    expect(missingKey.assessment.verdict).toBe('BLOCK');
    expect(String(missingKey.assessment.limitations)).toContain('JUPITER_API_KEY_MISSING');

    process.env.JUPITER_API_KEY = 'test-key';
    borrowRead.mockResolvedValueOnce(
      borrowData({ vaultId: 99 }) as unknown as Awaited<ReturnType<typeof readJupiterBorrowMarket>>
    );
    const mismatch = await createTelegramScenarioAssessment(borrowRequest());
    expect(mismatch.assessment.verdict).toBe('BLOCK');
    expect((await verify(borrowRequest(), mismatch)).decision.assessment.verdict).toBe('BLOCK');
  });

  it('rejects unreviewed market references at the input boundary', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          ...earnRequest().input,
          assetMint: 'So11111111111111111111111111111111111111112',
          collateralSymbol: 'USDC',
        },
      }).success
    ).toBe(false);
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: { ...borrowRequest().input, vaultId: '999' },
      }).success
    ).toBe(false);
  });
});

describe('HyperCore Earn candidate', () => {
  const evmRead = readHypercoreReserveAtPinnedBlock as jest.MockedFunction<
    typeof readHypercoreReserveAtPinnedBlock
  >;
  const httpRead = readHypercoreNamedReserve as jest.MockedFunction<
    typeof readHypercoreNamedReserve
  >;
  const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);
  const request = () =>
    TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 999,
        protocolId: 'hypercore-earn',
        action: 'supply',
        collateralSymbol: 'HYPE',
        loanSymbol: 'HYPE',
        collateralValueUsd: 1_000,
        debtValueUsd: 0,
        assetMint: 'hypercore:hyperliquid-l1:HYPE',
        tokenIndex: '150',
      },
    });
  const httpData = (overrides: Record<string, unknown> = {}) => ({
    tokenIndex: 150,
    tokenName: 'HYPE',
    borrowYearlyRate: '0.05',
    supplyYearlyRate: '0',
    balance: '16288645.44072460',
    utilization: '0',
    oraclePx: '66.010493',
    ltv: '0.65',
    totalSupplied: '16288645.44072460',
    totalBorrowed: '0',
    observedAt: null,
    retrievedAt: new Date().toISOString(),
    ...overrides,
  });
  const evmData = (overrides: Record<string, unknown> = {}) => ({
    chainId: 999,
    tokenIndex: 150,
    precompile: '0x0000000000000000000000000000000000000812',
    method: 'eth_call L1Read.borrowLendReserveState(uint64) at pinned HyperEVM block',
    schemaVersion: 'hypercore-l1-borrow-lend-reserve-v1',
    blockNumber: '54321',
    blockHash: `0x${'cd'.repeat(32)}`,
    blockTimestamp: new Date(Date.now() - 5_000).toISOString(),
    result: `0x${'00'.repeat(256)}`,
    borrowYearlyRateBps: '500',
    supplyYearlyRateBps: '0',
    balanceRaw: '1628864544072460',
    utilizationBps: '0',
    oraclePxRaw: '66010493',
    ltvBps: '6500',
    totalSuppliedRaw: '1628864544072460',
    totalBorrowedRaw: '0',
    retrievedAt: new Date().toISOString(),
    ...overrides,
  });
  const verify = async (decision: Awaited<ReturnType<typeof createTelegramScenarioAssessment>>) =>
    verifyInsightTelegramScenarioAssessment({
      request: request(),
      decision,
      keyRegistry: buildKeyRegistryConfig(signer.address),
      verifyEvidenceReplay: async () => true,
    });

  beforeEach(() => {
    httpRead.mockReset();
    evmRead.mockReset();
  });

  it('opens as a chain-anchored CAUTION and verifies against the signed request', async () => {
    httpRead.mockResolvedValue(
      httpData() as unknown as Awaited<ReturnType<typeof readHypercoreNamedReserve>>
    );
    evmRead.mockResolvedValue(
      evmData() as unknown as Awaited<ReturnType<typeof readHypercoreReserveAtPinnedBlock>>
    );

    const decision = await createTelegramScenarioAssessment(request());

    expect(decision.assessment).toMatchObject({
      verdict: 'CAUTION',
      evidenceReview: { status: 'UNAVAILABLE', allowEligible: false },
      scope: { protocolId: 'hypercore-earn', chainId: 999 },
      chainReadBlock: { number: '54321' },
    });
    expect(decision.assessment.evidenceContract.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'protocol_parameters',
          provider: 'hypercore-l1-read-precompile',
          status: 'VERIFIED',
        }),
      ])
    );
    expect((await verify(decision)).decision.assessment.verdict).toBe('CAUTION');
  });

  it('fails closed on a stale block, oracle mismatch and token index mismatch', async () => {
    httpRead.mockResolvedValueOnce(
      httpData() as unknown as Awaited<ReturnType<typeof readHypercoreNamedReserve>>
    );
    evmRead.mockResolvedValueOnce(
      evmData({
        blockTimestamp: new Date(Date.now() - 600_000).toISOString(),
      }) as unknown as Awaited<ReturnType<typeof readHypercoreReserveAtPinnedBlock>>
    );
    expect((await createTelegramScenarioAssessment(request())).assessment.verdict).toBe('BLOCK');

    httpRead.mockResolvedValueOnce(
      httpData() as unknown as Awaited<ReturnType<typeof readHypercoreNamedReserve>>
    );
    evmRead.mockResolvedValueOnce(
      evmData({ oraclePxRaw: '99000000' }) as unknown as Awaited<
        ReturnType<typeof readHypercoreReserveAtPinnedBlock>
      >
    );
    const mismatch = await createTelegramScenarioAssessment(request());
    expect(mismatch.assessment.verdict).toBe('BLOCK');
    expect(String(mismatch.assessment.limitations)).toContain('HYPERCORE_ORACLE_MISMATCH');

    httpRead.mockResolvedValueOnce(
      httpData({ tokenIndex: 151 }) as unknown as Awaited<
        ReturnType<typeof readHypercoreNamedReserve>
      >
    );
    expect((await createTelegramScenarioAssessment(request())).assessment.verdict).toBe('BLOCK');
  });

  it('rejects unreviewed HyperCore assets and missing token index', () => {
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'base_lending',
        input: {
          ...request().input,
          assetMint: 'hypercore:hyperliquid-l1:UNKNOWN',
        },
      }).success
    ).toBe(false);
    const missingIndex = { ...request().input } as Record<string, unknown>;
    delete missingIndex.tokenIndex;
    expect(
      TelegramScenarioInputSchema.safeParse({ scenario: 'base_lending', input: missingIndex })
        .success
    ).toBe(false);
  });
});

describe('Three-dimensional result integration', () => {
  const baseLendingRequest = () =>
    TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
      },
    });

  it('binds the market configuration, data catalog, and three-dimensional result to the signed assessment', async () => {
    const request = baseLendingRequest();
    const decision = await createTelegramScenarioAssessment(request);
    const assessment = decision.assessment as unknown as Record<string, unknown>;

    expect(assessment.marketConfig).toMatchObject({
      configId: 'aave-v3-base-weth-usdc',
      chainId: 8453,
    });
    const catalog = assessment.dataCatalog as Record<string, unknown>;
    expect(catalog.schema).toBe('insight.telegram-data-catalog.v1');
    expect(Array.isArray(catalog.entries)).toBe(true);
    expect((catalog.entries as unknown[]).length).toBeGreaterThan(0);

    const result = assessment.threeDimensionalResult as Record<string, unknown>;
    expect(result.schema).toBe('insight.telegram-three-dimensional-result.v1');
    expect(result.dataAvailability).toMatchObject({ total: expect.any(Number) });
    expect(result.evidenceCoverage).toMatchObject({
      verified: expect.any(Number),
      required: expect.any(Number),
    });
    expect(result.riskConclusion).toMatchObject({
      verdict: assessment.verdict,
    });

    const metrics = assessment.runtimeMetrics as Record<string, unknown>;
    expect(metrics.schema).toBe('insight.telegram-assessment-metrics.v1');
    expect(metrics.marketConfigId).toBe('aave-v3-base-weth-usdc');
  });

  it('keeps the signed assessment verifiable after the new fields are added', async () => {
    const request = baseLendingRequest();
    const decision = await createTelegramScenarioAssessment(request);
    const signer = privateKeyToAccount(`0x${'47'.repeat(32)}`);
    const verified = await verifyInsightTelegramScenarioAssessment({
      request,
      decision,
      keyRegistry: buildKeyRegistryConfig(signer.address),
      verifyEvidenceReplay: async () => true,
    });
    expect(verified.decision.assessment).toMatchObject({
      verdict: 'BLOCK',
      evidenceReview: { status: 'UNMAPPED', allowEligible: false },
    });
  });
});
