import { decodeFunctionData, encodeFunctionResult, type Abi, type Hex } from 'viem';

import { SPARKLEND_ETHEREUM_MARKET } from '@/lib/lending/multichainEvmLendingProtocols';
import {
  createTelegramAssessmentEvidenceContract,
  isValidInsightScenarioEvidenceContract,
  summarizeTelegramAssessmentEvidence,
} from '@/lib/telegram/evidence-contract';
import { applyTelegramEvidenceVerdictGate } from '@/lib/telegram/scenario-assessment';
import {
  collectSparkEthereumPilotEvidence,
  verifySparkEthereumPilotEvidence,
} from '@/lib/telegram/spark-ethereum-pilot';

const WETH_RUNTIME_CODE =
  '0x6060604052600436106100af576000357c0100000000000000000000000000000000000000000000000000000000900463ffffffff16806306fdde03146100b9578063095ea7b31461014757806318160ddd146101a157806323b872dd146101ca5780632e1a7d4d14610243578063313ce5671461026657806370a082311461029557806395d89b41146102e2578063a9059cbb14610370578063d0e30db0146103ca578063dd62ed3e146103d4575b6100b7610440565b005b34156100c457600080fd5b6100cc6104dd565b6040518080602001828103825283818151815260200191508051906020019080838360005b8381101561010c5780820151818401526020810190506100f1565b50505050905090810190601f1680156101395780820380516001836020036101000a031916815260200191505b509250505060405180910390f35b341561015257600080fd5b610187600480803573ffffffffffffffffffffffffffffffffffffffff1690602001909190803590602001909190505061057b565b604051808215151515815260200191505060405180910390f35b34156101ac57600080fd5b6101b461066d565b6040518082815260200191505060405180910390f35b34156101d557600080fd5b610229600480803573ffffffffffffffffffffffffffffffffffffffff1690602001909190803573ffffffffffffffffffffffffffffffffffffffff1690602001909190803590602001909190505061068c565b604051808215151515815260200191505060405180910390f35b341561024e57600080fd5b61026460048080359060200190919050506109d9565b005b341561027157600080fd5b610279610b05565b604051808260ff1660ff16815260200191505060405180910390f35b34156102a057600080fd5b6102cc600480803573ffffffffffffffffffffffffffffffffffffffff16906020019091905050610b18565b6040518082815260200191505060405180910390f35b34156102ed57600080fd5b6102f5610b30565b6040518080602001828103825283818151815260200191508051906020019080838360005b8381101561033557808201518184015260208101905061031a565b50505050905090810190601f1680156103625780820380516001836020036101000a031916815260200191505b509250505060405180910390f35b341561037b57600080fd5b6103b0600480803573ffffffffffffffffffffffffffffffffffffffff16906020019091908035906020019091905050610bce565b604051808215151515815260200191505060405180910390f35b6103d2610440565b005b34156103df57600080fd5b61042a600480803573ffffffffffffffffffffffffffffffffffffffff1690602001909190803573ffffffffffffffffffffffffffffffffffffffff16906020019091905050610be3565b6040518082815260200191505060405180910390f35b34600360003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020600082825401925050819055503373ffffffffffffffffffffffffffffffffffffffff167fe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c346040518082815260200191505060405180910390a2565b60008054600181600116156101000203166002900480601f0160208091040260200160405190810160405280929190818152602001828054600181600116156101000203166002900480156105735780601f1061054857610100808354040283529160200191610573565b820191906000526020600020905b81548152906001019060200180831161055657829003601f168201915b505050505081565b600081600460003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff16815260200190815260200160002060008573ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020819055508273ffffffffffffffffffffffffffffffffffffffff163373ffffffffffffffffffffffffffffffffffffffff167f8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925846040518082815260200191505060405180910390a36001905092915050565b60003073ffffffffffffffffffffffffffffffffffffffff1631905090565b600081600360008673ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff16815260200190815260200160002054101515156106dc57600080fd5b3373ffffffffffffffffffffffffffffffffffffffff168473ffffffffffffffffffffffffffffffffffffffff16141580156107b457507fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff600460008673ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff16815260200190815260200160002060003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff1681526020019081526020016000205414155b156108cf5781600460008673ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff16815260200190815260200160002060003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020541015151561084457600080fd5b81600460008673ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff16815260200190815260200160002060003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020600082825403925050819055505b81600360008673ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff1681526020019081526020016000206000828254039250508190555081600360008573ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020600082825401925050819055508273ffffffffffffffffffffffffffffffffffffffff168473ffffffffffffffffffffffffffffffffffffffff167fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef846040518082815260200191505060405180910390a3600190509392505050565b80600360003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff1681526020019081526020016000205410151515610a2757600080fd5b80600360003373ffffffffffffffffffffffffffffffffffffffff1673ffffffffffffffffffffffffffffffffffffffff168152602001908152602001600020600082825403925050819055503373ffffffffffffffffffffffffffffffffffffffff166108fc829081150290604051600060405180830381858888f193505050501515610ab457600080fd5b3373ffffffffffffffffffffffffffffffffffffffff167f7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65826040518082815260200191505060405180910390a250565b600260009054906101000a900460ff1681565b60036020528060005260406000206000915090505481565b60018054600181600116156101000203166002900480601f016020809104026020016040519081016040528092919081815260200182805460018160011615610100020316600290048015610bc65780601f10610b9b57610100808354040283529160200191610bc6565b820191906000526020600020905b815481529060010190602001808311610ba957829003601f168201915b505050505081565b6000610bdb33848461068c565b905092915050565b60046020528160005260406000206020528060005260406000206000915091505054815600a165627a7a72305820deb4c2ccab3c2fdca32ab3f46728389c2fe2c165d5fafa07661e4e004f6c344a0029';
const USDC_FIXED_RUNTIME_CODE =
  '0x6080604052348015600f57600080fd5b5060043610603c5760003560e01c8063313ce56714604157806350d25bcd146055578063a035b1fe146084575b600080fd5b604051600881526020015b60405180910390f35b7f0000000000000000000000000000000000000000000000000000000005f5e1005b604051908152602001604c565b60777f0000000000000000000000000000000000000000000000000000000005f5e1008156fea264697066735822122083d9305c7861624d653723b39cb1a9ccf19aec656c844854bf2d3a762dc01fab64736f6c63430008140033';
const SOURCE_ENDPOINT =
  process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum.publicnode.com';
const REPLAY_ENDPOINT =
  process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum-rpc.publicnode.com';
const COINBASE_ENDPOINT = 'https://api.coinbase.com/api/v3/brokerage/market/products';
const WETH_CONFIG = 8_500n | (8_600n << 16n) | (1n << 56n);
const USDC_CONFIG = (1n << 56n) | (1n << 58n);
const USD_BASE_UNIT = 100_000_000n;
const WETH_PRICE = 2_000n * USD_BASE_UNIT;
const USDC_PRICE = USD_BASE_UNIT;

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
] as const satisfies Abi;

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
      { name: 'configuration', type: 'tuple', components: [{ name: 'data', type: 'uint256' }] },
    ],
  },
] as const satisfies Abi;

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
] as const satisfies Abi;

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
    stateMutability: 'view',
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
] as const satisfies Abi;

const FIXED_ORACLE_ABI = [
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
] as const satisfies Abi;

type DecodedCall = { functionName: string; args?: readonly unknown[] };
type RpcRequest = { id: number; method: string; params: unknown[] };
type TestOptions = {
  coinbaseUnavailableProduct?: string;
  coinbaseReplayMismatchProduct?: string;
  rpcReplayMismatch?: boolean;
  coinbasePrices?: { ETH?: number; USDC?: number };
  blockLagSeconds?: number;
  coinbaseTradeAgeSeconds?: number;
};

function decodeCall(abi: Abi, data: Hex): DecodedCall {
  return decodeFunctionData({ abi, data } as never) as DecodedCall;
}

function encodeResult(abi: Abi, functionName: string, result: unknown): Hex {
  return encodeFunctionResult({ abi, functionName, result } as never);
}

function jsonResponse(value: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: null,
    text: async () => JSON.stringify(value),
  } as Response;
}

function createMockFetch(options: TestOptions = {}, nowMs = Date.now()) {
  const blockSeconds = Math.floor(nowMs / 1_000) - (options.blockLagSeconds ?? 0);
  const block = {
    number: '0x196ae50',
    hash: '0x' + '1'.repeat(64),
    timestamp: '0x' + blockSeconds.toString(16),
  };
  const coinbaseCalls = new Map<string, number>();
  const rpcEndpoints: string[] = [];
  const fetchImpl: typeof fetch = async (requestInfo, init) => {
    const endpoint = String(requestInfo);
    if (endpoint.startsWith(COINBASE_ENDPOINT)) {
      const url = new URL(endpoint);
      const product = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      const callNumber = (coinbaseCalls.get(product) ?? 0) + 1;
      coinbaseCalls.set(product, callNumber);
      if (options.coinbaseUnavailableProduct === product)
        return jsonResponse({ message: 'unavailable' }, 503);
      const key = product === 'ETH-USD' ? 'ETH' : 'USDC';
      const price = options.coinbasePrices?.[key] ?? (key === 'ETH' ? 2_000 : 1);
      const tradeBase = blockSeconds - (options.coinbaseTradeAgeSeconds ?? 1);
      const trades = [0, 1, 2].map((index) => ({
        trade_id:
          product +
          '-trade-' +
          index +
          (options.coinbaseReplayMismatchProduct === product && callNumber === 2 ? '-changed' : ''),
        product_id: product,
        price: price.toFixed(2),
        size: '1.0',
        time: new Date((tradeBase - index) * 1_000).toISOString(),
      }));
      return jsonResponse({ trades, best_bid: price.toFixed(2), best_ask: price.toFixed(2) });
    }

    rpcEndpoints.push(endpoint);
    const body = JSON.parse(String(init?.body)) as RpcRequest | RpcRequest[];
    const answer = (item: RpcRequest): unknown => {
      if (item.method === 'eth_getBlockByNumber') return block;
      const params = item.params;
      if (item.method === 'eth_getCode') {
        const address = String(params[0]).toLowerCase();
        if (address === SPARKLEND_ETHEREUM_MARKET.weth) return WETH_RUNTIME_CODE;
        if (address === SPARKLEND_ETHEREUM_MARKET.usdcFixedPriceSource)
          return USDC_FIXED_RUNTIME_CODE;
        throw new Error('Unexpected code address: ' + address);
      }
      if (item.method !== 'eth_call') throw new Error('Unexpected RPC method');
      const call = params[0] as { to: string; data: Hex };
      const to = call.to.toLowerCase();
      if (to === SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider) {
        const decoded = decodeCall(ADDRESSES_PROVIDER_ABI, call.data);
        if (decoded.functionName === 'getPool')
          return encodeResult(ADDRESSES_PROVIDER_ABI, 'getPool', SPARKLEND_ETHEREUM_MARKET.pool);
        if (decoded.functionName === 'getPriceOracle')
          return encodeResult(
            ADDRESSES_PROVIDER_ABI,
            'getPriceOracle',
            SPARKLEND_ETHEREUM_MARKET.oracle
          );
        if (decoded.functionName === 'getMarketId')
          return encodeResult(ADDRESSES_PROVIDER_ABI, 'getMarketId', 'Spark Protocol');
      }
      if (to === SPARKLEND_ETHEREUM_MARKET.pool) {
        const decoded = decodeCall(POOL_ABI, call.data);
        if (decoded.functionName === 'getReservesList') {
          return encodeResult(POOL_ABI, 'getReservesList', [
            SPARKLEND_ETHEREUM_MARKET.weth,
            SPARKLEND_ETHEREUM_MARKET.usdc,
          ]);
        }
        const asset = String(decoded.args?.[0]).toLowerCase();
        const configuration = asset === SPARKLEND_ETHEREUM_MARKET.weth ? WETH_CONFIG : USDC_CONFIG;
        return encodeResult(POOL_ABI, 'getConfiguration', { data: configuration });
      }
      if (to === SPARKLEND_ETHEREUM_MARKET.oracle) {
        const decoded = decodeCall(ORACLE_ABI, call.data);
        if (decoded.functionName === 'getAssetsPrices') {
          const prices =
            options.rpcReplayMismatch && endpoint === REPLAY_ENDPOINT
              ? [WETH_PRICE + 1n, USDC_PRICE]
              : [WETH_PRICE, USDC_PRICE];
          return encodeResult(ORACLE_ABI, 'getAssetsPrices', prices);
        }
        if (decoded.functionName === 'BASE_CURRENCY_UNIT') {
          return encodeResult(ORACLE_ABI, 'BASE_CURRENCY_UNIT', USD_BASE_UNIT);
        }
        const asset = String(decoded.args?.[0]).toLowerCase();
        const source =
          asset === SPARKLEND_ETHEREUM_MARKET.weth
            ? SPARKLEND_ETHEREUM_MARKET.wethAggorSource
            : SPARKLEND_ETHEREUM_MARKET.usdcFixedPriceSource;
        return encodeResult(ORACLE_ABI, 'getSourceOfAsset', source);
      }
      if (to === SPARKLEND_ETHEREUM_MARKET.wethAggorSource) {
        const decoded = decodeCall(AGGOR_ABI, call.data);
        if (decoded.functionName === 'latestAnswer')
          return encodeResult(AGGOR_ABI, 'latestAnswer', WETH_PRICE);
        if (decoded.functionName === 'decimals') return encodeResult(AGGOR_ABI, 'decimals', 8);
        if (decoded.functionName === 'latestRoundData') {
          const updated = BigInt(blockSeconds - 1);
          return encodeResult(AGGOR_ABI, 'latestRoundData', [1n, WETH_PRICE, updated, updated, 1n]);
        }
        if (decoded.functionName === 'getAgeThreshold')
          return encodeResult(AGGOR_ABI, 'getAgeThreshold', 90_000);
        if (decoded.functionName === 'getAggregatedOracleValue')
          return encodeResult(AGGOR_ABI, 'getAggregatedOracleValue', [WETH_PRICE, 3]);
      }
      if (to === SPARKLEND_ETHEREUM_MARKET.usdcFixedPriceSource) {
        const decoded = decodeCall(FIXED_ORACLE_ABI, call.data);
        if (decoded.functionName === 'latestAnswer')
          return encodeResult(FIXED_ORACLE_ABI, 'latestAnswer', USDC_PRICE);
        if (decoded.functionName === 'decimals')
          return encodeResult(FIXED_ORACLE_ABI, 'decimals', 8);
      }
      throw new Error('Unexpected contract call: ' + to);
    };

    if (Array.isArray(body)) {
      const replies = body.map((item) => ({ jsonrpc: '2.0', id: item.id, result: answer(item) }));
      return jsonResponse(replies.reverse());
    }
    return jsonResponse({ jsonrpc: '2.0', id: body.id, result: answer(body) });
  };
  return { fetchImpl, coinbaseCalls, rpcEndpoints };
}

async function collectCase(options: TestOptions = {}) {
  const instant = Date.now();
  const mock = createMockFetch(options, instant);
  const collected = await collectSparkEthereumPilotEvidence({
    fetchImpl: mock.fetchImpl,
    nowMs: instant,
  });
  const input = {
    chainId: 1,
    protocolId: 'spark-lend-ethereum',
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
      evaluatedAt: new Date(instant).toISOString(),
      scope: { chainId: 1, protocolId: 'spark-lend-ethereum' },
      chainReadWindow: {
        chainId: 1,
        startBlock: collected.chain.blockNumber,
        endBlock: collected.chain.blockNumber,
      },
      chainReadBlock: {
        number: collected.chain.blockNumber,
        hash: collected.chain.blockHash,
      },
      market: { parameterSource: 'sparklend-live' },
      oracleChecks: {},
      sourceEvidence: [
        collected.evidence,
        ...collected.oracleEvidence,
        ...collected.benchmarkEvidence.map((row) => row.evidence),
      ],
    },
  });
  return { instant, mock, collected, input, evidenceContract };
}

describe('Spark Ethereum WETH/USDC evidence pilot', () => {
  it('replays the pinned reserve, oracle and independent market evidence before permitting ALLOW', async () => {
    const { instant, mock, collected, input, evidenceContract } = await collectCase();
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);

    expect(collected.risk).toMatchObject({
      maxLtv: 0.85,
      liquidationLtv: 0.86,
      source: 'sparklend-live',
      oracleAddress: SPARKLEND_ETHEREUM_MARKET.oracle,
    });
    expect(collected.benchmarkEvidence.map((row) => row.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(review).toMatchObject({ allowEligible: true, required: 5, verified: 5 });
    expect(
      isValidInsightScenarioEvidenceContract(
        evidenceContract,
        { scenario: 'base_lending', input },
        instant
      )
    ).toBe(true);
    expect(applyTelegramEvidenceVerdictGate('ALLOW', review!)).toBe('ALLOW');
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
    expect(mock.coinbaseCalls.get('ETH-USD')).toBe(3);
    expect(mock.coinbaseCalls.get('USDC-USD')).toBe(3);
    expect(mock.rpcEndpoints).toContain(SOURCE_ENDPOINT);
    expect(mock.rpcEndpoints).toContain(REPLAY_ENDPOINT);
  });

  it('retries a transient replay RPC 429 once and still verifies', async () => {
    const { instant, mock, evidenceContract } = await collectCase();
    let rpc429s = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const endpoint = String(input);
      const body = init?.body ? String(init.body) : '';
      if (endpoint === REPLAY_ENDPOINT && rpc429s === 0 && body.includes('"jsonrpc"')) {
        rpc429s += 1;
        return new Response('rate limited', { status: 429 });
      }
      return mock.fetchImpl(input, init);
    };
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);
    expect(applyTelegramEvidenceVerdictGate('ALLOW', review!)).toBe('ALLOW');
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
    expect(rpc429s).toBe(1);
  });

  it('keeps unavailable Coinbase evidence verifiable while holding the verdict at CAUTION', async () => {
    const { instant, mock, evidenceContract } = await collectCase({
      coinbaseUnavailableProduct: 'USDC-USD',
    });
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);
    const loanRow = evidenceContract.observations.find(
      (row) => row.provider === 'coinbase-public-trades:loan'
    );

    expect(loanRow?.status).toBe('UNAVAILABLE');
    expect(review?.allowEligible).toBe(false);
    expect(applyTelegramEvidenceVerdictGate('ALLOW', review!)).toBe('CAUTION');
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
  });

  it('downgrades a trade window whose most recent trades are stale', async () => {
    const { instant, mock, collected, evidenceContract } = await collectCase({
      blockLagSeconds: 90,
      coinbaseTradeAgeSeconds: 60,
    });
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);

    expect(collected.benchmarkEvidence.map((row) => row.status)).toEqual(['STALE', 'STALE']);
    expect(review?.allowEligible).toBe(false);
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
  });

  it('records an independent benchmark deviation as CONFLICT', async () => {
    const { instant, mock, collected, evidenceContract } = await collectCase({
      coinbasePrices: { ETH: 1_980 },
    });
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);

    expect(collected.benchmarkEvidence[0]?.status).toBe('CONFLICT');
    expect(review?.status).toBe('CONFLICT');
    expect(review?.allowEligible).toBe(false);
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
  });

  it('retains a failed Coinbase replay as UNAVAILABLE and prevents ALLOW', async () => {
    const { instant, mock, collected, evidenceContract } = await collectCase({
      coinbaseReplayMismatchProduct: 'ETH-USD',
    });
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);
    const collateralRow = evidenceContract.observations.find(
      (row) => row.provider === 'coinbase-public-trades:collateral'
    );

    expect(collected.benchmarkEvidence[0]?.status).toBe('UNAVAILABLE');
    expect(collateralRow?.status).toBe('UNAVAILABLE');
    expect(review?.allowEligible).toBe(false);
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
  });

  it('marks provider-state replay mismatches unavailable instead of using those values', async () => {
    const { instant, mock, evidenceContract } = await collectCase({ rpcReplayMismatch: true });
    const review = summarizeTelegramAssessmentEvidence(evidenceContract);
    const oracleRows = evidenceContract.observations.filter((row) =>
      row.provider.startsWith('sparklend-ethereum-oracle:')
    );

    expect(oracleRows.map((row) => row.status)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
    expect(review?.allowEligible).toBe(false);
    await expect(
      verifySparkEthereumPilotEvidence(evidenceContract, {
        fetchImpl: mock.fetchImpl,
        nowMs: instant,
        deadlineAt: Date.now() + 30_000,
      })
    ).resolves.toBe(true);
  });
});
