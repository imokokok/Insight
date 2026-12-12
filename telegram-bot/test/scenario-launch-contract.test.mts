import assert from 'node:assert/strict';
import test from 'node:test';

import {
  supportsTelegramLendingPositionRead,
  supportsTelegramPerpAccountRead,
  TELEGRAM_LENDING_PROTOCOLS,
  TELEGRAM_PERP_VENUES,
} from '../../src/lib/telegram/scenario-capabilities.ts';
import { parseScenarioMiniAppData } from '../src/scenario-mini-app-api.ts';

const ADDRESS = `0x${'1'.repeat(40)}`;
const BYTES32 = `0x${'2'.repeat(64)}`;

function parse(scenario: string, input: Record<string, unknown>, accountReadRequested = false) {
  return parseScenarioMiniAppData(
    JSON.stringify({
      type: 'insight_telegram_scenario_v1',
      scenario,
      input,
      ...(accountReadRequested ? { accountReadRequested: true } : {}),
    })
  );
}

test('the Telegram Mini App boundary accepts every reviewed lending route and its registry policy', () => {
  assert.equal(TELEGRAM_LENDING_PROTOCOLS.length, 20);

  for (const protocol of TELEGRAM_LENDING_PROTOCOLS) {
    const input: Record<string, unknown> = {
      chainId: protocol.chainId,
      protocolId: protocol.id,
      action: protocol.supplyOnly ? 'supply' : 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 1_200,
    };
    if (protocol.ref === 'marketId') input.marketId = BYTES32;
    if (protocol.ref === 'marketAddress') input.marketAddress = ADDRESS;
    if (protocol.ref === 'dolomite')
      Object.assign(input, { collateralMarketId: '1', loanMarketId: '2', accountNumber: '0' });
    if (protocol.collateralVaultRequiredForBorrow && input.action === 'borrow')
      input.collateralVaultAddress = ADDRESS;

    assert.equal(parse('base_lending', input)?.scenario, 'base_lending', protocol.id);
    assert.equal(
      parse('base_lending', input, true)?.scenario === 'base_lending',
      supportsTelegramLendingPositionRead(protocol.id),
      `${protocol.id} account-read boundary`
    );
  }

  const fluid = TELEGRAM_LENDING_PROTOCOLS.find((protocol) => protocol.supplyOnly);
  assert.ok(fluid);
  assert.equal(
    parse('base_lending', {
      chainId: fluid.chainId,
      protocolId: fluid.id,
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 1_200,
      marketAddress: ADDRESS,
    }),
    null
  );
});

test('the Telegram Mini App boundary accepts only reviewed perpetual venues, assets, and opt-in reads', () => {
  assert.equal(TELEGRAM_PERP_VENUES.length, 4);

  for (const venue of TELEGRAM_PERP_VENUES) {
    for (const assetSymbol of venue.assets) {
      const input = {
        protocolId: venue.id,
        ...(venue.dex ? { dex: venue.dex } : {}),
        action: 'open_long',
        assetSymbol,
        marginAssetSymbol: venue.marginAssetSymbol,
        sizeUsd: 1_000,
        marginValueUsd: 500,
      };
      assert.equal(parse('hyperliquid_perps', input)?.scenario, 'hyperliquid_perps', venue.id);
      assert.equal(
        parse('hyperliquid_perps', input, true)?.scenario === 'hyperliquid_perps',
        supportsTelegramPerpAccountRead(venue.id),
        `${venue.id} account-read boundary`
      );
    }
  }

  const hip3 = TELEGRAM_PERP_VENUES.find((venue) => venue.dex !== undefined);
  assert.ok(hip3?.maxNotionalUsd);
  assert.equal(
    parse('hyperliquid_perps', {
      protocolId: hip3.id,
      dex: hip3.dex,
      action: 'open_long',
      assetSymbol: hip3.assets[0],
      marginAssetSymbol: hip3.marginAssetSymbol,
      sizeUsd: hip3.maxNotionalUsd + 1,
      marginValueUsd: 1_000,
    }),
    null
  );
});

test('mismatched chains and unreviewed routes or assets fail closed', () => {
  assert.equal(
    parse('base_lending', {
      chainId: 137,
      protocolId: 'aave-v3-base',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 1_200,
    }),
    null
  );
  assert.equal(
    parse('hyperliquid_perps', {
      protocolId: 'hyperliquid-perps-mainnet',
      action: 'open_long',
      assetSymbol: 'HYPE',
      marginAssetSymbol: 'USDC',
      sizeUsd: 1_000,
      marginValueUsd: 500,
    }),
    null
  );
  assert.equal(
    parse('hyperliquid_perps', {
      protocolId: 'unreviewed-perps',
      action: 'open_long',
      assetSymbol: 'BTC',
      marginAssetSymbol: 'USDC',
      sizeUsd: 1_000,
      marginValueUsd: 500,
    }),
    null
  );
});
