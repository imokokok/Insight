import { OracleProvider, type PriceData } from '@/types/oracle';

/**
 * Shared, fail-closed identity contract between the D1 Feed Registry row and
 * the adapter's PriceData (architecture §4, §5, §10, §11).
 *
 * The three earlier runtime-identity incidents (#1230, #1233, #1234) shared
 * one root cause: the shared read layer only verified a subset of providers
 * and silently skipped verification when an adapter did not expose a native
 * source ID. This module replaces those per-provider special cases with a
 * single contract: every registered provider must prove the identity that
 * authorised its read, or the read is rejected.
 */
export interface RegisteredFeedIdentity {
  provider: OracleProvider | string;
  chainId: number;
  feedSymbol: string;
  /** Exact Registry address / native feed key. */
  feedAddress: string;
  feedDecimals: number;
  registeredSourceId?: string;
  metadata?: Record<string, unknown> | null;
}

const NATIVE_ID_METADATA_KEYS = [
  'signalId',
  'feedId',
  'feedHash',
  'contractId',
  'pairIndex',
  'dapiName',
  'aggregatorAddress',
  'contractAddress',
] as const;

/** FTSOv2 uses one shared contract for every feed; the feedId is the identity. */
function usesSharedCoordinatorContract(provider: OracleProvider | string): boolean {
  return provider === OracleProvider.FLARE;
}

function normalize(value: string | number | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().replace(/^0x/i, '').toLowerCase();
  return text || null;
}

function collectPriceProofs(price: PriceData): Set<string> {
  const proofs = new Set<string>();
  const candidates: unknown[] = [
    price.feedId,
    price.priceId,
    price.dapiName,
    price.proxyAddress,
    price.pairIndex,
    price.verification?.feedHash,
    price.verification?.assetId,
    price.verification?.type === 'on-chain' ? price.verification.contractAddress : undefined,
  ];
  for (const candidate of candidates) {
    const normalized = normalize(candidate as string | number | undefined);
    if (normalized) proofs.add(normalized);
  }
  return proofs;
}

function collectRegistryExpectedProofs(identity: RegisteredFeedIdentity): Set<string> {
  const expected = new Set<string>();
  const add = (value: unknown) => {
    const normalized = normalize(value as string | number | undefined);
    if (normalized) expected.add(normalized);
  };
  add(identity.registeredSourceId);
  add(identity.feedAddress);
  const metadata = identity.metadata;
  if (metadata) {
    for (const key of NATIVE_ID_METADATA_KEYS) add(metadata[key]);
    // DIA pins a native blockchain + asset address; the address alone is not
    // unique across DIA's supported chains.
    if (typeof metadata.blockchain === 'string' && metadata.blockchain) {
      add(`${metadata.blockchain}:${identity.feedAddress}`);
    }
  }
  return expected;
}

function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function sameFeedAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Reject an adapter response unless it proves the exact identity authorised
 * by the active Registry row. Throws on mismatch or missing proof.
 */
export function verifyRegisteredPriceIdentity(
  identity: RegisteredFeedIdentity,
  price: PriceData
): void {
  const proofs = collectPriceProofs(price);
  if (identity.registeredSourceId && !proofs.has(normalize(identity.registeredSourceId)!)) {
    throw new Error('Feed source ID does not match registry');
  }
  const expected = collectRegistryExpectedProofs(identity);
  // Fail closed when the Registry row itself carries no verifiable native
  // identity. An empty expected set would otherwise turn the check below into
  // a silent pass, the exact failure mode of #1230 / #1233 / #1234.
  if (expected.size === 0 || ![...expected].some((value) => proofs.has(value))) {
    throw new Error('Feed identity does not match registry');
  }

  const verification = price.verification;
  if (
    verification?.type === 'on-chain' &&
    verification.contractAddress &&
    !usesSharedCoordinatorContract(identity.provider)
  ) {
    const contract = normalize(verification.contractAddress);
    const expectedContract = normalize(identity.feedAddress);
    const evmContract = isEvmAddress(verification.contractAddress);
    const evmFeed = isEvmAddress(identity.feedAddress);
    if (contract && expectedContract && !evmContract && !evmFeed) {
      // Non-EVM on-chain identities (TRON, Stellar/Soroban, Solana) must match
      // the Registry contract directly. A matching metadata alias such as
      // `feedId` or `contractId` cannot excuse a different on-chain contract.
      if (contract !== expectedContract) {
        throw new Error('Feed identity does not match registry');
      }
    } else if (evmContract && evmFeed) {
      if (!sameFeedAddress(verification.contractAddress, identity.feedAddress)) {
        throw new Error('Feed identity does not match registry');
      }
      // TRON (728126428) and Stellar (-1) use their own chain-id conventions
      // and non-EVM addresses, so they are excluded above. Chain-agnostic
      // Registry rows (chain_id=0), such as RedStone Push aggregators read on
      // every supported EVM chain, pin their actual deployment chain in
      // metadata.deploymentChainId; compare the proof against that pinned chain
      // rather than the request chain.
      const deploymentChainId = identity.metadata?.deploymentChainId;
      const expectedChainId =
        typeof deploymentChainId === 'number' &&
        Number.isSafeInteger(deploymentChainId) &&
        deploymentChainId > 0
          ? deploymentChainId
          : identity.chainId;
      if (
        identity.chainId !== 0 &&
        verification.chainId !== undefined &&
        verification.chainId !== -1 &&
        verification.chainId !== expectedChainId
      ) {
        throw new Error('Feed identity does not match registry');
      }
    }
  }
}
