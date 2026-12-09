import { TelegramDexAssessmentInputSchema } from '../telegramDexAssessment';

const deadlineUnixSeconds = Math.floor(Date.now() / 1_000) + 300;
const guardedInput = {
  profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
  direction: 'token0-to-token1',
  amountIn: '0.1',
  maxSlippageBps: 50,
  deadlineUnixSeconds,
  executionMode: 'guarded',
  recipient: `0x${'1'.repeat(40)}`,
  sourceDecisionPriceUsd: 3_000,
  destinationDecisionPriceUsd: 1,
} as const;

describe('Telegram DEX assessment input', () => {
  it('accepts quote-only requests without collecting a recipient', () => {
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        profileId: 'solana-jupiter-sol-usdc',
        direction: 'token0-to-token1',
        amountIn: '0.1',
        maxSlippageBps: 50,
        deadlineUnixSeconds,
      }).success
    ).toBe(true);
  });

  it('accepts guarded exact-call requests only for catalogued Guard profiles', () => {
    expect(TelegramDexAssessmentInputSchema.safeParse(guardedInput).success).toBe(true);
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        ...guardedInput,
        profileId: 'hyperevm-hyperswap-v3-whype-usdc-500',
      }).success
    ).toBe(false);
  });

  it('requires a recipient and both caller-declared prices for guarded mode', () => {
    const { recipient: _recipient, ...withoutRecipient } = guardedInput;
    expect(TelegramDexAssessmentInputSchema.safeParse(withoutRecipient).success).toBe(false);
    const { destinationDecisionPriceUsd: _price, ...withoutDestinationPrice } = guardedInput;
    expect(TelegramDexAssessmentInputSchema.safeParse(withoutDestinationPrice).success).toBe(false);
  });

  it('rejects guard-only fields in quote-only mode and unknown properties', () => {
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        ...guardedInput,
        executionMode: 'quote_only',
      }).success
    ).toBe(false);
    expect(
      TelegramDexAssessmentInputSchema.safeParse({
        profileId: 'base-weth-usdc',
        direction: 'token0-to-token1',
        amountIn: '1',
        maxSlippageBps: 50,
        deadlineUnixSeconds,
        routerAddress: `0x${'2'.repeat(40)}`,
      }).success
    ).toBe(false);
  });
});
