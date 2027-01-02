import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';
import { DataPackage, NumericDataPoint } from '@redstone-finance/protocol';
import {
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  hashTypedData,
  keccak256,
  toBytes,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '@/lib/utils/canonicalJson';

import { formatTelegramEvidenceSummary } from '../../../../telegram-bot/src/telegram-evidence-summary';
import {
  collectAaveEthereumPilotEvidence,
  collectAavePilotEvidence,
  verifyAaveEthereumOracleEvidenceSet,
  verifyAaveEthereumPilotEvidence,
} from '../aave-ethereum-pilot';
import { verifyInsightTelegramScenarioAssessment } from '../bot-verification';
import {
  createTelegramAssessmentEvidenceContract,
  isValidInsightScenarioEvidenceContract,
  normalizeInsightScenarioRequest,
  summarizeTelegramAssessmentEvidence,
} from '../evidence-contract';
import { verifyTelegramEvidenceReplay } from '../evidence-replay-adapters';
import {
  applyTelegramEvidenceVerdictGate,
  TelegramScenarioInputSchema,
} from '../scenario-assessment';

import type { DataPackagesResponse } from '@redstone-finance/sdk';

const POOL_CONFIGURATION_ABI = [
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

const REDSTONE_PRIVATE_KEYS = [
  `0x${'1'.padStart(64, '0')}`,
  `0x${'2'.padStart(64, '0')}`,
  `0x${'3'.padStart(64, '0')}`,
] as const;

const PRICE_CAP_ADAPTER_ABI = [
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

const nowMs = Date.parse('2026-12-17T12:00:00.000Z');
const blockTimestamp = Math.floor(nowMs / 1_000) - 2;
const block = {
  number: '0x64',
  hash: `0x${'1'.repeat(64)}`,
  timestamp: `0x${blockTimestamp.toString(16)}`,
};
const weth = AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase();
const usdc = AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase();
const pool = AaveV3Ethereum.POOL.toLowerCase();
const usdcFeed = '0xEa674bBC33AE708Bc9EB4ba348b04E4eB55b496b'.toLowerCase();
const alternateUsdcFeed = `0x${'e'.repeat(40)}`;
const configurations = new Map<string, string>([
  [
    weth,
    `0x${((8_000n | (8_300n << 16n) | (1n << 56n)) as bigint).toString(16).padStart(64, '0')}`,
  ],
  [
    usdc,
    `0x${((7_700n | (8_000n << 16n) | (1n << 56n) | (1n << 58n)) as bigint).toString(16).padStart(64, '0')}`,
  ],
]);

const REPLAY_ENDPOINT_URL =
  process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum-rpc.publicnode.com';

function mockFetch(
  options: {
    replayMismatch?: boolean;
    blockHashMismatch?: boolean;
    oracleReplayMismatch?: boolean;
    oracleSourceMismatch?: boolean;
    oracleFeedStale?: boolean;
    oracleLoanFeedStale?: boolean;
    oracleFeedAddressMismatch?: boolean;
    oracleFeedDescriptionMismatch?: boolean;
    oracleFeedDecimalsMismatch?: boolean;
    oracleFeedPriceMismatch?: boolean;
    rpcReplyIdMismatch?: boolean;
  } = {}
) {
  const endpoints: string[] = [];
  const calls: Array<{ endpoint: string; method: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    const parsedBody = JSON.parse(String(init?.body)) as
      | { id: number; method: string; params: unknown[] }
      | Array<{ id: number; method: string; params: unknown[] }>;
    const batch = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    endpoints.push(endpoint);
    for (const item of batch) calls.push({ endpoint, method: item.method });
    const reply = batch.map((body) => {
      let result: unknown;
      if (body.method === 'eth_getBlockByNumber') {
        result = {
          ...block,
          ...(options.blockHashMismatch && endpoint === REPLAY_ENDPOINT_URL
            ? { hash: `0x${'2'.repeat(64)}` }
            : {}),
        };
      } else {
        const call = body.params[0] as { to: string; data: `0x${string}` };
        if (call.to.toLowerCase() === pool) {
          const decoded = decodeFunctionData({ abi: POOL_CONFIGURATION_ABI, data: call.data });
          const assetAddress = String(decoded.args[0]).toLowerCase();
          result = configurations.get(assetAddress);
          if (options.replayMismatch && endpoint === REPLAY_ENDPOINT_URL) {
            result = `0x${'0'.repeat(64)}`;
          }
        } else if (call.to.toLowerCase() === AaveV3Ethereum.ORACLE.toLowerCase()) {
          const decoded = decodeFunctionData({ abi: AAVE_ORACLE_ABI, data: call.data });
          if (decoded.functionName === 'BASE_CURRENCY_UNIT') {
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'BASE_CURRENCY_UNIT',
              result: 100_000_000n,
            });
          } else if (decoded.functionName === 'getAssetsPrices') {
            const prices = [2_000_000_000_00n, 100_000_000n];
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'getAssetsPrices',
              result:
                options.oracleReplayMismatch && endpoint === REPLAY_ENDPOINT_URL
                  ? [prices[0] ?? 1n, (prices[1] ?? 1n) + 1n]
                  : prices,
            });
          } else {
            const assetAddress = String(decoded.args[0]).toLowerCase();
            const source =
              assetAddress === weth
                ? AaveV3Ethereum.ASSETS.WETH.ORACLE
                : AaveV3Ethereum.ASSETS.USDC.ORACLE;
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'getSourceOfAsset',
              result:
                options.oracleSourceMismatch && endpoint !== REPLAY_ENDPOINT_URL
                  ? `0x${'9'.repeat(40)}`
                  : source,
            });
          }
        } else if (call.to.toLowerCase() === AaveV3Ethereum.ASSETS.USDC.ORACLE.toLowerCase()) {
          const decoded = decodeFunctionData({
            abi: PRICE_CAP_ADAPTER_ABI,
            data: call.data,
          });
          result = encodeFunctionResult({
            abi: PRICE_CAP_ADAPTER_ABI,
            functionName: decoded.functionName,
            result:
              decoded.functionName === 'ASSET_TO_USD_AGGREGATOR'
                ? options.oracleFeedAddressMismatch
                  ? alternateUsdcFeed
                  : usdcFeed
                : 100_000_000n,
          });
        } else if (
          call.to.toLowerCase() === AaveV3Ethereum.ASSETS.WETH.ORACLE.toLowerCase() ||
          call.to.toLowerCase() === usdcFeed ||
          (options.oracleFeedAddressMismatch && call.to.toLowerCase() === alternateUsdcFeed)
        ) {
          const isWeth = call.to.toLowerCase() === AaveV3Ethereum.ASSETS.WETH.ORACLE.toLowerCase();
          const descriptionSelector = encodeFunctionData({
            abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
            functionName: 'description',
          }).slice(0, 10);
          const decimalsSelector = encodeFunctionData({
            abi: AAVE_AGGREGATOR_DECIMALS_ABI,
            functionName: 'decimals',
          }).slice(0, 10);
          if (call.data.slice(0, 10).toLowerCase() === decimalsSelector.toLowerCase()) {
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_DECIMALS_ABI,
              functionName: 'decimals',
              result: options.oracleFeedDecimalsMismatch && isWeth ? 18 : 8,
            });
          } else if (call.data.slice(0, 10).toLowerCase() === descriptionSelector.toLowerCase()) {
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
              functionName: 'description',
              result:
                options.oracleFeedDescriptionMismatch && !isWeth
                  ? 'DAI / USD'
                  : isWeth
                    ? 'ETH / USD'
                    : 'USDC / USD',
            });
          } else {
            const decoded = decodeFunctionData({
              abi: AAVE_AGGREGATOR_ABI,
              data: call.data,
            });
            const staleSeconds =
              options.oracleFeedStale && isWeth
                ? 3_601
                : options.oracleLoanFeedStale && !isWeth
                  ? 82_801
                  : 1;
            const updatedAt = BigInt(blockTimestamp - staleSeconds);
            const answer =
              isWeth && options.oracleFeedPriceMismatch
                ? 1_990_000_000_00n
                : isWeth
                  ? 2_000_000_000_00n
                  : 101_000_000n;
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_ABI,
              functionName: decoded.functionName,
              result: [1n, answer, updatedAt, updatedAt, 1n],
            });
          }
        } else {
          throw new Error('Unexpected Aave contract');
        }
      }
      return {
        jsonrpc: '2.0',
        id: options.rpcReplyIdMismatch && endpoint === REPLAY_ENDPOINT_URL ? body.id + 1 : body.id,
        result,
      };
    });
    return {
      ok: true,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify(Array.isArray(parsedBody) ? reply : reply[0]),
    } as Response;
  };
  return { fetchImpl, endpoints, calls };
}

function redstoneOptions(atMs: number, prices: { ETH?: number; USDC?: number } = {}) {
  const packagesFor = (feedId: 'ETH' | 'USDC', price: number) =>
    REDSTONE_PRIVATE_KEYS.map((privateKey, index) =>
      new DataPackage(
        [new NumericDataPoint({ dataFeedId: feedId, value: price + index * 0.001 })],
        atMs - 1_000 - index * 100,
        `${feedId}-${index}`
      ).sign(privateKey)
    );
  const ethPackages = packagesFor('ETH', prices.ETH ?? 2_000);
  const usdcPackages = packagesFor('USDC', prices.USDC ?? 1);
  const authorizedSigners = ethPackages.map((item) => item.getSignerAddress());
  return {
    apiKey: 'test-gateway-key',
    nowMs: atMs,
    authorizedSigners,
    requestPackages: async () => ({ ETH: ethPackages, USDC: usdcPackages }) as DataPackagesResponse,
  };
}

const basePool = AaveV3Base.POOL.toLowerCase();
const baseOracle = AaveV3Base.ORACLE.toLowerCase();
const baseWeth = AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase();
const baseUsdc = AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase();
const baseWethFeed = AaveV3Base.ASSETS.WETH.ORACLE.toLowerCase();
const baseUsdcAdapter = AaveV3Base.ASSETS.USDC.ORACLE.toLowerCase();
const baseUsdcFeed = '0x1550207eAeB590D1557a6E6C066D3d57B5A4Dc65'.toLowerCase();
const baseConfigurations = new Map<string, string>([
  [
    baseWeth,
    `0x${((8_000n | (8_300n << 16n) | (1n << 56n)) as bigint).toString(16).padStart(64, '0')}`,
  ],
  [
    baseUsdc,
    `0x${((7_700n | (8_000n << 16n) | (1n << 56n) | (1n << 58n)) as bigint).toString(16).padStart(64, '0')}`,
  ],
]);

function mockBaseFetch(options: { oracleFeedStale?: boolean; capMismatch?: boolean } = {}) {
  const endpoints: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    const parsedBody = JSON.parse(String(init?.body)) as
      | { id: number; method: string; params: unknown[] }
      | Array<{ id: number; method: string; params: unknown[] }>;
    const batch = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    endpoints.push(endpoint);
    const reply = batch.map((body) => {
      let result: unknown;
      if (body.method === 'eth_getBlockByNumber') {
        result = block;
      } else {
        const call = body.params[0] as { to: string; data: `0x${string}` };
        const to = call.to.toLowerCase();
        if (to === basePool) {
          const decoded = decodeFunctionData({ abi: POOL_CONFIGURATION_ABI, data: call.data });
          result = baseConfigurations.get(String(decoded.args[0]).toLowerCase());
        } else if (to === baseOracle) {
          const decoded = decodeFunctionData({ abi: AAVE_ORACLE_ABI, data: call.data });
          if (decoded.functionName === 'BASE_CURRENCY_UNIT') {
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'BASE_CURRENCY_UNIT',
              result: 100_000_000n,
            });
          } else if (decoded.functionName === 'getAssetsPrices') {
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'getAssetsPrices',
              result: [200_000_000_000n, 100_000_000n],
            });
          } else {
            const assetAddress = String(decoded.args[0]).toLowerCase();
            result = encodeFunctionResult({
              abi: AAVE_ORACLE_ABI,
              functionName: 'getSourceOfAsset',
              result: assetAddress === baseWeth ? baseWethFeed : baseUsdcAdapter,
            });
          }
        } else if (to === baseUsdcAdapter) {
          const decoded = decodeFunctionData({ abi: PRICE_CAP_ADAPTER_ABI, data: call.data });
          result = encodeFunctionResult({
            abi: PRICE_CAP_ADAPTER_ABI,
            functionName: decoded.functionName,
            result:
              decoded.functionName === 'ASSET_TO_USD_AGGREGATOR'
                ? baseUsdcFeed
                : options.capMismatch
                  ? 103_000_000n
                  : 104_000_000n,
          });
        } else if (to === baseWethFeed || to === baseUsdcFeed) {
          const isWeth = to === baseWethFeed;
          const descriptionSelector = encodeFunctionData({
            abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
            functionName: 'description',
          }).slice(0, 10);
          const decimalsSelector = encodeFunctionData({
            abi: AAVE_AGGREGATOR_DECIMALS_ABI,
            functionName: 'decimals',
          }).slice(0, 10);
          if (call.data.slice(0, 10).toLowerCase() === decimalsSelector.toLowerCase()) {
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_DECIMALS_ABI,
              functionName: 'decimals',
              result: 8,
            });
          } else if (call.data.slice(0, 10).toLowerCase() === descriptionSelector.toLowerCase()) {
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_DESCRIPTION_ABI,
              functionName: 'description',
              result: isWeth ? 'ETH / USD' : 'USDC / USD',
            });
          } else {
            const staleSeconds = options.oracleFeedStale && isWeth ? 1_201 : 1;
            const updatedAt = BigInt(blockTimestamp - staleSeconds);
            const answer = isWeth ? 200_000_000_000n : 100_000_000n;
            result = encodeFunctionResult({
              abi: AAVE_AGGREGATOR_ABI,
              functionName: 'latestRoundData',
              result: [1n, answer, updatedAt, updatedAt, 1n],
            });
          }
        } else {
          throw new Error('Unexpected Base Aave contract');
        }
      }
      return { jsonrpc: '2.0', id: body.id, result };
    });
    return {
      ok: true,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify(Array.isArray(parsedBody) ? reply : reply[0]),
    } as Response;
  };
  return { fetchImpl, endpoints };
}

describe('Ethereum Aave V3 pilot evidence', () => {
  it('captures WETH and USDC reserve state at one block and replays it through an independent RPC', async () => {
    const mock = mockFetch();
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });

    expect(collected.chain).toMatchObject({
      chainId: 1,
      blockNumber: '100',
      blockHash: block.hash,
    });
    expect(collected.risk).toMatchObject({
      maxLtv: 0.8,
      liquidationLtv: 0.83,
      source: 'aave-v3-ethereum-pool',
    });
    expect(collected.evidence.verification).toMatchObject({
      method: 'chain_state_replay',
      status: 'passed',
      independent: true,
    });
    expect(collected.oracleEvidence).toHaveLength(2);
    expect(collected.oracleEvidence.map((row) => row.verification.status)).toEqual([
      'passed',
      'passed',
    ]);
    expect(collected.benchmarkEvidence.map((row) => row.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(collected.aaveOraclePricesUsd).toEqual({ collateral: 2_000, loan: 1 });
    expect(new Set(mock.endpoints)).toEqual(
      new Set(
        process.env.ALCHEMY_ETHEREUM_RPC?.trim()
          ? [process.env.ALCHEMY_ETHEREUM_RPC.trim()]
          : ['https://ethereum.publicnode.com', 'https://ethereum-rpc.publicnode.com']
      )
    );
    expect(mock.calls).toHaveLength(31);
    expect(collected.oracleEvidence.map((row) => row.maxAgeSeconds)).toEqual([3_600, 82_800]);
    const loanOraclePayload = JSON.parse(collected.oracleEvidence[1]!.rawPayload) as {
      feedPolicy: {
        admin: string;
        deviationThresholdPercent: string;
        feedAddress: string;
        heartbeatSeconds: number;
        referenceUrl: string;
      };
    };
    expect(loanOraclePayload.feedPolicy).toMatchObject({
      admin: 'Aave governance',
      deviationThresholdPercent: '0.25',
      feedAddress: usdcFeed,
      heartbeatSeconds: 82_800,
      referenceUrl: expect.stringContaining('proto_mainnet_v3'),
    });

    const observation = {
      ...collected.evidence,
      status: 'VERIFIED',
      chain: {
        chainId: 1,
        blockNumber: collected.chain.blockNumber,
        blockHash: collected.chain.blockHash,
        readWindow: {
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
      },
      rawEvidence: {
        locator: null,
        payload: collected.evidence.rawPayload,
        digestAlgorithm: 'keccak256',
        digest: collected.evidence.payloadDigest,
      },
    };
    expect(
      await verifyAaveEthereumPilotEvidence(observation, {
        fetchImpl: mock.fetchImpl,
        nowMs,
      })
    ).toBe(true);
    expect(
      await verifyAaveEthereumPilotEvidence(observation, {
        fetchImpl: mock.fetchImpl,
        nowMs,
        deadlineAt: Date.now() - 1,
      })
    ).toBe(false);
    const evidenceContract = {
      schema: 'insight.telegram-assessment-evidence.v3',
      version: 3,
      requestHash: `0x${'1'.repeat(64)}`,
      request: { scenario: 'base_lending', input: { protocolId: 'aave-v3-ethereum' } },
      evaluatedAt: collected.evidence.retrievedAt,
      inputSources: [{ path: '/input/protocolId', kind: 'reviewed_configuration' }],
      observations: [
        {
          kind: 'protocol_parameters',
          provider: collected.evidence.provider,
          status: 'VERIFIED',
          retrievedAt: collected.evidence.retrievedAt,
          observedAt: collected.evidence.observedAt,
          freshnessSeconds:
            (Date.parse(collected.evidence.retrievedAt) -
              Date.parse(collected.evidence.observedAt)) /
            1_000,
          chain: observation.chain,
          attestation: null,
          source: collected.evidence.source,
          rawEvidence: observation.rawEvidence,
          maxAgeSeconds: collected.evidence.maxAgeSeconds,
          verification: collected.evidence.verification,
          requiredForAllow: true,
        },
        ...collected.oracleEvidence.map((row) => ({
          kind: row.kind,
          provider: row.provider,
          status: 'VERIFIED',
          retrievedAt: row.retrievedAt,
          observedAt: row.observedAt,
          freshnessSeconds: (Date.parse(row.retrievedAt) - Date.parse(row.observedAt)) / 1_000,
          chain: observation.chain,
          attestation: null,
          source: row.source,
          rawEvidence: {
            locator: null,
            payload: row.rawPayload,
            digestAlgorithm: 'keccak256',
            digest: row.payloadDigest,
          },
          maxAgeSeconds: row.maxAgeSeconds,
          verification: row.verification,
          requiredForAllow: true,
        })),
        ...collected.benchmarkEvidence.map((entry) => {
          const row = entry.observation;
          return {
            kind: row.kind,
            provider: row.provider,
            status: entry.status,
            retrievedAt: row.retrievedAt,
            observedAt: row.observedAt,
            freshnessSeconds:
              row.observedAt === null
                ? null
                : (Date.parse(row.retrievedAt) - Date.parse(row.observedAt)) / 1_000,
            chain: null,
            attestation: {
              uid: row.payloadDigest ?? 'unavailable',
              attester: 'redstone-primary-prod',
            },
            source: row.source,
            rawEvidence: {
              locator: null,
              payload: row.rawPayload,
              digestAlgorithm: 'keccak256',
              digest: row.payloadDigest,
            },
            maxAgeSeconds: row.maxAgeSeconds,
            verification: row.verification,
            requiredForAllow: true,
          };
        }),
      ],
      accountState: 'not_read',
      transactionAuthority: 'none',
    };
    const missingRedstoneRows = {
      ...evidenceContract,
      observations: evidenceContract.observations.filter(
        (row) => !row.provider.startsWith('redstone-primary-prod:')
      ),
    };
    expect(
      await verifyAaveEthereumOracleEvidenceSet(
        evidenceContract.observations.filter((row) =>
          row.provider.startsWith('aave-v3-ethereum-oracle:')
        ),
        { fetchImpl: mock.fetchImpl, nowMs }
      )
    ).toBe(true);
    expect(
      await verifyTelegramEvidenceReplay(missingRedstoneRows, {
        fetchImpl: mock.fetchImpl,
        nowMs,
      })
    ).toBe(false);
    expect(
      await verifyTelegramEvidenceReplay(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs,
        authorizedSigners: redstoneOptions(nowMs).authorizedSigners,
      })
    ).toBe(true);
  });

  it('leaves evidence unverified when replayed chain data conflicts', async () => {
    const mock = mockFetch({ replayMismatch: true });
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });

    expect(collected.evidence.verification.status).toBe('not_attempted');
    expect(
      await verifyAaveEthereumPilotEvidence(
        {
          ...collected.evidence,
          status: 'VERIFIED',
          chain: {
            chainId: 1,
            blockNumber: collected.chain.blockNumber,
            blockHash: collected.chain.blockHash,
            readWindow: {
              startBlock: collected.chain.blockNumber,
              endBlock: collected.chain.blockNumber,
            },
          },
          rawEvidence: {
            locator: null,
            payload: collected.evidence.rawPayload,
            digestAlgorithm: 'keccak256',
            digest: collected.evidence.payloadDigest,
          },
        },
        { fetchImpl: mock.fetchImpl, nowMs }
      )
    ).toBe(false);
  });

  it('rejects replay evidence when the RPC response id does not match the request', async () => {
    const sourceMock = mockFetch();
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: sourceMock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });
    const observation = {
      ...collected.evidence,
      status: 'VERIFIED',
      chain: {
        chainId: 1,
        blockNumber: collected.chain.blockNumber,
        blockHash: collected.chain.blockHash,
        readWindow: {
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
      },
      rawEvidence: {
        locator: null,
        payload: collected.evidence.rawPayload,
        digestAlgorithm: 'keccak256',
        digest: collected.evidence.payloadDigest,
      },
    };

    expect(
      await verifyAaveEthereumPilotEvidence(observation, {
        fetchImpl: mockFetch({ rpcReplyIdMismatch: true }).fetchImpl,
        nowMs,
      })
    ).toBe(false);
  });

  it('marks an independent price disagreement as CONFLICT and rejects ALLOW eligibility', async () => {
    const mock = mockFetch();
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs, { ETH: 1_900, USDC: 0.98 }),
    });
    const input = {
      protocolId: 'aave-v3-ethereum',
      chainId: 1,
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 2_000,
    };
    const evidenceContract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: {
        evaluatedAt: collected.evidence.retrievedAt,
        scope: { chainId: 1, protocolId: 'aave-v3-ethereum' },
        chainReadWindow: {
          chainId: 1,
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
        chainReadBlock: {
          number: collected.chain.blockNumber,
          hash: collected.chain.blockHash,
        },
        market: { parameterSource: 'aave-v3-ethereum-pool' },
        oracleChecks: {},
        sourceEvidence: [
          collected.evidence,
          ...collected.oracleEvidence,
          ...collected.benchmarkEvidence.map((row) => row.observation),
        ],
      },
    });

    expect(collected.benchmarkEvidence.map((row) => row.status)).toEqual(['CONFLICT', 'CONFLICT']);
    expect(summarizeTelegramAssessmentEvidence(evidenceContract)?.status).toBe('CONFLICT');
    expect(summarizeTelegramAssessmentEvidence(evidenceContract)?.allowEligible).toBe(false);
    expect(
      isValidInsightScenarioEvidenceContract(
        evidenceContract,
        {
          scenario: 'base_lending',
          input,
        },
        nowMs
      )
    ).toBe(true);
    expect(
      await verifyTelegramEvidenceReplay(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs,
        authorizedSigners: redstoneOptions(nowMs).authorizedSigners,
      })
    ).toBe(true);
  });

  it('leaves Aave oracle evidence unverified when replayed prices differ', async () => {
    const mock = mockFetch({ oracleReplayMismatch: true });
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });

    expect(collected.oracleEvidence.map((row) => row.verification.status)).toEqual([
      'not_attempted',
      'not_attempted',
    ]);
  });

  it('rejects an unreviewed Aave oracle source before attempting replay', async () => {
    const mock = mockFetch({ oracleSourceMismatch: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_SOURCE_MISMATCH');
  });

  it('rejects a fresh block whose configured oracle feed round is stale', async () => {
    const mock = mockFetch({ oracleFeedStale: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_STALE');
  });

  it('enforces the reviewed 23-hour USDC feed heartbeat', async () => {
    const mock = mockFetch({ oracleLoanFeedStale: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_STALE');
  });

  it('rejects a Chainlink feed whose on-chain description differs from the reviewed mapping', async () => {
    const mock = mockFetch({ oracleFeedDescriptionMismatch: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_POLICY_MISMATCH');
  });

  it('rejects a USDC aggregator address outside the dated feed mapping', async () => {
    const mock = mockFetch({ oracleFeedAddressMismatch: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_POLICY_MISMATCH');
  });

  it('rejects Aave oracle prices that do not match the configured source feed', async () => {
    const mock = mockFetch({ oracleFeedPriceMismatch: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_PRICE_MISMATCH');
  });

  it('rejects price feeds whose decimals cannot be aligned to the Aave base currency unit', async () => {
    const mock = mockFetch({ oracleFeedDecimalsMismatch: true });
    await expect(
      collectAaveEthereumPilotEvidence({
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_SCALE_MISMATCH');
  });

  it('rejects a different reserve identity before making replay requests', async () => {
    const mock = mockFetch();
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });
    mock.calls.length = 0;
    const observation = {
      ...collected.evidence,
      status: 'VERIFIED',
      source: { ...collected.evidence.source, marketId: 'eip155:1/aave-v3:other' },
      chain: {
        chainId: 1,
        blockNumber: collected.chain.blockNumber,
        blockHash: collected.chain.blockHash,
        readWindow: {
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
      },
      rawEvidence: {
        locator: null,
        payload: collected.evidence.rawPayload,
        digestAlgorithm: 'keccak256',
        digest: collected.evidence.payloadDigest,
      },
    };
    expect(
      await verifyAaveEthereumPilotEvidence(observation, { fetchImpl: mock.fetchImpl, nowMs })
    ).toBe(false);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('Telegram Aave pilot end-to-end flow', () => {
  it('carries an assessed pilot through EIP-712 verification and a Telegram evidence summary', async () => {
    const mock = mockFetch();
    const redstone = redstoneOptions(nowMs);
    const collected = await collectAaveEthereumPilotEvidence({
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone,
    });
    const parsedRequest = TelegramScenarioInputSchema.parse({
      scenario: 'base_lending',
      input: {
        chainId: 1,
        protocolId: 'aave-v3-ethereum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 2_000,
      },
    });
    const request = { scenario: parsedRequest.scenario, input: parsedRequest.input };
    const normalizedRequest = normalizeInsightScenarioRequest(request);
    expect(normalizedRequest).not.toBeNull();
    const assessmentEvidence = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input: parsedRequest.input,
      assessment: {
        evaluatedAt: new Date(nowMs).toISOString(),
        scope: { chainId: 1, protocolId: 'aave-v3-ethereum' },
        chainReadWindow: {
          chainId: 1,
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
        chainReadBlock: {
          number: collected.chain.blockNumber,
          hash: collected.chain.blockHash,
        },
        market: { parameterSource: collected.risk.source },
        oracleChecks: {},
        sourceEvidence: [
          collected.evidence,
          ...collected.oracleEvidence,
          ...collected.benchmarkEvidence.map((row) => row.observation),
        ],
      },
    });
    const evidenceReview = summarizeTelegramAssessmentEvidence(assessmentEvidence);
    expect(evidenceReview).toMatchObject({ allowEligible: true, required: 5, verified: 5 });
    const verdict = applyTelegramEvidenceVerdictGate('ALLOW', evidenceReview!);
    const assessment = {
      schema: 'insight.telegram-lending-readonly-assessment.v1',
      request: normalizedRequest,
      scope: {
        chainId: 1,
        protocolId: 'aave-v3-ethereum',
        transactionAuthority: 'none',
      },
      verdict,
      projected: { ltv: 0.4 },
      evidenceContract: assessmentEvidence,
      evidenceReview,
    };
    const signer = privateKeyToAccount(`0x${'47'.repeat(32)}` as `0x${string}`);
    const assessmentHash = keccak256(
      toBytes(canonicalJsonString({ scenario: 'base_lending', assessment }))
    );
    const issuedAt = Math.floor(nowMs / 1_000) - 5;
    const validUntil = issuedAt + 300;
    const domain = { name: 'Insight Telegram Read-only Assessment', version: '1' } as const;
    const types = {
      TelegramScenarioAssessment: [
        { name: 'assessmentHash', type: 'bytes32' },
        { name: 'scenario', type: 'string' },
        { name: 'verdict', type: 'uint8' },
        { name: 'issuedAt', type: 'uint256' },
        { name: 'validUntil', type: 'uint256' },
        { name: 'schemaVersion', type: 'uint256' },
      ],
    } as const;
    const typedData = {
      domain,
      types,
      primaryType: 'TelegramScenarioAssessment' as const,
      message: {
        assessmentHash,
        scenario: 'base_lending',
        verdict: 0,
        issuedAt: BigInt(issuedAt),
        validUntil: BigInt(validUntil),
        schemaVersion: 2n,
      },
    };
    const decision = {
      schema: 'insight.telegram-scenario-assessment.v2',
      scenario: 'base_lending',
      assessment,
      attestation: {
        type: 'TelegramScenarioAssessment',
        data: {
          assessmentHash,
          scenario: 'base_lending',
          verdict: 0,
          issuedAt,
          validUntil,
          schemaVersion: 2,
        },
        attester: signer.address,
        signature: await signer.signTypedData(typedData),
        uid: hashTypedData(typedData),
        signedAt: new Date(issuedAt * 1_000).toISOString(),
        validForSeconds: validUntil - issuedAt,
        eip712: { domain, types, primaryType: 'TelegramScenarioAssessment' },
      },
    };
    const verified = await verifyInsightTelegramScenarioAssessment({
      request: normalizedRequest,
      decision,
      keyRegistry: {
        keys: [
          {
            key_id: 'insight-telegram-test',
            public_key: signer.address,
            validFrom: new Date(0).toISOString(),
            validUntil: null,
            role: 'attester',
            revoked: false,
          },
        ],
        revoked: [],
      },
      now: nowMs,
      verifyEvidenceReplay: (contract) =>
        verifyTelegramEvidenceReplay(contract, {
          fetchImpl: mock.fetchImpl,
          nowMs,
          authorizedSigners: redstone.authorizedSigners,
        }),
    });
    const summary = formatTelegramEvidenceSummary(
      verified.decision.assessment.evidenceContract,
      'zh'
    );

    expect(verified.assessmentHash).toBe(assessmentHash);
    expect(verified.decision.assessment.verdict).toBe('ALLOW');
    expect(summary).toContain('5/5 项关键证据 VERIFIED');
    expect(summary).toContain('redstone-primary-prod:collateral');
    expect(summary).not.toContain('signed-data-packages');
    expect(summary).not.toContain('test-gateway-key');
  });
});

describe('Base Aave V3 pilot evidence', () => {
  it('reuses the same fresh WETH/USDC RedStone feed for the Base market and reaches ALLOW eligibility', async () => {
    const mock = mockBaseFetch();
    const collected = await collectAavePilotEvidence('aave-v3-base', {
      fetchImpl: mock.fetchImpl,
      now: () => new Date(nowMs),
      redstone: redstoneOptions(nowMs),
    });
    expect(collected.chain.chainId).toBe(8453);
    expect(collected.risk.source).toBe('aave-v3-base-pool');
    expect(collected.oracleEvidence.map((row) => row.provider)).toEqual([
      'aave-v3-base-oracle:collateral',
      'aave-v3-base-oracle:loan',
    ]);
    expect(collected.evidence.verification.status).toBe('passed');
    expect(collected.oracleEvidence.every((row) => row.verification.status === 'passed')).toBe(
      true
    );
    expect(collected.benchmarkEvidence.map((row) => row.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(mock.endpoints.every((endpoint) => endpoint.includes('base'))).toBe(true);

    const input = {
      protocolId: 'aave-v3-base',
      chainId: 8453,
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 5_000,
      debtValueUsd: 2_000,
    };
    const evidenceContract = createTelegramAssessmentEvidenceContract({
      scenario: 'base_lending',
      input,
      assessment: {
        evaluatedAt: collected.evidence.retrievedAt,
        scope: { chainId: 8453, protocolId: 'aave-v3-base' },
        chainReadWindow: {
          chainId: 8453,
          startBlock: collected.chain.blockNumber,
          endBlock: collected.chain.blockNumber,
        },
        chainReadBlock: {
          number: collected.chain.blockNumber,
          hash: collected.chain.blockHash,
        },
        market: { parameterSource: collected.risk.source },
        oracleChecks: {},
        sourceEvidence: [
          collected.evidence,
          ...collected.oracleEvidence,
          ...collected.benchmarkEvidence.map((row) => row.observation),
        ],
      },
    });

    const review = summarizeTelegramAssessmentEvidence(evidenceContract);
    expect(review).toMatchObject({ allowEligible: true, required: 5, verified: 5 });
    expect(
      isValidInsightScenarioEvidenceContract(
        evidenceContract,
        { scenario: 'base_lending', input },
        nowMs
      )
    ).toBe(true);
    expect(applyTelegramEvidenceVerdictGate('ALLOW', review!)).toBe('ALLOW');
    expect(
      await verifyTelegramEvidenceReplay(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs,
        authorizedSigners: redstoneOptions(nowMs).authorizedSigners,
      })
    ).toBe(true);

    const tampered = {
      ...evidenceContract,
      observations: evidenceContract.observations.map((row) =>
        row.provider === 'aave-v3-base-pool'
          ? { ...row, source: { ...row.source, marketId: 'eip155:1/aave-v3:other' } }
          : row
      ),
    };
    expect(
      isValidInsightScenarioEvidenceContract(tampered, { scenario: 'base_lending', input }, nowMs)
    ).toBe(false);
    expect(
      await verifyTelegramEvidenceReplay(tampered, {
        fetchImpl: mock.fetchImpl,
        nowMs,
        authorizedSigners: redstoneOptions(nowMs).authorizedSigners,
      })
    ).toBe(false);
  });

  it('fails closed when the Base WETH feed exceeds its 20-minute reviewed heartbeat', async () => {
    const mock = mockBaseFetch({ oracleFeedStale: true });
    await expect(
      collectAavePilotEvidence('aave-v3-base', {
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_STALE');
  });

  it('fails closed when the Base USDC cap adapter no longer matches the reviewed cap', async () => {
    const mock = mockBaseFetch({ capMismatch: true });
    await expect(
      collectAavePilotEvidence('aave-v3-base', {
        fetchImpl: mock.fetchImpl,
        now: () => new Date(nowMs),
        redstone: redstoneOptions(nowMs),
      })
    ).rejects.toThrow('AAVE_PILOT_ORACLE_PRICE_INVALID');
  });
});
