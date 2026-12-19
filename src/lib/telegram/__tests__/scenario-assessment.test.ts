import { privateKeyToAccount } from 'viem/accounts';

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
