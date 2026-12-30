import assert from 'node:assert/strict';
import test from 'node:test';

import { TELEGRAM_LENDING_PROTOCOLS } from '../../src/lib/telegram/scenario-capabilities.ts';
import {
  dexDirectionPresentation,
  dexSlippagePresentation,
  lendingPresentation,
  perpetualPresentation,
} from '../src/scenario-presentation.ts';

test('every registered lending protocol has a recognizable confirmation label', () => {
  for (const protocol of TELEGRAM_LENDING_PROTOCOLS) {
    const result = lendingPresentation(protocol.chainId, protocol.id);
    assert.equal(result.protocol, protocol.label.split(' · ')[0]);
    assert.ok(result.chain);
  }
  assert.deepEqual(lendingPresentation(1, 'aave-v3-ethereum'), {
    chain: 'Ethereum',
    protocol: 'Aave V3',
  });
});

test('DEX directions identify the input and output assets in both directions', () => {
  const profile = { token0: 'USDC', token1: 'WETH' };
  assert.deepEqual(dexDirectionPresentation(profile, 'token0-to-token1'), {
    source: 'USDC',
    destination: 'WETH',
  });
  assert.deepEqual(dexDirectionPresentation(profile, 'token1-to-token0'), {
    source: 'WETH',
    destination: 'USDC',
  });
  assert.equal(dexDirectionPresentation(profile, 'unknown'), null);
  assert.equal(dexDirectionPresentation(null, 'token0-to-token1'), null);
});

test('Jupiter quote slippage is shown without implying a transaction constraint', () => {
  const input = { profileId: 'solana-jupiter-sol-usdc', maxSlippageBps: 50 };
  assert.equal(
    dexSlippagePresentation(input, false, 'zh'),
    '报价滑点参数：50 基点（仅用于 Jupiter 报价）'
  );
  assert.equal(
    dexSlippagePresentation(input, false, 'en'),
    'Quote slippage: 50 bps (Jupiter quote only)'
  );
  assert.equal(dexSlippagePresentation(input, true, 'en'), 'Maximum slippage: 50 bps');
  assert.equal(
    dexSlippagePresentation({ profileId: 'evm' }, false, 'zh'),
    '最大滑点：仅报价，不适用'
  );
});

test('perpetual confirmations use recognizable venue and market labels in both languages', () => {
  const input = { protocolId: 'hyperliquid-perps-mainnet', assetSymbol: 'BTC' };
  assert.deepEqual(perpetualPresentation(input, 'zh'), {
    venue: 'Hyperliquid · 主网',
    market: 'BTC 永续',
  });
  assert.deepEqual(perpetualPresentation(input, 'en'), {
    venue: 'Hyperliquid · Mainnet',
    market: 'BTC perpetual',
  });
  for (const locale of ['zh', 'en'] as const) {
    assert.deepEqual(
      perpetualPresentation(
        { protocolId: 'hyperliquid-hip3-perps-mainnet', dex: 'xyz', assetSymbol: 'XYZ' },
        locale
      ),
      { venue: 'Hyperliquid HIP-3 · XYZ', market: 'xyz:XYZ-PERP' }
    );
    assert.equal(
      perpetualPresentation({ protocolId: 'synthetix-perps-mainnet', assetSymbol: 'ETH' }, locale)
        .market,
      'ETH-USDT'
    );
    assert.equal(
      perpetualPresentation({ protocolId: 'aster-perps-bnb-mainnet', assetSymbol: 'ETH' }, locale)
        .venue,
      'Aster · BNB Chain'
    );
  }
});
