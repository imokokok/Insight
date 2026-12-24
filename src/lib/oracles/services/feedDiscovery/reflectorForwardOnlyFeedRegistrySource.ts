import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  Account,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  REFLECTOR_ASSET_CONTRACT_MAP,
  REFLECTOR_CONTRACT_METHODS,
  REFLECTOR_CRYPTO_ASSETS,
  REFLECTOR_CRYPTO_CONTRACT,
  REFLECTOR_DEFAULT_ACCOUNT,
  REFLECTOR_FOREX_ASSETS,
  REFLECTOR_TIMEOUT_MS,
  STELLAR_NETWORK_PASSPHRASE,
  STELLAR_RPC_URL,
} from '@/lib/oracles/constants/reflectorConstants';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import { EvidenceBundle, fetchBoundedJson } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'stellar:pubnet';
const SOURCE_IDENTITY = 'reflector.soroban/pubnet/reviewed-reserve-plan-assets';
/** Reflector Pulse feeds publish roughly every minute; bound staleness to 1h. */
const MAX_AGE_SECONDS = 3_600;
const MAX_FUTURE_SKEW_SECONDS = 300;
const TX_FEE = '100';
const STELLAR_RPC_MAX_BYTES = 2 * 1_024 * 1_024;
/** Keep Soroban simulation reads serial to avoid burst pressure on the RPC. */
const READ_CONCURRENCY = 1;

interface ReviewedReflectorAsset {
  symbol: string;
  contractId: string;
}

function resolveReviewedAssets(): readonly ReviewedReflectorAsset[] {
  const reviewed = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
  const assets: ReviewedReflectorAsset[] = [];
  for (const symbol of [...REFLECTOR_CRYPTO_ASSETS, ...REFLECTOR_FOREX_ASSETS]) {
    if (!reviewed.has(symbol)) continue;
    const contractId = REFLECTOR_ASSET_CONTRACT_MAP[symbol];
    if (!contractId) continue;
    assets.push({ symbol, contractId });
  }
  return assets.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

/**
 * Appends the Stellar RPC host to NO_PROXY/no_proxy so undici skips the egress
 * proxy for it. Same handling as the legacy Reflector integration; idempotent
 * and a no-op when no proxy is configured.
 */
function ensureStellarRpcBypassesProxy(): void {
  try {
    const rpcHost = new URL(STELLAR_RPC_URL).host;
    const existing = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
    const entries = existing
      .split(/[,\s]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (entries.includes(rpcHost) || entries.includes(`.${rpcHost}`)) return;
    entries.push(rpcHost);
    const updated = entries.join(',');
    process.env.NO_PROXY = updated;
    process.env.no_proxy = updated;
  } catch {
    // STELLAR_RPC_URL is a constant; ignore any parse failure.
  }
}

function buildCall(contractId: string, method: string, args: xdr.ScVal[] = []): xdr.Operation {
  return new Contract(contractId).call(method, ...args);
}

async function simulate(
  evidence: EvidenceBundle,
  identity: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[]
): Promise<xdr.ScVal> {
  const transaction = new TransactionBuilder(new Account(REFLECTOR_DEFAULT_ACCOUNT, '0'), {
    fee: TX_FEE,
    networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
  })
    .addOperation(buildCall(contractId, method, args))
    .setTimeout(REFLECTOR_TIMEOUT_MS / 1000)
    .build();
  const parsed = await fetchBoundedJson(evidence, {
    identity: `reflector:${identity}:${method}`,
    endpoint: STELLAR_RPC_URL,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: { transaction: transaction.toXDR() },
    },
    timeoutMs: REFLECTOR_TIMEOUT_MS,
    maxBytes: STELLAR_RPC_MAX_BYTES,
    retry429: false,
  });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Reflector RPC returned an invalid JSON-RPC envelope');
  }
  const envelope = parsed as { result?: unknown; error?: unknown };
  if (envelope.error != null || envelope.result === undefined) {
    throw new Error('Reflector RPC rejected the simulation request');
  }
  const simulation = rpc.parseRawSimulation(
    envelope.result as Parameters<typeof rpc.parseRawSimulation>[0]
  );
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(`Reflector simulation error for ${method}: ${simulation.error}`);
  }
  const retval = simulation.result?.retval;
  if (!retval) {
    throw new Error(`Reflector simulation returned no retval for ${method}`);
  }
  return retval;
}

interface ReflectorReading {
  symbol: string;
  contractId: string;
  priceE8: string;
  /** Contract `lastprice` timestamp is in seconds; normalized to ms here. */
  timestampMs: number;
  maxAgeSeconds: number;
}

interface ReflectorContractMetadata {
  decimals: number;
  assetsBySymbol: Map<string, xdr.ScVal>;
}

async function readContractMetadata(
  evidence: EvidenceBundle,
  contractId: string,
  requiredSymbols: readonly string[]
): Promise<ReflectorContractMetadata> {
  const decimalsScVal = await simulate(
    evidence,
    contractId,
    contractId,
    REFLECTOR_CONTRACT_METHODS.DECIMALS,
    []
  );
  const decimals = Number(scValToNative(decimalsScVal));
  if (!Number.isInteger(decimals) || decimals <= 0 || decimals > 36) {
    throw new Error('Reflector decimals() did not return a supported integer');
  }
  const assetsScVal = await simulate(
    evidence,
    contractId,
    contractId,
    REFLECTOR_CONTRACT_METHODS.ASSETS,
    []
  );
  // The SDK exposes vec access differently across ScVal variants; read it
  // structurally instead of narrowing the full discriminated union.
  const vecAccessor = (
    assetsScVal as unknown as {
      vec?: (() => xdr.ScVal[]) | xdr.ScVal[];
    }
  ).vec;
  const contractAssets =
    typeof vecAccessor === 'function'
      ? vecAccessor()
      : Array.isArray(vecAccessor)
        ? vecAccessor
        : [];
  if (!Array.isArray(contractAssets) || contractAssets.length === 0) {
    throw new Error('Reflector assets() did not return a vec');
  }
  const assetsBySymbol = new Map<string, xdr.ScVal>();
  for (const element of contractAssets) {
    try {
      const native = scValToNative(element) as unknown;
      if (!Array.isArray(native)) continue;
      const symbol = String(native[1]).toUpperCase();
      if (!symbol) continue;
      // Detach each asset ScVal from the response tree; re-serializing a
      // nested child keeps lastprice from trapping.
      assetsBySymbol.set(symbol, xdr.ScVal.fromXDR(element.toXDR()));
    } catch {
      // A malformed unrelated asset entry cannot hide reviewed symbols.
    }
  }
  const missing = requiredSymbols.filter((symbol) => !assetsBySymbol.has(symbol));
  if (missing.length > 0) {
    throw new Error(`Reflector assets() does not list reviewed symbols: ${missing.join(',')}`);
  }
  return { decimals, assetsBySymbol };
}

async function readLastPrice(
  evidence: EvidenceBundle,
  asset: ReviewedReflectorAsset,
  assetScVal: xdr.ScVal,
  decimals: number,
  nowSeconds: number
): Promise<ReflectorReading | null> {
  try {
    const retval = await simulate(
      evidence,
      `${asset.contractId}:${asset.symbol}`,
      asset.contractId,
      REFLECTOR_CONTRACT_METHODS.LAST_PRICE,
      [assetScVal]
    );
    const parsed = scValToNative(retval) as {
      price?: bigint | string;
      timestamp?: bigint | string;
    } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    // scValToNative surfaces i128/u64 as strings on this SDK version.
    const price = BigInt(String(parsed.price ?? '0'));
    // The contract's lastprice timestamp is in SECONDS.
    const timestampSeconds = Number(parsed.timestamp ?? 0);
    if (price <= 0n || !Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
      return null;
    }
    const timestampMs = timestampSeconds * 1000;
    const ageSeconds = Math.floor(nowSeconds - timestampSeconds);
    const priceE8 = priceE8FromInteger(price, decimals);
    if (!priceE8 || ageSeconds < -MAX_FUTURE_SKEW_SECONDS || ageSeconds > MAX_AGE_SECONDS) {
      return null;
    }
    return {
      symbol: asset.symbol,
      contractId: asset.contractId,
      priceE8,
      timestampMs,
      maxAgeSeconds: MAX_AGE_SECONDS,
    };
  } catch {
    return null;
  }
}

/** Scale an integer price by its decimal exponent into integer `priceE8`. */
function priceE8FromInteger(price: bigint, decimals: number): string | null {
  if (price <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const shift = decimals - 8;
  const scaled = shift >= 0 ? price / 10n ** BigInt(shift) : price * 10n ** BigInt(-shift);
  const text = scaled.toString();
  return scaled > 0n && /^[1-9][0-9]{0,77}$/.test(text) ? text : null;
}

/**
 * Collect exact Reflector (SEP-40) spot prices on Stellar pubnet for the
 * reviewed reserve-plan asset set. Asset arguments come from the contract's
 * own `assets()` ScVals (byte-identical to the on-chain enum), so `lastprice`
 * never traps, and every Soroban RPC response is retained as exact evidence.
 */
export async function collectReflectorForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const assets = resolveReviewedAssets();
  if (assets.length === 0) {
    throw new Error('No reviewed Reflector asset is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Reflector collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  ensureStellarRpcBypassesProxy();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const byContract = new Map<string, string[]>();
  for (const asset of assets) {
    const symbols = byContract.get(asset.contractId) ?? [];
    symbols.push(asset.symbol);
    byContract.set(asset.contractId, symbols);
  }
  const metadataByContract = new Map<string, ReflectorContractMetadata>();
  for (const [contractId, symbols] of byContract) {
    try {
      metadataByContract.set(contractId, await readContractMetadata(evidence, contractId, symbols));
    } catch (error) {
      if (contractId === REFLECTOR_CRYPTO_CONTRACT) {
        throw new Error(
          `Reflector contract metadata is unverifiable; refusing a guessed asset encoding: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
      evidence.add(
        `reflector:${contractId}:metadata-unavailable`,
        0,
        new TextEncoder().encode(
          JSON.stringify({
            kind: 'local-probe-result',
            reasonCode: 'source_unavailable',
            schemaVersion: 1,
          })
        )
      );
    }
  }

  const reviewedEntries = assets.map((asset) => {
    const metadata = metadataByContract.get(asset.contractId);
    return {
      asset,
      metadata,
      assetScVal: metadata?.assetsBySymbol.get(asset.symbol),
    };
  });
  const readings = await mapWithConcurrency(
    reviewedEntries,
    READ_CONCURRENCY,
    async ({ asset, metadata, assetScVal }) => {
      if (!metadata || !assetScVal) return null;
      return readLastPrice(evidence, asset, assetScVal, metadata.decimals, nowSeconds);
    }
  );

  for (let i = 0; i < reviewedEntries.length; i++) {
    const { asset, metadata } = reviewedEntries[i]!;
    const reading = readings[i];
    if (!reading) {
      excludedCandidates.push({
        providerId: 'reflector',
        networkId: NETWORK_ID,
        naturalKey: `${asset.contractId}:${asset.symbol}`,
        reasonCode: metadata ? 'stale_or_unusable' : 'source_unavailable',
      });
      continue;
    }
    const naturalKey = `${asset.contractId}:${asset.symbol}`;
    activeRows.push({
      providerId: 'reflector',
      networkId: NETWORK_ID,
      naturalKey,
      projection: {
        provider: 'reflector',
        symbol: `${reading.symbol}/USD`,
        chain_id: 0,
        address: asset.contractId,
        name: `Reflector ${reading.symbol} / USD (Stellar pubnet)`,
        decimals: 8,
        category: 'crypto',
        is_active: true,
        source: 'reflector-soroban-reviewed-asset',
        metadata: {
          base: reading.symbol,
          quote: 'USD',
          contractId: asset.contractId,
          priceDecimals: metadata!.decimals,
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestampMs).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'reflector',
      networkId: NETWORK_ID,
      naturalKey,
      symbol: `${reading.symbol}/USD`,
      source: 'reflector-soroban-reviewed-asset',
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestampMs,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable Reflector price; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(
      new TextEncoder().encode(
        assets.map((asset) => `${asset.contractId}:${asset.symbol}`).join('|')
      )
    )
  )}`;
  return {
    providerId: 'reflector',
    evidence: {
      providerId: 'reflector',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: assets.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
