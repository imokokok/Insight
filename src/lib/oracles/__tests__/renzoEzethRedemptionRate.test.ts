import { encodeAbiParameters, parseAbiParameters } from 'viem';

import {
  RENZO_ETHEREUM_CHAIN_ID,
  RENZO_ETHEREUM_EZETH_TOKEN,
  RENZO_ETHEREUM_RESTAKE_MANAGER,
  readRenzoEzethRedemptionRate,
} from '../renzoEzethRedemptionRate';

const TVLS_RETURN = parseAbiParameters('uint256[][], uint256[], uint256');
const SUPPLY_RETURN = parseAbiParameters('uint256');

function encodeTvls(totalTvlWei: bigint): `0x${string}` {
  return encodeAbiParameters(TVLS_RETURN, [[], [], totalTvlWei]);
}

function encodeSupply(totalSupplyWei: bigint): `0x${string}` {
  return encodeAbiParameters(SUPPLY_RETURN, [totalSupplyWei]);
}

describe('readRenzoEzethRedemptionRate', () => {
  it('reads calculateTVLs and totalSupply at the same pinned Ethereum block', async () => {
    const getBlockNumberFn = jest.fn().mockResolvedValue(21_500_000n);
    const readContractFn = jest.fn(async (_chainId, to: string, _data, blockTag) => {
      expect(_chainId).toBe(RENZO_ETHEREUM_CHAIN_ID);
      expect(blockTag).toBe('0x1481060');
      if (to === RENZO_ETHEREUM_RESTAKE_MANAGER) {
        return encodeTvls(1_045_000n * 10n ** 18n);
      }
      if (to === RENZO_ETHEREUM_EZETH_TOKEN) {
        return encodeSupply(1_000_000n * 10n ** 18n);
      }
      throw new Error(`Unexpected contract ${to}`);
    });

    const result = await readRenzoEzethRedemptionRate({ getBlockNumberFn, readContractFn });

    expect(getBlockNumberFn).toHaveBeenCalledTimes(1);
    expect(readContractFn).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      ok: true,
      chainId: 1,
      blockNumber: 21_500_000,
      restakeManager: RENZO_ETHEREUM_RESTAKE_MANAGER,
      ezethToken: RENZO_ETHEREUM_EZETH_TOKEN,
      totalTvlWei: (1_045_000n * 10n ** 18n).toString(),
      totalSupplyWei: (1_000_000n * 10n ** 18n).toString(),
      rateEthPerEzeth: 1.045,
      quoteCurrency: 'ETH',
      purpose: 'protocol-redemption-reference',
      independentMarketPrice: false,
      affectsVerdict: false,
    });
  });

  it('uses caller-supplied blockNumber without calling getBlockNumber', async () => {
    const getBlockNumberFn = jest.fn();
    const readContractFn = jest.fn(async (_chainId, to: string, _data, blockTag) => {
      expect(blockTag).toBe('0x1481050');
      return to === RENZO_ETHEREUM_RESTAKE_MANAGER
        ? encodeTvls(103n * 10n ** 18n)
        : encodeSupply(100n * 10n ** 18n);
    });

    const result = await readRenzoEzethRedemptionRate({
      blockNumber: 21_499_984,
      getBlockNumberFn,
      readContractFn,
    });

    expect(getBlockNumberFn).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.blockNumber).toBe(21_499_984);
      expect(result.rateEthPerEzeth).toBe(1.03);
    }
  });

  it('fails closed on zero supply, out-of-bounds ratio, and RPC errors', async () => {
    const zeroSupply = await readRenzoEzethRedemptionRate({
      blockNumber: 21_500_000,
      readContractFn: jest.fn(async (_chainId, to: string) =>
        to === RENZO_ETHEREUM_RESTAKE_MANAGER ? encodeTvls(100n * 10n ** 18n) : encodeSupply(0n)
      ),
    });
    expect(zeroSupply.ok).toBe(false);
    expect(zeroSupply.affectsVerdict).toBe(false);

    const outOfBounds = await readRenzoEzethRedemptionRate({
      blockNumber: 21_500_000,
      readContractFn: jest.fn(async (_chainId, to: string) =>
        to === RENZO_ETHEREUM_RESTAKE_MANAGER
          ? encodeTvls(10n * 10n ** 18n)
          : encodeSupply(1n * 10n ** 18n)
      ),
    });
    expect(outOfBounds.ok).toBe(false);
    if (!outOfBounds.ok) {
      expect(outOfBounds.reason).toContain('out of bounds');
    }

    const rpcError = await readRenzoEzethRedemptionRate({
      blockNumber: 21_500_000,
      readContractFn: jest.fn().mockRejectedValue(new Error('RPC timeout')),
    });
    expect(rpcError.ok).toBe(false);
    if (!rpcError.ok) {
      expect(rpcError.reason).toContain('RPC timeout');
    }
  });

  it('rejects invalid caller-supplied blockNumber', async () => {
    const result = await readRenzoEzethRedemptionRate({ blockNumber: -1 });
    expect(result.ok).toBe(false);
    expect(result.blockNumber).toBeNull();
  });
});
