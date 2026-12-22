import assert from 'node:assert/strict';
import test from 'node:test';

import { TELEGRAM_LENDING_PROTOCOLS } from '../../src/lib/telegram/scenario-capabilities.ts';
import { dexDirectionPresentation, lendingPresentation } from '../src/scenario-presentation.ts';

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
