import { assessBaseLendingGuard } from '../baseLendingGuard';
import { assessHyperEvmLendingGuard } from '../hyperEvmLendingGuard';
import { assessMultichainEvmLendingGuard } from '../multichainEvmLendingGuard';
import { createRpcBackedVaultReader } from '../vaultMarketMapping';

import type { SameBlockContext } from '../sameBlockRead';

const TARGET = 30_000_000;
const BLOCK_TAG = `0x${TARGET.toString(16)}` as `0x${string}`;

const oracle = (verdict: 'PASS' | 'CAUTION' | 'DANGER' | 'BLOCK') =>
  ({ verdict, maxDeviationPct: 0.2, staleDataRisk: false, participantCount: 4 }) as never;

const contextFn = async (
  chainId: number,
  targetBlockNumber?: number
): Promise<SameBlockContext> => ({
  chainId,
  blockNumber: targetBlockNumber ?? TARGET,
  blockTag: targetBlockNumber !== undefined ? `0x${targetBlockNumber.toString(16)}` : BLOCK_TAG,
});

function blockPrice(aligned: boolean, blockNumber = TARGET) {
  return {
    aligned,
    targetBlockNumber: blockNumber,
    observedBlockNumber: aligned ? blockNumber : null,
    price: aligned ? 3000 : null,
    sourceUpdatedAtMs: aligned ? Date.now() - 2_000 : null,
    reason: aligned ? null : 'no feed at block',
  };
}

const baseInput = {
  protocolId: 'aave-v3-base' as const,
  action: 'borrow' as const,
  collateralSymbol: 'WETH',
  loanSymbol: 'USDC',
  collateralValueUsd: 10_000,
  debtValueUsd: 4_000,
};

describe('Base lending guard same-block alignment', () => {
  it('pins risk and oracle price reads to caller targetBlockNumber and marks blockAligned', async () => {
    const resolveAaveRisk = jest
      .fn()
      .mockResolvedValue({ maxLtv: 0.8, liquidationLtv: 0.83, source: 'on-chain' });
    const readSameBlockOraclePrice = jest.fn(async (_s: string, _c: number, bn: number) =>
      blockPrice(true, bn)
    );
    const result = await assessBaseLendingGuard(
      { ...baseInput, targetBlockNumber: TARGET },
      {
        resolveSameBlockContext: contextFn,
        checkOracle: async () => oracle('PASS'),
        resolveAaveRisk,
        readSameBlockOraclePrice,
      }
    );
    expect(resolveAaveRisk).toHaveBeenCalledWith(expect.anything(), BLOCK_TAG);
    expect(readSameBlockOraclePrice).toHaveBeenCalledTimes(2);
    expect(readSameBlockOraclePrice).toHaveBeenCalledWith('WETH', 8453, TARGET);
    expect(result.verdict).toBe('ALLOW');
    expect(result.scope).toMatchObject({
      targetBlockNumber: TARGET,
      marketBlockAligned: true,
      blockAligned: true,
    });
    expect(result.sameBlockOracle?.collateral.observedBlockNumber).toBe(TARGET);
  });

  it('fails closed BLOCK when caller-pinned targetBlockNumber cannot align oracle price', async () => {
    const result = await assessBaseLendingGuard(
      { ...baseInput, targetBlockNumber: TARGET },
      {
        resolveSameBlockContext: contextFn,
        checkOracle: async () => oracle('PASS'),
        resolveAaveRisk: async () => ({
          maxLtv: 0.8,
          liquidationLtv: 0.83,
          source: 'on-chain',
        }),
        readSameBlockOraclePrice: async (_s, _c, bn) => blockPrice(false, bn),
      }
    );
    expect(result.verdict).toBe('BLOCK');
    expect(result.scope.blockAligned).toBe(false);
    expect(result.scope.marketBlockAligned).toBe(true);
    expect(result.reasons.join(' ')).toContain('failing closed');
  });

  it('marks difference without forcing BLOCK when caller did not pin targetBlockNumber', async () => {
    const result = await assessBaseLendingGuard(baseInput, {
      resolveSameBlockContext: contextFn,
      checkOracle: async () => oracle('PASS'),
      resolveAaveRisk: async () => ({ maxLtv: 0.8, liquidationLtv: 0.83, source: 'on-chain' }),
      readSameBlockOraclePrice: async (_s, _c, bn) => blockPrice(false, bn),
    });
    expect(result.verdict).toBe('ALLOW');
    expect(result.scope.targetBlockNumber).toBe(TARGET);
    expect(result.scope.blockAligned).toBe(false);
  });

  it('pins vault mapping reads to the same fixed block context', async () => {
    const calls: unknown[][] = [];
    const readContractFn = (async (...args: unknown[]) => {
      calls.push(args);
      return `0x${'0'.repeat(63)}1`;
    }) as never;
    const reader = createRpcBackedVaultReader({ blockTag: BLOCK_TAG, readContractFn });
    await reader.asset('0x2222222222222222222222222222222222222222');
    expect(calls.length).toBe(1);
    expect(calls[0]).toHaveLength(4);
    expect(calls[0][3]).toBe(BLOCK_TAG);
  });
});

describe('HyperEVM and multichain same-block alignment', () => {
  it('HyperEVM guard pins risk resolver and passes same-block policy', async () => {
    const resolveHyperLendRisk = jest.fn().mockResolvedValue({
      maxLtv: 0.65,
      liquidationLtv: 0.8147,
      source: 'on-chain',
      oracleAddress: null,
    });
    const res = await assessHyperEvmLendingGuard(
      {
        protocolId: 'hyperlend-core-hyperevm',
        action: 'borrow',
        collateralSymbol: 'WHYPE',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 4_000,
        targetBlockNumber: TARGET,
      },
      {
        resolveSameBlockContext: contextFn,
        resolveHyperLendRisk,
        checkOracle: async () => oracle('PASS'),
        readSameBlockOraclePrice: async (_s, _c, bn) => blockPrice(true, bn),
      }
    );
    expect(resolveHyperLendRisk).toHaveBeenCalledWith(expect.anything(), BLOCK_TAG);
    expect(res.scope).toMatchObject({
      targetBlockNumber: TARGET,
      marketBlockAligned: true,
      blockAligned: true,
    });
  });

  it('Multichain guard BLOCKs explicit pinned block when loan leg fails alignment', async () => {
    const res = await assessMultichainEvmLendingGuard(
      {
        chainId: 42161,
        protocolId: 'aave-v3-arbitrum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 4_000,
        targetBlockNumber: TARGET,
      },
      {
        resolveSameBlockContext: contextFn,
        resolveAaveRisk: async () => ({
          maxLtv: 0.8,
          liquidationLtv: 0.83,
          source: 'on-chain',
        }),
        checkOracle: async () => oracle('PASS'),
        readSameBlockOraclePrice: async (symbol, _c, bn) =>
          symbol === 'USDC' ? blockPrice(false, bn) : blockPrice(true, bn),
      } as never
    );
    expect(res.verdict).toBe('BLOCK');
    expect(res.scope.blockAligned).toBe(false);
    expect(res.sameBlockOracle?.collateral.aligned).toBe(true);
    expect(res.sameBlockOracle?.loan.aligned).toBe(false);
  });
});
