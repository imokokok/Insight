import { AaveV3Ethereum } from '@aave-dao/aave-address-book';
import { decodeFunctionResult, encodeFunctionData, keccak256, toBytes, type Hex } from 'viem';
import { z } from 'zod';

import {
  REDSTONE_AUTHENTICATED_GATEWAY_URL,
  REDSTONE_DATA_SERVICE_ID,
} from '@/lib/oracles/services/redstoneGateway';

import {
  hasRequiredTelegramEvidenceCoverage,
  isTelegramEvidenceReplaySupported,
  TelegramAssessmentEvidenceContractSchema,
  type TelegramAssessmentEvidenceContractV3,
} from './evidence-contract';
import { collectRedstonePilotEvidence } from './redstone-pilot-collector';
import {
  REDSTONE_PILOT_FEEDS,
  REDSTONE_PILOT_MAX_AGE_SECONDS,
  REDSTONE_PILOT_METHOD,
  REDSTONE_PILOT_SCHEMA_VERSION,
  type RedstonePilotAsset,
  verifyRedstonePilotPayload,
} from './redstone-pilot-evidence';

const SOURCE_ENDPOINT = 'https://eth.drpc.org';
const REPLAY_ENDPOINT = 'https://ethereum.publicnode.com';
const SOURCE_ID = 'aave-v3-ethereum-pool';
const SOURCE_METHOD = 'Pool.getConfiguration(address)';
const SOURCE_SCHEMA = 'aave-v3-pool-configuration-v1';
const ORACLE_SOURCE_SCHEMA = 'aave-v3-oracle-price-source-v1';
const ORACLE_SOURCE_METHOD =
  'AaveOracle.getAssetsPrices/getSourceOfAsset + feed.description/latestRoundData + price-cap configuration';
const MAX_AGE_SECONDS = 300;
const ORACLE_MAX_AGE_SECONDS = { collateral: 3_600, loan: 82_800 } as const;
const AAVE_PILOT_REQUEST_BUDGET_MS = 12_000;
const RPC_TIMEOUT_MS = 8_000;
const MAX_RPC_RESPONSE_BYTES = 16 * 1_024;

// Reviewed Aave Ethereum oracle-configuration snapshot from 2026-12-18. The
// feed address is an explicit allowlist; heartbeat is enforced at the pinned
// block. Deviation is recorded from the dated Aave reserve overview, but its
// trigger history is not replayed.
const ORACLE_FEED_POLICIES = {
  collateral: {
    provider: 'Chainlink',
    description: 'ETH / USD',
    admin: 'Aave governance',
    feedAddress: AaveV3Ethereum.ASSETS.WETH.ORACLE.toLowerCase(),
    heartbeatSeconds: 3_600,
    deviationThresholdPercent: '0.5',
    referenceUrl:
      'https://app.aave.com/reserve-overview/?marketName=proto_mainnet_v3&underlyingAsset=0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    referenceSnapshotDate: '2026-12-18',
  },
  loan: {
    provider: 'Chainlink',
    description: 'USDC / USD',
    admin: 'Aave governance',
    feedAddress: '0xEa674bBC33AE708Bc9EB4ba348b04E4eB55b496b'.toLowerCase(),
    heartbeatSeconds: 82_800,
    deviationThresholdPercent: '0.25',
    referenceUrl:
      'https://app.aave.com/reserve-overview/?marketName=proto_mainnet_v3&underlyingAsset=0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    referenceSnapshotDate: '2026-12-18',
  },
} as const;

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

const AaveReserveReplayPayloadSchema = z
  .object({
    schema: z.literal('insight.aave-ethereum-reserve-evidence.v1'),
    chainId: z.literal(1),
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
    provider: z.literal(SOURCE_ID),
    status: z.literal('VERIFIED'),
    retrievedAt: z.string().datetime({ offset: true }),
    observedAt: z.string().datetime({ offset: true }),
    maxAgeSeconds: z.literal(MAX_AGE_SECONDS),
    source: z
      .object({
        sourceType: z.literal('evm_rpc'),
        sourceId: z.literal(SOURCE_ID),
        endpoint: z.literal(SOURCE_ENDPOINT),
        contractAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
        method: z.literal(SOURCE_METHOD),
        schemaVersion: z.literal(SOURCE_SCHEMA),
        marketId: z.string().min(1).max(256),
        assetIds: z.tuple([z.string().min(1).max(256), z.string().min(1).max(256)]),
      })
      .strict(),
    chain: z
      .object({
        chainId: z.literal(1),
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

const AaveOracleReplayPayloadSchema = z
  .object({
    schema: z.literal('insight.aave-ethereum-oracle-evidence.v1'),
    chainId: z.literal(1),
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
        heartbeatSeconds: z.union([z.literal(3_600), z.literal(82_800)]),
        deviationThresholdPercent: z.enum(['0.5', '0.25']),
        referenceUrl: z.enum([
          'https://app.aave.com/reserve-overview/?marketName=proto_mainnet_v3&underlyingAsset=0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
          'https://app.aave.com/reserve-overview/?marketName=proto_mainnet_v3&underlyingAsset=0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
        ]),
        referenceSnapshotDate: z.literal('2026-12-18'),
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
    provider: z.enum(['aave-v3-ethereum-oracle:collateral', 'aave-v3-ethereum-oracle:loan']),
    status: z.literal('VERIFIED'),
    retrievedAt: z.string().datetime({ offset: true }),
    observedAt: z.string().datetime({ offset: true }),
    maxAgeSeconds: z.union([z.literal(3_600), z.literal(82_800)]),
    source: z
      .object({
        sourceType: z.literal('evm_rpc'),
        sourceId: z.enum(['aave-v3-ethereum-oracle:collateral', 'aave-v3-ethereum-oracle:loan']),
        endpoint: z.literal(SOURCE_ENDPOINT),
        contractAddress: z.string().regex(/^0x[a-f0-9]{40}$/i),
        method: z.literal(ORACLE_SOURCE_METHOD),
        schemaVersion: z.literal(ORACLE_SOURCE_SCHEMA),
        marketId: z.string().min(1).max(256),
        assetIds: z.tuple([z.string().min(1).max(256)]),
      })
      .strict(),
    chain: z
      .object({
        chainId: z.literal(1),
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

type FetchLike = typeof fetch;

function lower(value: string): string {
  return value.toLowerCase();
}

function ethereumAssetId(address: string): string {
  return `eip155:1/erc20:${lower(address)}`;
}

function reserveAssets() {
  const weth = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase() as `0x${string}`;
  const usdc = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase() as `0x${string}`;
  return [weth, usdc] as const;
}

function marketId(): string {
  const [weth, usdc] = reserveAssets();
  return `eip155:1/aave-v3:${AaveV3Ethereum.POOL.toLowerCase()}:${weth}:${usdc}`;
}

async function postRpc(
  endpoint: string,
  method: 'eth_getBlockByNumber' | 'eth_call',
  params: unknown[],
  fetchImpl: FetchLike,
  deadlineAt?: number
): Promise<unknown> {
  const timeoutMs =
    deadlineAt === undefined ? RPC_TIMEOUT_MS : Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error('AAVE_PILOT_DEADLINE_EXCEEDED');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('AAVE_PILOT_RPC_UNAVAILABLE');
    const body = await readBoundedResponseText(response, MAX_RPC_RESPONSE_BYTES);
    const parsed: unknown = JSON.parse(body);
    const reply = RpcReplySchema.safeParse(parsed);
    if (!reply.success || reply.data.error || !Object.hasOwn(reply.data, 'result'))
      throw new Error('AAVE_PILOT_RPC_RESPONSE_INVALID');
    return reply.data.result;
  } catch {
    throw new Error('AAVE_PILOT_RPC_UNAVAILABLE');
  } finally {
    clearTimeout(timeout);
  }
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

function validatePilotReserves(payload: z.infer<typeof AaveReserveReplayPayloadSchema>): boolean {
  const [weth, usdc] = reserveAssets();
  const [collateral, loan] = payload.calls;
  if (
    !collateral ||
    !loan ||
    lower(collateral.assetAddress) !== weth ||
    lower(loan.assetAddress) !== usdc ||
    collateral.assetId !== ethereumAssetId(weth) ||
    loan.assetId !== ethereumAssetId(usdc) ||
    lower(collateral.to) !== AaveV3Ethereum.POOL.toLowerCase() ||
    lower(loan.to) !== AaveV3Ethereum.POOL.toLowerCase()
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

function expectedSource() {
  const [weth, usdc] = reserveAssets();
  const pool = AaveV3Ethereum.POOL.toLowerCase();
  return {
    sourceType: 'evm_rpc',
    sourceId: SOURCE_ID,
    endpoint: SOURCE_ENDPOINT,
    contractAddress: pool,
    method: SOURCE_METHOD,
    schemaVersion: SOURCE_SCHEMA,
    marketId: marketId(),
    assetIds: [ethereumAssetId(weth), ethereumAssetId(usdc)],
  };
}

function aaveOracleAssets() {
  const [weth, usdc] = reserveAssets();
  return [
    {
      name: 'collateral' as const,
      assetAddress: weth,
      assetId: ethereumAssetId(weth),
      expectedSource: AaveV3Ethereum.ASSETS.WETH.ORACLE.toLowerCase(),
      maxAgeSeconds: ORACLE_MAX_AGE_SECONDS.collateral,
      feedPolicy: ORACLE_FEED_POLICIES.collateral,
    },
    {
      name: 'loan' as const,
      assetAddress: usdc,
      assetId: ethereumAssetId(usdc),
      expectedSource: AaveV3Ethereum.ASSETS.USDC.ORACLE.toLowerCase(),
      maxAgeSeconds: ORACLE_MAX_AGE_SECONDS.loan,
      feedPolicy: ORACLE_FEED_POLICIES.loan,
    },
  ];
}

function aaveOraclePriceCall() {
  return {
    to: AaveV3Ethereum.ORACLE.toLowerCase() as `0x${string}`,
    data: encodeFunctionData({
      abi: AAVE_ORACLE_ABI,
      functionName: 'getAssetsPrices',
      args: [aaveOracleAssets().map((asset) => asset.assetAddress)],
    }),
  };
}

function aaveOracleBaseCurrencyUnitCall() {
  return {
    to: AaveV3Ethereum.ORACLE.toLowerCase() as `0x${string}`,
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

function decodeAaveOracleBaseCurrencyUnit(result: string): bigint {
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

function usdPriceFromBaseUnit(price: bigint, baseCurrencyUnit: bigint): number {
  if (price <= 0n || baseCurrencyUnit <= 0n) throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
  const whole = price / baseCurrencyUnit;
  const remainder = price % baseCurrencyUnit;
  const value = Number(whole) + Number(remainder) / Number(baseCurrencyUnit);
  if (!Number.isFinite(value) || value <= 0) throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
  return value;
}

function aaveOracleSourceCall(assetAddress: string) {
  return {
    to: AaveV3Ethereum.ORACLE.toLowerCase() as `0x${string}`,
    data: encodeFunctionData({
      abi: AAVE_ORACLE_ABI,
      functionName: 'getSourceOfAsset',
      args: [assetAddress as `0x${string}`],
    }),
  };
}

function decodeAaveOraclePrices(result: string): bigint[] {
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

function aaveAdapterCallData() {
  return [
    {
      to: AaveV3Ethereum.ASSETS.USDC.ORACLE.toLowerCase(),
      data: encodeFunctionData({
        abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
        functionName: 'ASSET_TO_USD_AGGREGATOR',
      }),
    },
    {
      to: AaveV3Ethereum.ASSETS.USDC.ORACLE.toLowerCase(),
      data: encodeFunctionData({
        abi: AAVE_USDC_PRICE_CAP_ADAPTER_ABI,
        functionName: 'getPriceCap',
      }),
    },
  ];
}

function decodeAaveOracleFeed(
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

  const baseUnitCall = aaveOracleBaseCurrencyUnitCall();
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
    const expectedAdapterCalls = aaveAdapterCallData();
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
    if (typeof decodedCap !== 'bigint' || decodedCap <= 0n)
      throw new Error('AAVE_PILOT_ORACLE_PRICE_INVALID');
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
  if (
    typeof decodedDescription !== 'string' ||
    decodedDescription !== asset.feedPolicy.description ||
    JSON.stringify(payload.feedPolicy) !== JSON.stringify(asset.feedPolicy)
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

function aaveOracleEvidencePayloads(args: {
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
}) {
  const priceCall = aaveOraclePriceCall();
  const baseCurrencyUnitCall = aaveOracleBaseCurrencyUnitCall();
  return aaveOracleAssets().map((asset) => ({
    schema: 'insight.aave-ethereum-oracle-evidence.v1' as const,
    chainId: 1 as const,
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
      ...aaveOracleSourceCall(asset.assetAddress),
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
    observedAt = decodeAaveOracleFeed(payload.feedCall.result, asset, payload, oraclePrice);
  } catch {
    return false;
  }
  const observedMs = Date.parse(observedAt);
  const retrievedMs = Date.parse(row.retrievedAt);
  return (
    row.source.sourceId === row.provider &&
    row.provider === 'aave-v3-ethereum-oracle:' + asset.name &&
    row.source.endpoint === SOURCE_ENDPOINT &&
    row.source.contractAddress.toLowerCase() === AaveV3Ethereum.ORACLE.toLowerCase() &&
    row.source.method === ORACLE_SOURCE_METHOD &&
    row.source.schemaVersion === ORACLE_SOURCE_SCHEMA &&
    row.source.marketId === marketId() &&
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
    row.verification.reference === 'eip155:1/block/' + payload.blockNumber &&
    payload.chainId === 1 &&
    payload.assetId === asset.assetId &&
    lower(payload.assetAddress) === asset.assetAddress &&
    lower(payload.priceCall.to) === lower(aaveOraclePriceCall().to) &&
    payload.priceCall.data.toLowerCase() === aaveOraclePriceCall().data.toLowerCase() &&
    lower(payload.sourceCall.to) === lower(AaveV3Ethereum.ORACLE) &&
    payload.sourceCall.data.toLowerCase() ===
      aaveOracleSourceCall(asset.assetAddress).data.toLowerCase() &&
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
  first: z.infer<typeof AaveOracleReplayPayloadSchema>,
  payloadByName: Map<string, z.infer<typeof AaveOracleReplayPayloadSchema>>,
  expectedAssets: ReturnType<typeof aaveOracleAssets>,
  fetchImpl: FetchLike,
  blockTag: string,
  deadlineAt?: number
): Promise<boolean> {
  try {
    const priceCall = aaveOraclePriceCall();
    const [block, priceResult, baseCurrencyUnitResult, assetResults] = await Promise.all([
      postRpc(REPLAY_ENDPOINT, 'eth_getBlockByNumber', [blockTag, false], fetchImpl, deadlineAt),
      postRpc(
        REPLAY_ENDPOINT,
        'eth_call',
        [{ to: priceCall.to, data: priceCall.data }, blockTag],
        fetchImpl,
        deadlineAt
      ),
      postRpc(
        REPLAY_ENDPOINT,
        'eth_call',
        [
          {
            to: aaveOracleBaseCurrencyUnitCall().to,
            data: aaveOracleBaseCurrencyUnitCall().data,
          },
          blockTag,
        ],
        fetchImpl,
        deadlineAt
      ),
      Promise.all(
        expectedAssets.map(async (asset) => {
          const payload = payloadByName.get(asset.name);
          if (!payload) throw new Error('AAVE_PILOT_ORACLE_EVIDENCE_INVALID');
          const [
            sourceResult,
            feedDescriptionResult,
            feedDecimalsResult,
            feedResult,
            ...adapterResults
          ] = await Promise.all([
            postRpc(
              REPLAY_ENDPOINT,
              'eth_call',
              [
                {
                  to: AaveV3Ethereum.ORACLE,
                  data: aaveOracleSourceCall(asset.assetAddress).data,
                },
                blockTag,
              ],
              fetchImpl,
              deadlineAt
            ),
            postRpc(
              REPLAY_ENDPOINT,
              'eth_call',
              [
                {
                  to: payload.feedDescriptionCall.to,
                  data: payload.feedDescriptionCall.data,
                },
                blockTag,
              ],
              fetchImpl,
              deadlineAt
            ),
            postRpc(
              REPLAY_ENDPOINT,
              'eth_call',
              [
                {
                  to: payload.feedDecimalsCall.to,
                  data: payload.feedDecimalsCall.data,
                },
                blockTag,
              ],
              fetchImpl,
              deadlineAt
            ),
            postRpc(
              REPLAY_ENDPOINT,
              'eth_call',
              [{ to: payload.feedCall.to, data: payload.feedCall.data }, blockTag],
              fetchImpl,
              deadlineAt
            ),
            ...payload.adapterCalls.map((call) =>
              postRpc(
                REPLAY_ENDPOINT,
                'eth_call',
                [{ to: call.to, data: call.data }, blockTag],
                fetchImpl,
                deadlineAt
              )
            ),
          ]);
          return {
            sourceResult,
            feedDescriptionResult,
            feedDecimalsResult,
            feedResult,
            adapterResults,
          };
        })
      ),
    ]);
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

/** Replay both Aave V3 Ethereum WETH/USDC oracle reads at their shared pinned block. */
export async function verifyAaveEthereumOracleEvidenceSet(
  values: unknown[],
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  if (values.length !== 2) return false;
  const observations = values.map((value) => AaveOracleEvidenceObservationSchema.safeParse(value));
  const rows: z.infer<typeof AaveOracleEvidenceObservationSchema>[] = [];
  for (const result of observations) {
    if (!result.success) return false;
    rows.push(result.data);
  }
  const nowMs = options.nowMs ?? Date.now();
  const expectedAssets = aaveOracleAssets();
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
    if (!asset || seen.has(name) || !validAaveOracleObservation(row, payload, asset, nowMs))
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
    first,
    payloadByName,
    expectedAssets,
    fetchImpl,
    blockTag,
    options.deadlineAt
  );
}

/** Replay the one supported Aave reserve read against an independent public Ethereum RPC. */
export async function verifyAaveEthereumPilotEvidence(
  value: unknown,
  options: { fetchImpl?: FetchLike; nowMs?: number; deadlineAt?: number } = {}
): Promise<boolean> {
  const parsedObservation = AaveEvidenceObservationSchema.safeParse(value);
  if (!parsedObservation.success) return false;
  const observation = parsedObservation.data;
  const expected = expectedSource();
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
    observation.verification.reference !== `eip155:1/block/${payload.blockNumber}` ||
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
    !validatePilotReserves(payload)
  )
    return false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const blockTag = `0x${BigInt(payload.blockNumber).toString(16)}`;
  try {
    const [block, ...results] = await Promise.all([
      postRpc(
        REPLAY_ENDPOINT,
        'eth_getBlockByNumber',
        [blockTag, false],
        fetchImpl,
        options.deadlineAt
      ),
      ...payload.calls.map((call) =>
        postRpc(
          REPLAY_ENDPOINT,
          'eth_call',
          [{ to: call.to, data: call.data }, blockTag],
          fetchImpl,
          options.deadlineAt
        )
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

// eslint-disable-next-line complexity -- Keep source identity, signature, freshness, status and price cross-checks fail-closed together.
async function verifyRedstonePilotEvidenceSet(
  rows: TelegramAssessmentEvidenceContractV3['observations'],
  aaveRows: TelegramAssessmentEvidenceContractV3['observations'],
  options: { nowMs?: number; authorizedSigners?: readonly string[] }
): Promise<boolean> {
  if (rows.length === 0 || aaveRows.length !== 2) return false;
  const nowMs = options.nowMs ?? Date.now();
  const aavePrices = new Map<RedstonePilotAsset, number>();
  for (const row of aaveRows) {
    if (
      row.provider !== 'aave-v3-ethereum-oracle:collateral' &&
      row.provider !== 'aave-v3-ethereum-oracle:loan'
    )
      return false;
    let payload: z.infer<typeof AaveOracleReplayPayloadSchema>;
    try {
      payload = AaveOracleReplayPayloadSchema.parse(JSON.parse(row.rawEvidence.payload ?? ''));
    } catch {
      return false;
    }
    const assetName = row.provider.endsWith(':collateral') ? 'collateral' : 'loan';
    const asset = aaveOracleAssets().find((candidate) => candidate.name === assetName);
    if (!asset) return false;
    try {
      const prices = decodeAaveOraclePrices(payload.priceCall.result);
      const price = prices[assetName === 'collateral' ? 0 : 1];
      if (price === undefined) return false;
      decodeAaveOracleFeed(payload.feedCall.result, asset, payload, price);
      aavePrices.set(
        assetName,
        usdPriceFromBaseUnit(
          price,
          decodeAaveOracleBaseCurrencyUnit(payload.baseCurrencyUnitCall.result)
        )
      );
    } catch {
      return false;
    }
  }
  if (aavePrices.size !== 2) return false;

  const seen = new Set<string>();
  for (const row of rows) {
    const asset = row.provider.endsWith(':collateral') ? 'collateral' : 'loan';
    const feed = REDSTONE_PILOT_FEEDS[asset];
    if (seen.has(asset)) return false;
    seen.add(asset);
    const rawPayload = row.rawEvidence.payload;
    const digest = row.rawEvidence.digest;
    const expectedAssetId = `eip155:1/erc20:${asset === 'collateral' ? reserveAssets()[0] : reserveAssets()[1]}`;
    if (
      row.kind !== 'oracle_assessment' ||
      row.provider !== `${REDSTONE_DATA_SERVICE_ID}:${asset}` ||
      row.source.sourceId !== row.provider ||
      row.source.sourceType !== 'signed_attestation' ||
      row.source.endpoint !== REDSTONE_AUTHENTICATED_GATEWAY_URL ||
      row.source.contractAddress !== null ||
      row.source.method !== REDSTONE_PILOT_METHOD ||
      row.source.schemaVersion !== REDSTONE_PILOT_SCHEMA_VERSION ||
      row.source.marketId !== marketId() ||
      JSON.stringify(row.source.assetIds) !== JSON.stringify([expectedAssetId]) ||
      row.maxAgeSeconds !== REDSTONE_PILOT_MAX_AGE_SECONDS ||
      !rawPayload ||
      !digest ||
      keccak256(toBytes(rawPayload)).toLowerCase() !== digest.toLowerCase() ||
      row.attestation?.uid !== digest ||
      row.attestation.attester !== REDSTONE_DATA_SERVICE_ID
    )
      return false;

    const verifiedPrice = verifyRedstonePilotPayload(rawPayload, feed.dataFeedId, {
      nowMs,
      authorizedSigners: options.authorizedSigners,
    });
    if (
      !verifiedPrice ||
      verifiedPrice.signerCount < 3 ||
      row.observedAt !== verifiedPrice.observedAt
    )
      return false;
    const observedAt = Date.parse(verifiedPrice.observedAt);
    const retrievedAt = Date.parse(row.retrievedAt);
    if (
      !Number.isFinite(observedAt) ||
      !Number.isFinite(retrievedAt) ||
      retrievedAt < observedAt ||
      retrievedAt - observedAt > REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000 ||
      nowMs - observedAt > REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000
    )
      return false;

    const aavePrice = aavePrices.get(asset);
    if (!aavePrice) return false;
    const deviationPct =
      (Math.abs(aavePrice - verifiedPrice.priceUsd) / verifiedPrice.priceUsd) * 100;
    const conflict = deviationPct > feed.maxDeviationPct;
    if (
      (conflict && (row.status !== 'CONFLICT' || row.verification.status !== 'failed')) ||
      (!conflict && (row.status !== 'VERIFIED' || row.verification.status !== 'passed')) ||
      row.verification.method !== 'provider_attestation' ||
      !row.verification.independent ||
      !row.verification.reference ||
      !row.verification.reference.includes(`max-deviation=${feed.maxDeviationPct}%`)
    )
      return false;
    if (
      conflict &&
      !row.verification.reference.includes(
        `price-deviation=${deviationPct.toFixed(4)}% exceeds=${feed.maxDeviationPct}%`
      )
    )
      return false;
  }
  return seen.size === rows.length;
}

/** Replay every VERIFIED observation; only provider adapters in the reviewed allowlist pass. */
export async function verifyTelegramEvidenceReplay(
  value: unknown,
  options: {
    fetchImpl?: FetchLike;
    nowMs?: number;
    deadlineAt?: number;
    authorizedSigners?: readonly string[];
  } = {}
): Promise<boolean> {
  const contract = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (
    !contract.success ||
    contract.data.schema !== 'insight.telegram-assessment-evidence.v3' ||
    !hasRequiredTelegramEvidenceCoverage(contract.data)
  )
    return false;
  const verified = contract.data.observations.filter((row) => row.status === 'VERIFIED');
  const redstoneConflicts = contract.data.observations.filter(
    (row) => row.status === 'CONFLICT' && row.provider.startsWith(`${REDSTONE_DATA_SERVICE_ID}:`)
  );
  const replayRows = [...verified, ...redstoneConflicts];
  if (replayRows.length === 0) return true;
  if (
    verified.some((row) => !isTelegramEvidenceReplaySupported(row.kind, row.provider)) ||
    redstoneConflicts.some(
      (row) =>
        row.kind !== 'oracle_assessment' ||
        !['redstone-primary-prod:collateral', 'redstone-primary-prod:loan'].includes(row.provider)
    )
  )
    return false;
  const protocolRows = verified.filter((row) => row.kind === 'protocol_parameters');
  const oracleRows = verified.filter(
    (row) => row.kind === 'oracle_assessment' && row.provider.startsWith('aave-v3-ethereum-oracle:')
  );
  const redstoneRows = [...verified, ...redstoneConflicts].filter(
    (row) =>
      row.kind === 'oracle_assessment' && row.provider.startsWith(`${REDSTONE_DATA_SERVICE_ID}:`)
  );
  const deadlineAt = options.deadlineAt ?? Date.now() + AAVE_PILOT_REQUEST_BUDGET_MS;
  if (
    protocolRows.length > 1 ||
    (oracleRows.length !== 0 && oracleRows.length !== 2) ||
    (redstoneRows.length !== 0 && redstoneRows.length > 2) ||
    protocolRows.length + oracleRows.length + redstoneRows.length !== replayRows.length
  )
    return false;
  const [protocolResults, oracleResults] = await Promise.all([
    Promise.all(
      protocolRows.map((row) => verifyAaveEthereumPilotEvidence(row, { ...options, deadlineAt }))
    ),
    Promise.all(
      oracleRows.length === 2
        ? [verifyAaveEthereumOracleEvidenceSet(oracleRows, { ...options, deadlineAt })]
        : []
    ),
  ]);
  const results = [
    ...protocolResults,
    ...oracleResults,
    ...(redstoneRows.length > 0
      ? [
          verifyRedstonePilotEvidenceSet(redstoneRows, oracleRows, {
            nowMs: options.nowMs,
            authorizedSigners: options.authorizedSigners,
          }),
        ]
      : []),
  ];
  const resolvedResults = await Promise.all(results);
  return resolvedResults.every(Boolean);
}

/** Read one exact Ethereum Aave V3 reserve pair and retain bounded replay data. */
export async function collectAaveEthereumPilotEvidence(
  options: {
    fetchImpl?: FetchLike;
    now?: () => Date;
    redstone?: Parameters<typeof collectRedstonePilotEvidence>[0];
  } = {}
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadlineAt = Date.now() + AAVE_PILOT_REQUEST_BUDGET_MS;
  const blockValue = await postRpc(
    SOURCE_ENDPOINT,
    'eth_getBlockByNumber',
    ['latest', false],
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
  const blockHash = block.hash.toLowerCase();
  const blockTimestamp = new Date(Number(BigInt(block.timestamp)) * 1_000).toISOString();
  const pool = AaveV3Ethereum.POOL.toLowerCase() as `0x${string}`;
  const [weth, usdc] = reserveAssets();
  const assets = [weth, usdc] as const;
  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
  const oraclePriceCall = aaveOraclePriceCall();
  const oracleBaseCurrencyUnitCall = aaveOracleBaseCurrencyUnitCall();
  const oracleAssets = aaveOracleAssets();
  const adapterCallDefinitions = aaveAdapterCallData();
  const redstoneCollectionPromise = collectRedstonePilotEvidence({
    ...options.redstone,
    nowMs: options.redstone?.nowMs ?? Date.now(),
  });
  const [
    calls,
    oraclePriceResult,
    oracleBaseCurrencyUnitResult,
    oracleSourceResultsRaw,
    adapterResultsRaw,
  ] = await Promise.all([
    Promise.all(
      assets.map(async (assetAddress) => {
        const data = encodeFunctionData({
          abi: AAVE_POOL_CONFIGURATION_ABI,
          functionName: 'getConfiguration',
          args: [assetAddress],
        });
        const result = z
          .string()
          .regex(/^0x[\da-f]{64}$/i)
          .parse(
            await postRpc(
              SOURCE_ENDPOINT,
              'eth_call',
              [{ to: pool, data }, blockTag],
              fetchImpl,
              deadlineAt
            )
          );
        return {
          assetId: ethereumAssetId(assetAddress),
          assetAddress,
          to: pool,
          data,
          result: result.toLowerCase(),
        };
      })
    ),
    postRpc(
      SOURCE_ENDPOINT,
      'eth_call',
      [{ to: oraclePriceCall.to, data: oraclePriceCall.data }, blockTag],
      fetchImpl,
      deadlineAt
    ),
    postRpc(
      SOURCE_ENDPOINT,
      'eth_call',
      [{ to: oracleBaseCurrencyUnitCall.to, data: oracleBaseCurrencyUnitCall.data }, blockTag],
      fetchImpl,
      deadlineAt
    ),
    Promise.all(
      oracleAssets.map((asset) => {
        const sourceCall = aaveOracleSourceCall(asset.assetAddress);
        return postRpc(
          SOURCE_ENDPOINT,
          'eth_call',
          [{ to: sourceCall.to, data: sourceCall.data }, blockTag],
          fetchImpl,
          deadlineAt
        );
      })
    ),
    Promise.all(
      adapterCallDefinitions.map((call) =>
        postRpc(
          SOURCE_ENDPOINT,
          'eth_call',
          [{ to: call.to, data: call.data }, blockTag],
          fetchImpl,
          deadlineAt
        )
      )
    ),
  ]);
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
  const feedReadsRaw = await Promise.all(
    oracleAssets.map(async (asset) => {
      const call = feedCallDefinitions[asset.name];
      const decimalsCall = aaveFeedDecimalsCall(call.to);
      const descriptionData = encodeFunctionData({
        abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
        functionName: 'description',
      });
      const [descriptionResult, roundResult, decimalsResult] = await Promise.all([
        postRpc(
          SOURCE_ENDPOINT,
          'eth_call',
          [{ to: call.to, data: descriptionData }, blockTag],
          fetchImpl,
          deadlineAt
        ),
        postRpc(
          SOURCE_ENDPOINT,
          'eth_call',
          [{ to: call.to, data: call.data }, blockTag],
          fetchImpl,
          deadlineAt
        ),
        postRpc(
          SOURCE_ENDPOINT,
          'eth_call',
          [{ to: decimalsCall.to, data: decimalsCall.data }, blockTag],
          fetchImpl,
          deadlineAt
        ),
      ]);
      return { asset, descriptionResult, roundResult, decimalsResult };
    })
  );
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
    schema: 'insight.aave-ethereum-reserve-evidence.v1',
    chainId: 1,
    blockNumber,
    blockHash,
    blockTimestamp,
    calls,
  });
  if (!validatePilotReserves(payload)) throw new Error('AAVE_PILOT_RESERVE_UNAVAILABLE');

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
  const source = expectedSource();
  const chain = {
    chainId: 1,
    blockNumber,
    blockHash,
    readWindow: { startBlock: blockNumber, endBlock: blockNumber },
  };
  const protocolObservation = {
    kind: 'protocol_parameters',
    provider: SOURCE_ID,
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
      reference: `eip155:1/block/${blockNumber}`,
      independent: true,
    },
  };
  const protocolVerificationPromise = verifyAaveEthereumPilotEvidence(protocolObservation, {
    fetchImpl,
    nowMs: retrievedMs,
    deadlineAt,
  });

  const oraclePayloads = aaveOracleEvidencePayloads({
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
    const provider = `aave-v3-ethereum-oracle:${asset.name}` as const;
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
        endpoint: SOURCE_ENDPOINT,
        contractAddress: AaveV3Ethereum.ORACLE.toLowerCase(),
        method: ORACLE_SOURCE_METHOD,
        schemaVersion: ORACLE_SOURCE_SCHEMA,
        marketId: marketId(),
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
        reference: `eip155:1/block/${blockNumber}`,
        independent: true as const,
      },
    };
  });
  const oracleVerificationPromise = verifyAaveEthereumOracleEvidenceSet(oracleObservations, {
    fetchImpl,
    nowMs: retrievedMs,
    deadlineAt,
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
  const benchmarkEvidence = rawRedstoneEvidence.map((row) => {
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
    provider: SOURCE_ID,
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
      reference: verificationPassed ? `eip155:1/block/${blockNumber}` : null,
      independent: verificationPassed,
    },
  } as const;

  return {
    chain: { chainId: 1, blockNumber, blockHash, blockTimestamp },
    risk: {
      maxLtv: collateralFlags.maxLtvBps / 10_000,
      liquidationLtv: collateralFlags.liquidationThresholdBps / 10_000,
      source: SOURCE_ID as 'aave-v3-ethereum-pool',
      oracleAddress: AaveV3Ethereum.ORACLE.toLowerCase() as `0x${string}`,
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
  };
}
