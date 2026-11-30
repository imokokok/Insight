import { keccak256, toBytes } from 'viem';

import { createTelegramAssessmentEvidenceContract } from '../evidence-contract';

describe('Telegram assessment evidence contract', () => {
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
