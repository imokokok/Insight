import { keccak256, toBytes } from 'viem';

import {
  createTelegramAssessmentEvidenceContract,
  isValidInsightScenarioEvidenceContract,
} from '../evidence-contract';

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
        scenario: 'kalshi' as const,
        input: { protocolId: 'kalshi', marketTicker: 'BTC', action: 'buy_yes' },
        assessment: { market: { ticker: 'BTC' } },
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
        status: 'observed',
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

  it('records Kalshi local snapshot retrieval without claiming a source quote time', () => {
    const request = {
      protocolId: 'kalshi-prediction-mainnet',
      marketTicker: 'KXTEST-26NOV18-T12',
      action: 'buy_yes',
    };
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'kalshi',
      input: request,
      assessment: {
        evaluatedAt: '2026-12-10T12:00:00.000Z',
        timing: { quoteRetrievedAt: '2026-12-10T12:00:02.000Z' },
        market: { ticker: request.marketTicker },
      },
    });

    expect(contract.observations[0]).toMatchObject({
      provider: 'kalshi-public-api',
      status: 'observed',
      retrievedAt: '2026-12-10T12:00:02.000Z',
      observedAt: null,
      freshnessSeconds: null,
    });
  });

  it('records verified Kalshi WebSocket source and receive times', () => {
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'kalshi',
      input: {
        protocolId: 'kalshi-prediction-mainnet',
        marketTicker: 'KXTEST-26NOV18-T12',
        action: 'buy_yes',
      },
      assessment: {
        evaluatedAt: '2026-12-10T12:00:03.000Z',
        timing: {
          quoteRetrievedAt: '2026-12-10T12:00:02.000Z',
          quoteSourceTimestamp: '2026-12-10T12:00:01.000Z',
          quoteSourceReceivedAt: '2026-12-10T12:00:02.000Z',
        },
        market: { ticker: 'KXTEST-26NOV18-T12' },
      },
    });

    expect(contract.observations[0]).toMatchObject({
      provider: 'kalshi-orderbook-websocket',
      status: 'observed',
      retrievedAt: '2026-12-10T12:00:02.000Z',
      observedAt: '2026-12-10T12:00:01.000Z',
      freshnessSeconds: 1,
    });
  });

  it('reports Kalshi event REST and complete WebSocket group quote times separately', () => {
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'multi_outcome_market',
      input: { venue: 'kalshi', groupId: 'KXTEST-26NOV18', network: 'kalshi-mainnet' },
      assessment: {
        venue: 'kalshi',
        evaluatedAt: '2026-12-10T12:00:05.000Z',
        kalshiRestRetrievedAt: '2026-12-10T11:59:59.000Z',
        kalshiWebSocketRetrievedAt: '2026-12-10T12:00:05.000Z',
        candidates: [
          {
            id: 'KXTEST-26NOV18-T12',
            quoteSource: 'kalshi-orderbook-websocket-snapshot',
            observedAt: '2026-12-10T12:00:02.000Z',
            quoteReceivedAt: '2026-12-10T12:00:03.000Z',
          },
          {
            id: 'KXTEST-26NOV18-T13',
            quoteSource: 'kalshi-orderbook-websocket-snapshot',
            observedAt: '2026-12-10T12:00:04.000Z',
            quoteReceivedAt: '2026-12-10T12:00:05.000Z',
          },
        ],
      },
    });

    expect(contract.observations).toContainEqual(
      expect.objectContaining({
        provider: 'kalshi-events-api',
        status: 'observed',
        retrievedAt: '2026-12-10T11:59:59.000Z',
        observedAt: null,
      })
    );
    expect(contract.observations).toContainEqual(
      expect.objectContaining({
        provider: 'kalshi-orderbook-websocket',
        status: 'observed',
        retrievedAt: '2026-12-10T12:00:05.000Z',
        observedAt: '2026-12-10T12:00:02.000Z',
        freshnessSeconds: 3,
      })
    );
  });

  it('keeps the Kalshi event WebSocket source unavailable when any candidate timestamp is missing', () => {
    const contract = createTelegramAssessmentEvidenceContract({
      scenario: 'multi_outcome_market',
      input: { venue: 'kalshi', groupId: 'KXTEST-26NOV18', network: 'kalshi-mainnet' },
      assessment: {
        venue: 'kalshi',
        evaluatedAt: '2026-12-10T12:00:05.000Z',
        candidates: [
          {
            id: 'KXTEST-26NOV18-T12',
            quoteSource: 'kalshi-orderbook-websocket-snapshot',
            observedAt: '2026-12-10T12:00:02.000Z',
            quoteReceivedAt: '2026-12-10T12:00:03.000Z',
          },
          {
            id: 'KXTEST-26NOV18-T13',
            quoteSource: 'kalshi-event-market-snapshot',
            observedAt: null,
          },
        ],
      },
    });

    expect(contract.observations).toContainEqual(
      expect.objectContaining({
        provider: 'kalshi-orderbook-websocket',
        status: 'unavailable',
        observedAt: null,
        freshnessSeconds: null,
      })
    );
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
      expect.objectContaining({ kind: 'account_state', status: 'unavailable' })
    );
  });
});
