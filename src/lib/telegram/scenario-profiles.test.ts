import { TelegramScenarioInputSchema } from './scenario-assessment';
import {
  getTelegramDexCallerPolicyFields,
  TELEGRAM_DEX_PROFILES,
  TELEGRAM_DEX_PROFILE_IDS,
} from './scenario-profiles';

describe('Telegram DEX profile registry', () => {
  it('is the single profile allowlist accepted by the Insight scenario API', () => {
    const registered = new Set(TELEGRAM_DEX_PROFILE_IDS);
    expect(registered.size).toBe(TELEGRAM_DEX_PROFILE_IDS.length);
    for (const profileId of TELEGRAM_DEX_PROFILE_IDS) {
      expect(TELEGRAM_DEX_PROFILES[profileId]).toBeDefined();
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'dex_swap',
          input: {
            profileId,
            direction: 'token0-to-token1',
            amountIn: '0.01',
            ...(profileId === 'solana-jupiter-sol-usdc' ? { maxSlippageBps: 1 } : {}),
            deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          },
        }).success
      ).toBe(true);
    }
  });

  it('pins the newly admitted single-chain pools to their exact chain, venue and token order', () => {
    expect(TELEGRAM_DEX_PROFILES['ethereum-uniswap-v3-usdc-weth-3000']).toMatchObject({
      network: 'ethereum',
      chainId: 1,
      venue: 'uniswap-v3',
      token0: 'USDC',
      token1: 'WETH',
    });
    expect(TELEGRAM_DEX_PROFILES['ethereum-uniswap-v3-usdc-usdt-100']).toMatchObject({
      network: 'ethereum',
      chainId: 1,
      token0: 'USDC',
      token1: 'USDT',
    });
    expect(TELEGRAM_DEX_PROFILES['arbitrum-uniswap-v3-weth-usdc-500']).toMatchObject({
      network: 'arbitrum',
      chainId: 42161,
      token0: 'WETH',
      token1: 'USDC',
    });
    expect(TELEGRAM_DEX_PROFILES['base-uniswap-v3-usdc-cbbtc-500']).toMatchObject({
      network: 'base',
      chainId: 8453,
      token0: 'USDC',
      token1: 'CBBTC',
    });
    expect(TELEGRAM_DEX_PROFILES['bnb-pancakeswap-v3-usdt-btcb-500']).toMatchObject({
      network: 'bnb',
      chainId: 56,
      venue: 'pancakeswap-v3',
      token0: 'USDT',
      token1: 'BTCB',
    });
    expect(TELEGRAM_DEX_PROFILES['robinhood-uniswap-v3-weth-usdg-100']).toMatchObject({
      network: 'robinhood',
      chainId: 4663,
      venue: 'uniswap-v3',
      token0: 'WETH',
      token1: 'USDG',
    });
    for (const profileId of [
      'ethereum-uniswap-v3-usdc-weth-3000',
      'ethereum-uniswap-v3-usdc-usdt-100',
      'arbitrum-uniswap-v3-weth-usdc-500',
      'base-uniswap-v3-usdc-cbbtc-500',
      'bnb-pancakeswap-v3-usdt-btcb-500',
      'robinhood-uniswap-v3-weth-usdg-100',
    ] as const) {
      expect(TELEGRAM_DEX_PROFILES[profileId].guardProfileId).toBeUndefined();
    }
  });

  it('advertises guarded execution only for an existing exact-call Guard profile', () => {
    for (const profileId of TELEGRAM_DEX_PROFILE_IDS) {
      const profile = TELEGRAM_DEX_PROFILES[profileId];
      const guarded = TelegramScenarioInputSchema.safeParse({
        scenario: 'dex_swap',
        input: {
          profileId,
          direction: 'token0-to-token1',
          amountIn: '0.01',
          maxSlippageBps: 50,
          deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          executionMode: 'guarded',
          recipient: `0x${'1'.repeat(40)}`,
          sourceDecisionPriceUsd: 1,
          destinationDecisionPriceUsd: 1,
        },
        callerPolicy: {
          scenario: 'dex_swap',
          owner: 'user',
          profileId,
          executionMode: 'guarded',
          maxPriceImpactBps: 100,
          maxTwapDeviationBps: 200,
          maxReferenceDeviationBps: 150,
          maxQuoteAgeSeconds: 60,
        },
      });
      expect(guarded.success).toBe(Boolean(profile.guardProfileId));
    }
  });

  it('only exposes caller limits that the selected DEX route can evaluate', () => {
    expect(getTelegramDexCallerPolicyFields('base-weth-usdc', 'quote_only')).toEqual([
      'maxPriceImpactBps',
      'maxTwapDeviationBps',
      'maxQuoteAgeSeconds',
    ]);
    expect(getTelegramDexCallerPolicyFields('solana-jupiter-sol-usdc', 'quote_only')).toEqual([
      'maxPriceImpactBps',
      'maxQuoteAgeSeconds',
      'maxRouteSteps',
    ]);
    expect(
      getTelegramDexCallerPolicyFields('base-aerodrome-slipstream-weth-usdc-cl100', 'guarded')
    ).toEqual([
      'maxPriceImpactBps',
      'maxTwapDeviationBps',
      'maxReferenceDeviationBps',
      'maxQuoteAgeSeconds',
    ]);
  });
});
