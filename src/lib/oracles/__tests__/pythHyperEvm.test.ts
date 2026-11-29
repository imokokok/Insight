import { encodeFunctionData } from 'viem';

import {
  PYTH_HYPEREVM_CORE_ADDRESS,
  PYTH_HYPEREVM_CHAIN_ID,
  PYTH_HYPEREVM_SPONSORED_FEEDS,
  resolvePythHyperEvmFeed,
} from '@/lib/oracles/constants/pythHyperEvm';
import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';
import { PythHyperEvmOnChainService } from '@/lib/oracles/services/pythHyperEvmOnChainService';
import { type RpcClientWithFallback } from '@/lib/oracles/utils/rpcClientWithFallback';

jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const PYTH_CORE_ABI = [
  {
    type: 'function',
    name: 'getPriceUnsafe',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [
      {
        name: 'price',
        type: 'tuple',
        components: [
          { name: 'price', type: 'int64' },
          { name: 'conf', type: 'uint64' },
          { name: 'expo', type: 'int32' },
          { name: 'publishTime', type: 'uint256' },
        ],
      },
    ],
  },
] as const;

function word(value: bigint): string {
  const normalized = value < 0n ? (1n << 256n) + value : value;
  return normalized.toString(16).padStart(64, '0');
}

describe('Pyth HyperEVM sponsored HYPE/USD feed', () => {
  it('registers the reviewed global feed ID and resolves HYPE shorthand', () => {
    const hype = resolvePythHyperEvmFeed('hype');
    expect(hype).toMatchObject({
      alias: 'HYPE/USD',
      feedId: '0x4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b',
      timeDifferenceSeconds: 3600,
      priceDeviationPercent: 0.2,
      quoteType: 'price',
    });
    expect(PYTH_HYPEREVM_SPONSORED_FEEDS).toContain(hype);
  });

  it('reads the pinned feed ID from the reviewed HyperEVM Core contract', async () => {
    const hype = resolvePythHyperEvmFeed('HYPE');
    if (!hype) throw new Error('HYPE must be in the sponsored registry');
    const publishTime = Math.floor(Date.now() / 1000) - 15;
    const response =
      `0x${word(6_250_000_000n)}${word(10_000_000n)}${word(-8n)}${word(BigInt(publishTime))}` as const;
    const rpc = {
      ethCall: jest.fn().mockResolvedValue(response),
    } as unknown as RpcClientWithFallback;
    const service = new PythHyperEvmOnChainService(rpc);

    await expect(service.getPrice(hype)).resolves.toMatchObject({
      alias: 'HYPE/USD',
      feedId: hype.feedId,
      price: 62.5,
      publishTime,
    });
    expect(rpc.ethCall).toHaveBeenCalledWith(
      String(PYTH_HYPEREVM_CHAIN_ID),
      CHAINLINK_RPC_CONFIG[PYTH_HYPEREVM_CHAIN_ID].endpoints,
      PYTH_HYPEREVM_CORE_ADDRESS,
      encodeFunctionData({
        abi: PYTH_CORE_ABI,
        functionName: 'getPriceUnsafe',
        args: [hype.feedId!],
      }),
      undefined
    );
  });
});
