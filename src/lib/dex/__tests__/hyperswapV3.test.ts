import {
  HYPEREVM_CHAIN_ID,
  HYPEREVM_USDC,
  HYPEREVM_WHYPE,
  HYPERSWAP_V3_WHYPE_USDC_500,
  hyperSwapV3WhypeUsdcProfile,
} from '../hyperswapV3';
import { assertUniswapV3MarketProfile } from '../uniswapV3Market';

describe('reviewed HyperSwap V3 HyperEVM profile', () => {
  it('pins the official HyperEVM WHYPE/USDC 0.05% pool and runtime identities', () => {
    expect(HYPEREVM_CHAIN_ID).toBe(999);
    expect(HYPEREVM_WHYPE).toBe('0x5555555555555555555555555555555555555555');
    expect(HYPEREVM_USDC).toBe('0xb88339cb7199b77e23db6e890353e22632ba630f');
    expect(HYPERSWAP_V3_WHYPE_USDC_500).toMatchObject({
      pool: '0x264A1f3B9EB574a3E7BE869Ac415DC5430dCf571',
      feeTier: 500,
      twapWindowSeconds: 900,
    });
    const profile = hyperSwapV3WhypeUsdcProfile();
    expect(profile).toMatchObject({
      id: 'hyperevm-hyperswap-v3-whype-usdc-500',
      chainId: 999,
      venue: 'hyperswap-v3',
      market: 'WHYPE/USDC',
      codeIdentity: {
        factory: HYPERSWAP_V3_WHYPE_USDC_500.factoryCodeHash,
        quoterV2: HYPERSWAP_V3_WHYPE_USDC_500.quoterCodeHash,
        pool: HYPERSWAP_V3_WHYPE_USDC_500.poolCodeHash,
      },
      maxSourceAgeSeconds: 60,
      twapWindowSeconds: 900,
    });
    expect(() => assertUniswapV3MarketProfile(profile)).not.toThrow();
  });
});
