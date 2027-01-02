import { decodeFunctionResult, encodeFunctionData, keccak256, toBytes, type Hex } from 'viem';
import { z } from 'zod';

import { SPARKLEND_ETHEREUM_MARKET } from '@/lib/lending/multichainEvmLendingProtocols';

import {
  hasRequiredTelegramEvidenceCoverage,
  hasVerifiedTelegramObservationProof,
  TelegramAssessmentEvidenceContractSchema,
  type TelegramAssessmentEvidenceStatus,
  type TelegramAssessmentEvidenceContractV3,
} from './evidence-contract';
import { RETRY_429_BACKOFF_MS } from './http-replay-primitives';

const SOURCE_ENDPOINT =
  process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum.publicnode.com';
const REPLAY_ENDPOINT =
  process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum-rpc.publicnode.com';
const COINBASE_ENDPOINT = 'https://api.coinbase.com/api/v3/brokerage/market/products';
const POOL_PROVIDER_ID = 'sparklend-ethereum-pool';
const SPARK_ORACLE_PROVIDER_PREFIX = 'sparklend-ethereum-oracle:';
const COINBASE_PROVIDER_PREFIX = 'coinbase-public-trades:';
const MARKET_ID = `eip155:1/sparklend:${SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider}:${SPARKLEND_ETHEREUM_MARKET.pool}:${SPARKLEND_ETHEREUM_MARKET.weth}:${SPARKLEND_ETHEREUM_MARKET.usdc}`;
const MAX_PROTOCOL_AGE_SECONDS = 300;
const MAX_SPARK_ORACLE_AGE_SECONDS = 3_600;
const MAX_COINBASE_AGE_SECONDS = 120;
const COINBASE_WINDOW_SECONDS = 120;
const COINBASE_LIMIT = 5;
const COINBASE_SELECTED_TRADES = 3;
const MAX_EVIDENCE_BYTES = 8_192;
const MAX_RPC_RESPONSE_BYTES = 512 * 1_024;
const RPC_BATCH_SIZE = 16;
const SPARK_REQUEST_BUDGET_MS = 12_000;
const RPC_TIMEOUT_MS = 8_000;
const HTTP_TIMEOUT_MS = 4_000;
const CLOCK_SKEW_MS = 30_000;
const USD_BASE_UNIT = 100_000_000n;
const SPARK_WETH9_CODE_HASH = '0xd0a06b12ac47863b5c7be4185c2deaad1c61557033f56c7d4ea74429cbb25e23';

/** Insight policy bounds for independent benchmark comparison, not Spark parameters. */
export const SPARK_ETHEREUM_BENCHMARK_POLICY = {
  collateralDeviationPct: 0.5,
  loanDeviationPct: 0.25,
} as const;

const ASSETS = {
  collateral: {
    address: SPARKLEND_ETHEREUM_MARKET.weth,
    assetId: `eip155:1/erc20:${SPARKLEND_ETHEREUM_MARKET.weth}`,
    symbol: 'WETH',
    source: SPARKLEND_ETHEREUM_MARKET.wethAggorSource,
    sourceKind: 'aggor',
    productId: 'ETH-USD',
    marketId: 'coinbase:spot:ETH-USD:canonical-weth9-1-to-1',
    deviationThresholdPct: SPARK_ETHEREUM_BENCHMARK_POLICY.collateralDeviationPct,
  },
  loan: {
    address: SPARKLEND_ETHEREUM_MARKET.usdc,
    assetId: `eip155:1/erc20:${SPARKLEND_ETHEREUM_MARKET.usdc}`,
    symbol: 'USDC',
    source: SPARKLEND_ETHEREUM_MARKET.usdcFixedPriceSource,
    sourceKind: 'fixed-price',
    productId: 'USDC-USD',
    marketId: 'coinbase:spot:USDC-USD',
    deviationThresholdPct: SPARK_ETHEREUM_BENCHMARK_POLICY.loanDeviationPct,
  },
} as const;

type SparkAsset = keyof typeof ASSETS;
type FetchLike = typeof fetch;
type RpcCall = {
  method: 'eth_call' | 'eth_getCode';
  to: string;
  data: string | null;
  result: string;
};

const ADDRESSES_PROVIDER_ABI = [
  {
    type: 'function',
    name: 'getPool',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'getPriceOracle',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'getMarketId',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

const POOL_ABI = [
  {
    type: 'function',
    name: 'getReservesList',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address[]' }],
  },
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

const ORACLE_ABI = [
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

const AGGOR_ABI = [
  {
    type: 'function',
    name: 'latestAnswer',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'int256' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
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
  {
    type: 'function',
    name: 'getAgeThreshold',
    stateMutability: 'pure',
    inputs: [],
    outputs: [{ name: '', type: 'uint32' }],
  },
  {
    type: 'function',
    name: 'getAggregatedOracleValue',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'value', type: 'uint256' },
      { name: 'goodOraclesCount', type: 'uint8' },
    ],
  },
] as const;

const FIXED_PRICE_ORACLE_ABI = [
  {
    type: 'function',
    name: 'latestAnswer',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'int256' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'pure',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

const JsonRpcReplySchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.number().int().positive(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number().int(), message: z.string().max(1_000) })
      .strict()
      .optional(),
  })
  .strict();

const RpcCallSchema = z
  .object({
    method: z.enum(['eth_call', 'eth_getCode']),
    to: z.string().regex(/^0x[a-f0-9]{40}$/i),
    data: z
      .string()
      .regex(/^0x[a-f0-9]*$/i)
      .nullable(),
    result: z
      .string()
      .regex(/^0x[a-f0-9]*$/i)
      .max(8_000),
  })
  .strict();

const BlockFieldsSchema = z
  .object({
    chainId: z.literal(1),
    blockNumber: z.string().regex(/^(0|[1-9][0-9]*)$/),
    blockHash: z.string().regex(/^0x[\da-f]{64}$/i),
    blockTimestamp: z.string().datetime({ offset: true }),
  })
  .strict();

const SparkPoolReplayPayloadSchema = BlockFieldsSchema.extend({
  schema: z.literal('insight.sparklend-ethereum-pool-evidence.v1'),
  calls: z.array(RpcCallSchema).length(6),
}).strict();

const SparkOracleReplayPayloadSchema = BlockFieldsSchema.extend({
  schema: z.literal('insight.sparklend-ethereum-oracle-evidence.v1'),
  asset: z.enum(['collateral', 'loan']),
  sourceKind: z.enum(['aggor', 'fixed-price']),
  calls: z.array(RpcCallSchema).min(5).max(9),
}).strict();

const CoinbaseTradeSchema = z
  .object({
    trade_id: z.string().min(1).max(128),
    product_id: z.string().min(1).max(32),
    price: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
    size: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
    time: z.string().datetime({ offset: true }),
    side: z.string().max(32).optional(),
    exchange: z.string().max(80).optional(),
  })
  .passthrough();

const CoinbaseApiResponseSchema = z
  .object({
    trades: z.array(CoinbaseTradeSchema).max(COINBASE_LIMIT),
    best_bid: z.string().optional(),
    best_ask: z.string().optional(),
  })
  .passthrough();

const CoinbaseEvidencePayloadSchema = z
  .object({
    schema: z.literal('insight.coinbase-public-trades-evidence.v1'),
    productId: z.enum(['ETH-USD', 'USDC-USD']),
    start: z.string().regex(/^(0|[1-9][0-9]*)$/),
    end: z.string().regex(/^(0|[1-9][0-9]*)$/),
    limit: z.literal(COINBASE_LIMIT),
    selectedTrades: z.array(CoinbaseTradeSchema).max(COINBASE_SELECTED_TRADES),
    responseRaw: z.string().min(2).max(MAX_EVIDENCE_BYTES),
  })
  .strict();

function lower(value: string): string {
  return value.toLowerCase();
}

function assetId(asset: SparkAsset): string {
  return ASSETS[asset].assetId;
}

function blockReference(blockNumber: string): string {
  return `eip155:1/block/${blockNumber}`;
}

function rpcCall(
  to: string,
  data: Hex,
  method: 'eth_call' | 'eth_getCode' = 'eth_call'
): Omit<RpcCall, 'result'> {
  return { method, to: lower(to), data: method === 'eth_call' ? data : null };
}

function poolCallDefinitions(): Omit<RpcCall, 'result'>[] {
  const provider = SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider;
  const pool = SPARKLEND_ETHEREUM_MARKET.pool;
  return [
    rpcCall(provider, encodeFunctionData({ abi: ADDRESSES_PROVIDER_ABI, functionName: 'getPool' })),
    rpcCall(
      provider,
      encodeFunctionData({ abi: ADDRESSES_PROVIDER_ABI, functionName: 'getPriceOracle' })
    ),
    rpcCall(
      provider,
      encodeFunctionData({ abi: ADDRESSES_PROVIDER_ABI, functionName: 'getMarketId' })
    ),
    rpcCall(pool, encodeFunctionData({ abi: POOL_ABI, functionName: 'getReservesList' })),
    rpcCall(
      pool,
      encodeFunctionData({
        abi: POOL_ABI,
        functionName: 'getConfiguration',
        args: [SPARKLEND_ETHEREUM_MARKET.weth],
      })
    ),
    rpcCall(
      pool,
      encodeFunctionData({
        abi: POOL_ABI,
        functionName: 'getConfiguration',
        args: [SPARKLEND_ETHEREUM_MARKET.usdc],
      })
    ),
  ];
}

function oracleCallDefinitions(asset: SparkAsset): Omit<RpcCall, 'result'>[] {
  const assetAddress = ASSETS[asset].address;
  const oracle = SPARKLEND_ETHEREUM_MARKET.oracle;
  const source = ASSETS[asset].source;
  const sourceAbi = asset === 'collateral' ? AGGOR_ABI : FIXED_PRICE_ORACLE_ABI;
  const calls = [
    rpcCall(
      oracle,
      encodeFunctionData({
        abi: ORACLE_ABI,
        functionName: 'getAssetsPrices',
        args: [[SPARKLEND_ETHEREUM_MARKET.weth, SPARKLEND_ETHEREUM_MARKET.usdc]],
      })
    ),
    rpcCall(oracle, encodeFunctionData({ abi: ORACLE_ABI, functionName: 'BASE_CURRENCY_UNIT' })),
    rpcCall(
      oracle,
      encodeFunctionData({
        abi: ORACLE_ABI,
        functionName: 'getSourceOfAsset',
        args: [assetAddress],
      })
    ),
    rpcCall(source, encodeFunctionData({ abi: sourceAbi, functionName: 'latestAnswer' })),
    rpcCall(source, encodeFunctionData({ abi: sourceAbi, functionName: 'decimals' })),
  ];
  if (asset === 'collateral') {
    calls.push(
      rpcCall(source, encodeFunctionData({ abi: AGGOR_ABI, functionName: 'latestRoundData' })),
      rpcCall(source, encodeFunctionData({ abi: AGGOR_ABI, functionName: 'getAgeThreshold' })),
      rpcCall(
        source,
        encodeFunctionData({ abi: AGGOR_ABI, functionName: 'getAggregatedOracleValue' })
      ),
      rpcCall(SPARKLEND_ETHEREUM_MARKET.weth, '0x', 'eth_getCode')
    );
  } else {
    calls.push(rpcCall(source, '0x', 'eth_getCode'));
  }
  return calls;
}

function rpcParams(call: Omit<RpcCall, 'result'>, blockTag: string): unknown[] {
  return call.method === 'eth_call'
    ? [{ to: call.to, data: call.data }, blockTag]
    : [call.to, blockTag];
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    throw new Error('SPARK_EVIDENCE_RESPONSE_TOO_LARGE');
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes)
      throw new Error('SPARK_EVIDENCE_RESPONSE_TOO_LARGE');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error('SPARK_EVIDENCE_RESPONSE_TOO_LARGE');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function rpcRequest(
  endpoint: string,
  request: { jsonrpc: '2.0'; id: number; method: string; params: unknown[] },
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<unknown> {
  const timeoutMs = Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error('SPARK_EVIDENCE_DEADLINE_EXCEEDED');
  const post = () => {
    const attemptMs = Math.max(Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now()), 1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptMs);
    return fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
  };
  try {
    // Transient upstream 429 no longer fails a whole replay: retry exactly once
    // after a bounded backoff while the deadline allows. 429 means the request
    // never executed, so comparison semantics are unchanged.
    let response = await post();
    if (response.status === 429 && deadlineAt - Date.now() > RETRY_429_BACKOFF_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
      response = await post();
    }
    if (!response.ok) throw new Error('SPARK_EVIDENCE_RPC_UNAVAILABLE');
    const raw: unknown = JSON.parse(await readBoundedText(response, MAX_RPC_RESPONSE_BYTES));
    const parsed = JsonRpcReplySchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== request.id || parsed.data.error)
      throw new Error('SPARK_EVIDENCE_RPC_RESPONSE_INVALID');
    return parsed.data.result;
  } catch {
    throw new Error('SPARK_EVIDENCE_RPC_UNAVAILABLE');
  }
}

function isDrpcEndpoint(endpoint: string): boolean {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return hostname === 'drpc.org' || hostname.endsWith('.drpc.org');
  } catch {
    return false;
  }
}

async function rpcBatchChunk(
  endpoint: string,
  calls: Omit<RpcCall, 'result'>[],
  blockTag: string,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<RpcCall[]> {
  const requests = calls.map((call, index) => ({
    jsonrpc: '2.0' as const,
    id: index + 1,
    method: call.method,
    params: rpcParams(call, blockTag),
  }));
  const timeoutMs = Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error('SPARK_EVIDENCE_DEADLINE_EXCEEDED');
  const post = () => {
    const attemptMs = Math.max(Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now()), 1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptMs);
    return fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requests),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
  };
  try {
    // Bounded single retry on transient 429, mirroring rpcRequest above.
    let response = await post();
    if (
      (response.status === 429 || (response.status >= 500 && response.status <= 599)) &&
      deadlineAt - Date.now() > RETRY_429_BACKOFF_MS
    ) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
      response = await post();
    }
    if (!response.ok) throw new Error('SPARK_EVIDENCE_RPC_UNAVAILABLE');
    const raw: unknown = JSON.parse(await readBoundedText(response, MAX_RPC_RESPONSE_BYTES));
    const parsed = z.array(JsonRpcReplySchema).length(requests.length).safeParse(raw);
    if (!parsed.success) throw new Error('SPARK_EVIDENCE_RPC_RESPONSE_INVALID');
    const byId = new Map<number, z.infer<typeof JsonRpcReplySchema>>();
    for (const item of parsed.data) {
      if (byId.has(item.id) || item.error || !Object.hasOwn(item, 'result'))
        throw new Error('SPARK_EVIDENCE_RPC_RESPONSE_INVALID');
      byId.set(item.id, item);
    }
    return calls.map((call, index) => {
      const reply = byId.get(index + 1);
      if (!reply || typeof reply.result !== 'string' || !/^0x[\da-f]*$/i.test(reply.result))
        throw new Error('SPARK_EVIDENCE_RPC_RESPONSE_INVALID');
      return { ...call, result: reply.result.toLowerCase() };
    });
  } catch {
    throw new Error('SPARK_EVIDENCE_RPC_UNAVAILABLE');
  }
}

async function rpcBatch(
  endpoint: string,
  calls: Omit<RpcCall, 'result'>[],
  blockTag: string,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<RpcCall[]> {
  // Free public RPC plans (e.g. drpc) cap batches at 3 and large batches can
  // exceed a 24 KB body; send bounded chunks of <= 16 and preserve order.
  const batchSize = isDrpcEndpoint(endpoint) ? 3 : RPC_BATCH_SIZE;
  const merged: RpcCall[] = [];
  for (let offset = 0; offset < calls.length; offset += batchSize) {
    const chunk = await rpcBatchChunk(
      endpoint,
      calls.slice(offset, offset + batchSize),
      blockTag,
      fetchImpl,
      deadlineAt
    );
    merged.push(...chunk);
  }
  return merged;
}

function decoded<T>(abi: readonly unknown[], functionName: string, call: RpcCall): T {
  return decodeFunctionResult({
    abi,
    functionName,
    data: call.result as Hex,
  }) as T;
}

function addressWord(call: RpcCall): string {
  const result = call.result;
  if (!/^0x0{24}[a-f\d]{40}$/i.test(result)) throw new Error('SPARK_ADDRESS_INVALID');
  return `0x${result.slice(-40).toLowerCase()}`;
}

function configurationWord(call: RpcCall): bigint {
  if (!/^0x[a-f\d]{64}$/i.test(call.result)) throw new Error('SPARK_CONFIGURATION_INVALID');
  return BigInt(call.result);
}

function runtimeCodeHash(value: string): string {
  if (!/^0x(?:[a-f\d]{2})*$/i.test(value)) throw new Error('SPARK_RUNTIME_CODE_INVALID');
  return keccak256(value as Hex).toLowerCase();
}

function bit(value: bigint, start: number, width = 1): bigint {
  return (value >> BigInt(start)) & ((1n << BigInt(width)) - 1n);
}

function parsePoolPayload(value: unknown) {
  const payload = SparkPoolReplayPayloadSchema.parse(value);
  const definitions = poolCallDefinitions();
  if (
    payload.calls.some(
      (call, index) =>
        call.method !== 'eth_call' ||
        lower(call.to) !== lower(definitions[index]?.to ?? '') ||
        call.data?.toLowerCase() !== definitions[index]?.data?.toLowerCase()
    )
  ) {
    throw new Error('SPARK_POOL_CALL_IDENTITY_MISMATCH');
  }
  if (
    addressWord(payload.calls[0]!) !== SPARKLEND_ETHEREUM_MARKET.pool ||
    addressWord(payload.calls[1]!) !== SPARKLEND_ETHEREUM_MARKET.oracle ||
    decoded<string>(ADDRESSES_PROVIDER_ABI, 'getMarketId', payload.calls[2]!) !== 'Spark Protocol'
  ) {
    throw new Error('SPARK_POOL_DEPLOYMENT_MISMATCH');
  }
  const reserves = decoded<readonly string[]>(POOL_ABI, 'getReservesList', payload.calls[3]!);
  if (
    !reserves.some((item) => lower(item) === SPARKLEND_ETHEREUM_MARKET.weth) ||
    !reserves.some((item) => lower(item) === SPARKLEND_ETHEREUM_MARKET.usdc)
  ) {
    throw new Error('SPARK_RESERVE_PAIR_MISMATCH');
  }
  const collateral = configurationWord(payload.calls[4]!);
  const loan = configurationWord(payload.calls[5]!);
  const maxLtvBps = bit(collateral, 0, 16);
  const liquidationLtvBps = bit(collateral, 16, 16);
  if (
    maxLtvBps <= 0n ||
    maxLtvBps >= 10_000n ||
    liquidationLtvBps < maxLtvBps ||
    liquidationLtvBps > 10_000n ||
    bit(collateral, 56) !== 1n ||
    bit(collateral, 57) !== 0n ||
    bit(collateral, 60) !== 0n ||
    bit(loan, 56) !== 1n ||
    bit(loan, 57) !== 0n ||
    bit(loan, 58) !== 1n ||
    bit(loan, 60) !== 0n
  ) {
    throw new Error('SPARK_RESERVE_CONFIGURATION_INVALID');
  }
  return {
    maxLtv: Number(maxLtvBps) / 10_000,
    liquidationLtv: Number(liquidationLtvBps) / 10_000,
    source: 'sparklend-live' as const,
    oracleAddress: SPARKLEND_ETHEREUM_MARKET.oracle,
    marketId: null,
    marketAddress: null,
    collateralVaultAddress: null,
    collateralMarketId: null,
    loanMarketId: null,
    accountNumber: null,
  };
}

function parseOraclePayload(value: unknown) {
  const payload = SparkOracleReplayPayloadSchema.parse(value);
  const asset = payload.asset;
  const policy = ASSETS[asset];
  const definitions = oracleCallDefinitions(asset);
  if (
    payload.sourceKind !== policy.sourceKind ||
    payload.calls.length !== definitions.length ||
    payload.calls.some(
      (call, index) =>
        call.method !== definitions[index]?.method ||
        lower(call.to) !== lower(definitions[index]?.to ?? '') ||
        call.data?.toLowerCase() !== definitions[index]?.data?.toLowerCase()
    )
  ) {
    throw new Error('SPARK_ORACLE_CALL_IDENTITY_MISMATCH');
  }
  if (
    addressWord(payload.calls[2]!) !== policy.source ||
    BigInt(decoded<bigint>(ORACLE_ABI, 'BASE_CURRENCY_UNIT', payload.calls[1]!)) !== USD_BASE_UNIT
  ) {
    throw new Error('SPARK_ORACLE_SOURCE_MISMATCH');
  }
  const prices = decoded<readonly bigint[]>(ORACLE_ABI, 'getAssetsPrices', payload.calls[0]!);
  const oraclePrice = prices[asset === 'collateral' ? 0 : 1];
  const answer = decoded<bigint>(
    asset === 'collateral' ? AGGOR_ABI : FIXED_PRICE_ORACLE_ABI,
    'latestAnswer',
    payload.calls[3]!
  );
  const decimals = decoded<number>(
    asset === 'collateral' ? AGGOR_ABI : FIXED_PRICE_ORACLE_ABI,
    'decimals',
    payload.calls[4]!
  );
  if (
    oraclePrice === undefined ||
    oraclePrice <= 0n ||
    answer <= 0n ||
    answer !== oraclePrice ||
    decimals !== 8
  ) {
    throw new Error('SPARK_ORACLE_PRICE_INVALID');
  }

  let observedAt = payload.blockTimestamp;
  let sourcePrice = Number(answer) / Number(USD_BASE_UNIT);
  let maxAgeSeconds = MAX_PROTOCOL_AGE_SECONDS;
  if (asset === 'collateral') {
    const [roundId, roundAnswer, startedAt, updatedAt, answeredInRound] = decoded<
      readonly [bigint, bigint, bigint, bigint, bigint]
    >(AGGOR_ABI, 'latestRoundData', payload.calls[5]!);
    const ageThreshold = decoded<bigint>(AGGOR_ABI, 'getAgeThreshold', payload.calls[6]!);
    const [aggregatedPrice, goodOraclesCount] = decoded<readonly [bigint, number]>(
      AGGOR_ABI,
      'getAggregatedOracleValue',
      payload.calls[7]!
    );
    const blockSeconds = BigInt(Date.parse(payload.blockTimestamp) / 1_000);
    const maxAge = Math.min(Number(ageThreshold), MAX_SPARK_ORACLE_AGE_SECONDS);
    if (
      roundId <= 0n ||
      roundAnswer !== answer ||
      startedAt <= 0n ||
      updatedAt <= 0n ||
      startedAt > updatedAt ||
      answeredInRound < roundId ||
      updatedAt > blockSeconds ||
      blockSeconds - updatedAt > BigInt(maxAge) ||
      ageThreshold <= 0n ||
      aggregatedPrice !== answer ||
      goodOraclesCount < 2
    ) {
      throw new Error('SPARK_AGGOR_FRESHNESS_OR_QUORUM_INVALID');
    }
    const wethRuntimeCodeHash = payload.calls[8]?.result;
    if (!wethRuntimeCodeHash || wethRuntimeCodeHash.toLowerCase() !== SPARK_WETH9_CODE_HASH) {
      throw new Error('SPARK_WETH_CANONICAL_WRAPPER_INVALID');
    }
    observedAt = new Date(Number(updatedAt) * 1_000).toISOString();
    maxAgeSeconds = maxAge;
    sourcePrice = Number(roundAnswer) / Number(USD_BASE_UNIT);
  } else {
    const codeHash = payload.calls[5]?.result;
    if (
      !codeHash ||
      codeHash.toLowerCase() !== SPARK_USDC_FIXED_PRICE_CODE_HASH ||
      answer !== USD_BASE_UNIT
    ) {
      throw new Error('SPARK_USDC_FIXED_PRICE_SOURCE_INVALID');
    }
  }
  return { asset, oraclePrice: sourcePrice, observedAt, maxAgeSeconds };
}

function sourceEvidenceRow(args: {
  kind: 'protocol_parameters' | 'oracle_assessment';
  provider: string;
  retrievedAt: string;
  observedAt: string;
  maxAgeSeconds: number;
  contractAddress: string;
  method: string;
  schemaVersion: string;
  assetIds: string[];
  rawPayload: string;
  replayPassed: boolean;
}) {
  return {
    kind: args.kind,
    provider: args.provider,
    retrievedAt: args.retrievedAt,
    observedAt: args.observedAt,
    source: {
      sourceType: 'evm_rpc',
      sourceId: args.provider,
      endpoint: SOURCE_ENDPOINT,
      contractAddress: args.contractAddress,
      method: args.method,
      schemaVersion: args.schemaVersion,
      marketId: MARKET_ID,
      assetIds: args.assetIds,
    },
    rawPayload: args.rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toBytes(args.rawPayload)),
    maxAgeSeconds: args.maxAgeSeconds,
    verification: {
      method: 'chain_state_replay',
      status: args.replayPassed ? ('passed' as const) : ('failed' as const),
      reference: args.replayPassed
        ? `${blockReference(JSON.parse(args.rawPayload).blockNumber as string)}; replay=matched`
        : `unavailable:chain_replay_failed; ${blockReference(JSON.parse(args.rawPayload).blockNumber as string)}`,
      independent: true,
    },
  };
}

function unavailableCoinbaseEvidence(
  asset: SparkAsset,
  retrievedAt: string,
  reason: string,
  endpoint: string
) {
  const policy = ASSETS[asset];
  const provider = `${COINBASE_PROVIDER_PREFIX}${asset}`;
  return {
    status: 'UNAVAILABLE' as const,
    priceUsd: null,
    evidence: {
      kind: 'oracle_assessment' as const,
      provider,
      retrievedAt,
      observedAt: null,
      source: {
        sourceType: 'http_api' as const,
        sourceId: provider,
        endpoint,
        contractAddress: null,
        method: 'GET public market trades; bounded Unix time window',
        schemaVersion: 'coinbase-public-market-trades-v1',
        marketId: policy.marketId,
        assetIds: [assetId(asset)],
      },
      rawPayload: null,
      payloadLocator: null,
      payloadDigest: null,
      maxAgeSeconds: MAX_COINBASE_AGE_SECONDS,
      verification: {
        method: 'api_payload_replay' as const,
        status: 'not_attempted' as const,
        reference: `unavailable:${reason}`,
        independent: true,
      },
    },
  };
}

function coinbaseEndpoint(productId: string, start: number, end: number): string {
  const query = new URLSearchParams({
    limit: String(COINBASE_LIMIT),
    start: String(start),
    end: String(end),
  });
  return `${COINBASE_ENDPOINT}/${productId}/ticker?${query.toString()}`;
}

function median(values: number[]): number {
  if (values.length !== 3 || values.some((value) => !Number.isFinite(value) || value <= 0))
    throw new Error('SPARK_COINBASE_MEDIAN_INVALID');
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[1]!;
}

async function collectCoinbaseEvidence(
  asset: SparkAsset,
  blockTimestamp: string,
  oraclePrice: number,
  options: { fetchImpl: FetchLike; deadlineAt: number; nowMs?: number }
) {
  const policy = ASSETS[asset];
  const retrievedAt = () => new Date(options.nowMs ?? Date.now()).toISOString();
  const blockSeconds = Math.floor(Date.parse(blockTimestamp) / 1_000);
  const start = Math.max(0, blockSeconds - COINBASE_WINDOW_SECONDS);
  const end = blockSeconds + 30;
  const endpoint = coinbaseEndpoint(policy.productId, start, end);
  const timeoutMs = Math.min(HTTP_TIMEOUT_MS, options.deadlineAt - Date.now());
  if (timeoutMs <= 0)
    return unavailableCoinbaseEvidence(asset, retrievedAt(), 'deadline_exceeded', endpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let responseRaw: string;
  try {
    // Bounded single retry on transient 429 while the deadline allows.
    let response = await options.fetchImpl(endpoint, { signal: controller.signal });
    if (response.status === 429 && options.deadlineAt - Date.now() > RETRY_429_BACKOFF_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
      response = await options.fetchImpl(endpoint, { signal: controller.signal });
    }
    if (!response.ok) throw new Error('COINBASE_UNAVAILABLE');
    responseRaw = await readBoundedText(response, MAX_EVIDENCE_BYTES);
  } catch {
    return unavailableCoinbaseEvidence(asset, retrievedAt(), 'market_api_unavailable', endpoint);
  } finally {
    clearTimeout(timer);
  }

  let response: z.infer<typeof CoinbaseApiResponseSchema>;
  try {
    response = CoinbaseApiResponseSchema.parse(JSON.parse(responseRaw));
  } catch {
    return unavailableCoinbaseEvidence(asset, retrievedAt(), 'market_payload_invalid', endpoint);
  }
  const trades = response.trades
    .filter((trade) => trade.product_id === policy.productId)
    .filter((trade) => {
      const seconds = Math.floor(Date.parse(trade.time) / 1_000);
      return seconds >= start && seconds <= end && Number(trade.price) > 0;
    })
    .sort(
      (left, right) =>
        Date.parse(right.time) - Date.parse(left.time) ||
        left.trade_id.localeCompare(right.trade_id)
    )
    .slice(0, COINBASE_SELECTED_TRADES);
  const envelope = CoinbaseEvidencePayloadSchema.safeParse({
    schema: 'insight.coinbase-public-trades-evidence.v1',
    productId: policy.productId,
    start: String(start),
    end: String(end),
    limit: COINBASE_LIMIT,
    selectedTrades: trades,
    responseRaw,
  });
  if (!envelope.success) {
    return unavailableCoinbaseEvidence(asset, retrievedAt(), 'market_payload_oversized', endpoint);
  }
  const rawPayload = JSON.stringify(envelope.data);
  if (new TextEncoder().encode(rawPayload).byteLength > MAX_EVIDENCE_BYTES) {
    return unavailableCoinbaseEvidence(asset, retrievedAt(), 'market_payload_oversized', endpoint);
  }
  if (trades.length < COINBASE_SELECTED_TRADES) {
    const observedAt = trades[0]?.time ?? null;
    return {
      ...unavailableCoinbaseEvidence(asset, retrievedAt(), 'trade_quorum_missing', endpoint),
      evidence: {
        ...unavailableCoinbaseEvidence(asset, retrievedAt(), 'trade_quorum_missing', endpoint)
          .evidence,
        observedAt,
        rawPayload,
        payloadDigest: keccak256(toBytes(rawPayload)),
      },
    };
  }

  const replayPassed = await replayCoinbase(
    asset,
    envelope.data,
    options.fetchImpl,
    options.deadlineAt
  );
  const retrieved = retrievedAt();
  const observedAt = trades[0]!.time;
  const benchmarkPrice = median(trades.map((trade) => Number(trade.price)));
  const deviationPct = (Math.abs(oraclePrice - benchmarkPrice) / benchmarkPrice) * 100;
  const stale = Date.parse(retrieved) - Date.parse(observedAt) > MAX_COINBASE_AGE_SECONDS * 1_000;
  const tradeIds = trades.map((trade) => trade.trade_id).sort();
  const provider = `${COINBASE_PROVIDER_PREFIX}${asset}`;
  if (!replayPassed) {
    const unavailable = unavailableCoinbaseEvidence(
      asset,
      retrieved,
      'trade_replay_failed',
      endpoint
    );
    return {
      status: 'UNAVAILABLE' as const,
      priceUsd: null,
      evidence: {
        ...unavailable.evidence,
        observedAt,
        rawPayload,
        payloadLocator: endpoint,
        payloadDigest: keccak256(toBytes(rawPayload)),
        verification: {
          method: 'api_payload_replay' as const,
          status: 'failed' as const,
          reference: `unavailable:trade_replay_failed; product=${policy.productId}; trades=${tradeIds.join(',')}`,
          independent: true,
        },
      },
    };
  }
  const conflict = deviationPct > policy.deviationThresholdPct;
  const descriptor = {
    kind: 'oracle_assessment' as const,
    provider,
    retrievedAt: retrieved,
    observedAt,
    source: {
      sourceType: 'http_api' as const,
      sourceId: provider,
      endpoint,
      contractAddress: null,
      method: 'GET public market trades; bounded Unix time window',
      schemaVersion: 'coinbase-public-market-trades-v1',
      marketId: policy.marketId,
      assetIds: [assetId(asset)],
    },
    rawPayload,
    payloadLocator: endpoint,
    payloadDigest: keccak256(toBytes(rawPayload)),
    maxAgeSeconds: MAX_COINBASE_AGE_SECONDS,
    verification: {
      method: 'api_payload_replay' as const,
      status: conflict ? ('failed' as const) : ('passed' as const),
      reference: [
        `product=${policy.productId}`,
        `trades=${tradeIds.join(',')}`,
        `median=${benchmarkPrice}`,
        `deviation=${deviationPct.toFixed(4)}%`,
        `threshold=${policy.deviationThresholdPct}%`,
        'trade_replay=matched',
      ].join(';'),
      independent: true,
    },
  };
  return {
    status: conflict ? ('CONFLICT' as const) : stale ? ('STALE' as const) : ('VERIFIED' as const),
    priceUsd: benchmarkPrice,
    evidence: descriptor,
  };
}

function validateProtocolObservation(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  payload: z.infer<typeof SparkPoolReplayPayloadSchema>,
  nowMs: number
): boolean {
  const observedMs = Date.parse(payload.blockTimestamp);
  const retrievedMs = Date.parse(row.retrievedAt);
  const ageAtRetrieval = (retrievedMs - observedMs) / 1_000;
  const replayStatusMatches =
    (row.verification.status === 'passed' &&
      row.verification.reference === `${blockReference(payload.blockNumber)}; replay=matched`) ||
    (row.verification.status === 'failed' &&
      row.verification.reference?.startsWith('unavailable:chain_replay_failed; ') === true);
  return (
    row.kind === 'protocol_parameters' &&
    row.provider === POOL_PROVIDER_ID &&
    row.source.sourceId === POOL_PROVIDER_ID &&
    row.source.sourceType === 'evm_rpc' &&
    row.source.endpoint === SOURCE_ENDPOINT &&
    lower(row.source.contractAddress ?? '') === SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider &&
    row.source.method ===
      'PoolAddressesProvider.getPool/getPriceOracle/getMarketId; Pool.getReservesList/getConfiguration' &&
    row.source.schemaVersion === 'sparklend-ethereum-pool-config-v1' &&
    row.source.marketId === MARKET_ID &&
    JSON.stringify(row.source.assetIds) ===
      JSON.stringify([assetId('collateral'), assetId('loan')]) &&
    row.observedAt === payload.blockTimestamp &&
    row.maxAgeSeconds === MAX_PROTOCOL_AGE_SECONDS &&
    row.chain?.chainId === 1 &&
    row.chain.blockNumber === payload.blockNumber &&
    lower(row.chain.blockHash ?? '') === lower(payload.blockHash) &&
    row.chain.readWindow?.startBlock === payload.blockNumber &&
    row.chain.readWindow?.endBlock === payload.blockNumber &&
    replayStatusMatches &&
    Number.isFinite(observedMs) &&
    Number.isFinite(retrievedMs) &&
    retrievedMs >= observedMs &&
    row.freshnessSeconds !== null &&
    Math.abs(row.freshnessSeconds - ageAtRetrieval) <= 2 &&
    (row.status === 'STALE'
      ? ageAtRetrieval > MAX_PROTOCOL_AGE_SECONDS
      : row.status === 'UNAVAILABLE'
        ? row.verification.status === 'failed'
        : ageAtRetrieval <= MAX_PROTOCOL_AGE_SECONDS) &&
    observedMs <= nowMs + CLOCK_SKEW_MS &&
    (row.status === 'STALE' ||
      row.status === 'UNAVAILABLE' ||
      nowMs - observedMs <= MAX_PROTOCOL_AGE_SECONDS * 1_000) &&
    row.rawEvidence.payload !== null &&
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() ===
      row.rawEvidence.digest?.toLowerCase()
  );
}

function validateOracleObservation(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  payload: z.infer<typeof SparkOracleReplayPayloadSchema>,
  nowMs: number
): boolean {
  const asset = payload.asset;
  const policy = ASSETS[asset];
  const parsedOracle = parseOraclePayload(payload);
  const observedMs = Date.parse(row.observedAt ?? '');
  const retrievedMs = Date.parse(row.retrievedAt);
  const ageAtRetrieval = (retrievedMs - observedMs) / 1_000;
  const replayStatusMatches =
    (row.verification.status === 'passed' &&
      row.verification.reference === `${blockReference(payload.blockNumber)}; replay=matched`) ||
    (row.verification.status === 'failed' &&
      row.verification.reference?.startsWith('unavailable:chain_replay_failed; ') === true);
  return (
    ['VERIFIED', 'CONFLICT', 'STALE', 'UNAVAILABLE'].includes(row.status) &&
    row.kind === 'oracle_assessment' &&
    row.provider === `${SPARK_ORACLE_PROVIDER_PREFIX}${asset}` &&
    row.source.sourceId === row.provider &&
    row.source.sourceType === 'evm_rpc' &&
    row.source.endpoint === SOURCE_ENDPOINT &&
    lower(row.source.contractAddress ?? '') === SPARKLEND_ETHEREUM_MARKET.oracle &&
    row.source.method ===
      'AaveOracle source + Aggor round/quorum or FixedPriceOracle answer; pinned WETH9 code hash' &&
    row.source.schemaVersion === 'sparklend-ethereum-oracle-source-v1' &&
    row.source.marketId === MARKET_ID &&
    JSON.stringify(row.source.assetIds) === JSON.stringify([policy.assetId]) &&
    row.observedAt === parsedOracle.observedAt &&
    row.maxAgeSeconds === parsedOracle.maxAgeSeconds &&
    row.chain?.chainId === 1 &&
    row.chain.blockNumber === payload.blockNumber &&
    lower(row.chain.blockHash ?? '') === lower(payload.blockHash) &&
    row.chain.readWindow?.startBlock === payload.blockNumber &&
    row.chain.readWindow?.endBlock === payload.blockNumber &&
    replayStatusMatches &&
    Number.isFinite(observedMs) &&
    Number.isFinite(retrievedMs) &&
    retrievedMs >= observedMs &&
    row.maxAgeSeconds !== null &&
    row.freshnessSeconds !== null &&
    Math.abs(row.freshnessSeconds - ageAtRetrieval) <= 2 &&
    (row.status === 'STALE'
      ? ageAtRetrieval > row.maxAgeSeconds
      : row.status === 'UNAVAILABLE'
        ? row.verification.status === 'failed'
        : ageAtRetrieval <= row.maxAgeSeconds) &&
    observedMs <= nowMs + CLOCK_SKEW_MS &&
    (row.status === 'STALE' ||
      row.status === 'UNAVAILABLE' ||
      nowMs - observedMs <= row.maxAgeSeconds * 1_000) &&
    row.rawEvidence.payload !== null &&
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() ===
      row.rawEvidence.digest?.toLowerCase()
  );
}

function expectedCoinbaseWindow(protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>): {
  start: string;
  end: string;
} {
  const blockSeconds = Math.floor(Date.parse(protocolPayload.blockTimestamp) / 1_000);
  return {
    start: String(Math.max(0, blockSeconds - COINBASE_WINDOW_SECONDS)),
    end: String(blockSeconds + 30),
  };
}

function coinbaseSourceMatches(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  asset: SparkAsset,
  protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>
): boolean {
  const policy = ASSETS[asset];
  const window = expectedCoinbaseWindow(protocolPayload);
  const endpoint = coinbaseEndpoint(policy.productId, Number(window.start), Number(window.end));
  return (
    row.kind === 'oracle_assessment' &&
    row.provider === `${COINBASE_PROVIDER_PREFIX}${asset}` &&
    row.maxAgeSeconds === MAX_COINBASE_AGE_SECONDS &&
    row.source.sourceType === 'http_api' &&
    row.source.sourceId === row.provider &&
    row.source.endpoint === endpoint &&
    row.source.method === 'GET public market trades; bounded Unix time window' &&
    row.source.schemaVersion === 'coinbase-public-market-trades-v1' &&
    row.source.marketId === policy.marketId &&
    JSON.stringify(row.source.assetIds) === JSON.stringify([policy.assetId]) &&
    row.verification.method === 'api_payload_replay' &&
    row.verification.independent
  );
}

function parseCoinbaseRowPayload(
  row: TelegramAssessmentEvidenceContractV3['observations'][number]
): z.infer<typeof CoinbaseEvidencePayloadSchema> | null {
  if (
    !row.rawEvidence.payload ||
    !row.rawEvidence.digest ||
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() !==
      row.rawEvidence.digest.toLowerCase()
  )
    return null;
  try {
    return CoinbaseEvidencePayloadSchema.parse(JSON.parse(row.rawEvidence.payload));
  } catch {
    return null;
  }
}

function coinbasePayloadMatchesWindow(
  payload: z.infer<typeof CoinbaseEvidencePayloadSchema>,
  asset: SparkAsset,
  protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>
): boolean {
  const policy = ASSETS[asset];
  const window = expectedCoinbaseWindow(protocolPayload);
  let response: z.infer<typeof CoinbaseApiResponseSchema>;
  try {
    response = CoinbaseApiResponseSchema.parse(JSON.parse(payload.responseRaw));
  } catch {
    return false;
  }
  const expectedTrades = payload.selectedTrades;
  const start = Number(window.start);
  const end = Number(window.end);
  const responseMatches = expectedTrades.every((trade) =>
    response.trades.some(
      (candidate) =>
        candidate.trade_id === trade.trade_id &&
        candidate.product_id === trade.product_id &&
        candidate.price === trade.price &&
        candidate.size === trade.size &&
        candidate.time === trade.time
    )
  );
  return (
    payload.productId === policy.productId &&
    payload.start === window.start &&
    payload.end === window.end &&
    payload.limit === COINBASE_LIMIT &&
    expectedTrades.length <= COINBASE_SELECTED_TRADES &&
    new Set(expectedTrades.map((trade) => trade.trade_id)).size === expectedTrades.length &&
    expectedTrades.every((trade) => {
      const observedSeconds = Math.floor(Date.parse(trade.time) / 1_000);
      return (
        trade.product_id === policy.productId &&
        Number(trade.price) > 0 &&
        Number(trade.size) > 0 &&
        observedSeconds >= start &&
        observedSeconds <= end
      );
    }) &&
    responseMatches
  );
}

function validateUnavailableCoinbaseEvidence(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  asset: SparkAsset,
  protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>
): boolean {
  if (
    row.status !== 'UNAVAILABLE' ||
    !coinbaseSourceMatches(row, asset, protocolPayload) ||
    !row.verification.reference?.startsWith('unavailable:')
  )
    return false;
  if (row.rawEvidence.payload === null)
    return row.rawEvidence.digest === null && row.observedAt === null;
  const payload = parseCoinbaseRowPayload(row);
  if (!payload || !coinbasePayloadMatchesWindow(payload, asset, protocolPayload)) return false;
  if (row.observedAt !== null) {
    const latestTrade = [...payload.selectedTrades].sort(
      (left, right) =>
        Date.parse(right.time) - Date.parse(left.time) ||
        left.trade_id.localeCompare(right.trade_id)
    )[0];
    if (row.observedAt !== latestTrade?.time) return false;
  }
  return row.verification.status === 'not_attempted' || row.verification.status === 'failed';
}

function validateCoinbaseEvidence(
  row: TelegramAssessmentEvidenceContractV3['observations'][number],
  asset: SparkAsset,
  protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>,
  nowMs: number
): z.infer<typeof CoinbaseEvidencePayloadSchema> | null {
  if (
    !['VERIFIED', 'CONFLICT', 'STALE'].includes(row.status) ||
    !coinbaseSourceMatches(row, asset, protocolPayload)
  )
    return null;
  const payload = parseCoinbaseRowPayload(row);
  if (!payload || payload.selectedTrades.length !== COINBASE_SELECTED_TRADES) return null;
  if (!coinbasePayloadMatchesWindow(payload, asset, protocolPayload)) return null;
  const latestTrade = [...payload.selectedTrades].sort(
    (left, right) =>
      Date.parse(right.time) - Date.parse(left.time) || left.trade_id.localeCompare(right.trade_id)
  )[0];
  const observedMs = Date.parse(row.observedAt ?? '');
  const retrievedMs = Date.parse(row.retrievedAt);
  const ageAtRetrieval = (retrievedMs - observedMs) / 1_000;
  const staleAtRetrieval = ageAtRetrieval > MAX_COINBASE_AGE_SECONDS;
  const statusMatchesFreshness =
    row.status === 'STALE'
      ? staleAtRetrieval
      : !staleAtRetrieval && nowMs - observedMs <= MAX_COINBASE_AGE_SECONDS * 1_000;
  return row.observedAt === latestTrade?.time &&
    Number.isFinite(observedMs) &&
    Number.isFinite(retrievedMs) &&
    retrievedMs >= observedMs &&
    row.freshnessSeconds !== null &&
    Math.abs(row.freshnessSeconds - ageAtRetrieval) <= 2 &&
    statusMatchesFreshness &&
    observedMs <= nowMs + CLOCK_SKEW_MS
    ? payload
    : null;
}

async function replayRpcCalls(
  payload:
    | z.infer<typeof SparkPoolReplayPayloadSchema>
    | z.infer<typeof SparkOracleReplayPayloadSchema>,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<boolean> {
  const blockTag = `0x${BigInt(payload.blockNumber).toString(16)}`;
  try {
    const [block, results] = await Promise.all([
      rpcRequest(
        REPLAY_ENDPOINT,
        { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: [blockTag, false] },
        fetchImpl,
        deadlineAt
      ),
      rpcBatch(REPLAY_ENDPOINT, payload.calls, blockTag, fetchImpl, deadlineAt),
    ]);
    const parsedBlock = z
      .object({ number: z.string(), hash: z.string(), timestamp: z.string() })
      .passthrough()
      .safeParse(block);
    return (
      parsedBlock.success &&
      BigInt(parsedBlock.data.number) === BigInt(payload.blockNumber) &&
      lower(parsedBlock.data.hash) === lower(payload.blockHash) &&
      Number(BigInt(parsedBlock.data.timestamp)) * 1_000 === Date.parse(payload.blockTimestamp) &&
      results.every((call, index) => {
        const expected = payload.calls[index];
        if (!expected) return false;
        return expected.method === 'eth_getCode'
          ? runtimeCodeHash(call.result) === expected.result.toLowerCase()
          : call.result === expected.result.toLowerCase();
      })
    );
  } catch {
    return false;
  }
}

async function replayCoinbase(
  asset: SparkAsset,
  payload: z.infer<typeof CoinbaseEvidencePayloadSchema>,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<boolean> {
  const policy = ASSETS[asset];
  const endpoint = coinbaseEndpoint(policy.productId, Number(payload.start), Number(payload.end));
  const timeoutMs = Math.min(HTTP_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs <= 0) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(endpoint, { signal: controller.signal });
    if (!response.ok) return false;
    const raw = await readBoundedText(response, MAX_EVIDENCE_BYTES);
    const parsed = CoinbaseApiResponseSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return false;
    return payload.selectedTrades.every((trade) =>
      parsed.data.trades.some(
        (candidate) =>
          candidate.trade_id === trade.trade_id &&
          candidate.product_id === trade.product_id &&
          candidate.price === trade.price &&
          candidate.size === trade.size &&
          candidate.time === trade.time
      )
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function expectedBenchmarkConflict(
  oraclePrice: number,
  payload: z.infer<typeof CoinbaseEvidencePayloadSchema>,
  asset: SparkAsset
): boolean {
  const benchmarkPrice = median(payload.selectedTrades.map((trade) => Number(trade.price)));
  const deviationPct = (Math.abs(oraclePrice - benchmarkPrice) / benchmarkPrice) * 100;
  return deviationPct > ASSETS[asset].deviationThresholdPct;
}

/** Read Spark's WETH/USDC reserve and oracle state at one pinned Ethereum block. */
export async function collectSparkEthereumPilotEvidence(
  options: { fetchImpl?: FetchLike; nowMs?: number } = {}
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadlineAt = Date.now() + SPARK_REQUEST_BUDGET_MS;
  const blockValue = await rpcRequest(
    SOURCE_ENDPOINT,
    { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['latest', false] },
    fetchImpl,
    deadlineAt
  );
  const block = z
    .object({
      number: z.string().regex(/^0x[\da-f]+$/i),
      hash: z.string().regex(/^0x[\da-f]{64}$/i),
      timestamp: z.string().regex(/^0x[\da-f]+$/i),
    })
    .passthrough()
    .parse(blockValue);
  const blockNumber = BigInt(block.number).toString();
  const blockHash = lower(block.hash);
  const blockTimestamp = new Date(Number(BigInt(block.timestamp)) * 1_000).toISOString();
  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
  const blockFields = { chainId: 1 as const, blockNumber, blockHash, blockTimestamp };
  const [poolCalls, collateralCalls, loanCalls] = await Promise.all([
    rpcBatch(SOURCE_ENDPOINT, poolCallDefinitions(), blockTag, fetchImpl, deadlineAt),
    rpcBatch(SOURCE_ENDPOINT, oracleCallDefinitions('collateral'), blockTag, fetchImpl, deadlineAt),
    rpcBatch(SOURCE_ENDPOINT, oracleCallDefinitions('loan'), blockTag, fetchImpl, deadlineAt),
  ]);
  const compactCodeCall = (calls: RpcCall[], index: number): RpcCall[] =>
    calls.map((call, callIndex) =>
      callIndex === index ? { ...call, result: runtimeCodeHash(call.result) } : call
    );
  const compactCollateralCalls = compactCodeCall(collateralCalls, 8);
  const compactLoanCalls = compactCodeCall(loanCalls, 5);
  const protocolPayload = SparkPoolReplayPayloadSchema.parse({
    schema: 'insight.sparklend-ethereum-pool-evidence.v1',
    ...blockFields,
    calls: poolCalls,
  });
  const oraclePayloads = [
    SparkOracleReplayPayloadSchema.parse({
      schema: 'insight.sparklend-ethereum-oracle-evidence.v1',
      ...blockFields,
      asset: 'collateral',
      sourceKind: 'aggor',
      calls: compactCollateralCalls,
    }),
    SparkOracleReplayPayloadSchema.parse({
      schema: 'insight.sparklend-ethereum-oracle-evidence.v1',
      ...blockFields,
      asset: 'loan',
      sourceKind: 'fixed-price',
      calls: compactLoanCalls,
    }),
  ];
  const risk = parsePoolPayload(protocolPayload);
  const prices = new Map<SparkAsset, ReturnType<typeof parseOraclePayload>>();
  for (const payload of oraclePayloads) prices.set(payload.asset, parseOraclePayload(payload));
  const [protocolReplayPassed, oracleReplayResults] = await Promise.all([
    replayRpcCalls(protocolPayload, fetchImpl, deadlineAt),
    Promise.all(oraclePayloads.map((payload) => replayRpcCalls(payload, fetchImpl, deadlineAt))),
  ]);
  const retrievedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const blockMs = Date.parse(blockTimestamp);
  const retrievedMs = Date.parse(retrievedAt);
  if (
    !Number.isFinite(retrievedMs) ||
    retrievedMs < blockMs ||
    retrievedMs - blockMs > MAX_PROTOCOL_AGE_SECONDS * 1_000 ||
    blockMs > retrievedMs + CLOCK_SKEW_MS
  ) {
    throw new Error('SPARK_CHAIN_SNAPSHOT_STALE');
  }
  const chain = {
    chainId: 1 as const,
    blockNumber,
    blockHash,
    readWindow: { startBlock: blockNumber, endBlock: blockNumber },
  };
  const protocolRaw = JSON.stringify(protocolPayload);
  const protocolEvidence = sourceEvidenceRow({
    kind: 'protocol_parameters',
    provider: POOL_PROVIDER_ID,
    retrievedAt,
    observedAt: blockTimestamp,
    maxAgeSeconds: MAX_PROTOCOL_AGE_SECONDS,
    contractAddress: SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider,
    method:
      'PoolAddressesProvider.getPool/getPriceOracle/getMarketId; Pool.getReservesList/getConfiguration',
    schemaVersion: 'sparklend-ethereum-pool-config-v1',
    assetIds: [assetId('collateral'), assetId('loan')],
    rawPayload: protocolRaw,
    replayPassed: protocolReplayPassed,
  });
  const oracleEvidence = oraclePayloads.map((payload) => {
    const state = prices.get(payload.asset)!;
    const rawPayload = JSON.stringify(payload);
    return sourceEvidenceRow({
      kind: 'oracle_assessment',
      provider: `${SPARK_ORACLE_PROVIDER_PREFIX}${payload.asset}`,
      retrievedAt,
      observedAt: state.observedAt,
      maxAgeSeconds: state.maxAgeSeconds,
      contractAddress: SPARKLEND_ETHEREUM_MARKET.oracle,
      method:
        'AaveOracle source + Aggor round/quorum or FixedPriceOracle answer; pinned WETH9 code hash',
      schemaVersion: 'sparklend-ethereum-oracle-source-v1',
      assetIds: [assetId(payload.asset)],
      rawPayload,
      replayPassed: oracleReplayResults[payload.asset === 'collateral' ? 0 : 1] ?? false,
    });
  });
  const benchmarkEvidence = await Promise.all(
    (['collateral', 'loan'] as const).map((asset) =>
      collectCoinbaseEvidence(asset, blockTimestamp, prices.get(asset)!.oraclePrice, {
        fetchImpl,
        deadlineAt,
        nowMs: options.nowMs,
      })
    )
  );
  return {
    chain,
    risk,
    evidence: protocolEvidence,
    oracleEvidence,
    benchmarkEvidence,
  };
}

function parseJsonPayload<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  if (!raw) return null;
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

type SparkPilotObservation = TelegramAssessmentEvidenceContractV3['observations'][number];
type SparkPreparedPilotEvidence = {
  protocolRow: SparkPilotObservation;
  protocolPayload: z.infer<typeof SparkPoolReplayPayloadSchema>;
  oracleRows: SparkPilotObservation[];
  oraclePayloads: Map<SparkAsset, z.infer<typeof SparkOracleReplayPayloadSchema>>;
  coinbaseRows: SparkPilotObservation[];
};

function sparkAssetFromProvider(provider: string, prefix: string): SparkAsset | null {
  if (provider === `${prefix}collateral`) return 'collateral';
  if (provider === `${prefix}loan`) return 'loan';
  return null;
}

function prepareSparkPilotEvidence(
  value: unknown,
  nowMs: number
): SparkPreparedPilotEvidence | null {
  const result = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (!result.success) return null;
  const contract = result.data;
  const requestInput = contract.request.input;
  if (
    contract.schema !== 'insight.telegram-assessment-evidence.v3' ||
    !hasRequiredTelegramEvidenceCoverage(contract) ||
    contract.request.scenario !== 'base_lending' ||
    !isRecord(requestInput) ||
    requestInput.protocolId !== 'spark-lend-ethereum' ||
    requestInput.chainId !== 1 ||
    typeof requestInput.collateralSymbol !== 'string' ||
    requestInput.collateralSymbol.toUpperCase() !== 'WETH' ||
    typeof requestInput.loanSymbol !== 'string' ||
    requestInput.loanSymbol.toUpperCase() !== 'USDC'
  )
    return null;

  const rows = contract.observations;
  const protocolRows = rows.filter((row) => row.provider === POOL_PROVIDER_ID);
  const oracleRows = rows.filter((row) => row.provider.startsWith(SPARK_ORACLE_PROVIDER_PREFIX));
  const coinbaseRows = rows.filter((row) => row.provider.startsWith(COINBASE_PROVIDER_PREFIX));
  if (
    protocolRows.length !== 1 ||
    oracleRows.length !== 2 ||
    coinbaseRows.length !== 2 ||
    rows.some((row) => row.status === 'VERIFIED' && !hasVerifiedTelegramObservationProof(row))
  )
    return null;

  const protocolRow = protocolRows[0]!;
  const protocolPayload = parseJsonPayload(
    protocolRow.rawEvidence.payload,
    SparkPoolReplayPayloadSchema
  );
  if (!protocolPayload) return null;
  try {
    if (!validateProtocolObservation(protocolRow, protocolPayload, nowMs)) return null;
    parsePoolPayload(protocolPayload);
  } catch {
    return null;
  }

  const oraclePayloads = new Map<SparkAsset, z.infer<typeof SparkOracleReplayPayloadSchema>>();
  for (const row of oracleRows) {
    const asset = sparkAssetFromProvider(row.provider, SPARK_ORACLE_PROVIDER_PREFIX);
    if (!asset) return null;
    const payload = parseJsonPayload(row.rawEvidence.payload, SparkOracleReplayPayloadSchema);
    if (!payload || payload.asset !== asset) return null;
    try {
      if (!validateOracleObservation(row, payload, nowMs)) return null;
      parseOraclePayload(payload);
    } catch {
      return null;
    }
    oraclePayloads.set(asset, payload);
  }
  if (oraclePayloads.size !== 2) return null;

  return { protocolRow, protocolPayload, oracleRows, oraclePayloads, coinbaseRows };
}

function shouldReplaySparkObservation(status: TelegramAssessmentEvidenceStatus): boolean {
  return status !== 'UNAVAILABLE' && status !== 'UNMAPPED' && status !== 'SOURCE_REPORTED';
}

async function replaySparkChainEvidence(
  evidence: SparkPreparedPilotEvidence,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<boolean> {
  const { protocolRow, protocolPayload, oracleRows, oraclePayloads } = evidence;
  const protocolReplay = shouldReplaySparkObservation(protocolRow.status)
    ? await replayRpcCalls(protocolPayload, fetchImpl, deadlineAt)
    : true;
  const oracleReplayResults = await Promise.all(
    oracleRows.map((row) => {
      const asset = sparkAssetFromProvider(row.provider, SPARK_ORACLE_PROVIDER_PREFIX);
      const payload = asset ? oraclePayloads.get(asset) : undefined;
      return payload && shouldReplaySparkObservation(row.status)
        ? replayRpcCalls(payload, fetchImpl, deadlineAt)
        : Promise.resolve(true);
    })
  );
  return (
    (!shouldReplaySparkObservation(protocolRow.status) || protocolReplay) &&
    !oracleRows.some(
      (row, index) => shouldReplaySparkObservation(row.status) && !oracleReplayResults[index]
    )
  );
}

async function verifySparkCoinbaseEvidence(
  evidence: SparkPreparedPilotEvidence,
  nowMs: number,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<boolean> {
  const { protocolPayload, oraclePayloads, coinbaseRows } = evidence;
  const seenAssets = new Set<SparkAsset>();
  for (const row of coinbaseRows) {
    const asset = sparkAssetFromProvider(row.provider, COINBASE_PROVIDER_PREFIX);
    if (!asset || seenAssets.has(asset)) return false;
    seenAssets.add(asset);
    if (row.status === 'UNAVAILABLE') {
      if (!validateUnavailableCoinbaseEvidence(row, asset, protocolPayload)) return false;
      continue;
    }
    if (!shouldReplaySparkObservation(row.status)) continue;
    const payload = validateCoinbaseEvidence(row, asset, protocolPayload, nowMs);
    if (!payload) return false;
    const oraclePayload = oraclePayloads.get(asset);
    if (!oraclePayload) return false;
    let oracleState: ReturnType<typeof parseOraclePayload>;
    try {
      oracleState = parseOraclePayload(oraclePayload);
    } catch {
      return false;
    }
    const conflict = expectedBenchmarkConflict(oracleState.oraclePrice, payload, asset);
    if (
      (row.status === 'VERIFIED' && (conflict || row.verification.status !== 'passed')) ||
      (row.status === 'CONFLICT' && (!conflict || row.verification.status !== 'failed')) ||
      (row.status === 'STALE' && row.verification.status !== (conflict ? 'failed' : 'passed'))
    )
      return false;
    if (!(await replayCoinbase(asset, payload, fetchImpl, deadlineAt))) return false;
  }
  return seenAssets.size === 2;
}

/** Replay every verified Spark chain read and Coinbase trade window independently. */
export async function verifySparkEthereumPilotEvidence(
  value: unknown,
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  const nowMs = options.nowMs ?? Date.now();
  const evidence = prepareSparkPilotEvidence(value, nowMs);
  if (!evidence) return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadlineAt = options.deadlineAt ?? Date.now() + SPARK_REQUEST_BUDGET_MS;
  if (!(await replaySparkChainEvidence(evidence, fetchImpl, deadlineAt))) return false;
  return verifySparkCoinbaseEvidence(evidence, nowMs, fetchImpl, deadlineAt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const SPARK_USDC_FIXED_PRICE_CODE_HASH =
  '0x4bd20ce1a364cae96b0ed2ebb221dec4afc0b8277afd31e2850351ac68725b17';
