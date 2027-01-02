import { decodeFunctionData, encodeFunctionResult, type Abi, type Hex } from 'viem';

import { getBlockNumber, readContract } from '@/lib/protocols/importer/rpcClient';

import {
  MultichainEvmLendingGuardInputSchema,
  assessMultichainEvmLendingGuard,
} from '../multichainEvmLendingGuard';
import {
  aaveV3EvmMarket,
  aaveV3EvmUnderlyingForSymbol,
  SPARKLEND_ETHEREUM_MARKET,
} from '../multichainEvmLendingProtocols';

jest.mock('../sameBlockOraclePrice', () => {
  const actual = jest.requireActual('../sameBlockOraclePrice');
  return {
    ...actual,
    readChainlinkPriceAtBlock: async (_symbol: string, _chainId: number, blockNumber: number) => ({
      aligned: true,
      targetBlockNumber: blockNumber,
      observedBlockNumber: blockNumber,
      price: 3000,
      sourceUpdatedAtMs: Date.now() - 1000,
      reason: null,
    }),
  };
});

jest.mock('@/lib/protocols/importer/rpcClient', () => ({
  readContract: jest.fn(),
  getBlockNumber: jest.fn(async () => 21_000_000n),
}));

beforeEach(() => {
  jest.mocked(getBlockNumber).mockReset().mockResolvedValue(21_000_000n);
});

const vault = '0x6666666666666666666666666666666666666666' as const;
const oracle = {
  verdict: 'PASS',
  maxDeviationPct: 0.2,
  staleDataRisk: false,
  participantCount: 4,
} as never;

const SPARK_PROVIDER_ABI = [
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
] as const satisfies Abi;

const SPARK_POOL_ABI = [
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
] as const satisfies Abi;

function encodeSparkResult(abi: Abi, functionName: string, result: unknown): Hex {
  return encodeFunctionResult({ abi, functionName, result } as never);
}

const AAVE_POOL_ABI = [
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

describe('Multichain EVM Lending Guard', () => {
  it('reads and validates the pinned SparkLend deployment before accepting WETH/USDC risk', async () => {
    const readContractMock = jest.mocked(readContract);
    readContractMock.mockImplementation(async (chainId, to, data) => {
      expect(chainId).toBe(1);
      if (to === SPARKLEND_ETHEREUM_MARKET.poolAddressesProvider) {
        const decoded = decodeFunctionData({ abi: SPARK_PROVIDER_ABI, data });
        return decoded.functionName === 'getPool'
          ? encodeSparkResult(SPARK_PROVIDER_ABI, 'getPool', SPARKLEND_ETHEREUM_MARKET.pool)
          : encodeSparkResult(
              SPARK_PROVIDER_ABI,
              'getPriceOracle',
              SPARKLEND_ETHEREUM_MARKET.oracle
            );
      }
      expect(to).toBe(SPARKLEND_ETHEREUM_MARKET.pool);
      const decoded = decodeFunctionData({ abi: SPARK_POOL_ABI, data });
      if (decoded.functionName === 'getReservesList') {
        return encodeSparkResult(SPARK_POOL_ABI, 'getReservesList', [
          SPARKLEND_ETHEREUM_MARKET.weth,
          SPARKLEND_ETHEREUM_MARKET.usdc,
        ]);
      }
      const asset = String(decoded.args[0]).toLowerCase();
      const configuration =
        asset === SPARKLEND_ETHEREUM_MARKET.weth
          ? 8_500n | (8_600n << 16n) | (1n << 56n)
          : (1n << 56n) | (1n << 58n);
      return encodeSparkResult(SPARK_POOL_ABI, 'getConfiguration', { data: configuration });
    });

    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 1,
        protocolId: 'spark-lend-ethereum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 5_000,
        debtValueUsd: 2_000,
      },
      { checkOracle: jest.fn().mockResolvedValue(oracle) }
    );

    expect(readContractMock).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({
      verdict: 'ALLOW',
      chainId: 1,
      protocolId: 'spark-lend-ethereum',
      market: {
        parameterSource: 'sparklend-live',
        oracleAddress: SPARKLEND_ETHEREUM_MARKET.oracle,
        maxLtv: 0.85,
        liquidationLtv: 0.86,
      },
    });
  });

  it('accepts HyperEVM Morpho Blue with the isolated market scope', async () => {
    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 999,
        protocolId: 'morpho-blue-hyperevm',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 500,
        marketId: `0x${'11'.repeat(32)}`,
      },
      {
        checkOracle: jest.fn().mockResolvedValue(oracle),
        resolveIsolatedMarketRisk: jest.fn().mockResolvedValue({
          maxLtv: 0.86,
          liquidationLtv: 0.86,
          source: 'morpho-market',
          oracleAddress: vault,
          marketId: `0x${'11'.repeat(32)}`,
          marketAddress: null,
          collateralVaultAddress: null,
          collateralMarketId: null,
          loanMarketId: null,
          accountNumber: null,
        }),
      }
    );

    expect(result).toMatchObject({
      verdict: 'ALLOW',
      chainId: 999,
      protocolId: 'morpho-blue-hyperevm',
      market: { parameterSource: 'morpho-market', marketId: `0x${'11'.repeat(32)}` },
    });
  });

  it('accepts HyperEVM Euler v2 with a live-authenticated EVault scope', async () => {
    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 999,
        protocolId: 'euler-v2-hyperevm',
        action: 'supply',
        collateralSymbol: 'USDC',
        loanSymbol: 'USDC',
        collateralValueUsd: 100,
        debtValueUsd: 0,
        marketAddress: vault,
      },
      {
        checkOracle: jest.fn().mockResolvedValue(oracle),
        resolveEulerV2Risk: jest.fn().mockResolvedValue({
          maxLtv: 1,
          liquidationLtv: 1,
          source: 'euler-evault',
          oracleAddress: null,
          marketId: null,
          marketAddress: vault,
          collateralVaultAddress: null,
          collateralMarketId: null,
          loanMarketId: null,
          accountNumber: null,
        }),
      }
    );

    expect(result).toMatchObject({
      verdict: 'ALLOW',
      chainId: 999,
      protocolId: 'euler-v2-hyperevm',
      market: { parameterSource: 'euler-evault', marketAddress: vault },
    });
  });

  it('requires an explicit EVault address for Euler v2', () => {
    expect(
      MultichainEvmLendingGuardInputSchema.safeParse({
        chainId: 8453,
        protocolId: 'euler-v2-base',
        action: 'supply',
        collateralSymbol: 'USDC',
        loanSymbol: 'USDC',
        collateralValueUsd: 100,
        debtValueUsd: 0,
      }).success
    ).toBe(false);
  });

  it('binds live Euler factory verification to an unlevered direct deposit decision', async () => {
    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 8453,
        protocolId: 'euler-v2-base',
        action: 'supply',
        collateralSymbol: 'USDC',
        loanSymbol: 'USDC',
        collateralValueUsd: 100,
        debtValueUsd: 0,
        marketAddress: vault,
      },
      {
        checkOracle: jest.fn().mockResolvedValue(oracle),
        resolveEulerV2Risk: jest.fn().mockResolvedValue({
          maxLtv: 1,
          liquidationLtv: 1,
          source: 'euler-evault',
          oracleAddress: null,
          marketId: null,
          marketAddress: vault,
          collateralVaultAddress: null,
          collateralMarketId: null,
          loanMarketId: null,
          accountNumber: null,
        }),
      }
    );

    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: { parameterSource: 'euler-evault', marketAddress: vault },
    });
  });

  it('requires Dolomite market IDs and account number, then preserves its exact position scope', async () => {
    expect(
      MultichainEvmLendingGuardInputSchema.safeParse({
        chainId: 42161,
        protocolId: 'dolomite-arbitrum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 500,
      }).success
    ).toBe(false);
    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 42161,
        protocolId: 'dolomite-arbitrum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 1_000,
        debtValueUsd: 500,
        collateralMarketId: '0',
        loanMarketId: '2',
        accountNumber: '7',
      },
      {
        checkOracle: jest.fn().mockResolvedValue(oracle),
        resolveDolomiteRisk: jest.fn().mockResolvedValue({
          maxLtv: 0.8,
          liquidationLtv: 0.8,
          source: 'dolomite-live',
          oracleAddress: vault,
          marketId: null,
          marketAddress: null,
          collateralVaultAddress: null,
          collateralMarketId: '0',
          loanMarketId: '2',
          accountNumber: '7',
        }),
      }
    );
    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: {
        parameterSource: 'dolomite-live',
        collateralMarketId: '0',
        loanMarketId: '2',
        accountNumber: '7',
      },
    });
  });

  it('requires a Fluid T1 vault and accepts only a live-authenticated unlevered supply', async () => {
    expect(
      MultichainEvmLendingGuardInputSchema.safeParse({
        chainId: 8453,
        protocolId: 'fluid-vault-t1-base',
        action: 'borrow',
        collateralSymbol: 'USDC',
        loanSymbol: 'WETH',
        collateralValueUsd: 100,
        debtValueUsd: 0,
      }).success
    ).toBe(false);
    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 8453,
        protocolId: 'fluid-vault-t1-base',
        action: 'supply',
        collateralSymbol: 'USDC',
        loanSymbol: 'WETH',
        collateralValueUsd: 100,
        debtValueUsd: 0,
        marketAddress: vault,
      },
      {
        checkOracle: jest.fn().mockResolvedValue(oracle),
        resolveFluidVaultT1Risk: jest.fn().mockResolvedValue({
          maxLtv: 1,
          liquidationLtv: 1,
          source: 'fluid-vault-t1',
          oracleAddress: null,
          marketId: null,
          marketAddress: vault,
          collateralVaultAddress: null,
          collateralMarketId: null,
          loanMarketId: null,
          accountNumber: null,
        }),
      }
    );
    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: { parameterSource: 'fluid-vault-t1', marketAddress: vault },
    });
  });

  it('reads Aave V3 Ethereum live LTV controls via Pool.getConfiguration', async () => {
    const readContractMock = jest.mocked(readContract);
    const market = aaveV3EvmMarket('aave-v3-ethereum');
    const weth = aaveV3EvmUnderlyingForSymbol('aave-v3-ethereum', 'WETH')?.toLowerCase();
    const oracleAddress = '0x1234567890123456789012345678901234567890' as const;
    readContractMock.mockImplementation(async (_chainId, to, data) => {
      if (to === market.poolAddressesProvider) {
        const decoded = decodeFunctionData({ abi: SPARK_PROVIDER_ABI, data });
        expect(decoded.functionName).toBe('getPriceOracle');
        return encodeSparkResult(SPARK_PROVIDER_ABI, 'getPriceOracle', oracleAddress);
      }
      expect(to).toBe(market.pool);
      const decoded = decodeFunctionData({ abi: AAVE_POOL_ABI, data });
      expect(decoded.functionName).toBe('getConfiguration');
      const asset = String(decoded.args[0]).toLowerCase();
      const configuration =
        asset === weth
          ? 8_100n | (8_400n << 16n) | (1n << 56n)
          : (7_800n << 16n) | (1n << 56n) | (1n << 58n);
      return encodeFunctionResult({
        abi: AAVE_POOL_ABI,
        functionName: 'getConfiguration',
        result: { data: configuration },
      } as never);
    });

    const result = await assessMultichainEvmLendingGuard(
      {
        chainId: 1,
        protocolId: 'aave-v3-ethereum',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
      },
      { checkOracle: jest.fn().mockResolvedValue(oracle) }
    );
    expect(readContractMock).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: {
        parameterSource: 'aave-live',
        oracleAddress,
        maxLtv: 0.81,
        liquidationLtv: 0.84,
      },
    });
  });
});
