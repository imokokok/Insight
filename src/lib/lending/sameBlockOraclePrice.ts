import { UnsupportedSymbolError } from '@/lib/errors';
import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { getBlockchainByChainId } from '@/lib/oracles/constants/chainMapping';
import { extractFeedSourceTime } from '@/lib/oracles/feedSourceTime';
import { Blockchain, OracleProvider } from '@/types/oracle';

/**
 * Same-block on-chain Chainlink price observation for a lending guard (§88).
 *
 * Distinct from `preTradeSafetyCheck` cross-oracle consensus: this price is read
 * directly from the D1-registered Chainlink aggregator at the guard's fixed
 * blockTag and verified by readPublicFeedPrice.assertTargetBlock.
 */
/** Bounded source identity bound into the signed same-block price summary. */
export interface SameBlockOraclePriceSource {
  provider: string;
  /** Verified on-chain feed contract, lowercase EVM address when known. */
  contractAddress: string | null;
  /** On-chain read method used for this observation. */
  method: string | null;
  chainId: number | null;
}

export interface SameBlockOraclePriceSummary {
  aligned: boolean;
  targetBlockNumber: number;
  observedBlockNumber: number | null;
  price: number | null;
  sourceUpdatedAtMs: number | null;
  reason: string | null;
  /** Optional so older signed decisions without source identity still verify. */
  source?: SameBlockOraclePriceSource | null;
}

export type ReadSameBlockOraclePriceFn = (
  symbol: string,
  chainId: number,
  blockNumber: number
) => Promise<SameBlockOraclePriceSummary>;

function boundedReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 240) || 'Unknown same-block oracle read error';
}

const EVM_ADDRESS = /^0x[\da-fA-F]{40}$/;

/** Read the verified feed identity already carried by the price observation. */
function boundedPriceSource(price: {
  provider: string;
  verification?: unknown;
}): SameBlockOraclePriceSource | null {
  const verification =
    typeof price.verification === 'object' && price.verification !== null
      ? (price.verification as Record<string, unknown>)
      : null;
  const rawAddress =
    typeof verification?.contractAddress === 'string' ? verification.contractAddress.trim() : '';
  const rawMethod =
    typeof verification?.method === 'string' ? verification.method.trim().slice(0, 60) : '';
  const chainId =
    typeof verification?.chainId === 'number' && Number.isSafeInteger(verification.chainId)
      ? verification.chainId
      : null;
  return {
    provider: price.provider.trim().slice(0, 40) || 'unknown',
    contractAddress: EVM_ADDRESS.test(rawAddress) ? rawAddress.toLowerCase() : null,
    method: rawMethod || null,
    chainId,
  };
}

function unalignedSummary(blockNumber: number, reason: string): SameBlockOraclePriceSummary {
  return {
    aligned: false,
    targetBlockNumber: blockNumber,
    observedBlockNumber: null,
    price: null,
    sourceUpdatedAtMs: null,
    reason,
  };
}

/** Reviewed 1:1 wrapped-token symbols mapped to their Chainlink USD feed base asset. */
const WRAPPED_CHAINLINK_BASE_ALIASES: Readonly<Record<string, string>> = {
  WETH: 'ETH',
  WBTC: 'BTC',
};

/**
 * Chain-scoped wrapped/migration aliases tied to verified canonical contracts.
 * These only resolve on their exact reviewed deployment chain to prevent
 * cross-chain symbol collisions.
 */
export interface ChainScopedWrappedAlias {
  underlying: string;
  chainId: number;
  canonicalContract: `0x${string}`;
  note: string;
}

export const CHAIN_SCOPED_WRAPPED_CHAINLINK_ALIASES: Readonly<
  Record<string, ChainScopedWrappedAlias>
> = {
  WBNB: {
    underlying: 'BNB',
    chainId: 56,
    canonicalContract: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    note: 'Canonical WBNB on BNB Smart Chain (chain 56).',
  },
  WHYPE: {
    underlying: 'HYPE',
    chainId: 999,
    canonicalContract: '0x5555555555555555555555555555555555555555',
    note: 'Canonical WHYPE on HyperEVM (chain 999).',
  },
  WPOL: {
    underlying: 'POL',
    chainId: 137,
    canonicalContract: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
    note: 'Canonical WPOL (formerly WMATIC) on Polygon PoS (chain 137).',
  },
  WMATIC: {
    underlying: 'POL',
    chainId: 137,
    canonicalContract: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
    note: 'Polygon PoS (chain 137) migrated WMATIC contract mapped conditionally to POL.',
  },
};

export function chainlinkSymbolCandidates(symbol: string, chainId?: number): string[] {
  const base = symbol.split('/')[0]?.trim().toUpperCase() || symbol.trim().toUpperCase();
  const scoped = CHAIN_SCOPED_WRAPPED_CHAINLINK_ALIASES[base];
  if (scoped && chainId === scoped.chainId && scoped.underlying !== base) {
    return [symbol, scoped.underlying];
  }
  const alias = WRAPPED_CHAINLINK_BASE_ALIASES[base];
  return alias && alias !== base ? [symbol, alias] : [symbol];
}

function isUnsupportedSymbolError(error: unknown): boolean {
  return (
    error instanceof UnsupportedSymbolError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'UNSUPPORTED_SYMBOL')
  );
}

export const readChainlinkPriceAtBlock: ReadSameBlockOraclePriceFn = async (
  symbol,
  chainId,
  blockNumber
) => {
  const chain = getBlockchainByChainId(chainId);
  if (!chain || chain === Blockchain.SOLANA) {
    return unalignedSummary(
      blockNumber,
      `Chain ${chainId} does not support EVM block-pinned reads`
    );
  }
  try {
    const candidates = chainlinkSymbolCandidates(symbol, chainId);
    let price: Awaited<ReturnType<typeof fetchPriceWithDatabase>> | null = null;
    let lastUnsupported: unknown = null;
    for (const candidate of candidates) {
      try {
        price = await fetchPriceWithDatabase(
          OracleProvider.CHAINLINK,
          candidate,
          chain,
          false,
          AbortSignal.timeout(15_000),
          undefined,
          blockNumber
        );
        break;
      } catch (candidateError) {
        if (!isUnsupportedSymbolError(candidateError)) throw candidateError;
        lastUnsupported = candidateError;
      }
    }
    if (!price) {
      throw lastUnsupported instanceof Error
        ? lastUnsupported
        : new Error('No Chainlink feed found for symbol candidates');
    }
    const observedBlockNumber = typeof price.blockNumber === 'number' ? price.blockNumber : null;
    const sourceTime = extractFeedSourceTime(price);
    const sourceUpdatedAtMs = sourceTime?.sourceUpdatedAtMs ?? null;
    const aligned =
      observedBlockNumber === blockNumber &&
      sourceUpdatedAtMs !== null &&
      Number.isFinite(price.price) &&
      price.price > 0;
    return {
      aligned,
      targetBlockNumber: blockNumber,
      observedBlockNumber,
      price: Number.isFinite(price.price) ? price.price : null,
      sourceUpdatedAtMs,
      reason: aligned
        ? null
        : 'Oracle observation block or verified source timestamp did not match target block',
      source: boundedPriceSource(price),
    };
  } catch (error) {
    return unalignedSummary(blockNumber, boundedReason(error));
  }
};

/** Never let an injected reader throw out of a guard's parallel fan-out. */
export async function readLegBlockPriceSafely(
  reader: ReadSameBlockOraclePriceFn,
  symbol: string,
  chainId: number,
  blockNumber: number
): Promise<SameBlockOraclePriceSummary> {
  try {
    const result = await reader(symbol, chainId, blockNumber);
    const aligned =
      result.aligned &&
      result.targetBlockNumber === blockNumber &&
      result.observedBlockNumber === blockNumber &&
      result.sourceUpdatedAtMs !== null;
    return {
      ...result,
      aligned,
      targetBlockNumber: blockNumber,
      reason: aligned
        ? (result.reason ?? null)
        : (result.reason ?? 'Observation did not align to target block'),
    };
  } catch (error) {
    return unalignedSummary(blockNumber, boundedReason(error));
  }
}

/**
 * Apply architecture §88's "无法对齐时标记差异，按场景决定是否重试或停止评估":
 * - Caller explicitly pinned targetBlockNumber (e.g. prior seal binding): fail closed BLOCK.
 * - Caller omitted targetBlockNumber (guard fixed head once): keep scenario verdict, mark difference.
 */
export function applyBlockAlignmentPolicy<TVerdict extends string>(params: {
  verdict: TVerdict;
  blockNumber: number;
  callerPinnedBlock: boolean;
  marketBlockAligned: boolean;
  collateral: SameBlockOraclePriceSummary;
  loan: SameBlockOraclePriceSummary;
  reasons: string[];
  blockVerdict: TVerdict;
}): { verdict: TVerdict; blockAligned: boolean } {
  const { blockNumber, callerPinnedBlock, marketBlockAligned, collateral, loan, reasons } = params;
  const blockAligned = marketBlockAligned && collateral.aligned && loan.aligned;
  if (!blockAligned && callerPinnedBlock) {
    reasons.push(
      `Caller-pinned target block ${blockNumber} could not be aligned across same-chain market and oracle price reads; failing closed.`
    );
    return { verdict: params.blockVerdict, blockAligned };
  }
  if (!blockAligned) {
    reasons.push(
      `On-chain market reads were pinned to block ${blockNumber}, but block-pinned oracle price alignment was incomplete; see sameBlockOracle.`
    );
  }
  return { verdict: params.verdict, blockAligned };
}
