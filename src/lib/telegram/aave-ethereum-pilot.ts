import { decodeFunctionResult, encodeFunctionData, keccak256, toBytes, type Hex } from 'viem';
import { z } from 'zod';

import {
  aaveConfig,
  MAX_AGE_SECONDS,
  ORACLE_SOURCE_METHOD,
  ORACLE_SOURCE_SCHEMA,
  SOURCE_METHOD,
  SOURCE_SCHEMA,
  type AavePilotConfig,
  type AavePilotProtocolId,
  type FeedPolicy,
} from './aave-pilot-config';
import { collectKrakenAaveBenchmark, krakenBenchmarkProvider } from './kraken-benchmark.ts';
import { collectRedstonePilotEvidence } from './redstone-pilot-collector';
import { REDSTONE_PILOT_FEEDS } from './redstone-pilot-evidence';

export const AAVE_PILOT_REQUEST_BUDGET_MS = 12_000;
const RPC_TIMEOUT_MS = 8_000;
// A 16-call RPC batch on Ethereum mainnet can legitimately return well over
// 100 KB (getReservesList plus multiple eth_call responses). Keep the stream
// bound generous enough for real batches while still rejecting oversized or
// unbounded upstream responses.
const MAX_RPC_RESPONSE_BYTES = 512 * 1_024;

export type { AavePilotProtocolId } from './aave-pilot-config';

const AAVE_POOL_CONFIGURATION_ABI = [
  {
    type: 'function',
    name: 'getConfiguration',
    stateMutability: 'view',
    inputs: [{ name: 'asset', type: 'address' }],
    outputs: [
      {
        name: 'configuration',
        type: 'tuple',
        components: [{ name: 'data', type: 'uint256' }],
      },
    ],
  },
] as const;

const AAVE_ORACLE_ABI = [
  {
    type: 'function',
    name: 'getAssetsPrices',
    stateMutability: 'view',
    inputs: [{ name: 'assets', type: 'address[]' }],
    outputs: [{ name: 'prices', type: 'uint256[]' }],
  },
  {
    type: 'function',
    name: 'getSourceOfAsset',
    stateMutability: 'view',
    inputs: [{ name: 'asset', type: 'address' }],
    outputs: [{ name: 'source', type: 'address' }],
  },
  {
    type: 'function',
    name: 'BASE_CURRENCY_UNIT',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

const AAVE_AGGREGATOR_ABI = [
  {
    type: 'function',
    name: 'latestRoundData',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

const AAVE_AGGREGATOR_DESCRIPTION_ABI = [
  {
    type: 'function',
    name: 'description',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'description', type: 'string' }],
  },
] as const;

const AAVE_AGGREGATOR_DECIMALS_ABI = [
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

const AAVE_USDC_PRICE_CAP_ADAPTER_ABI = [
  {
    type: 'function',
    name: 'ASSET_TO_USD_AGGREGATOR',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'aggregator', type: 'address' }],
  },
  {
    type: 'function',
    name: 'getPriceCap',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'priceCap', type: 'int256' }],
  },
] as const;

const RpcReplySchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.literal(1),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number().int(), message: z.string().max(1_000) })
      .strict()
      .optional(),
  })
  .strict();

const RpcBatchReplySchema = z.array(
  z
    .object({
      jsonrpc: z.literal('2.0'),
      id: z.number().int().positive(),
      result: z.unknown().optional(),
      error: z
        .object({ code: z.number().int(), message: z.string().max(1_000) })
        .strict()
        .optional(),
    })
    .strict()
);

// JSON-RPC 2.0 batching collapses independent eth_call reads into one HTTP
// subrequest. Cloudflare Workers cap subrequests at 50 per invocation, and a
// single Base Aave assessment + verification fans out well over that when each
// call is its own POST.
const RPC_BATCH_SIZE = 16;

const AaveReserveReplayPayloadSchema = z
  .object({
    schema: z.string().min(1).max(80),
    chainId: z.number().int().positive(),
    blockNumber: z.string().regex(/^(0|[1-9][0-9]*)$/),
    blockHash: z.string().regex(/^0x[\da-f]{64}$/i),
    blockTimestamp: z.string().datetime({ offset: true }),
    calls: z
      .array(
        z
          .object({
            assetId: z.string().min(1).max(256),
            assetAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
            to: z.string().regex(/^0x[a-f0-9]{40}$/i),
            data: z
              .string()
              .regex(/^0x[\da-f]*$/i)
              .max(256),
            result: z.string().regex(/^0x[\da-f]{64}$/i),
          })
          .strict()
      )
      .length(2),
  })
  .strict();

const AaveEvidenceObservationSchema = z
  .object({
    kind: z.literal('protocol_parameters'),
    provider: z.string().min(1).max(100),
    status: z.literal('VERIFIED'),
    retrievedAt: z.string().datetime({ offset: true }),
    observedAt: z.string().datetime({ offset: true }),
    maxAgeSeconds: z.literal(MAX_AGE_SECONDS),
    source: z
      .object({
        sourceType: z.literal('evm_rpc'),
        sourceId: z.string().min(1).max(100),
        endpoint: z.string().url().max(512),
        contractAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
        method: z.literal(SOURCE_METHOD),
        schemaVersion: z.literal(SOURCE_SCHEMA),
        marketId: z.string().min(1).max(256),
        assetIds: z.tuple([z.string().min(1).max(256), z.string().min(1).max(256)]),
      })
      .strict(),
    chain: z
      .object({
        chainId: z.number().int().positive(),
        blockNumber: z.string().regex(/^(0|[1-9][0-9]*)$/),
        blockHash: z.string().regex(/^0x[\da-f]{64}$/i),
        readWindow: z
          .object({
            startBlock: z
              .string()
              .regex(/^(0|[1-9][0-9]*)$/)
              .nullable(),
            endBlock: z
              .string()
              .regex(/^(0|[1-9][0-9]*)$/)
              .nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    rawEvidence: z
      .object({
        locator: z.null(),
        payload: z.string().min(1).max(8_192),
        digestAlgorithm: z.literal('keccak256'),
        digest: z.string().regex(/^0x[\da-f]{64}$/i),
      })
      .strict(),
    verification: z
      .object({
        method: z.literal('chain_state_replay'),
        status: z.literal('passed'),
        reference: z.string().min(1).max(512),
        independent: z.literal(true),
      })
      .strict(),
  })
  .passthrough();

export const AaveOracleReplayPayloadSchema = z
  .object({
    schema: z.string().min(1).max(80),
    chainId: z.number().int().positive(),
    blockNumber: z.string().regex(/^(0|[1-9][0-9]*)$/),
    blockHash: z.string().regex(/^0x[\da-f]{64}$/i),
    blockTimestamp: z.string().datetime({ offset: true }),
    assetId: z.string().min(1).max(256),
    assetAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
    priceCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]+$/i)
          .max(512),
        result: z
          .string()
          .regex(/^0x[\da-f]+$/i)
          .max(2_000),
      })
      .strict(),
    baseCurrencyUnitCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]*$/i)
          .max(256),
        result: z.string().regex(/^0x[\da-f]{64}$/i),
      })
      .strict(),
    sourceCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]+$/i)
          .max(256),
        result: z.string().regex(/^0x[\da-f]{64}$/i),
      })
      .strict(),
    feedSourceAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
    feedPolicy: z
      .object({
        provider: z.literal('Chainlink'),
        description: z.enum(['ETH / USD', 'USDC / USD']),
        admin: z.literal('Aave governance'),
        feedAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
        heartbeatSeconds: z.union([z.literal(1_200), z.literal(3_600), z.literal(82_800)]),
        deviationThresholdPercent: z.enum(['0.5', '0.25']),
        referenceUrl: z.string().url().max(512),
        referenceSnapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .strict(),
    feedDescriptionCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]*$/i)
          .max(256),
        result: z
          .string()
          .regex(/^0x[\da-f]+$/i)
          .max(2_000),
      })
      .strict(),
    feedDecimalsCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]*$/i)
          .max(256),
        result: z.string().regex(/^0x[\da-f]{64}$/i),
      })
      .strict(),
    feedCall: z
      .object({
        to: z.string().regex(/^0x[a-f0-9]{40}$/i),
        data: z
          .string()
          .regex(/^0x[\da-f]*$/i)
          .max(256),
        result: z
          .string()
          .regex(/^0x[\da-f]+$/i)
          .max(1_000),
      })
      .strict(),
    adapterCalls: z
      .array(
        z
          .object({
            to: z.string().regex(/^0x[a-f0-9]{40}$/i),
            data: z
              .string()
              .regex(/^0x[\da-f]+$/i)
              .max(256),
            result: z.string().regex(/^0x[\da-f]{64}$/i),
          })
          .strict()
      )
      .max(2)
      .refine((calls) => calls.length === 0 || calls.length === 2),
  })
  .strict();

const AaveOracleEvidenceObservationSchema = z
  .object({
    kind: z.literal('oracle_assessment'),
    provider: z.string().regex(/^aave-v3-(?:ethereum|base)-oracle:(?:collateral|loan)$/),
    status: z.literal('VERIFIED'),
    retrievedAt: z.string().datetime({ offset: true }),
    observedAt: z.string().datetime({ offset: true }),
    maxAgeSeconds: z.number().int().positive(),
    source: z
      .object({
        sourceType: z.literal('evm_rpc'),
        sourceId: z.string().regex(/^aave-v3-(?:ethereum|base)-oracle:(?:collateral|loan)$/),
        endpoint: z.string().url().max(512),
        contractAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
        method: z.literal(ORACLE_SOURCE_METHOD),
        schemaVersion: z.literal(ORACLE_SOURCE_SCHEMA),
        marketId: z.string().min(1).max(256),
        assetIds: z.tuple([z.string().min(1).max(256)]),
      })
      .strict(),
    chain: z
      .object({
        chainId: z.number().int().positive(),
        blockNumber: z.string().regex(/^(0|[1-9][0-9]*)$/),
        blockHash: z.string().regex(/^0x[\da-f]{64}$/i),
        readWindow: z
          .object({
            startBlock: z
              .string()
              .regex(/^(0|[1-9][0-9]*)$/)
              .nullable(),
            endBlock: z
              .string()
              .regex(/^(0|[1-9][0-9]*)$/)
              .nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    rawEvidence: z
      .object({
        locator: z.null(),
        payload: z.string().min(1).max(8_192),
        digestAlgorithm: z.literal('keccak256'),
        digest: z.string().regex(/^0x[\da-f]{64}$/i),
      })
      .strict(),
    verification: z
      .object({
        method: z.literal('chain_state_replay'),
        status: z.literal('passed'),
        reference: z.string().min(1).max(512),
        independent: z.literal(true),
      })
      .passthrough(),
  })
  .passthrough();

export type FetchLike = typeof fetch;

function lower(value: string): string {
  return value.toLowerCase();
}

export function assetId(config: AavePilotConfig, address: string): string {
  return `eip155:${config.chainId}/erc20:${lower(address)}`;
}

export function reserveAssets(config: AavePilotConfig) {
  return [config.collateral.assetAddress, config.loan.assetAddress] as const;
}

export function marketId(config: AavePilotConfig): string {
  const [collateral, loan] = reserveAssets(config);
  return `eip155:${config.chainId}/aave-v3:${config.pool}:${collateral}:${loan}`;
}

function isBaseEndpoint(endpoint: string): boolean {
  return /base\.org|base-mainnet\.g\.alchemy\.com|base\.publicnode\.com/i.test(endpoint);
}

/** Bounded, server-side failure codes for ops diagnostics; never shown to end users. */
type DiagnosticSink = Set<string>;

function recordDiagnostic(sink: DiagnosticSink | undefined, code: string): void {
  if (sink && sink.size < 8) sink.add(code);
}

/**
 * Transient upstream 429s must not fail a whole assessment. Retry exactly once
 * after a bounded backoff, only while the replay deadline allows it, so the
 * retry never amplifies subrequest pressure.
 */
const RPC_RATE_LIMIT_RETRY_DELAY_MS = 400;

async function delayForRateLimitRetry(deadlineAt?: number): Promise<boolean> {
  if (deadlineAt !== undefined && Date.now() + RPC_RATE_LIMIT_RETRY_DELAY_MS >= deadlineAt)
    return false;
  await new Promise((resolve) => setTimeout(resolve, RPC_RATE_LIMIT_RETRY_DELAY_MS));
  return true;
}

async function postRpc(
  endpoint: string,
  method: 'eth_getBlockByNumber' | 'eth_call',
  params: unknown[],
  fetchImpl: FetchLike,
  deadlineAt?: number,
  diagnostics?: DiagnosticSink
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const timeoutMs =
      deadlineAt === undefined ? RPC_TIMEOUT_MS : Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
    if (timeoutMs <= 0) {
      recordDiagnostic(diagnostics, 'BASE_RPC_TIMEOUT');
      throw new Error('AAVE_PILOT_DEADLINE_EXCEEDED');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) {
        if (
          (response.status === 429 || (response.status >= 500 && response.status <= 599)) &&
          attempt === 0
        ) {
          const retried = await delayForRateLimitRetry(deadlineAt);
          if (retried) {
            recordDiagnostic(
              diagnostics,
              isBaseEndpoint(endpoint)
                ? 'BASE_RPC_RATE_LIMITED_RETRY'
                : 'AAVE_PILOT_RPC_RATE_LIMITED_RETRY'
            );
            continue;
          }
        }
        const code =
          response.status === 429
            ? isBaseEndpoint(endpoint)
              ? 'BASE_RPC_RATE_LIMITED'
              : 'AAVE_PILOT_RPC_RATE_LIMITED'
            : isBaseEndpoint(endpoint)
              ? 'BASE_RPC_UNAVAILABLE'
              : 'AAVE_PILOT_RPC_UNAVAILABLE';
        recordDiagnostic(diagnostics, code);
        throw new Error(code);
      }
      const body = await readBoundedResponseText(response, MAX_RPC_RESPONSE_BYTES);
      const parsed: unknown = JSON.parse(body);
      const reply = RpcReplySchema.safeParse(parsed);
      if (!reply.success || reply.data.error || !Object.hasOwn(reply.data, 'result')) {
        recordDiagnostic(diagnostics, 'AAVE_PILOT_RPC_RESPONSE_INVALID');
        throw new Error('AAVE_PILOT_RPC_RESPONSE_INVALID');
      }
      return reply.data.result;
    } catch (error) {
      if (error instanceof Error && /^(BASE|AAVE_PILOT)_/.test(error.message)) throw error;
      const code = isBaseEndpoint(endpoint) ? 'BASE_RPC_TIMEOUT' : 'AAVE_PILOT_RPC_TIMEOUT';
      recordDiagnostic(diagnostics, code);
      throw new Error(code);
    } finally {
      clearTimeout(timeout);
    }
  }
}

type RpcBatchCall = {
  method: 'eth_getBlockByNumber' | 'eth_call';
  params: unknown[];
};

/** Execute independent JSON-RPC calls in bounded batches, preserving result order. */
function isDrpcEndpoint(endpoint: string): boolean {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return hostname === 'drpc.org' || hostname.endsWith('.drpc.org');
  } catch {
    return false;
  }
}

async function postRpcBatch(
  endpoint: string,
  calls: readonly RpcBatchCall[],
  fetchImpl: FetchLike,
  deadlineAt?: number,
  diagnostics?: DiagnosticSink
): Promise<unknown[]> {
  const results: unknown[] = [];
  const batchSize = isDrpcEndpoint(endpoint) ? Math.min(RPC_BATCH_SIZE, 3) : RPC_BATCH_SIZE;
  for (let offset = 0; offset < calls.length; offset += batchSize) {
    const chunk = calls.slice(offset, offset + batchSize);
    for (let attempt = 0; ; attempt++) {
      const timeoutMs =
        deadlineAt === undefined
          ? RPC_TIMEOUT_MS
          : Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
      if (timeoutMs <= 0) {
        recordDiagnostic(diagnostics, 'BASE_RPC_TIMEOUT');
        throw new Error('AAVE_PILOT_DEADLINE_EXCEEDED');
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            chunk.map((call, index) => ({ jsonrpc: '2.0', id: index + 1, ...call }))
          ),
          signal: controller.signal,
        });
        if (!response.ok) {
          if (
            (response.status === 429 || (response.status >= 500 && response.status <= 599)) &&
            attempt === 0
          ) {
            const retried = await delayForRateLimitRetry(deadlineAt);
            if (retried) {
              recordDiagnostic(
                diagnostics,
                isBaseEndpoint(endpoint)
                  ? 'BASE_RPC_RATE_LIMITED_RETRY'
                  : 'AAVE_PILOT_RPC_RATE_LIMITED_RETRY'
              );
              continue;
            }
          }
          const code =
            response.status === 429
              ? isBaseEndpoint(endpoint)
                ? 'BASE_RPC_RATE_LIMITED'
                : 'AAVE_PILOT_RPC_RATE_LIMITED'
              : isBaseEndpoint(endpoint)
                ? 'BASE_RPC_UNAVAILABLE'
                : 'AAVE_PILOT_RPC_UNAVAILABLE';
          recordDiagnostic(diagnostics, code);
          throw new Error(code);
        }
        const body = await readBoundedResponseText(response, MAX_RPC_RESPONSE_BYTES);
        const parsed = RpcBatchReplySchema.safeParse(JSON.parse(body));
        if (
          !parsed.success ||
          parsed.data.length !== chunk.length ||
          parsed.data.some(
            (reply, index) =>
              reply.id !== index + 1 || reply.error !== undefined || !Object.hasOwn(reply, 'result')
          )
        ) {
          recordDiagnostic(diagnostics, 'AAVE_PILOT_RPC_RESPONSE_INVALID');
          throw new Error('AAVE_PILOT_RPC_RESPONSE_INVALID');
        }
        results.push(...parsed.data.map((reply) => reply.result));
        break;
      } catch (error) {
        if (error instanceof Error && /^(BASE|AAVE_PILOT)_/.test(error.message)) throw error;
        const code = isBaseEndpoint(endpoint) ? 'BASE_RPC_TIMEOUT' : 'AAVE_PILOT_RPC_TIMEOUT';
        recordDiagnostic(diagnostics, code);
        throw new Error(code);
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  return results;
}

/** Bounded retry when an independent replay node has not yet synced the pinned block. */
async function readReplayBlock(
  endpoint: string,
  blockTag: string,
  fetchImpl: FetchLike,
  deadlineAt: number | undefined,
  diagnostics?: DiagnosticSink
): Promise<unknown> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const block = await postRpc(
      endpoint,
      'eth_getBlockByNumber',
      [blockTag, false],
      fetchImpl,
      deadlineAt,
      diagnostics
    );
    if (block !== null) return block;
    recordDiagnostic(diagnostics, 'BASE_REPLAY_LAG');
    const remaining = deadlineAt === undefined ? 0 : deadlineAt - Date.now();
    if (attempt === 2 || remaining <= 0) throw new Error('BASE_REPLAY_LAG');
    await new Promise((resolve) => setTimeout(resolve, Math.min(300, remaining)));
  }
  throw new Error('BASE_REPLAY_LAG');
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    throw new Error('AAVE_PILOT_RPC_RESPONSE_TOO_LARGE');
  if (!response.body) {
    const body = await response.text();
    if (new TextEncoder().encode(body).byteLength > maxBytes)
      throw new Error('AAVE_PILOT_RPC_RESPONSE_TOO_LARGE');
    return body;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error('AAVE_PILOT_RPC_RESPONSE_TOO_LARGE');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function decodeConfiguration(result: string): bigint {
  const decoded = decodeFunctionResult({
    abi: AAVE_POOL_CONFIGURATION_ABI,
    functionName: 'getConfiguration',
    data: result as `0x${string}`,
  });
  if (!decoded || typeof decoded.data !== 'bigint')
    throw new Error('AAVE_PILOT_CONFIGURATION_INVALID');
  return decoded.data;
}

function reserveFlags(configuration: bigint) {
  return {
    maxLtvBps: Number(configuration & 0xffffn),
    liquidationThresholdBps: Number((configuration >> 16n) & 0xffffn),
    active: ((configuration >> 56n) & 1n) === 1n,
    frozen: ((configuration >> 57n) & 1n) === 1n,
    borrowingEnabled: ((configuration >> 58n) & 1n) === 1n,
    paused: ((configuration >> 60n) & 1n) === 1n,
  };
}

function validatePilotReserves(
  config: AavePilotConfig,
  payload: z.infer<typeof AaveReserveReplayPayloadSchema>
): boolean {
  const [collateralAsset, loanAsset] = reserveAssets(config);
  const [collateral, loan] = payload.calls;
  if (
    !collateral ||
    !loan ||
    payload.chainId !== config.chainId ||
    payload.schema !== config.reserveSchema ||
    lower(collateral.assetAddress) !== collateralAsset ||
    lower(loan.assetAddress) !== loanAsset ||
    collateral.assetId !== assetId(config, collateralAsset) ||
    loan.assetId !== assetId(config, loanAsset) ||
    lower(collateral.to) !== config.pool ||
    lower(loan.to) !== config.pool
  )
    return false;

  const collateralFlags = reserveFlags(decodeConfiguration(collateral.result));
  const loanFlags = reserveFlags(decodeConfiguration(loan.result));
  return (
    collateralFlags.maxLtvBps > 0 &&
    collateralFlags.maxLtvBps <= 10_000 &&
    collateralFlags.liquidationThresholdBps >= collateralFlags.maxLtvBps &&
    collateralFlags.liquidationThresholdBps <= 10_000 &&
    collateralFlags.active &&
    !collateralFlags.frozen &&
    !collateralFlags.paused &&
    loanFlags.active &&
    !loanFlags.frozen &&
    !loanFlags.paused &&
    loanFlags.borrowingEnabled
  );
}

function expectedSource(config: AavePilotConfig) {
  const [collateral, loan] = reserveAssets(config);
  return {
    sourceType: 'evm_rpc',
    sourceId: config.sourceId,
    endpoint: config.sourceEndpoint,
    contractAddress: config.pool,
    method: SOURCE_METHOD,
    schemaVersion: SOURCE_SCHEMA,
    marketId: marketId(config),
    assetIds: [assetId(config, collateral), assetId(config, loan)],
  };
}

export function aaveOracleAssets(config: AavePilotConfig) {
  return [
    {
      name: 'collateral' as const,
      assetAddress: config.collateral.assetAddress,
      assetId: assetId(config, config.collateral.assetAddress),
      expectedSource: config.collateral.sourceAddress,
      maxAgeSeconds: config.oracleMaxAgeSeconds.collateral,
      feedPolicy: config.feedPolicies.collateral,
      priceCap: undefined,
    },
    {
      name: 'loan' as const,
      assetAddress: config.loan.assetAddress,
      assetId: assetId(config, config.loan.assetAddress),
      expectedSource: config.loan.sourceAddress,
      maxAgeSeconds: config.oracleMaxAgeSeconds.loan,
      feedPolicy: config.feedPolicies.loan,
      priceCap: config.loan.priceCap,
    },
  ];
}

function aaveOraclePriceCall(config: AavePilotConfig) {
  return {
    to: config.oracle as `0x${string}`,
    data: encodeFunctionData({
      abi: AAVE_ORACLE_ABI,
      functionName: 'getAssetsPrices',
      args: [aaveOracleAssets(config).map((asset) => asset.assetAddress as `0x${string}`)],
    }),
  };
}

function aaveOracleBaseCurrencyUnitCall(config: AavePilotConfig) {
  return {
    to: config.oracle as `0x${string}`,
    data: encodeFunctionData({ abi: AAVE_ORACLE_ABI, functionName: 'BASE_CURRENCY_UNIT' }),
  };
}

function aaveFeedDecimalsCall(feedAddress: string) {
  return {
    to: lower(feedAddress) as `0x${string}`,
    data: encodeFunctionData({
      abi: AAVE_AGGREGATOR_DECIMALS_ABI,
      functionName: 'decimals',
    }),
  };
}

export function decodeAaveOracleBaseCurrencyUnit(result: string): bigint {
  const decoded = decodeFunctionResult({
    abi: AAVE_ORACLE_ABI,
    functionName: 'BASE_CURRENCY_UNIT',
    data: result as Hex,
  });
  if (typeof decoded !== 'bigint' || decoded <= 0n || decoded > 10n ** 18n)
    throw new Error('AAVE_PILOT_ORACLE_BASE_UNIT_INVALID');
  return decoded;
}

function decodeAaveFeedDecimals(result: string): number {
  const decoded = decodeFunctionResult({
    abi: AAVE_AGGREGATOR_DECIMALS_ABI,
    functionName: 'decimals',
    data: result as Hex,
  });
  if (typeof decoded !== 'number' || !Number.isInteger(decoded) || decoded < 0 || decoded > 18)
    throw new Error('AAVE_PILOT_ORACLE_DECIMALS_INVALID');
  return decoded;
}

export function usdPriceFromBaseUnit(price: bigint, baseCurrencyUnit: bigint): number {
  if (price <= 0n || baseCurrencyUnit <= 0n) throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
  const whole = price / baseCurrencyUnit;
  const remainder = price % baseCurrencyUnit;
  const value = Number(whole) + Number(remainder) / Number(baseCurrencyUnit);
  if (!Number.isFinite(value) || value <= 0) throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
  return value;
}

function aaveOracleSourceCall(config: AavePilotConfig, assetAddress: string) {
  return {
    to: config.oracle as `0x${string}`,
    data: encodeFunctionData({
      abi: AAVE_ORACLE_ABI,
      functionName: 'getSourceOfAsset',
      args: [assetAddress as `0x${string}`],
    }),
  };
}

export function decodeAaveOraclePrices(result: string): bigint[] {
  const decoded = decodeFunctionResult({
    abi: AAVE_ORACLE_ABI,
    functionName: 'getAssetsPrices',
    data: result as `0x${string}`,
  });
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded.some((price) => price <= 0n))
    throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
  return decoded;
}

function decodeAaveOracleSource(result: string): string {
  const decoded = decodeFunctionResult({
    abi: AAVE_ORACLE_ABI,
    functionName: 'getSourceOfAsset',
    data: result as `0x${string}`,
  });
  if (typeof decoded !== 'string') throw new Error('AAVE_PILOT_ORACLE_SOURCE_INVALID');
  return lower(decoded);
}

function decodeAaveAdapterAggregator(result: string): string {
  const decoded = decodeFunctionResult({
    abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
    functionName: 'ASSET_TO_USD_AGGREGATOR',
    data: result as Hex,
  });
  if (
    typeof decoded !== 'string' ||
    !/^0x[a-f0-9]{40}$/i.test(decoded) ||
    /^0x0{40}$/i.test(decoded)
  )
    throw new Error('AAVE_PILOT_ORACLE_FEED_INVALID');
  return lower(decoded);
}

function aaveAdapterCallData(config: AavePilotConfig) {
  return [
    {
      to: config.loan.sourceAddress,
      data: encodeFunctionData({
        abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
        functionName: 'ASSET_TO_USD_AGGREGATOR',
      }),
    },
    {
      to: config.loan.sourceAddress,
      data: encodeFunctionData({
        abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
        functionName: 'getPriceCap',
      }),
    },
  ];
}

function feedPolicyMatches(
  actual: z.infer<typeof AaveOracleReplayPayloadSchema>['feedPolicy'],
  expected: FeedPolicy
): boolean {
  return (
    actual.provider === expected.provider &&
    actual.description === expected.description &&
    actual.admin === expected.admin &&
    lower(actual.feedAddress) === expected.feedAddress &&
    actual.heartbeatSeconds === expected.heartbeatSeconds &&
    actual.deviationThresholdPercent === expected.deviationThresholdPercent &&
    actual.referenceUrl === expected.referenceUrl &&
    actual.referenceSnapshotDate === expected.referenceSnapshotDate
  );
}

function validateLoanAdapterCalls(
  config: AavePilotConfig,
  asset: ReturnType<typeof aaveOracleAssets>[number],
  payload: z.infer<typeof AaveOracleReplayPayloadSchema>
): void {
  const expectedAdapterCalls = aaveAdapterCallData(config);
  if (
    payload.adapterCalls.length !== expectedAdapterCalls.length ||
    payload.adapterCalls.some(
      (call, index) =>
        lower(call.to) !== lower(expectedAdapterCalls[index]?.to ?? '') ||
        call.data.toLowerCase() !== (expectedAdapterCalls[index]?.data ?? '').toLowerCase()
    )
  )
    throw new Error('AAVE_PILOT_ORACLE_ADAPTER_MISMATCH');
  const decodedCap = decodeFunctionResult({
    abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
    functionName: 'getPriceCap',
    data: (payload.adapterCalls[1]?.result ?? '') as Hex,
  });
  if (
    typeof decodedCap !== 'bigint' ||
    decodedCap <= 0n ||
    (asset.priceCap !== undefined && decodedCap !== asset.priceCap)
  )
    throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
}

export function decodeAaveOracleFeed(
  config: AavePilotConfig,
  result: string,
  asset: ReturnType<typeof aaveOracleAssets>[number],
  payload: z.infer<typeof AaveOracleReplayPayloadSchema>,
  oraclePrice: bigint
): string {
  const expectedFeedSource =
    asset.name === 'collateral'
      ? asset.expectedSource
      : decodeAaveAdapterAggregator(payload.adapterCalls[0]?.result ?? '');
  if (lower(expectedFeedSource) !== lower(asset.feedPolicy.feedAddress))
    throw new Error('AAVE_PILOT_ORACLE_POLICY_MISMATCH');
  if (
    lower(payload.feedSourceAddress) !== expectedFeedSource ||
    lower(payload.feedCall.to) !== expectedFeedSource ||
    lower(payload.feedDescriptionCall.to) !== expectedFeedSource ||
    payload.feedDescriptionCall.data.toLowerCase() !==
      encodeFunctionData({
        abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
        functionName: 'description',
      }).toLowerCase() ||
    payload.feedCall.data.toLowerCase() !==
      encodeFunctionData({
        abi: AAVE_AGGREGATOR_ABI,
        functionName: 'latestRoundData',
      }).toLowerCase() ||
    result.toLowerCase() !== payload.feedCall.result.toLowerCase()
  )
    throw new Error('AAVE_PILOT_ORACLE_FEED_MISMATCH');

  const baseUnitCall = aaveOracleBaseCurrencyUnitCall(config);
  const decimalsCall = aaveFeedDecimalsCall(expectedFeedSource);
  if (
    lower(payload.baseCurrencyUnitCall.to) !== lower(baseUnitCall.to) ||
    payload.baseCurrencyUnitCall.data.toLowerCase() !== baseUnitCall.data.toLowerCase() ||
    lower(payload.feedDecimalsCall.to) !== lower(decimalsCall.to) ||
    payload.feedDecimalsCall.data.toLowerCase() !== decimalsCall.data.toLowerCase()
  )
    throw new Error('AAVE_PILOT_ORACLE_SCALE_MISMATCH');
  const baseCurrencyUnit = decodeAaveOracleBaseCurrencyUnit(payload.baseCurrencyUnitCall.result);
  const feedDecimals = decodeAaveFeedDecimals(payload.feedDecimalsCall.result);
  if (baseCurrencyUnit !== 10n ** BigInt(feedDecimals))
    throw new Error('AAVE_PILOT_ORACLE_SCALE_MISMATCH');

  if (asset.name === 'collateral') {
    if (payload.adapterCalls.length !== 0 || expectedFeedSource !== asset.expectedSource)
      throw new Error('AAVE_PILOT_ORACLE_FEED_MISMATCH');
  } else {
    validateLoanAdapterCalls(config, asset, payload);
  }

  const decoded = decodeFunctionResult({
    abi: AAVE_AGGREGATOR_ABI,
    functionName: 'latestRoundData',
    data: result as Hex,
  });
  const decodedDescription = decodeFunctionResult({
    abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
    functionName: 'description',
    data: payload.feedDescriptionCall.result as Hex,
  });
  const policy = asset.feedPolicy;
  if (
    typeof decodedDescription !== 'string' ||
    decodedDescription !== policy.description ||
    !feedPolicyMatches(payload.feedPolicy, policy)
  )
    throw new Error('AAVE_PILOT_ORACLE_POLICY_MISMATCH');
  const [roundId, answer, startedAt, updatedAt, answeredInRound] = decoded;
  if (
    answer <= 0n ||
    roundId <= 0n ||
    startedAt <= 0n ||
    updatedAt <= 0n ||
    startedAt > updatedAt ||
    answeredInRound < roundId ||
    oraclePrice <= 0n
  )
    throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');

  let expectedPrice = answer;
  if (asset.name === 'loan') {
    const decodedCap = decodeFunctionResult({
      abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
      functionName: 'getPriceCap',
      data: (payload.adapterCalls[1]?.result ?? '') as Hex,
    });
    if (typeof decodedCap !== 'bigint') throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
    expectedPrice = answer < decodedCap ? answer : decodedCap;
  }
  const blockSeconds = BigInt(Date.parse(payload.blockTimestamp) / 1_000);
  if (updatedAt > blockSeconds) throw new Error('AAVE_PILOT_ORACLE_FEED_INVALID');
  if (blockSeconds - updatedAt > BigInt(asset.feedPolicy.heartbeatSeconds))
    throw new Error('AAVE_PILOT_ORACLE_STALE');
  if (oraclePrice !== expectedPrice) throw new Error('AAVE_PILOT_ORACLE_PRICE_MISMATCH');

  const updatedAtSeconds = Number(updatedAt);
  if (!Number.isSafeInteger(updatedAtSeconds)) throw new Error('AAVE_PILOT_ORACLE_FEED_INVALID');
  return new Date(updatedAtSeconds * 1_000).toISOString();
}

function aaveOracleEvidencePayloads(
  config: AavePilotConfig,
  args: {
    blockNumber: string;
    blockHash: string;
    blockTimestamp: string;
    priceCallResult: string;
    baseCurrencyUnitCallResult: string;
    sourceCallResults: Record<'collateral' | 'loan', string>;
    feedCallResults: Record<'collateral' | 'loan', { to: string; result: string }>;
    feedDescriptionCallResults: Record<'collateral' | 'loan', { to: string; result: string }>;
    feedDecimalsCallResults: Record<'collateral' | 'loan', { to: string; result: string }>;
    adapterCallResults: Record<
      'collateral' | 'loan',
      Array<{ to: string; data: string; result: string }>
    >;
  }
) {
  const priceCall = aaveOraclePriceCall(config);
  const baseCurrencyUnitCall = aaveOracleBaseCurrencyUnitCall(config);
  return aaveOracleAssets(config).map((asset) => ({
    schema: config.oracleSchema,
    chainId: config.chainId,
    blockNumber: args.blockNumber,
    blockHash: args.blockHash,
    blockTimestamp: args.blockTimestamp,
    assetId: asset.assetId,
    assetAddress: asset.assetAddress,
    priceCall: { ...priceCall, result: args.priceCallResult },
    baseCurrencyUnitCall: {
      ...baseCurrencyUnitCall,
      result: args.baseCurrencyUnitCallResult,
    },
    sourceCall: {
      ...aaveOracleSourceCall(config, asset.assetAddress),
      result: args.sourceCallResults[asset.name],
    },
    feedSourceAddress:
      asset.name === 'collateral'
        ? asset.expectedSource
        : decodeAaveAdapterAggregator(args.adapterCallResults.loan[0]?.result ?? ''),
    feedPolicy: asset.feedPolicy,
    feedDescriptionCall: {
      to: args.feedDescriptionCallResults[asset.name].to,
      data: encodeFunctionData({
        abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
        functionName: 'description',
      }),
      result: args.feedDescriptionCallResults[asset.name].result,
    },
    feedDecimalsCall: {
      ...aaveFeedDecimalsCall(
        asset.name === 'collateral'
          ? asset.expectedSource
          : decodeAaveAdapterAggregator(args.adapterCallResults.loan[0]?.result ?? '')
      ),
      result: args.feedDecimalsCallResults[asset.name].result,
    },
    feedCall: {
      to: args.feedCallResults[asset.name].to,
      data: encodeFunctionData({ abi: AAVE_AGGREGATOR_ABI, functionName: 'latestRoundData' }),
      result: args.feedCallResults[asset.name].result,
    },
    adapterCalls: args.adapterCallResults[asset.name],
  }));
}

function validAaveOracleObservation(
  config: AavePilotConfig,
  row: z.infer<typeof AaveOracleEvidenceObservationSchema>,
  payload: z.infer<typeof AaveOracleReplayPayloadSchema>,
  asset: ReturnType<typeof aaveOracleAssets>[number],
  nowMs: number
): boolean {
  let observedAt: string;
  try {
    const prices = decodeAaveOraclePrices(payload.priceCall.result);
    const oraclePrice = prices[asset.name === 'collateral' ? 0 : 1];
    const source = decodeAaveOracleSource(payload.sourceCall.result);
    if (oraclePrice === undefined || source !== asset.expectedSource) return false;
    observedAt = decodeAaveOracleFeed(config, payload.feedCall.result, asset, payload, oraclePrice);
  } catch {
    return false;
  }
  const observedMs = Date.parse(observedAt);
  const retrievedMs = Date.parse(row.retrievedAt);
  const priceCall = aaveOraclePriceCall(config);
  return (
    row.source.sourceId === row.provider &&
    row.provider === `${config.oracleProviderPrefix}:${asset.name}` &&
    row.source.endpoint === config.sourceEndpoint &&
    row.source.contractAddress.toLowerCase() === config.oracle &&
    row.source.method === ORACLE_SOURCE_METHOD &&
    row.source.schemaVersion === ORACLE_SOURCE_SCHEMA &&
    row.source.marketId === marketId(config) &&
    JSON.stringify(row.source.assetIds) === JSON.stringify([asset.assetId]) &&
    row.maxAgeSeconds === asset.maxAgeSeconds &&
    row.observedAt === observedAt &&
    Number.isFinite(observedMs) &&
    Number.isFinite(retrievedMs) &&
    retrievedMs >= observedMs &&
    retrievedMs - observedMs <= asset.maxAgeSeconds * 1_000 &&
    observedMs <= nowMs + 30_000 &&
    nowMs - observedMs <= asset.maxAgeSeconds * 1_000 &&
    row.chain.blockNumber === payload.blockNumber &&
    lower(row.chain.blockHash) === lower(payload.blockHash) &&
    row.chain.readWindow?.startBlock === payload.blockNumber &&
    row.chain.readWindow?.endBlock === payload.blockNumber &&
    row.verification.reference === `eip155:${config.chainId}/block/${payload.blockNumber}` &&
    payload.chainId === config.chainId &&
    payload.schema === config.oracleSchema &&
    payload.assetId === asset.assetId &&
    lower(payload.assetAddress) === asset.assetAddress &&
    lower(payload.priceCall.to) === lower(priceCall.to) &&
    payload.priceCall.data.toLowerCase() === priceCall.data.toLowerCase() &&
    lower(payload.sourceCall.to) === config.oracle &&
    payload.sourceCall.data.toLowerCase() ===
      aaveOracleSourceCall(config, asset.assetAddress).data.toLowerCase() &&
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() ===
      row.rawEvidence.digest.toLowerCase()
  );
}

function sameAaveOracleSnapshot(
  first: z.infer<typeof AaveOracleReplayPayloadSchema>,
  second: z.infer<typeof AaveOracleReplayPayloadSchema>
): boolean {
  return (
    first.blockNumber === second.blockNumber &&
    lower(first.blockHash) === lower(second.blockHash) &&
    first.blockTimestamp === second.blockTimestamp &&
    first.priceCall.result.toLowerCase() === second.priceCall.result.toLowerCase() &&
    first.baseCurrencyUnitCall.result.toLowerCase() ===
      second.baseCurrencyUnitCall.result.toLowerCase()
  );
}

async function replayAaveOracleEvidence(
  config: AavePilotConfig,
  first: z.infer<typeof AaveOracleReplayPayloadSchema>,
  payloadByName: Map<string, z.infer<typeof AaveOracleReplayPayloadSchema>>,
  expectedAssets: ReturnType<typeof aaveOracleAssets>,
  fetchImpl: FetchLike,
  blockTag: string,
  deadlineAt?: number,
  diagnostics?: DiagnosticSink
): Promise<boolean> {
  try {
    const priceCall = aaveOraclePriceCall(config);
    const baseCurrencyUnitCall = aaveOracleBaseCurrencyUnitCall(config);
    const calls: RpcBatchCall[] = [
      { method: 'eth_call', params: [{ to: priceCall.to, data: priceCall.data }, blockTag] },
      {
        method: 'eth_call',
        params: [{ to: baseCurrencyUnitCall.to, data: baseCurrencyUnitCall.data }, blockTag],
      },
    ];
    const assetCallOffsets: Array<{ start: number; adapterCount: number }> = [];
    for (const asset of expectedAssets) {
      const payload = payloadByName.get(asset.name);
      if (!payload) throw new Error('AAVE_PILOT_ORACLE_EVIDENCE_INVALID');
      assetCallOffsets.push({ start: calls.length, adapterCount: payload.adapterCalls.length });
      calls.push(
        {
          method: 'eth_call',
          params: [
            { to: config.oracle, data: aaveOracleSourceCall(config, asset.assetAddress).data },
            blockTag,
          ],
        },
        {
          method: 'eth_call',
          params: [
            { to: payload.feedDescriptionCall.to, data: payload.feedDescriptionCall.data },
            blockTag,
          ],
        },
        {
          method: 'eth_call',
          params: [
            { to: payload.feedDecimalsCall.to, data: payload.feedDecimalsCall.data },
            blockTag,
          ],
        },
        {
          method: 'eth_call',
          params: [{ to: payload.feedCall.to, data: payload.feedCall.data }, blockTag],
        },
        ...payload.adapterCalls.map((call) => ({
          method: 'eth_call' as const,
          params: [{ to: call.to, data: call.data }, blockTag],
        }))
      );
    }
    const [block, results] = await Promise.all([
      readReplayBlock(config.replayEndpoint, blockTag, fetchImpl, deadlineAt, diagnostics),
      postRpcBatch(config.replayEndpoint, calls, fetchImpl, deadlineAt, diagnostics),
    ]);
    if (results.length !== calls.length) return false;
    const priceResult = results[0];
    const baseCurrencyUnitResult = results[1];
    const assetResults = expectedAssets.map((asset, index) => {
      const offset = assetCallOffsets[index];
      const payload = payloadByName.get(asset.name);
      if (!offset || !payload) return null;
      const [
        sourceResult,
        feedDescriptionResult,
        feedDecimalsResult,
        feedResult,
        ...adapterResults
      ] = results.slice(offset.start, offset.start + 4 + offset.adapterCount);
      return {
        sourceResult,
        feedDescriptionResult,
        feedDecimalsResult,
        feedResult,
        adapterResults,
      };
    });
    const parsedBlock = z
      .object({ number: z.string(), hash: z.string(), timestamp: z.string() })
      .passthrough()
      .safeParse(block);
    return (
      parsedBlock.success &&
      BigInt(parsedBlock.data.number) === BigInt(first.blockNumber) &&
      lower(parsedBlock.data.hash) === lower(first.blockHash) &&
      Number(BigInt(parsedBlock.data.timestamp)) * 1_000 === Date.parse(first.blockTimestamp) &&
      typeof priceResult === 'string' &&
      priceResult.toLowerCase() === first.priceCall.result.toLowerCase() &&
      typeof baseCurrencyUnitResult === 'string' &&
      baseCurrencyUnitResult.toLowerCase() === first.baseCurrencyUnitCall.result.toLowerCase() &&
      expectedAssets.every((asset, index) => {
        const replay = assetResults[index];
        const payload = payloadByName.get(asset.name);
        return (
          typeof replay?.sourceResult === 'string' &&
          replay.sourceResult.toLowerCase() === payload?.sourceCall.result.toLowerCase() &&
          typeof replay.feedDescriptionResult === 'string' &&
          replay.feedDescriptionResult.toLowerCase() ===
            payload?.feedDescriptionCall.result.toLowerCase() &&
          typeof replay.feedDecimalsResult === 'string' &&
          replay.feedDecimalsResult.toLowerCase() ===
            payload?.feedDecimalsCall.result.toLowerCase() &&
          typeof replay.feedResult === 'string' &&
          replay.feedResult.toLowerCase() === payload?.feedCall.result.toLowerCase() &&
          replay.adapterResults.length === (payload?.adapterCalls.length ?? -1) &&
          replay.adapterResults.every(
            (result, callIndex) =>
              typeof result === 'string' &&
              result.toLowerCase() === payload?.adapterCalls[callIndex]?.result.toLowerCase()
          )
        );
      })
    );
  } catch {
    return false;
  }
}

/** Replay both Aave V3 WETH/USDC oracle reads at their shared pinned block. */
export async function verifyAaveOracleEvidenceSet(
  protocolId: AavePilotProtocolId,
  values: unknown[],
  options: {
    fetchImpl?: FetchLike;
    nowMs?: number;
    deadlineAt?: number;
    diagnostics?: DiagnosticSink;
  } = {}
): Promise<boolean> {
  const config = aaveConfig(protocolId);
  if (values.length !== 2) return false;
  const observations = values.map((value) => AaveOracleEvidenceObservationSchema.safeParse(value));
  const rows: z.infer<typeof AaveOracleEvidenceObservationSchema>[] = [];
  for (const result of observations) {
    if (!result.success) return false;
    rows.push(result.data);
  }
  const nowMs = options.nowMs ?? Date.now();
  const expectedAssets = aaveOracleAssets(config);
  const decoded = rows.map((row) => {
    try {
      return AaveOracleReplayPayloadSchema.safeParse(JSON.parse(row.rawEvidence.payload));
    } catch {
      return { success: false as const };
    }
  });
  const payloads: z.infer<typeof AaveOracleReplayPayloadSchema>[] = [];
  for (const result of decoded) {
    if (!result.success) return false;
    payloads.push(result.data);
  }
  const first = payloads[0];
  if (!first || !payloads[1]) return false;
  const assetsByName = new Map(expectedAssets.map((asset) => [asset.name, asset]));
  const seen = new Set<string>();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const payload = payloads[index];
    if (!row || !payload) return false;
    const name = row.provider.endsWith(':collateral') ? 'collateral' : 'loan';
    const asset = assetsByName.get(name);
    if (!asset || seen.has(name) || !validAaveOracleObservation(config, row, payload, asset, nowMs))
      return false;
    seen.add(name);
  }

  if (seen.size !== expectedAssets.length) return false;
  const second = payloads[1];
  if (!second || !sameAaveOracleSnapshot(first, second)) return false;

  const payloadByName = new Map<string, z.infer<typeof AaveOracleReplayPayloadSchema>>();
  for (const [index, row] of rows.entries()) {
    const payload = payloads[index];
    if (!payload) return false;
    payloadByName.set(row.provider.endsWith(':collateral') ? 'collateral' : 'loan', payload);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const blockTag = `0x${BigInt(first.blockNumber).toString(16)}`;
  return replayAaveOracleEvidence(
    config,
    first,
    payloadByName,
    expectedAssets,
    fetchImpl,
    blockTag,
    options.deadlineAt,
    options.diagnostics
  );
}

export async function verifyAaveEthereumOracleEvidenceSet(
  values: unknown[],
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  return verifyAaveOracleEvidenceSet('aave-v3-ethereum', values, options);
}

export async function verifyAaveBaseOracleEvidenceSet(
  values: unknown[],
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  return verifyAaveOracleEvidenceSet('aave-v3-base', values, options);
}

/** Replay one Aave reserve read against an independent public RPC. */
export async function verifyAavePilotEvidence(
  protocolId: AavePilotProtocolId,
  value: unknown,
  options: {
    fetchImpl?: FetchLike;
    nowMs?: number;
    deadlineAt?: number;
    diagnostics?: DiagnosticSink;
  } = {}
): Promise<boolean> {
  const config = aaveConfig(protocolId);
  const parsedObservation = AaveEvidenceObservationSchema.safeParse(value);
  if (!parsedObservation.success) return false;
  const observation = parsedObservation.data;
  const expected = expectedSource(config);
  const decodedPayload = (() => {
    try {
      return AaveReserveReplayPayloadSchema.safeParse(
        JSON.parse(observation.rawEvidence.payload as string)
      );
    } catch {
      return { success: false as const };
    }
  })();
  if (!decodedPayload.success) return false;
  const payload = decodedPayload.data;
  const nowMs = options.nowMs ?? Date.now();
  const observedMs = Date.parse(payload.blockTimestamp);
  const retrievedMs = Date.parse(observation.retrievedAt);
  if (
    observation.source.sourceType !== expected.sourceType ||
    observation.source.sourceId !== expected.sourceId ||
    observation.source.endpoint !== expected.endpoint ||
    observation.source.contractAddress.toLowerCase() !== expected.contractAddress ||
    observation.source.method !== expected.method ||
    observation.source.schemaVersion !== expected.schemaVersion ||
    observation.source.marketId !== expected.marketId ||
    JSON.stringify(observation.source.assetIds) !== JSON.stringify(expected.assetIds) ||
    !Number.isFinite(observedMs) ||
    !Number.isFinite(retrievedMs) ||
    retrievedMs < observedMs ||
    retrievedMs - observedMs > MAX_AGE_SECONDS * 1_000 ||
    observedMs > nowMs + 30_000 ||
    nowMs - observedMs > MAX_AGE_SECONDS * 1_000 ||
    keccak256(toBytes(observation.rawEvidence.payload)).toLowerCase() !==
      observation.rawEvidence.digest.toLowerCase() ||
    observation.chain.blockNumber !== payload.blockNumber ||
    observation.chain.blockHash.toLowerCase() !== payload.blockHash.toLowerCase() ||
    observation.chain.readWindow?.startBlock !== payload.blockNumber ||
    observation.chain.readWindow?.endBlock !== payload.blockNumber ||
    observation.provider !== config.sourceId ||
    observation.verification.reference !==
      `eip155:${config.chainId}/block/${payload.blockNumber}` ||
    observation.observedAt !== payload.blockTimestamp ||
    payload.calls.some(
      (call, index) =>
        lower(call.to) !== lower(expected.contractAddress as string) ||
        call.data.toLowerCase() !==
          encodeFunctionData({
            abi: AAVE_POOL_CONFIGURATION_ABI,
            functionName: 'getConfiguration',
            args: [call.assetAddress as `0x${string}`],
          }).toLowerCase() ||
        call.assetId !== expected.assetIds[index]
    ) ||
    !validatePilotReserves(config, payload)
  )
    return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const blockTag = `0x${BigInt(payload.blockNumber).toString(16)}`;
  try {
    const [block, results] = await Promise.all([
      readReplayBlock(
        config.replayEndpoint,
        blockTag,
        fetchImpl,
        options.deadlineAt,
        options.diagnostics
      ),
      postRpcBatch(
        config.replayEndpoint,
        payload.calls.map((call) => ({
          method: 'eth_call' as const,
          params: [{ to: call.to, data: call.data }, blockTag],
        })),
        fetchImpl,
        options.deadlineAt,
        options.diagnostics
      ),
    ]);
    const parsedBlock = z
      .object({ number: z.string(), hash: z.string(), timestamp: z.string() })
      .passthrough()
      .safeParse(block);
    if (
      !parsedBlock.success ||
      BigInt(parsedBlock.data.number) !== BigInt(payload.blockNumber) ||
      lower(parsedBlock.data.hash) !== lower(payload.blockHash) ||
      Number(BigInt(parsedBlock.data.timestamp)) * 1_000 !== Date.parse(payload.blockTimestamp)
    )
      return false;

    return results.every(
      (result, index) =>
        typeof result === 'string' &&
        result.toLowerCase() === payload.calls[index]?.result.toLowerCase()
    );
  } catch {
    return false;
  }
}

export async function verifyAaveEthereumPilotEvidence(
  value: unknown,
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  return verifyAavePilotEvidence('aave-v3-ethereum', value, options);
}

export async function verifyAaveBasePilotEvidence(
  value: unknown,
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  return verifyAavePilotEvidence('aave-v3-base', value, options);
}

/**
 * Map the collected RedStone pilot rows to benchmark evidence against the Aave
 * oracle prices; when the RedStone family is unavailable (never on conflict),
 * fall back to the reviewed Kraken 1m completed OHLC candles bound to the same assets.
 */
async function buildAaveBenchmarkEvidence(
  rawRedstoneEvidence: Awaited<ReturnType<typeof collectRedstonePilotEvidence>>,
  args: {
    config: AavePilotConfig;
    aaveOraclePricesUsd: { collateral: number; loan: number };
    fetchImpl: FetchLike;
    nowMs: number;
  }
) {
  const { config, aaveOraclePricesUsd, fetchImpl, nowMs } = args;
  const redstoneBenchmarkEvidence = rawRedstoneEvidence.map((row) => {
    const asset =
      row.dataFeedId === REDSTONE_PILOT_FEEDS.collateral.dataFeedId ? 'collateral' : 'loan';
    const aavePrice = aaveOraclePricesUsd[asset];
    const allowedDeviation = REDSTONE_PILOT_FEEDS[asset].maxDeviationPct;
    const deviationPct =
      row.status === 'VERIFIED' && row.priceUsd !== null
        ? (Math.abs(aavePrice - row.priceUsd) / row.priceUsd) * 100
        : null;
    const conflict = deviationPct !== null && deviationPct > allowedDeviation;
    const observation = {
      ...row.observation,
      verification: {
        ...row.observation.verification,
        status: conflict ? ('failed' as const) : row.observation.verification.status,
        reference:
          conflict && deviationPct !== null
            ? `${row.observation.verification.reference ?? 'redstone-primary-prod'};price-deviation=${deviationPct.toFixed(4)}% exceeds=${allowedDeviation}%`
            : row.observation.verification.reference,
      },
    };
    return {
      ...row,
      observation,
      status: conflict ? ('CONFLICT' as const) : row.status,
      aavePriceUsd: aavePrice,
      deviationPct,
    };
  });
  const redstoneConflict = redstoneBenchmarkEvidence.some((row) => row.status === 'CONFLICT');
  const useKrakenFallback =
    !redstoneConflict && redstoneBenchmarkEvidence.some((row) => row.status !== 'VERIFIED');
  return useKrakenFallback
    ? (
        await collectKrakenAaveBenchmark({
          config,
          aaveOraclePricesUsd,
          fetchImpl,
          nowMs,
        })
      ).map((row) => ({
        ...row,
        aavePriceUsd:
          row.provider === krakenBenchmarkProvider('collateral')
            ? aaveOraclePricesUsd.collateral
            : aaveOraclePricesUsd.loan,
      }))
    : redstoneBenchmarkEvidence;
}

/** Read one exact Aave V3 reserve pair and retain bounded replay data. */
export async function collectAavePilotEvidence(
  protocolId: AavePilotProtocolId,
  options: {
    fetchImpl?: FetchLike;
    now?: () => Date;
    redstone?: Parameters<typeof collectRedstonePilotEvidence>[0];
  } = {}
) {
  const config = aaveConfig(protocolId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadlineAt = Date.now() + AAVE_PILOT_REQUEST_BUDGET_MS;
  const diagnostics: DiagnosticSink = new Set<string>();
  const latestBlockValue = await postRpc(
    config.sourceEndpoint,
    'eth_getBlockByNumber',
    ['latest', false],
    fetchImpl,
    deadlineAt,
    diagnostics
  );
  const latestBlock = z
    .object({ number: z.string().regex(/^0x[\da-f]+$/i) })
    .passthrough()
    .parse(latestBlockValue);
  const latestNumber = BigInt(latestBlock.number);
  const pinDepth = BigInt(config.pinDepthBlocks);
  if (latestNumber <= pinDepth) throw new Error('BASE_RPC_PIN_UNAVAILABLE');
  let blockValue = latestBlockValue;
  if (pinDepth > 0n) {
    const pinnedTag = `0x${(latestNumber - pinDepth).toString(16)}`;
    blockValue = await postRpc(
      config.sourceEndpoint,
      'eth_getBlockByNumber',
      [pinnedTag, false],
      fetchImpl,
      deadlineAt,
      diagnostics
    );
  }
  const block = z
    .object({
      number: z.string().regex(/^0x[\da-f]+$/i),
      hash: z.string().regex(/^0x[\da-f]{64}$/i),
      timestamp: z.string().regex(/^0x[\da-f]+$/i),
    })
    .passthrough()
    .parse(blockValue);
  const blockNumber = BigInt(block.number).toString();
  const blockHash = block.hash.toLowerCase();
  const blockTimestamp = new Date(Number(BigInt(block.timestamp)) * 1_000).toISOString();
  const pool = config.pool as `0x${string}`;
  const assets = reserveAssets(config);
  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
  const oraclePriceCall = aaveOraclePriceCall(config);
  const oracleBaseCurrencyUnitCall = aaveOracleBaseCurrencyUnitCall(config);
  const oracleAssets = aaveOracleAssets(config);
  const adapterCallDefinitions = aaveAdapterCallData(config);
  const redstoneCollectionPromise = collectRedstonePilotEvidence({
    ...options.redstone,
    market: {
      chainId: config.chainId,
      marketId: marketId(config),
      collateralAssetId: assetId(config, config.collateral.assetAddress),
      loanAssetId: assetId(config, config.loan.assetAddress),
    },
    nowMs: options.redstone?.nowMs ?? Date.now(),
  });
  const poolCallDefinitions = assets.map((assetAddress) => ({
    assetId: assetId(config, assetAddress),
    assetAddress,
    to: pool,
    data: encodeFunctionData({
      abi: AAVE_POOL_CONFIGURATION_ABI,
      functionName: 'getConfiguration',
      args: [assetAddress as `0x${string}`],
    }),
  }));
  const oracleSourceCallDefinitions = oracleAssets.map((asset) => ({
    asset,
    ...aaveOracleSourceCall(config, asset.assetAddress),
  }));
  const firstBatchCalls: RpcBatchCall[] = [
    ...poolCallDefinitions.map((call) => ({
      method: 'eth_call' as const,
      params: [{ to: call.to, data: call.data }, blockTag],
    })),
    {
      method: 'eth_call',
      params: [{ to: oraclePriceCall.to, data: oraclePriceCall.data }, blockTag],
    },
    {
      method: 'eth_call',
      params: [
        { to: oracleBaseCurrencyUnitCall.to, data: oracleBaseCurrencyUnitCall.data },
        blockTag,
      ],
    },
    ...oracleSourceCallDefinitions.map((call) => ({
      method: 'eth_call' as const,
      params: [{ to: call.to, data: call.data }, blockTag],
    })),
    ...adapterCallDefinitions.map((call) => ({
      method: 'eth_call' as const,
      params: [{ to: call.to, data: call.data }, blockTag],
    })),
  ];
  const firstResults = await postRpcBatch(
    config.sourceEndpoint,
    firstBatchCalls,
    fetchImpl,
    deadlineAt,
    diagnostics
  );
  const poolCount = poolCallDefinitions.length;
  const oracleSourceOffset = poolCount + 2;
  const adapterOffset = oracleSourceOffset + oracleSourceCallDefinitions.length;
  const calls = poolCallDefinitions.map((call, index) => {
    const result = z
      .string()
      .regex(/^0x[\da-f]{64}$/i)
      .parse(firstResults[index]);
    return { ...call, result: result.toLowerCase() };
  });
  const oraclePriceResult = firstResults[poolCount];
  const oracleBaseCurrencyUnitResult = firstResults[poolCount + 1];
  const oracleSourceResultsRaw = firstResults.slice(oracleSourceOffset, adapterOffset);
  const adapterResultsRaw = firstResults.slice(adapterOffset);
  const oraclePriceCallResult = z
    .string()
    .regex(/^0x[\da-f]+$/i)
    .parse(oraclePriceResult);
  const oraclePrices = decodeAaveOraclePrices(oraclePriceCallResult);
  const oracleBaseCurrencyUnitCallResult = z
    .string()
    .regex(/^0x[\da-f]{64}$/i)
    .parse(oracleBaseCurrencyUnitResult);
  const oracleBaseCurrencyUnit = decodeAaveOracleBaseCurrencyUnit(oracleBaseCurrencyUnitCallResult);
  const oracleSourceCallResults = oracleSourceResultsRaw.map((result, index) => {
    const asset = oracleAssets[index];
    const encodedSource = z
      .string()
      .regex(/^0x[\da-f]{64}$/i)
      .parse(result);
    if (!asset || decodeAaveOracleSource(encodedSource) !== asset.expectedSource)
      throw new Error('AAVE_PILOT_ORACLE_SOURCE_MISMATCH');
    return [asset.name, encodedSource.toLowerCase()] as const;
  });
  const oracleSourceResults = Object.fromEntries(oracleSourceCallResults) as Record<
    'collateral' | 'loan',
    string
  >;
  const loanAdapterCallResults = adapterResultsRaw.map((result, index) => {
    const call = adapterCallDefinitions[index];
    const encodedResult = z
      .string()
      .regex(/^0x[\da-f]{64}$/i)
      .parse(result);
    if (!call) throw new Error('AAVE_PILOT_ORACLE_ADAPTER_INVALID');
    return { ...call, result: encodedResult.toLowerCase() };
  });
  const loanFeedSource = decodeAaveAdapterAggregator(loanAdapterCallResults[0]?.result ?? '');
  const feedCallDefinitions = Object.fromEntries(
    oracleAssets.map((asset) => [
      asset.name,
      {
        to: asset.name === 'collateral' ? asset.expectedSource : loanFeedSource,
        data: encodeFunctionData({ abi: AAVE_AGGREGATOR_ABI, functionName: 'latestRoundData' }),
      },
    ])
  ) as Record<'collateral' | 'loan', { to: string; data: string }>;
  const feedBatchCalls: RpcBatchCall[] = oracleAssets.flatMap((asset) => {
    const call = feedCallDefinitions[asset.name];
    const decimalsCall = aaveFeedDecimalsCall(call.to);
    const descriptionData = encodeFunctionData({
      abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
      functionName: 'description',
    });
    return [
      { method: 'eth_call' as const, params: [{ to: call.to, data: descriptionData }, blockTag] },
      { method: 'eth_call' as const, params: [{ to: call.to, data: call.data }, blockTag] },
      {
        method: 'eth_call' as const,
        params: [{ to: decimalsCall.to, data: decimalsCall.data }, blockTag],
      },
    ];
  });
  const feedResults = await postRpcBatch(
    config.sourceEndpoint,
    feedBatchCalls,
    fetchImpl,
    deadlineAt,
    diagnostics
  );
  const feedReadsRaw = oracleAssets.map((asset, index) => ({
    asset,
    descriptionResult: feedResults[index * 3],
    roundResult: feedResults[index * 3 + 1],
    decimalsResult: feedResults[index * 3 + 2],
  }));
  const feedDescriptionCallResults = Object.fromEntries(
    feedReadsRaw.map(({ asset, descriptionResult, roundResult }) => {
      const encoded = z
        .string()
        .regex(/^0x[\da-f]+$/i)
        .parse(descriptionResult);
      z.string()
        .regex(/^0x[\da-f]+$/i)
        .parse(roundResult);
      return [
        asset.name,
        { to: feedCallDefinitions[asset.name].to, result: encoded.toLowerCase() },
      ];
    })
  ) as Record<'collateral' | 'loan', { to: string; result: string }>;
  const feedCallResults = Object.fromEntries(
    feedReadsRaw.map(({ asset, roundResult }) => {
      const encodedResult = z
        .string()
        .regex(/^0x[\da-f]+$/i)
        .parse(roundResult);
      return [
        asset.name,
        { to: feedCallDefinitions[asset.name].to, result: encodedResult.toLowerCase() },
      ];
    })
  ) as Record<'collateral' | 'loan', { to: string; result: string }>;
  const feedDecimalsCallResults = Object.fromEntries(
    feedReadsRaw.map(({ asset, decimalsResult }) => {
      const encodedResult = z
        .string()
        .regex(/^0x[\da-f]{64}$/i)
        .parse(decimalsResult);
      return [
        asset.name,
        { to: feedCallDefinitions[asset.name].to, result: encodedResult.toLowerCase() },
      ];
    })
  ) as Record<'collateral' | 'loan', { to: string; result: string }>;
  const adapterCallResults = {
    collateral: [],
    loan: loanAdapterCallResults,
  };
  const payload = AaveReserveReplayPayloadSchema.parse({
    schema: config.reserveSchema,
    chainId: config.chainId,
    blockNumber,
    blockHash,
    blockTimestamp,
    calls,
  });
  if (!validatePilotReserves(config, payload)) throw new Error('AAVE_PILOT_RESERVE_UNAVAILABLE');

  const rawPayload = JSON.stringify(payload);
  if (new TextEncoder().encode(rawPayload).byteLength > 8_192)
    throw new Error('AAVE_PILOT_EVIDENCE_TOO_LARGE');
  const retrievedAt = (options.now ?? (() => new Date()))().toISOString();
  const observedMs = Date.parse(blockTimestamp);
  const retrievedMs = Date.parse(retrievedAt);
  if (
    retrievedMs < observedMs ||
    retrievedMs - observedMs > MAX_AGE_SECONDS * 1_000 ||
    observedMs > retrievedMs + 30_000
  )
    throw new Error('AAVE_PILOT_RESERVE_STALE');
  const source = expectedSource(config);
  const chain = {
    chainId: config.chainId,
    blockNumber,
    blockHash,
    readWindow: { startBlock: blockNumber, endBlock: blockNumber },
  };
  const protocolObservation = {
    kind: 'protocol_parameters',
    provider: config.sourceId,
    status: 'VERIFIED',
    retrievedAt,
    maxAgeSeconds: MAX_AGE_SECONDS,
    observedAt: blockTimestamp,
    chain,
    source,
    rawEvidence: {
      locator: null,
      payload: rawPayload,
      digestAlgorithm: 'keccak256',
      digest: keccak256(toBytes(rawPayload)),
    },
    verification: {
      method: 'chain_state_replay',
      status: 'passed',
      reference: `eip155:${config.chainId}/block/${blockNumber}`,
      independent: true,
    },
  };
  const protocolVerificationPromise = verifyAavePilotEvidence(protocolId, protocolObservation, {
    fetchImpl,
    nowMs: retrievedMs,
    deadlineAt,
    diagnostics,
  });

  const oraclePayloads = aaveOracleEvidencePayloads(config, {
    blockNumber,
    blockHash,
    blockTimestamp,
    priceCallResult: oraclePriceCallResult,
    baseCurrencyUnitCallResult: oracleBaseCurrencyUnitCallResult,
    sourceCallResults: oracleSourceResults,
    feedCallResults,
    feedDescriptionCallResults,
    feedDecimalsCallResults,
    adapterCallResults,
  }).map((entry) => AaveOracleReplayPayloadSchema.parse(entry));
  const oracleObservedAt = new Map<string, string>();
  oraclePayloads.forEach((oraclePayload, index) => {
    const asset = oracleAssets[index];
    const oraclePrice = oraclePrices[index];
    if (!asset || oraclePrice === undefined) throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
    const observedAt = decodeAaveOracleFeed(
      config,
      oraclePayload.feedCall.result,
      asset,
      oraclePayload,
      oraclePrice
    );
    const observedMs = Date.parse(observedAt);
    if (
      !Number.isFinite(observedMs) ||
      retrievedMs < observedMs ||
      retrievedMs - observedMs > asset.maxAgeSeconds * 1_000 ||
      observedMs > retrievedMs + 30_000
    )
      throw new Error('AAVE_PILOT_ORACLE_STALE');
    oracleObservedAt.set(asset.name, observedAt);
  });
  const oracleObservations = oraclePayloads.map((oraclePayload, index) => {
    const asset = oracleAssets[index];
    const observedAt = asset ? oracleObservedAt.get(asset.name) : null;
    if (!asset || !observedAt) throw new Error('AAVE_PILOT_ORACLE_SOURCE_INVALID');
    const provider = `${config.oracleProviderPrefix}:${asset.name}` as const;
    const encoded = JSON.stringify(oraclePayload);
    if (new TextEncoder().encode(encoded).byteLength > 8_192)
      throw new Error('AAVE_PILOT_EVIDENCE_TOO_LARGE');
    return {
      kind: 'oracle_assessment' as const,
      provider,
      status: 'VERIFIED' as const,
      retrievedAt,
      observedAt,
      maxAgeSeconds: asset.maxAgeSeconds,
      source: {
        sourceType: 'evm_rpc' as const,
        sourceId: provider,
        endpoint: config.sourceEndpoint,
        contractAddress: config.oracle,
        method: ORACLE_SOURCE_METHOD,
        schemaVersion: ORACLE_SOURCE_SCHEMA,
        marketId: marketId(config),
        assetIds: [asset.assetId],
      },
      chain,
      rawEvidence: {
        locator: null,
        payload: encoded,
        digestAlgorithm: 'keccak256' as const,
        digest: keccak256(toBytes(encoded)),
      },
      verification: {
        method: 'chain_state_replay' as const,
        status: 'passed' as const,
        reference: `eip155:${config.chainId}/block/${blockNumber}`,
        independent: true as const,
      },
    };
  });
  const oracleVerificationPromise = verifyAaveOracleEvidenceSet(protocolId, oracleObservations, {
    fetchImpl,
    nowMs: retrievedMs,
    deadlineAt,
    diagnostics,
  });
  const [verificationPassed, oracleVerificationPassed] = await Promise.all([
    protocolVerificationPromise,
    oracleVerificationPromise,
  ]);
  const rawRedstoneEvidence = await redstoneCollectionPromise;
  const aaveOraclePricesUsd = {
    collateral: usdPriceFromBaseUnit(oraclePrices[0] ?? 0n, oracleBaseCurrencyUnit),
    loan: usdPriceFromBaseUnit(oraclePrices[1] ?? 0n, oracleBaseCurrencyUnit),
  };
  const benchmarkEvidence = await buildAaveBenchmarkEvidence(rawRedstoneEvidence, {
    config,
    aaveOraclePricesUsd,
    fetchImpl,
    nowMs: retrievedMs,
  });
  const oracleEvidence = oracleObservations.map((observation) => ({
    kind: observation.kind,
    provider: observation.provider,
    retrievedAt: observation.retrievedAt,
    observedAt: observation.observedAt,
    source: observation.source,
    rawPayload: observation.rawEvidence.payload,
    payloadLocator: null,
    payloadDigest: observation.rawEvidence.digest,
    maxAgeSeconds: observation.maxAgeSeconds,
    verification: {
      method: 'chain_state_replay' as const,
      status: oracleVerificationPassed ? ('passed' as const) : ('not_attempted' as const),
      reference: oracleVerificationPassed ? observation.verification.reference : null,
      independent: oracleVerificationPassed,
    },
  }));

  const [collateral, loan] = payload.calls;
  if (!collateral || !loan) throw new Error('AAVE_PILOT_CONFIGURATION_INVALID');
  const collateralFlags = reserveFlags(decodeConfiguration(collateral.result));
  const evidence = {
    kind: 'protocol_parameters',
    provider: config.sourceId,
    retrievedAt,
    observedAt: blockTimestamp,
    source,
    rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toBytes(rawPayload)),
    maxAgeSeconds: MAX_AGE_SECONDS,
    verification: {
      method: 'chain_state_replay',
      status: verificationPassed ? 'passed' : 'not_attempted',
      reference: verificationPassed ? `eip155:${config.chainId}/block/${blockNumber}` : null,
      independent: verificationPassed,
    },
  } as const;

  return {
    chain: { chainId: config.chainId, blockNumber, blockHash, blockTimestamp },
    risk: {
      maxLtv: collateralFlags.maxLtvBps / 10_000,
      liquidationLtv: collateralFlags.liquidationThresholdBps / 10_000,
      source: config.sourceId as 'aave-v3-ethereum-pool' | 'aave-v3-base-pool',
      oracleAddress: config.oracle as `0x${string}`,
      marketId: null,
      marketAddress: null,
      collateralVaultAddress: null,
      collateralMarketId: null,
      loanMarketId: null,
      accountNumber: null,
    },
    evidence,
    oracleEvidence,
    benchmarkEvidence,
    aaveOraclePricesUsd,
    diagnostics: [...diagnostics],
  };
}

/** Backward-compatible Ethereum entry point for existing callers and tests. */
export async function collectAaveEthereumPilotEvidence(
  options: {
    fetchImpl?: FetchLike;
    now?: () => Date;
    redstone?: Parameters<typeof collectRedstonePilotEvidence>[0];
  } = {}
) {
  return collectAavePilotEvidence('aave-v3-ethereum', options);
}

export async function collectAaveBasePilotEvidence(
  options: {
    fetchImpl?: FetchLike;
    now?: () => Date;
    redstone?: Parameters<typeof collectRedstonePilotEvidence>[0];
  } = {}
) {
  return collectAavePilotEvidence('aave-v3-base', options);
}
