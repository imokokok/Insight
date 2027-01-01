import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';
import { encodeFunctionResult, keccak256, toBytes } from 'viem';

import {
  collectAaveBasePilotEvidence,
  verifyAaveBasePilotEvidence,
} from '../aave-ethereum-pilot.ts';
import { aaveConfig } from '../aave-pilot-config.ts';
import {
  createTelegramAssessmentEvidenceContract,
  summarizeTelegramAssessmentEvidence,
} from '../evidence-contract.ts';
import {
  dispatchTelegramEvidenceReplay,
  isRegisteredReplayAdapter,
} from '../evidence-replay-adapters.ts';
import { verifyKrakenOhlc1mReplay } from '../http-replay-primitives.ts';
import {
  AAVE_KRAKEN_BENCHMARK_FEEDS,
  collectKrakenAaveBenchmark,
  KRAKEN_OHLC_MAX_AGE_SECONDS,
} from '../kraken-benchmark.ts';
import { aaveBenchmarkIdentityMatches } from '../reviewed-evidence-profiles.ts';

const NOW_MS = Date.now();
const CLOSE_SEC = Math.floor(NOW_MS / 1_000) - 90;

function krakenPayload(product: 'ETH-USD' | 'USDC-USD', closeSec = CLOSE_SEC, close = '1600.00') {
  const canonical = product === 'ETH-USD' ? 'XETHZUSD' : 'USDCUSD';
  return {
    error: [],
    result: {
      [canonical]: [
        [closeSec - 60, close, close, close, close, close, '1.0', 2],
        [closeSec, close, close, close, close, close, '1.2', 3],
        [closeSec + 60, close, close, close, close, close, '0.0', 0],
      ],
      last: closeSec + 60,
    },
  };
}

function krakenFetch(overrides: { 'ETH-USD'?: string; 'USDC-USD'?: string } = {}): {
  fetchImpl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const product: 'ETH-USD' | 'USDC-USD' = url.includes('ETHUSD') ? 'ETH-USD' : 'USDC-USD';
    const body = JSON.stringify(krakenPayload(product, CLOSE_SEC, overrides[product] ?? '1600.00'));
    return makeJsonResponse(body);
  };
  return { fetchImpl, calls };
}

function makeJsonResponse(body: string): Response {
  let done = false;
  return {
    ok: true,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () =>
          done ? { done: true } : ((done = true), { done: false, value: Buffer.from(body) }),
        cancel: async () => undefined,
      }),
    },
    text: async () => body,
  } as unknown as Response;
}

function makeFailureResponse(status: number): Response {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    body: null,
    text: async () => '',
  } as unknown as Response;
}

const BASE_WETH = AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase();
const BASE_USDC = AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase();
const BASE_POOL = AaveV3Base.POOL.toLowerCase();
const BASE_ORACLE = AaveV3Base.ORACLE.toLowerCase();

function baselineSourceEvidence(benchmarkObservations: unknown[]) {
  return [
    {
      kind: 'protocol_parameters',
      provider: 'aave-v3-base-pool',
      retrievedAt: new Date(NOW_MS).toISOString(),
      observedAt: new Date(NOW_MS - 2_000).toISOString(),
      source: {
        sourceType: 'evm_rpc',
        sourceId: 'aave-v3-base-pool',
        endpoint: 'https://mainnet.base.org',
        contractAddress: BASE_POOL,
        method: 'Pool.getConfiguration(address)',
        schemaVersion: 'aave-v3-pool-configuration-v1',
        marketId: `eip155:8453/aave-v3:${BASE_POOL}:${BASE_WETH}:${BASE_USDC}`,
        assetIds: [`eip155:8453/erc20:${BASE_WETH}`, `eip155:8453/erc20:${BASE_USDC}`],
      },
      rawPayload: '0x01',
      payloadLocator: null,
      payloadDigest: keccak256(toBytes('0x01')),
      maxAgeSeconds: 300,
      verification: {
        method: 'chain_state_replay',
        status: 'passed',
        reference: 'eip155:8453/block/100',
        independent: true,
      },
    },
    ...(['collateral', 'loan'] as const).map((asset) => ({
      kind: 'oracle_assessment',
      provider: `aave-v3-base-oracle:${asset}`,
      retrievedAt: new Date(NOW_MS).toISOString(),
      observedAt: new Date(NOW_MS - 2_000).toISOString(),
      source: {
        sourceType: 'evm_rpc',
        sourceId: `aave-v3-base-oracle:${asset}`,
        endpoint: 'https://mainnet.base.org',
        contractAddress: BASE_ORACLE,
        method: 'AaveOracle.getAssetsPrices/getSourceOfAsset + feed.description/latestRoundData',
        schemaVersion: 'aave-v3-oracle-price-source-v1',
        marketId: `eip155:8453/aave-v3:${BASE_POOL}:${BASE_WETH}:${BASE_USDC}`,
        assetIds: [`eip155:8453/erc20:${asset === 'collateral' ? BASE_WETH : BASE_USDC}`],
      },
      rawPayload: `0x${asset === 'collateral' ? '02' : '03'}`,
      payloadLocator: null,
      payloadDigest: keccak256(toBytes(asset === 'collateral' ? '0x02' : '0x03')),
      maxAgeSeconds: asset === 'collateral' ? 1_200 : 82_800,
      verification: {
        method: 'chain_state_replay',
        status: 'passed',
        reference: 'eip155:8453/block/100',
        independent: true,
      },
    })),
    ...benchmarkObservations,
  ];
}

function assessmentWithEvidence(
  sourceEvidence: unknown[],
  parameterSource = 'aave-v3-base-pool',
  extra: Record<string, unknown> = {}
) {
  return createTelegramAssessmentEvidenceContract({
    scenario: 'base_lending',
    input: {
      chainId: 8453,
      protocolId: 'aave-v3-base',
      action: 'borrow',
      collateralSymbol: 'WETH',
      loanSymbol: 'USDC',
      collateralValueUsd: 10_000,
      debtValueUsd: 2_500,
    },
    assessment: {
      evaluatedAt: new Date(NOW_MS).toISOString(),
      scope: { chainId: 8453, protocolId: 'aave-v3-base' },
      chainReadWindow: { chainId: 8453, startBlock: '100', endBlock: '100' },
      chainReadBlock: { number: '100', hash: `0x${'1'.repeat(64)}` },
      market: { parameterSource },
      oracleChecks: {},
      sourceEvidence,
      ...extra,
    },
  });
}

function assessmentWith(benchmarkObservations: unknown[], parameterSource = 'aave-v3-base-pool') {
  return assessmentWithEvidence(baselineSourceEvidence(benchmarkObservations), parameterSource);
}

describe('Base Aave 503 regression suite', () => {
  it('A1: collects a VERIFIED Kraken 1m OHLC benchmark pair for both Aave legs', async () => {
    const { fetchImpl, calls } = krakenFetch({ 'USDC-USD': '1.0000' });
    const rows = await collectKrakenAaveBenchmark({
      config: {
        collateral: { assetAddress: BASE_WETH },
        loan: { assetAddress: BASE_USDC },
        chainId: 8453,
      } as never,
      aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
      fetchImpl,
      nowMs: NOW_MS,
    });
    expect(calls).toHaveLength(2);
    expect(rows.map((row) => row.provider)).toEqual([
      'kraken-ohlc-1m:ETH-USD',
      'kraken-ohlc-1m:USDC-USD',
    ]);
    expect(rows.map((row) => row.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(rows[0]?.observation.maxAgeSeconds).toBe(KRAKEN_OHLC_MAX_AGE_SECONDS);
    expect(rows[0]?.observation.observedAt).toBe(new Date((CLOSE_SEC + 60) * 1_000).toISOString());
    expect(rows[0]?.observation.verification.reference).toContain('max-deviation=0.5%');
  });

  it('A1: binds Kraken benchmark rows into the evidence contract (no SCENARIO_EVIDENCE_SOURCE_UNBOUND)', async () => {
    const { fetchImpl } = krakenFetch({ 'USDC-USD': '1.0000' });
    const rows = await collectKrakenAaveBenchmark({
      config: {
        collateral: { assetAddress: BASE_WETH },
        loan: { assetAddress: BASE_USDC },
        chainId: 8453,
      } as never,
      aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
      fetchImpl,
      nowMs: NOW_MS,
    });
    const contract = assessmentWith(rows.map((row) => row.observation));
    expect(contract.observations).toHaveLength(5);
    expect(contract.observations.map((row) => row.provider)).toContain('kraken-ohlc-1m:ETH-USD');
    expect(contract.observations.map((row) => row.provider)).toContain('kraken-ohlc-1m:USDC-USD');
    const review = summarizeTelegramAssessmentEvidence(contract);
    expect(review).toMatchObject({ required: 5, verified: 5, allowEligible: true });
    expect(
      aaveBenchmarkIdentityMatches(contract.observations[3] as never, {
        protocolId: 'aave-v3-base',
        chainId: 8453,
      })
    ).toBe(true);
    expect(
      aaveBenchmarkIdentityMatches(contract.observations[3] as never, {
        protocolId: 'aave-v3-base',
        chainId: 1,
      })
    ).toBe(false);
  });

  it('A1: Kraken replay adapter verifies exact completed candle and fails closed on mismatch', async () => {
    const { fetchImpl } = krakenFetch({ 'USDC-USD': '1.0000' });
    const [row] = (
      await collectKrakenAaveBenchmark({
        config: {
          collateral: { assetAddress: BASE_WETH },
          loan: { assetAddress: BASE_USDC },
          chainId: 8453,
        } as never,
        aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
        fetchImpl,
        nowMs: NOW_MS,
      })
    ).map((item) => item.observation);
    const contract = assessmentWith([row]);
    const observation = contract.observations.find(
      (item) => item.provider === 'kraken-ohlc-1m:ETH-USD'
    );
    expect(observation).toBeDefined();
    expect(isRegisteredReplayAdapter(observation!)).toBe(true);
    expect(await verifyKrakenOhlc1mReplay(observation!, { fetchImpl, nowMs: NOW_MS })).toBe(true);
    expect(
      await verifyKrakenOhlc1mReplay(observation!, {
        fetchImpl: krakenFetch({ 'ETH-USD': '1700.00' }).fetchImpl,
        nowMs: NOW_MS,
      })
    ).toBe(false);
    expect(
      await verifyKrakenOhlc1mReplay(
        {
          ...observation!,
          source: { ...observation!.source, endpoint: 'https://evil.example/OHLC' },
        } as never,
        { fetchImpl, nowMs: NOW_MS }
      )
    ).toBe(false);
  });

  it('A2: batches independent JSON-RPC eth_call reads well below the 50-subrequest limit', async () => {
    const { fetchImpl, calls, endpoints } = makeBaseRpcFetch();
    const collected = await collectAaveBasePilotEvidence({
      fetchImpl,
      now: () => new Date(NOW_MS),
      redstone: { apiKey: '', nowMs: NOW_MS },
    });
    const observation = {
      ...collected.evidence,
      status: 'VERIFIED',
      chain: {
        chainId: 8453,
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
    const protocolOk = await verifyAaveBasePilotEvidence(observation, {
      fetchImpl,
      nowMs: NOW_MS,
    });
    expect(protocolOk).toBe(true);
    expect(collected.oracleEvidence.every((row) => row.verification.status === 'passed')).toBe(
      true
    );
    // 35 logical JSON-RPC calls collapse into 8 RPC POSTs (2+2 blocks, 2+2 eth_call batches);
    // plus 2 Kraken GETs and 2 RedStone gateway probes = 12 HTTP subrequests.
    expect(endpoints.length).toBeLessThanOrEqual(12);
    expect(calls.length).toBeGreaterThan(20);
    expect(endpoints.length).toBeLessThan(50);
  });

  it('A5: transient upstream 429 retries once and still verifies (bounded retry)', async () => {
    const base = makeBaseRpcFetch();
    let rpc429s = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const endpoint = String(input);
      const body = init?.body ? String(init.body) : '';
      const isRpcPost = !endpoint.includes('api.kraken.com') && body.includes('"jsonrpc"');
      if (isRpcPost && rpc429s === 0) {
        rpc429s += 1;
        return makeFailureResponse(429);
      }
      return base.fetchImpl(input, init);
    };
    const collected = await collectAaveBasePilotEvidence({
      fetchImpl,
      now: () => new Date(NOW_MS),
      redstone: { apiKey: '', nowMs: NOW_MS },
    });
    const observation = {
      ...collected.evidence,
      status: 'VERIFIED',
      chain: {
        chainId: 8453,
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
    const protocolOk = await verifyAaveBasePilotEvidence(observation, {
      fetchImpl,
      nowMs: NOW_MS,
    });
    expect(protocolOk).toBe(true);
    expect(rpc429s).toBe(1);
  });

  it('A4: unregistered benchmark providers still fail closed', async () => {
    const { fetchImpl } = krakenFetch();
    const [row] = (
      await collectKrakenAaveBenchmark({
        config: {
          collateral: { assetAddress: BASE_WETH },
          loan: { assetAddress: AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase() },
          chainId: 8453,
        } as never,
        aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
        fetchImpl,
        nowMs: NOW_MS,
      })
    ).map((item) => item.observation);
    const contract = assessmentWith([row]);
    const injected = {
      ...contract,
      observations: contract.observations.map((item) =>
        item.provider === 'kraken-ohlc-1m:USDC-USD'
          ? { ...item, provider: 'unregistered-feed:USDC-USD', status: 'VERIFIED' }
          : item
      ),
    };
    expect(
      await dispatchTelegramEvidenceReplay(injected, {
        fetchImpl,
        nowMs: NOW_MS,
      })
    ).toBe(false);
    expect(AAVE_KRAKEN_BENCHMARK_FEEDS.loan.product).toBe('USDC-USD');
  });

  it('A6: Kraken failure logs a bounded code and keeps the rows unverified', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = {
      collateral: { assetAddress: BASE_WETH },
      loan: { assetAddress: BASE_USDC },
      chainId: 8453,
    } as never;
    const cases: Array<{ code: string; fetchImpl: typeof fetch }> = [
      {
        code: 'KRAKEN_FETCH_HTTP_429',
        fetchImpl: (async () => makeFailureResponse(429)) as unknown as typeof fetch,
      },
      {
        code: 'KRAKEN_FETCH_HTTP_403',
        fetchImpl: (async () => makeFailureResponse(403)) as unknown as typeof fetch,
      },
      {
        code: 'KRAKEN_FETCH_TIMEOUT',
        fetchImpl: (async () => {
          const error = new Error('The operation was aborted due to timeout');
          error.name = 'TimeoutError';
          throw error;
        }) as unknown as typeof fetch,
      },
      {
        code: 'KRAKEN_CANDLE_STALE',
        fetchImpl: (async (input: string | URL | Request) => {
          const product: 'ETH-USD' | 'USDC-USD' = String(input).includes('ETHUSD')
            ? 'ETH-USD'
            : 'USDC-USD';
          const staleCloseSec = Math.floor(NOW_MS / 1_000) - 300;
          return makeJsonResponse(JSON.stringify(krakenPayload(product, staleCloseSec)));
        }) as unknown as typeof fetch,
      },
      {
        code: 'KRAKEN_PARSE_ERROR',
        fetchImpl: (async () => makeJsonResponse('not-json')) as unknown as typeof fetch,
      },
    ];
    try {
      for (const scenario of cases) {
        warn.mockClear();
        const rows = await collectKrakenAaveBenchmark({
          config,
          aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
          fetchImpl: scenario.fetchImpl,
          nowMs: NOW_MS,
        });
        expect(rows.map((row) => row.status)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
        for (const row of rows) {
          expect(row.status).not.toBe('VERIFIED');
          expect(row.observation.verification.status).toBe('not_attempted');
          expect(row.observation.rawPayload).toBeNull();
        }
        expect(warn.mock.calls.map((call) => call[0])).toEqual([
          `telegram.kraken_benchmark_unavailable code=${scenario.code}`,
          `telegram.kraken_benchmark_unavailable code=${scenario.code}`,
        ]);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('A6: reports benchmark unavailable separately from genuine SOURCE_UNBOUND', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = {
      collateral: { assetAddress: BASE_WETH },
      loan: { assetAddress: BASE_USDC },
      chainId: 8453,
    } as never;
    try {
      const failedRows = await collectKrakenAaveBenchmark({
        config,
        aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
        fetchImpl: (async () => makeFailureResponse(429)) as unknown as typeof fetch,
        nowMs: NOW_MS,
      });
      expect(() =>
        assessmentWith(
          failedRows.map((row) => row.observation),
          'on-chain'
        )
      ).toThrow('SCENARIO_BENCHMARK_UNAVAILABLE');

      const { fetchImpl } = krakenFetch({ 'USDC-USD': '1.0000' });
      const verifiedRows = await collectKrakenAaveBenchmark({
        config,
        aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
        fetchImpl,
        nowMs: NOW_MS,
      });
      expect(() =>
        assessmentWith(
          verifiedRows.map((row) => row.observation),
          'on-chain'
        )
      ).toThrow('SCENARIO_EVIDENCE_SOURCE_UNBOUND');
    } finally {
      warn.mockRestore();
    }
  });

  it('A7: benchmark conflict carries verification, deviation and candle age diagnostics', async () => {
    const config = {
      collateral: { assetAddress: BASE_WETH },
      loan: { assetAddress: BASE_USDC },
      chainId: 8453,
    } as never;
    // Kraken ETH close 1700 vs Aave oracle 1600: 5.88% deviation exceeds 0.5% -> CONFLICT.
    const { fetchImpl } = krakenFetch({ 'ETH-USD': '1700.00', 'USDC-USD': '1.0000' });
    const conflictRows = await collectKrakenAaveBenchmark({
      config,
      aaveOraclePricesUsd: { collateral: 1_600, loan: 1 },
      fetchImpl,
      nowMs: NOW_MS,
    });
    expect(conflictRows[0]?.status).toBe('CONFLICT');
    expect(conflictRows[0]?.observation.verification.status).toBe('failed');
    expect(conflictRows[0]?.observation.rawPayload).not.toBeNull();

    const oraclePayload = JSON.stringify({
      priceCall: {
        result: encodeFunctionResult({
          abi: ORACLE_ABI,
          functionName: 'getAssetsPrices',
          result: [160_000_000_000n, 100_000_000n],
        }),
      },
      baseCurrencyUnitCall: {
        result: encodeFunctionResult({
          abi: ORACLE_ABI,
          functionName: 'BASE_CURRENCY_UNIT',
          result: 100_000_000n,
        }),
      },
    });
    const descriptors = baselineSourceEvidence(conflictRows.map((row) => row.observation)).map(
      (item) =>
        item.kind === 'oracle_assessment' && item.provider === 'aave-v3-base-oracle:collateral'
          ? {
              ...item,
              rawPayload: oraclePayload,
              payloadDigest: keccak256(toBytes(oraclePayload)),
            }
          : item
    );

    let caught: (Error & { evidenceBinding?: Record<string, unknown> }) | null = null;
    try {
      assessmentWithEvidence(descriptors, 'on-chain');
    } catch (error) {
      caught = error as Error & { evidenceBinding?: Record<string, unknown> };
    }
    expect(caught?.message).toBe('SCENARIO_BENCHMARK_CONFLICT');
    const binding = caught?.evidenceBinding as {
      descriptorCount: number;
      usedCount: number;
      marketParameterSource: string | null;
      unmatched: Array<Record<string, unknown>>;
      benchmarkRows: Array<Record<string, unknown>>;
    };
    expect(binding.descriptorCount).toBe(5);
    expect(binding.usedCount).toBe(4);
    expect(binding.marketParameterSource).toBe('on-chain');
    expect(binding.unmatched).toHaveLength(1);
    expect(binding.unmatched[0]).toMatchObject({
      provider: 'aave-v3-base-pool',
      kind: 'protocol_parameters',
      verificationStatus: 'passed',
      rawPayloadNull: false,
    });
    const eth = binding.benchmarkRows.find((row) => row.provider === 'kraken-ohlc-1m:ETH-USD');
    expect(eth).toMatchObject({
      status: 'CONFLICT',
      verificationStatus: 'failed',
      rawPayloadNull: false,
      benchmarkPriceUsd: 1700,
      aaveOraclePriceUsd: 1600,
      maxDeviationPct: 0.5,
    });
    expect(eth?.priceDeviationPct).toBeCloseTo(5.8824, 3);
    expect(Number(eth?.candleAgeSeconds)).toBeGreaterThanOrEqual(30);
    expect(Number(eth?.candleAgeSeconds)).toBeLessThan(31);
    const usdc = binding.benchmarkRows.find((row) => row.provider === 'kraken-ohlc-1m:USDC-USD');
    expect(usdc).toMatchObject({
      status: 'VERIFIED',
      verificationStatus: 'passed',
      benchmarkPriceUsd: 1,
      aaveOraclePriceUsd: 1,
    });
  });

  it('A8: exposes replay failure diagnostics on the binding failure', async () => {
    const baseConfig = aaveConfig('aave-v3-base');
    expect(baseConfig.replayEndpoint).toBe(baseConfig.sourceEndpoint);
    expect(baseConfig.replayEndpoint).not.toContain('publicnode');
    const base = makeBaseRpcFetch();
    const replayLagFetch: typeof fetch = async (input, init) => {
      const raw = String(init?.body ?? '');
      if (raw && !raw.trimStart().startsWith('[')) {
        const parsed = JSON.parse(raw) as { id: number; method: string; params?: unknown[] };
        if (parsed.method === 'eth_getBlockByNumber' && parsed.params?.[0] === '0x64') {
          return {
            ok: true,
            headers: { get: () => null },
            body: null,
            text: async () => JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: null }),
          } as Response;
        }
      }
      return base.fetchImpl(input, init);
    };
    const pilot = await collectAaveBasePilotEvidence({
      fetchImpl: replayLagFetch,
      now: () => new Date(NOW_MS),
      redstone: { apiKey: '', nowMs: NOW_MS },
    });
    expect(pilot.evidence.verification.status).toBe('not_attempted');
    expect(pilot.diagnostics).toContain('BASE_REPLAY_LAG');

    let caught: (Error & { evidenceBinding?: Record<string, unknown> }) | null = null;
    try {
      assessmentWithEvidence(
        [
          pilot.evidence,
          ...pilot.oracleEvidence,
          ...pilot.benchmarkEvidence.map((row) => row.observation),
        ],
        'on-chain',
        { sourceDiagnostics: [...pilot.diagnostics, 'bad code'] }
      );
    } catch (error) {
      caught = error as Error & { evidenceBinding?: Record<string, unknown> };
    }
    expect(caught?.message).toBe('SCENARIO_EVIDENCE_SOURCE_UNBOUND');
    const binding = caught?.evidenceBinding as {
      sourceDiagnostics: string[];
      unmatched: Array<Record<string, unknown>>;
    };
    expect(binding.sourceDiagnostics).toContain('BASE_REPLAY_LAG');
    expect(binding.sourceDiagnostics).not.toContain('bad code');
    expect(binding.unmatched[0]).toMatchObject({
      provider: 'aave-v3-base-pool',
      kind: 'protocol_parameters',
      verificationStatus: 'not_attempted',
    });
  });
});

const POOL_CONFIG_ABI = [
  {
    type: 'function',
    name: 'getConfiguration',
    stateMutability: 'view',
    inputs: [{ name: 'asset', type: 'address' }],
    outputs: [
      { name: 'configuration', type: 'tuple', components: [{ name: 'data', type: 'uint256' }] },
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
const ADAPTER_ABI = [
  {
    type: 'function',
    name: 'ASSET_TO_USD_AGGREGATOR',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'getPriceCap',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'int256' }],
  },
] as const;
const FEED_ABI = [
  {
    type: 'function',
    name: 'description',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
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
] as const;

const BASE_USDC_FEED = '0x1550207eAeB590D1557a6E6C066D3d57B5A4Dc65';
const BASE_USDC_ADAPTER = AaveV3Base.ASSETS.USDC.ORACLE.toLowerCase();
const BASE_WETH_FEED = AaveV3Base.ASSETS.WETH.ORACLE.toLowerCase();

function makeBaseRpcFetch() {
  const endpoints: string[] = [];
  const calls: Array<{ method: string; endpoint: string; batch: boolean }> = [];
  const block = {
    number: '0x64',
    hash: `0x${'1'.repeat(64)}`,
    timestamp: `0x${(Math.floor(NOW_MS / 1_000) - 2).toString(16)}`,
  };
  const sel = (
    abi: ReadonlyArray<{ name?: string; inputs?: ReadonlyArray<{ type: string }> }>,
    name: string
  ) => {
    const entry = abi.find((item) => item.name === name);
    const signature = `${name}(${(entry?.inputs ?? []).map((input) => input.type).join(',')})`;
    return keccak256(toBytes(signature)).slice(0, 10).toLowerCase();
  };
  const getPricesSel = sel(ORACLE_ABI, 'getAssetsPrices');
  const baseUnitSel = sel(ORACLE_ABI, 'BASE_CURRENCY_UNIT');
  const sourceSel = sel(ORACLE_ABI, 'getSourceOfAsset');
  const descriptionSel = sel(FEED_ABI, 'description');
  const decimalsSel = sel(FEED_ABI, 'decimals');
  const roundSel = sel(FEED_ABI, 'latestRoundData');
  const adapterSel = sel(ADAPTER_ABI, 'ASSET_TO_USD_AGGREGATOR');
  const capSel = sel(ADAPTER_ABI, 'getPriceCap');
  const updatedAt = BigInt(Math.floor(NOW_MS / 1_000) - 3);

  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = String(input);
    endpoints.push(endpoint);
    if (endpoint.includes('api.kraken.com')) {
      const product: 'ETH-USD' | 'USDC-USD' = endpoint.includes('ETHUSD') ? 'ETH-USD' : 'USDC-USD';
      return makeJsonResponse(
        JSON.stringify(
          krakenPayload(product, CLOSE_SEC, product === 'ETH-USD' ? '2000.00' : '1.0000')
        )
      );
    }
    const parsed = JSON.parse(String(init?.body)) as
      | { id: number; method: string; params: unknown[] }
      | Array<{ id: number; method: string; params: unknown[] }>;
    const batch = Array.isArray(parsed);
    const items = batch ? parsed : [parsed];
    const reply = items.map((item) => {
      calls.push({ method: item.method, endpoint, batch });
      let result: unknown = null;
      if (item.method === 'eth_getBlockByNumber') result = block;
      else {
        const call = (item.params[0] ?? {}) as { to?: string; data?: `0x${string}` };
        const to = call.to?.toLowerCase();
        const data = call.data?.toLowerCase() ?? '';
        if (to === BASE_POOL)
          result = encodeFunctionResult({
            abi: POOL_CONFIG_ABI,
            functionName: 'getConfiguration',
            result: {
              data: data.includes(BASE_WETH.slice(2))
                ? 8_000n | (8_300n << 16n) | (1n << 56n)
                : 7_700n | (8_000n << 16n) | (1n << 56n) | (1n << 58n),
            },
          });
        else if (to === BASE_ORACLE && data.startsWith(getPricesSel))
          result = encodeFunctionResult({
            abi: ORACLE_ABI,
            functionName: 'getAssetsPrices',
            result: [200_000_000_000n, 100_000_000n],
          });
        else if (to === BASE_ORACLE && data.startsWith(baseUnitSel))
          result = encodeFunctionResult({
            abi: ORACLE_ABI,
            functionName: 'BASE_CURRENCY_UNIT',
            result: 100_000_000n,
          });
        else if (to === BASE_ORACLE && data.startsWith(sourceSel))
          result = encodeFunctionResult({
            abi: ORACLE_ABI,
            functionName: 'getSourceOfAsset',
            result: data.includes(BASE_WETH.slice(2))
              ? AaveV3Base.ASSETS.WETH.ORACLE
              : BASE_USDC_ADAPTER,
          });
        else if (to === BASE_USDC_ADAPTER && data.startsWith(adapterSel))
          result = encodeFunctionResult({
            abi: ADAPTER_ABI,
            functionName: 'ASSET_TO_USD_AGGREGATOR',
            result: BASE_USDC_FEED,
          });
        else if (to === BASE_USDC_ADAPTER && data.startsWith(capSel))
          result = encodeFunctionResult({
            abi: ADAPTER_ABI,
            functionName: 'getPriceCap',
            result: 104_000_000n,
          });
        else if (to === BASE_WETH_FEED || to === BASE_USDC_FEED.toLowerCase()) {
          const isWeth = to === BASE_WETH_FEED;
          if (data.startsWith(descriptionSel))
            result = encodeFunctionResult({
              abi: FEED_ABI,
              functionName: 'description',
              result: isWeth ? 'ETH / USD' : 'USDC / USD',
            });
          else if (data.startsWith(decimalsSel))
            result = encodeFunctionResult({ abi: FEED_ABI, functionName: 'decimals', result: 8 });
          else if (data.startsWith(roundSel))
            result = encodeFunctionResult({
              abi: FEED_ABI,
              functionName: 'latestRoundData',
              result: [1n, isWeth ? 200_000_000_000n : 100_000_000n, updatedAt, updatedAt, 1n],
            });
        }
      }
      return { jsonrpc: '2.0', id: item.id, result };
    });
    return {
      ok: true,
      headers: { get: () => null },
      body: null,
      text: async () => JSON.stringify(batch ? reply : reply[0]),
    } as Response;
  };
  return { fetchImpl, calls, endpoints };
}
