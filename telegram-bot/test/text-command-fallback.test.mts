import assert from 'node:assert/strict';
import test from 'node:test';

import { TELEGRAM_DEX_PROFILES } from '../../src/lib/telegram/scenario-profiles.ts';
import { commandOf } from '../src/command-parser.ts';
import { navigationPage } from '../src/navigation.ts';
import { parseScenarioCommand, scenarioMemoryCommandText } from '../src/scenario-command.ts';

test('bilingual menu fallback examples all parse into valid assessment requests', () => {
  for (const locale of ['zh', 'en'] as const) {
    const page = navigationPage('product:insight', locale);
    assert.ok(page);
    const examples = page.text.match(/\/(?:lending|perp|swap) [^\n]+/g) ?? [];
    assert.equal(examples.length, 3, `expected three fallback examples for ${locale}`);
    for (const example of examples) {
      const parsed = commandOf(example);
      assert.ok(parsed, `commandOf failed for ${example}`);
      const scenario = parseScenarioCommand(parsed.command, parsed.args);
      assert.ok(scenario, `parseScenarioCommand failed for ${example}`);
      assert.equal(scenario.request.scenario, scenario.scenario);
      assert.ok(scenario.request.input && typeof scenario.request.input === 'object');
    }
  }
});

test('lending, perpetual, and swap text commands bind reviewed inputs in both languages', () => {
  const lending = parseScenarioCommand('lending', 'borrow WETH USDC 10000 2500');
  assert.equal(lending?.scenario, 'base_lending');
  assert.deepEqual(lending?.request.input, {
    chainId: 8453,
    protocolId: 'aave-v3-base',
    action: 'borrow',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 10000,
    debtValueUsd: 2500,
  });

  const perp = parseScenarioCommand('perp', 'long BTC 1000 500');
  assert.equal(perp?.scenario, 'hyperliquid_perps');
  assert.equal(perp?.request.input?.action, 'open_long');
  assert.equal(perp?.request.input?.assetSymbol, 'BTC');
  assert.equal(perp?.request.input?.sizeUsd, 1000);
  assert.equal(perp?.request.input?.marginValueUsd, 500);

  for (const asset of ['SOL', 'XRP', 'DOGE', 'PEPE', 'HYPE']) {
    const expanded = parseScenarioCommand('perp', `long ${asset} 1000 500`);
    assert.equal(expanded?.scenario, 'hyperliquid_perps', asset);
    assert.equal(expanded?.request.input?.assetSymbol, asset, asset);
    assert.equal(expanded?.request.input?.protocolId, 'hyperliquid-perps-mainnet', asset);
  }

  const lendingEthereum = parseScenarioCommand(
    'lending',
    'supply WETH USDC 10000 0 aave-v3-ethereum'
  );
  assert.equal(lendingEthereum?.scenario, 'base_lending');
  assert.deepEqual(lendingEthereum?.request.input, {
    chainId: 1,
    protocolId: 'aave-v3-ethereum',
    action: 'supply',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 10000,
    debtValueUsd: 0,
  });

  const lendingBnb = parseScenarioCommand('lending', 'supply WETH USDC 10000 0 venus-core-bnb');
  assert.deepEqual(lendingBnb?.request.input, {
    chainId: 56,
    protocolId: 'venus-core-bnb',
    action: 'supply',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: 10000,
    debtValueUsd: 0,
  });

  // supply-only protocols reject borrow; market-reference protocols stay form-only.
  assert.equal(
    parseScenarioCommand('lending', 'borrow WETH USDC 10000 2500 kamino-lend-main-usdc'),
    null
  );
  assert.equal(
    parseScenarioCommand('lending', 'supply WETH USDC 10000 0 morpho-blue-ethereum'),
    null
  );
  assert.equal(parseScenarioCommand('lending', 'supply WETH USDC 10000 0 not-a-protocol'), null);

  for (const [pair, profileId] of [
    ['weth-usdc', 'base-aerodrome-slipstream-weth-usdc-cl100'],
    ['usdc-usdt', 'base-aerodrome-slipstream-usdc-usdt-cl1'],
  ] as const) {
    const swap = parseScenarioCommand('swap', `${pair} forward 0.01`);
    assert.equal(swap?.scenario, 'dex_swap');
    assert.equal(swap?.request.input?.profileId, profileId);
    assert.ok(profileId in TELEGRAM_DEX_PROFILES);
    assert.equal(swap?.request.input?.direction, 'token0-to-token1');
    assert.equal(swap?.request.input?.executionMode, 'quote_only');
    const deadline = Number(swap?.request.input?.deadlineUnixSeconds);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(deadline > now && deadline <= now + 601);
  }

  const directProfile = parseScenarioCommand('swap', 'base-uniswap-v3-weth-usdc-500 forward 0.01');
  assert.equal(directProfile?.scenario, 'dex_swap');
  assert.equal(directProfile?.request.input?.profileId, 'base-uniswap-v3-weth-usdc-500');
});

test('invalid text commands fail closed without applying defaults', () => {
  assert.equal(parseScenarioCommand('lending', 'borrow WETH USDC -10 2500'), null);
  assert.equal(parseScenarioCommand('lending', 'supply WBTC USDC 10000 2500'), null);
  assert.equal(parseScenarioCommand('perp', 'long BTC 0 500'), null);
  assert.equal(parseScenarioCommand('swap', 'weth-usdc forward 0'), null);
  assert.equal(parseScenarioCommand('swap', 'unknown-pair forward 0.01'), null);
  assert.equal(parseScenarioCommand('swap', 'weth-usdc sideways 0.01'), null);
});

test('scenarioMemoryCommandText round-trips assessed requests into canonical commands', () => {
  // lending with the default protocol keeps the minimal five-argument form
  const lendingDefault = parseScenarioCommand('lending', 'supply WETH USDC 10000 0');
  const lendingText = scenarioMemoryCommandText('base_lending', lendingDefault!.request);
  assert.equal(lendingText, '/lending supply WETH USDC 10000 0');
  const lendingReplay = parseScenarioCommand('lending', lendingText!.slice('/lending '.length));
  assert.deepEqual(lendingReplay?.request.input, lendingDefault?.request.input);

  // lending with an explicit protocol keeps the protocol id
  const lendingVenus = parseScenarioCommand('lending', 'supply WETH USDC 10000 0 venus-core-bnb');
  const venusText = scenarioMemoryCommandText('base_lending', lendingVenus!.request);
  assert.equal(venusText, '/lending supply WETH USDC 10000 0 venus-core-bnb');
  assert.equal(
    parseScenarioCommand('lending', venusText!.slice('/lending '.length))?.request.input
      ?.protocolId,
    'venus-core-bnb'
  );

  // perp round-trips assets and directions
  const perp = parseScenarioCommand('perp', 'short SOL 1000 500');
  const perpText = scenarioMemoryCommandText('hyperliquid_perps', perp!.request);
  assert.equal(perpText, '/perp short SOL 1000 500');
  assert.deepEqual(
    parseScenarioCommand('perp', perpText!.slice('/perp '.length))?.request.input,
    perp?.request.input
  );

  // swap restores the historical shortcut when one exists
  const swapShortcut = parseScenarioCommand('swap', 'weth-usdc forward 0.01');
  const shortcutText = scenarioMemoryCommandText('dex_swap', swapShortcut!.request);
  assert.equal(shortcutText, '/swap weth-usdc forward 0.01');

  // swap without a shortcut keeps the full profile id
  const swapProfile = parseScenarioCommand('swap', 'base-uniswap-v3-weth-usdc-500 reverse 1.5');
  const profileText = scenarioMemoryCommandText('dex_swap', swapProfile!.request);
  assert.equal(profileText, '/swap base-uniswap-v3-weth-usdc-500 reverse 1.5');
  assert.equal(
    parseScenarioCommand('swap', profileText!.slice('/swap '.length))?.request.input?.profileId,
    'base-uniswap-v3-weth-usdc-500'
  );
});

test('scenarioMemoryCommandText rejects requests text commands cannot express', () => {
  // market-reference protocol fails the round-trip (parser rejects it)
  const morpho = {
    scenario: 'base_lending',
    input: {
      chainId: 8453,
      protocolId: 'morpho-blue-base',
      action: 'supply',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10000,
      debtValueUsd: 0,
    },
  };
  assert.equal(scenarioMemoryCommandText('base_lending', morpho), null);

  // malformed / foreign request shapes return null instead of guessing
  assert.equal(scenarioMemoryCommandText('base_lending', { scenario: 'base_lending' }), null);
  assert.equal(scenarioMemoryCommandText('hyperliquid_perps', { input: {} }), null);
  assert.equal(
    scenarioMemoryCommandText('dex_swap', {
      input: { profileId: 'x', direction: 'sideways', amountIn: '1', executionMode: 'quote_only' },
    }),
    null
  );
});
