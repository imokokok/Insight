import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseScenarioAccountAddressData,
  parseScenarioMiniAppData,
} from '../src/scenario-mini-app-api.ts';

const envelope = (scenario: string, input: Record<string, unknown>) =>
  JSON.stringify({ type: 'insight_telegram_scenario_v1', scenario, input });

test('Telegram Mini App validates and preserves caller-owned lending and perp policies', () => {
  const lendingInput = {
    chainId: 8453,
    protocolId: 'aave-v3-base',
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 5_000,
    debtValueUsd: 1_200,
  };
  const lendingPolicy = {
    scenario: 'base_lending',
    owner: 'user',
    maxProjectedLtvPct: 70,
  };
  const lending = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'base_lending',
      input: lendingInput,
      callerPolicy: lendingPolicy,
    })
  );
  assert.deepEqual(lending?.request, {
    scenario: 'base_lending',
    input: lendingInput,
    callerPolicy: lendingPolicy,
  });

  const perpInput = {
    protocolId: 'hyperliquid-perps-mainnet',
    action: 'open_long',
    assetSymbol: 'BTC',
    marginAssetSymbol: 'USDC',
    sizeUsd: 600,
    marginValueUsd: 300,
  };
  const perpPolicy = {
    scenario: 'hyperliquid_perps',
    owner: 'user',
    maxEffectiveLeverage: 5,
    maxOrderNotionalUsd: 10_000,
  };
  const perps = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'hyperliquid_perps',
      input: perpInput,
      callerPolicy: perpPolicy,
    })
  );
  assert.deepEqual(perps?.request, {
    scenario: 'hyperliquid_perps',
    input: perpInput,
    callerPolicy: perpPolicy,
  });

  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'base_lending',
        input: lendingInput,
        callerPolicy: { ...lendingPolicy, maxProjectedLtvPct: 96 },
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'base_lending',
        input: lendingInput,
        callerPolicy: perpPolicy,
      })
    ),
    null
  );
});

test('Telegram Mini App accepts reviewed lending, perp, and DEX inputs', () => {
  const ethereumAave = {
    chainId: 1,
    protocolId: 'aave-v3-ethereum',
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 5_000,
    debtValueUsd: 1_200,
  };
  assert.equal(
    parseScenarioMiniAppData(envelope('base_lending', ethereumAave))?.scenario,
    'base_lending'
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', { ...ethereumAave, collateralSymbol: 'WBTC' })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', {
        chainId: 8453,
        protocolId: 'compound-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
      })
    )?.scenario,
    'base_lending'
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'hyperliquid-perps-mainnet',
        action: 'open_short',
        assetSymbol: 'ETH',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    )?.scenario,
    'hyperliquid_perps'
  );
  for (const [protocolId, assetSymbol, marginAssetSymbol] of [
    ['synthetix-perps-mainnet', '1000PEPE', 'USDT'],
    ['aster-perps-bnb-mainnet', 'BTC', 'USDT'],
  ]) {
    assert.equal(
      parseScenarioMiniAppData(
        envelope('hyperliquid_perps', {
          protocolId,
          action: 'open_long',
          assetSymbol,
          marginAssetSymbol,
          sizeUsd: 600,
          marginValueUsd: 300,
        })
      )?.scenario,
      'hyperliquid_perps'
    );
  }
  const hip3 = parseScenarioMiniAppData(
    envelope('hyperliquid_perps', {
      protocolId: 'hyperliquid-hip3-perps-mainnet',
      dex: 'xyz',
      action: 'open_short',
      assetSymbol: 'TSLA',
      marginAssetSymbol: 'USDC',
      sizeUsd: 25_000,
      marginValueUsd: 10_000,
    })
  );
  assert.equal(hip3?.scenario, 'hyperliquid_perps');
  assert.equal(hip3?.request.input.dex, 'xyz');
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'hyperliquid-hip3-perps-mainnet',
        dex: 'xyz',
        action: 'open_long',
        assetSymbol: 'MSFT',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'hyperliquid-hip3-perps-mainnet',
        action: 'open_long',
        assetSymbol: 'AAPL',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
  for (const profileId of [
    'base-aerodrome-slipstream-weth-usdc-cl100',
    'base-aerodrome-slipstream-usdc-usdt-cl1',
    'base-weth-usdc',
    'base-uniswap-v3-weth-usdc-500',
    'base-pancakeswap-v3-usdc-usdt',
    'bnb-pancakeswap-v3-usdt-usdc',
    'bnb-pancakeswap-v3-usdt-wbnb',
    'hyperevm-hyperswap-v3-whype-usdc-500',
    'solana-jupiter-sol-usdc',
  ]) {
    const payload = parseScenarioMiniAppData(
      envelope('dex_swap', {
        profileId,
        direction: 'token0-to-token1',
        amountIn: '0.01',
        ...(profileId === 'solana-jupiter-sol-usdc' ? { maxSlippageBps: 50 } : {}),
        deadlineUnixSeconds: Math.floor(Date.now() / 1000) + 600,
      })
    );
    assert.equal(payload?.scenario, 'dex_swap', profileId);
  }
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'drift-v2-mainnet',
        action: 'open_long',
        assetSymbol: 'SOL',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
});

test('Telegram Mini App accepts supported multichain lending and market references', () => {
  const base = {
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 5_000,
    debtValueUsd: 1_200,
  };
  const cases = [
    { ...base, chainId: 137, protocolId: 'aave-v3-polygon' },
    {
      ...base,
      chainId: 42161,
      protocolId: 'dolomite-arbitrum',
      collateralMarketId: '1',
      loanMarketId: '2',
      accountNumber: '0',
    },
    { ...base, chainId: 999, protocolId: 'morpho-blue-hyperevm', marketId: `0x${'1'.repeat(64)}` },
    { ...base, chainId: 56, protocolId: 'lista-moolah-bnb', marketId: `0x${'1'.repeat(64)}` },
  ];
  for (const input of cases)
    assert.equal(
      parseScenarioMiniAppData(envelope('base_lending', input))?.scenario,
      'base_lending'
    );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', { ...base, chainId: 137, protocolId: 'aave-v3-base' })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', { ...base, chainId: 8453, protocolId: 'morpho-blue-base' })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', {
        ...base,
        chainId: 8453,
        protocolId: 'fluid-vault-t1-base',
        marketAddress: `0x${'1'.repeat(40)}`,
        action: 'borrow',
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', {
        ...base,
        chainId: 143,
        protocolId: 'euler-v2-monad',
        marketAddress: `0x${'1'.repeat(40)}`,
        collateralVaultAddress: `0x${'2'.repeat(40)}`,
      })
    ),
    null
  );
});

test('Telegram Mini App accepts public address reads only on supported lending and perp lanes', () => {
  const address = `0x${'1'.repeat(40)}`;
  const lending = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'base_lending',
      accountReadRequested: true,
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
      },
    })
  );
  assert.equal(lending?.scenario, 'base_lending');
  assert.equal(lending?.accountReadRequested, true);
  assert.equal(JSON.stringify(lending?.request).includes(address), false);
  const perps = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'hyperliquid_perps',
      accountReadRequested: true,
      input: {
        protocolId: 'hyperliquid-perps-mainnet',
        action: 'open_long',
        assetSymbol: 'BTC',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      },
    })
  );
  assert.equal(perps?.scenario, 'hyperliquid_perps');
  assert.equal(perps?.accountReadRequested, true);
  const hip3 = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'hyperliquid_perps',
      accountReadRequested: true,
      input: {
        protocolId: 'hyperliquid-hip3-perps-mainnet',
        dex: 'xyz',
        action: 'open_long',
        assetSymbol: 'AAPL',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      },
    })
  );
  assert.equal(hip3?.accountReadRequested, true);
  const aster = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'hyperliquid_perps',
      accountReadRequested: true,
      input: {
        protocolId: 'aster-perps-bnb-mainnet',
        action: 'open_long',
        assetSymbol: 'BTC',
        marginAssetSymbol: 'USDT',
        sizeUsd: 600,
        marginValueUsd: 300,
      },
    })
  );
  assert.equal(aster?.accountReadRequested, true);
  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'hyperliquid_perps',
        accountReadRequested: true,
        input: {
          protocolId: 'drift-v2-mainnet',
          action: 'open_long',
          assetSymbol: 'BTC',
          marginAssetSymbol: 'USDC',
          sizeUsd: 600,
          marginValueUsd: 300,
          accountAddress: address,
        },
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('base_lending', {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 1_200,
        accountAddress: '0x1234',
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'dex_swap',
        accountReadRequested: true,
        input: {
          profileId: 'base-weth-usdc',
          direction: 'token0-to-token1',
          amountIn: '0.01',
        },
      })
    ),
    null
  );
  assert.deepEqual(
    parseScenarioAccountAddressData(
      JSON.stringify({
        type: 'insight_telegram_scenario_account_address_v1',
        token: 'a'.repeat(24),
        accountAddress: address,
      })
    ),
    { token: 'a'.repeat(24), accountAddress: address }
  );
  assert.equal(
    parseScenarioAccountAddressData(
      JSON.stringify({
        type: 'insight_telegram_scenario_account_address_v1',
        token: 'a'.repeat(24),
        accountAddress: address,
        amount: 1,
      })
    ),
    null
  );
});

test('Telegram Mini App rejects unknown transaction fields, profiles, invalid values, and oversized payloads', () => {
  const validInput = {
    profileId: 'base-weth-usdc',
    direction: 'token0-to-token1',
    amountIn: '0.01',
    maxSlippageBps: 50,
    deadlineUnixSeconds: Math.floor(Date.now() / 1000) + 600,
  };
  assert.equal(parseScenarioMiniAppData('{'), null);
  assert.equal(parseScenarioMiniAppData('x'.repeat(4_097)), null);
  assert.equal(
    parseScenarioMiniAppData(
      envelope('dex_swap', {
        ...validInput,
        recipient: '0x1111111111111111111111111111111111111111',
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('dex_swap', {
        recipient: '0x1111111111111111111111111111111111111111',
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('dex_swap', { ...validInput, profileId: 'ethereum-unreviewed-pool' })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(envelope('dex_swap', { ...validInput, profileId: 'monad-wmon-usdc' })),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(envelope('dex_swap', { ...validInput, amountIn: '0' })),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'hyperliquid-perps-mainnet',
        action: 'open_long',
        assetSymbol: 'HYPE',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'aster-perps-bnb-mainnet',
        action: 'open_long',
        assetSymbol: 'BTC',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      envelope('hyperliquid_perps', {
        protocolId: 'perpl-perps-monad-mainnet',
        action: 'open_long',
        assetSymbol: 'MON',
        marginAssetSymbol: 'AUSD',
        sizeUsd: 600,
        marginValueUsd: 300,
      })
    ),
    null
  );
});

test('Telegram Mini App binds DEX caller limits and guarded-call inputs strictly', () => {
  const callerPolicy = {
    scenario: 'dex_swap',
    owner: 'user',
    profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    executionMode: 'guarded',
    maxPriceImpactBps: 100,
    maxTwapDeviationBps: 200,
    maxReferenceDeviationBps: 150,
    maxQuoteAgeSeconds: 60,
  };
  const payload = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'dex_swap',
      input: {
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        direction: 'token0-to-token1',
        amountIn: '0.1',
        maxSlippageBps: 50,
        deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
        executionMode: 'guarded',
        recipient: `0x${'1'.repeat(40)}`,
        sourceDecisionPriceUsd: 3_000,
        destinationDecisionPriceUsd: 1,
      },
      callerPolicy,
    })
  );
  assert.equal(payload?.scenario, 'dex_swap');
  assert.deepEqual(payload?.request.callerPolicy, callerPolicy);

  const quoteOnly = parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario: 'dex_swap',
      input: {
        profileId: 'base-weth-usdc',
        direction: 'token0-to-token1',
        amountIn: '0.1',
        deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
        executionMode: 'quote_only',
      },
      callerPolicy: {
        scenario: 'dex_swap',
        owner: 'user',
        profileId: 'base-weth-usdc',
        executionMode: 'quote_only',
        maxPriceImpactBps: 100,
        maxTwapDeviationBps: 200,
        maxQuoteAgeSeconds: 30,
      },
    })
  );
  assert.equal(quoteOnly?.scenario, 'dex_swap');

  const guardedInput = {
    profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    direction: 'token0-to-token1',
    amountIn: '0.1',
    maxSlippageBps: 50,
    deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
    executionMode: 'guarded',
    recipient: `0x${'1'.repeat(40)}`,
    sourceDecisionPriceUsd: 3_000,
    destinationDecisionPriceUsd: 1,
  };
  assert.equal(parseScenarioMiniAppData(envelope('dex_swap', guardedInput)), null);
  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'dex_swap',
        input: {
          ...guardedInput,
          profileId: 'hyperevm-hyperswap-v3-whype-usdc-500',
        },
        callerPolicy,
      })
    ),
    null
  );
  assert.equal(
    parseScenarioMiniAppData(
      JSON.stringify({
        type: 'insight_telegram_scenario_v1',
        scenario: 'dex_swap',
        input: {
          profileId: 'base-weth-usdc',
          direction: 'token0-to-token1',
          amountIn: '0.1',
          maxSlippageBps: 50,
          deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          executionMode: 'quote_only',
          recipient: `0x${'1'.repeat(40)}`,
        },
        callerPolicy,
      })
    ),
    null
  );
});
