import { readAsterAccount, TelegramScenarioInputSchema } from '../scenario-assessment';

describe('Telegram scenario contract', () => {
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
      {
        ...common,
        chainId: 143,
        protocolId: 'euler-v2-monad',
        marketAddress: `0x${'1'.repeat(40)}`,
        collateralVaultAddress: `0x${'2'.repeat(40)}`,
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
      { protocolId: 'synthetix-perps-v3-base', assetSymbol: 'SOL', marginAssetSymbol: 'USDC' },
      { protocolId: 'aster-perps-bnb-mainnet', assetSymbol: 'BTC', marginAssetSymbol: 'USDT' },
      { protocolId: 'perpl-perps-monad-mainnet', assetSymbol: 'MON', marginAssetSymbol: 'AUSD' },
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
    expect(
      TelegramScenarioInputSchema.safeParse({
        scenario: 'hyperliquid_perps',
        input: {
          ...common,
          protocolId: 'drift-v2-mainnet',
          assetSymbol: 'SOL',
          marginAssetSymbol: 'USDC',
        },
      }).success
    ).toBe(false);
  });

  it('accepts reviewed Base Aerodrome read-only swap inputs', () => {
    const valid = {
      scenario: 'dex_swap',
      input: {
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        direction: 'token0-to-token1',
        amountIn: '0.01',
        maxSlippageBps: 50,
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
        input: {
          ...valid.input,
          maxSlippageBps: 1_001,
        },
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
      'monad-wmon-usdc',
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
            maxSlippageBps: 50,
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
    ).toBe(false);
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
