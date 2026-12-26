import { decodeFunctionResult, encodeFunctionData, parseAbi } from 'viem';

import { getBlockNumber, readContract } from '@/lib/protocols/importer/rpcClient';

/**
 * Verified Renzo Protocol Ethereum mainnet contracts:
 * https://docs.renzoprotocol.com/docs/contracts/third-party-integration
 *
 * `RestakeManager.calculateTVLs()` returns `(uint256[][], uint256[], uint256)`
 * where the 3rd element is `totalTVL` denominated in ETH wei (18 decimals).
 * Dividing by `ezETH.totalSupply()` (18 decimals) yields the protocol
 * redemption rate in ETH per ezETH.
 */
export const RENZO_ETHEREUM_CHAIN_ID = 1;
export const RENZO_ETHEREUM_RESTAKE_MANAGER: `0x${string}` =
  '0x74a09653A083691711cF8215a6ab074BB4e99ef5';
export const RENZO_ETHEREUM_EZETH_TOKEN: `0x${string}` =
  '0xbf5495Efe5DB9ce00f80364C8B423567e58d2110';

const RESTAKE_MANAGER_ABI = parseAbi([
  'function calculateTVLs() view returns (uint256[][], uint256[], uint256)',
]);
const ERC20_SUPPLY_ABI = parseAbi(['function totalSupply() view returns (uint256)']);

const SCALE = 10n ** 18n;
const MIN_PLAUSIBLE_RATE = 0.5;
const MAX_PLAUSIBLE_RATE = 5.0;

export interface RenzoEzethRedemptionRateOk {
  ok: true;
  chainId: typeof RENZO_ETHEREUM_CHAIN_ID;
  blockNumber: number;
  restakeManager: `0x${string}`;
  ezethToken: `0x${string}`;
  totalTvlWei: string;
  totalSupplyWei: string;
  rateEthPerEzeth: number;
  quoteCurrency: 'ETH';
  purpose: 'protocol-redemption-reference';
  independentMarketPrice: false;
  affectsVerdict: false;
}

export interface RenzoEzethRedemptionRateFailure {
  ok: false;
  chainId: typeof RENZO_ETHEREUM_CHAIN_ID;
  blockNumber: number | null;
  reason: string;
  purpose: 'protocol-redemption-reference';
  independentMarketPrice: false;
  affectsVerdict: false;
}

export type RenzoEzethRedemptionRateResult =
  | RenzoEzethRedemptionRateOk
  | RenzoEzethRedemptionRateFailure;

export interface ReadRenzoEzethRedemptionRateOptions {
  blockNumber?: number;
  readContractFn?: typeof readContract;
  getBlockNumberFn?: typeof getBlockNumber;
}

function fail(blockNumber: number | null, reason: string): RenzoEzethRedemptionRateFailure {
  return {
    ok: false,
    chainId: RENZO_ETHEREUM_CHAIN_ID,
    blockNumber,
    reason: reason.slice(0, 240) || 'Unknown Renzo redemption rate error',
    purpose: 'protocol-redemption-reference',
    independentMarketPrice: false,
    affectsVerdict: false,
  };
}

/**
 * Reads Renzo's on-chain ezETH protocol redemption rate on Ethereum at a single
 * pinned block. Fail-closed on RPC errors, zero/invalid values, or implausible
 * ratios. Marked strictly as non-independent protocol evidence (`affectsVerdict: false`).
 */
export async function readRenzoEzethRedemptionRate(
  options: ReadRenzoEzethRedemptionRateOptions = {}
): Promise<RenzoEzethRedemptionRateResult> {
  const call = options.readContractFn ?? readContract;
  const fetchHead = options.getBlockNumberFn ?? getBlockNumber;

  let pinnedBlock: number;
  try {
    if (options.blockNumber !== undefined) {
      if (!Number.isSafeInteger(options.blockNumber) || options.blockNumber <= 0) {
        return fail(null, `Invalid target blockNumber: ${String(options.blockNumber)}`);
      }
      pinnedBlock = options.blockNumber;
    } else {
      const head = await fetchHead(RENZO_ETHEREUM_CHAIN_ID);
      if (head <= 0n) {
        return fail(null, 'Invalid Ethereum head block number');
      }
      pinnedBlock = Number(head);
      if (!Number.isSafeInteger(pinnedBlock)) {
        return fail(null, 'Ethereum head block number exceeds safe integer range');
      }
    }
  } catch (error) {
    return fail(
      null,
      `Failed to resolve Ethereum block: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const blockTag = `0x${pinnedBlock.toString(16)}` as `0x${string}`;
  const tvlsCallData = encodeFunctionData({
    abi: RESTAKE_MANAGER_ABI,
    functionName: 'calculateTVLs',
  });
  const supplyCallData = encodeFunctionData({
    abi: ERC20_SUPPLY_ABI,
    functionName: 'totalSupply',
  });

  try {
    const [tvlsHex, supplyHex] = await Promise.all([
      call(RENZO_ETHEREUM_CHAIN_ID, RENZO_ETHEREUM_RESTAKE_MANAGER, tvlsCallData, blockTag),
      call(RENZO_ETHEREUM_CHAIN_ID, RENZO_ETHEREUM_EZETH_TOKEN, supplyCallData, blockTag),
    ]);

    const decodedTvls = decodeFunctionResult({
      abi: RESTAKE_MANAGER_ABI,
      functionName: 'calculateTVLs',
      data: tvlsHex as `0x${string}`,
    });
    const totalTvlWei = decodedTvls[2];

    const totalSupplyWei = decodeFunctionResult({
      abi: ERC20_SUPPLY_ABI,
      functionName: 'totalSupply',
      data: supplyHex as `0x${string}`,
    });

    if (totalTvlWei <= 0n) {
      return fail(pinnedBlock, 'RestakeManager.calculateTVLs() returned non-positive totalTVL');
    }
    if (totalSupplyWei <= 0n) {
      return fail(pinnedBlock, 'ezETH.totalSupply() returned non-positive supply');
    }

    const scaledRate = (totalTvlWei * SCALE) / totalSupplyWei;
    const rateEthPerEzeth = Number(scaledRate) / 1e18;
    if (
      !Number.isFinite(rateEthPerEzeth) ||
      rateEthPerEzeth < MIN_PLAUSIBLE_RATE ||
      rateEthPerEzeth > MAX_PLAUSIBLE_RATE
    ) {
      return fail(
        pinnedBlock,
        `Computed ezETH/ETH redemption rate out of bounds: ${String(rateEthPerEzeth)}`
      );
    }

    return {
      ok: true,
      chainId: RENZO_ETHEREUM_CHAIN_ID,
      blockNumber: pinnedBlock,
      restakeManager: RENZO_ETHEREUM_RESTAKE_MANAGER,
      ezethToken: RENZO_ETHEREUM_EZETH_TOKEN,
      totalTvlWei: totalTvlWei.toString(),
      totalSupplyWei: totalSupplyWei.toString(),
      rateEthPerEzeth,
      quoteCurrency: 'ETH',
      purpose: 'protocol-redemption-reference',
      independentMarketPrice: false,
      affectsVerdict: false,
    };
  } catch (error) {
    return fail(
      pinnedBlock,
      `Failed to read Renzo redemption rate: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
