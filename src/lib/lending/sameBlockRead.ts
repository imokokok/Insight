import { getBlockNumber } from '@/lib/protocols/importer/rpcClient';

/**
 * Same-block read context for lending evaluation (architecture §88).
 *
 * A guard fixes one target block per assessment and pins every same-chain
 * market, position, debt and on-chain oracle read to that block. Reads that
 * cannot be pinned are rejected rather than silently mixed across blocks.
 */
export interface SameBlockContext {
  chainId: number;
  blockNumber: number;
  blockTag: `0x${string}`;
}

export function blockTagForNumber(blockNumber: number): `0x${string}` {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error('Invalid target block number for lending evaluation');
  }
  return `0x${blockNumber.toString(16)}` as `0x${string}`;
}

/**
 * Resolve a single target block for the assessment. An explicit
 * `targetBlockNumber` lets a caller bind the evaluation to a prior seal's
 * block; otherwise the current head block is fixed once and reused.
 */
export async function resolveSameBlockContext(
  chainId: number,
  targetBlockNumber?: number,
  getBlockNumberFn: (chainId: number) => Promise<bigint> = getBlockNumber
): Promise<SameBlockContext> {
  const blockNumber =
    targetBlockNumber !== undefined ? targetBlockNumber : Number(await getBlockNumberFn(chainId));
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error('Unable to resolve a valid target block for lending evaluation');
  }
  return { chainId, blockNumber, blockTag: blockTagForNumber(blockNumber) };
}
