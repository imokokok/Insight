import { TelegramScenarioInputSchema } from './scenario-assessment';
import { TELEGRAM_DEX_PROFILE_IDS } from './scenario-profiles';

describe('Telegram DEX profile registry', () => {
  it('is the single profile allowlist accepted by the Insight scenario API', () => {
    const registered = new Set(TELEGRAM_DEX_PROFILE_IDS);
    expect(registered.size).toBe(TELEGRAM_DEX_PROFILE_IDS.length);
    for (const profileId of TELEGRAM_DEX_PROFILE_IDS) {
      expect(
        TelegramScenarioInputSchema.safeParse({
          scenario: 'dex_swap',
          input: {
            profileId,
            direction: 'token0-to-token1',
            amountIn: '0.01',
            maxSlippageBps: profileId === 'solana-jupiter-sol-usdc' ? 1 : 50,
            deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          },
        }).success
      ).toBe(true);
    }
  });
});
