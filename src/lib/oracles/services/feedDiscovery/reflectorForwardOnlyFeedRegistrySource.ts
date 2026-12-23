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
  REFLECTOR_CONTRACT_METHODS,
  REFLECTOR_CRYPTO_ASSETS,
  REFLECTOR_CRYPTO_CONTRACT,
  REFLECTOR_DEFAULT_ACCOUNT,
  REFLECTOR_DEFAULT_DECIMALS,
  REFLECTOR_TIMEOUT_MS,
  STELLAR_NETWORK_PASSPHRASE,
  STELLAR_RPC_URL,
} from '@/lib/oracles/constants/reflectorConstants';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import { EvidenceBundle } from './forwardOnlyEvidenceBundle';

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
/** Soroban simulations go through one shared fetch wrapper; keep reads serial. */
const READ_CONCURRENCY = 1;

interface ReviewedReflectorAsset {
  symbol: string;
  contractId: string;
}

function resolveReviewedAssets(): readonly ReviewedReflectorAsset[] {
  const assetSet = new Set<string>(REFLECTOR_CRYPTO_ASSETS);
  const assets: ReviewedReflectorAsset[] = [];
  for (const symbol of REVIEWED_CHAINLINK_BASE_SYMBOLS) {
    if (!assetSet.has(symbol)) continue;
    assets.push({ symbol, contractId: REFLECTOR_CRYPTO_CONTRACT });
  }
  return assets.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

function buildStellarServer(): rpc.Server {
  ensureStellarRpcBypassesProxy();
  return new rpc.Server(STELLAR_RPC_URL, {
    allowHttp: STELLAR_RPC_URL.startsWith('http://'),
    timeout: REFLECTOR_TIMEOUT_MS,
  });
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
  server: rpc.Server,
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
  const simulation = await server.simulateTransaction(transaction);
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

interface ReflectorCollectContext {
  server: rpc.Server;
  evidence: EvidenceBundle;
  nowSeconds: number;
  decimals: number;
  /** Identity of the read currently in flight (reads are serial). */
  currentIdentity: string;
}

/**
 * Route every Soroban RPC response through the shared evidence bundle while
 * the SDK still performs its own (battle-tested) parsing. Reads are serial, so
 * a single in-flight identity tag labels the captured bytes unambiguously.
 */
async function withEvidenceFetch<T>(
  context: ReflectorCollectContext,
  fn: () => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const { evidence, currentIdentity } = context;
  const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await originalFetch(input, init);
    try {
      const bytes = new Uint8Array(await response.clone().arrayBuffer());
      evidence.add(`reflector:${currentIdentity}`, response.status, bytes);
    } catch {
      // evidence capture must never break the read itself
    }
    return response;
  };
  if (originalDescriptor) {
    Object.defineProperty(globalThis, 'fetch', {
      ...originalDescriptor,
      value: wrappedFetch,
    });
  } else {
    Object.defineProperty(globalThis, 'fetch', {
      value: wrappedFetch,
      configurable: true,
      writable: true,
    });
  }
  try {
    return await fn();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'fetch', originalDescriptor);
    } else {
      Object.defineProperty(globalThis, 'fetch', {
        value: originalFetch,
        configurable: true,
        writable: true,
      });
    }
  }
}

async function readLastPrice(
  context: ReflectorCollectContext,
  asset: ReviewedReflectorAsset,
  assetScVal: xdr.ScVal
): Promise<ReflectorReading | null> {
  context.currentIdentity = asset.symbol;
  try {
    return await withEvidenceFetch(context, async () => {
      const retval = await simulate(
        context.server,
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
      const ageSeconds = Math.floor(context.nowSeconds - timestampSeconds);
      const priceE8 = priceE8FromInteger(price, context.decimals);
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
    });
  } catch {
    return null;
  } finally {
    context.currentIdentity = 'idle';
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
  const evidence = new EvidenceBundle();
  const context: ReflectorCollectContext = {
    server: buildStellarServer(),
    evidence,
    nowSeconds: Math.floor(startedAtMs / 1000),
    decimals: REFLECTOR_DEFAULT_DECIMALS,
    currentIdentity: 'metadata',
  };
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  // Metadata reads (decimals + assets) run under one evidence-captured window;
  // any failure here is fatal because both pin the exact contract encoding.
  let assetScVals: xdr.ScVal[];
  try {
    await withEvidenceFetch(context, async () => {
      const decimalsScVal = await simulate(
        context.server,
        REFLECTOR_CRYPTO_CONTRACT,
        REFLECTOR_CONTRACT_METHODS.DECIMALS,
        []
      );
      const decimals = Number(scValToNative(decimalsScVal));
      if (Number.isInteger(decimals) && decimals > 0 && decimals <= 36) {
        context.decimals = decimals;
      }

      const assetsScVal = await simulate(
        context.server,
        REFLECTOR_CRYPTO_CONTRACT,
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
      // Detach each asset ScVal from the response tree exactly like the legacy
      // service; re-serializing a nested child keeps lastprice from trapping.
      assetScVals = contractAssets.map((element: xdr.ScVal) => xdr.ScVal.fromXDR(element.toXDR()));
      const contractSymbols = new Set(
        contractAssets
          .map((element: xdr.ScVal) => {
            try {
              const native = scValToNative(element) as unknown[];
              return Array.isArray(native) ? String(native[1]).toUpperCase() : '';
            } catch {
              return '';
            }
          })
          .filter(Boolean)
      );
      const missing = assets
        .map((asset) => asset.symbol)
        .filter((symbol) => !contractSymbols.has(symbol));
      if (missing.length > 0) {
        throw new Error(`Reflector assets() does not list reviewed symbols: ${missing.join(',')}`);
      }
    });
  } catch (error) {
    throw new Error(
      `Reflector contract metadata is unverifiable; refusing a guessed asset encoding: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  const bySymbol = new Map(assets.map((asset) => [asset.symbol, asset] as const));
  const reviewedScVals = [...bySymbol.values()].map((asset) => ({
    asset,
    assetScVal: assetScVals!.find((scVal) => {
      try {
        const native = scValToNative(scVal) as unknown[];
        return Array.isArray(native) && String(native[1]).toUpperCase() === asset.symbol;
      } catch {
        return false;
      }
    }),
  }));

  const readings = await mapWithConcurrency(
    reviewedScVals,
    READ_CONCURRENCY,
    async ({ asset, assetScVal }) => {
      if (!assetScVal) return null;
      return await readLastPrice(context, asset, assetScVal);
    }
  );

  for (let i = 0; i < reviewedScVals.length; i++) {
    const asset = reviewedScVals[i]!.asset;
    const reading = readings[i];
    if (!reading) {
      excludedCandidates.push({
        providerId: 'reflector',
        networkId: NETWORK_ID,
        naturalKey: `${asset.contractId}:${asset.symbol}`,
        reasonCode: 'stale_or_unusable',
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
          priceDecimals: context.decimals,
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
