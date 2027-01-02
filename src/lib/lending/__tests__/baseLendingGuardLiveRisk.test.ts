import { decodeFunctionData, encodeFunctionResult } from 'viem';

import { getBlockNumber, readContract } from '@/lib/protocols/importer/rpcClient';

import { assessBaseLendingGuard } from '../baseLendingGuard';
import {
  COMPOUND_V3_BASE_COLLATERAL_ASSETS,
  COMPOUND_V3_BASE_COMET,
  COMPOUND_V3_BASE_USDC,
  MOONWELL_BASE_COMPTROLLER,
  MOONWELL_BASE_MARKETS,
} from '../baseLendingProtocols';
import { COMPOUND_COMET_ABI, MOONWELL_COMPTROLLER_ABI } from '../lendingProtocolAbis';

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
  getBlockNumber: jest.fn(async () => 30_000_000n),
}));

beforeEach(() => {
  jest.mocked(getBlockNumber).mockReset().mockResolvedValue(30_000_000n);
});

const mockedReadContract = readContract as jest.MockedFunction<typeof readContract>;

const COMET = COMPOUND_V3_BASE_COMET;
const USDC = COMPOUND_V3_BASE_USDC;
const WETH = COMPOUND_V3_BASE_COLLATERAL_ASSETS.WETH;
const COMET_BASE_PRICE_FEED = '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b' as const;
const COMET_WETH_PRICE_FEED = '0x71041dddad3595f9ced3dccfbe3d1f4b0a16bb70' as const;
const MOONWELL_COMPTROLLER = MOONWELL_BASE_COMPTROLLER;
const MOONWELL_USDC = MOONWELL_BASE_MARKETS.USDC;

// Captured verbatim from Moonwell Base Comptroller 0xfbb21d... on 2027-01-02:
// markets(mUSDC) returns exactly 64 bytes (isListed=true, factor=0.88e18).
// Mocks return this raw wire hex directly; self-encoding with encodeFunctionResult
// from a test-local ABI copy is what masked the 3-output ABI regression.
const MOONWELL_MARKETS_USDC_LIVE_HEX =
  '0x0000000000000000000000000000000000000000000000000000000000000001' +
  '0000000000000000000000000000000000000000000000000c3663566a580000';

const oracle = {
  verdict: 'PASS' as const,
  maxDeviationPct: 0.2,
  staleDataRisk: false,
  participantCount: 4,
};

describe('Base Lending Guard live risk adapters', () => {
  beforeEach(() => jest.clearAllMocks());

  it('decodes Compound Base Comet factors and price-feed identity from live-call shapes', async () => {
    mockedReadContract.mockImplementation(async (_chainId, target, data) => {
      expect(target.toLowerCase()).toBe(COMET);
      const decoded = decodeFunctionData({ abi: COMPOUND_COMET_ABI, data: data as `0x${string}` });
      if (decoded.functionName === 'baseToken') {
        return encodeFunctionResult({
          abi: COMPOUND_COMET_ABI,
          functionName: 'baseToken',
          result: USDC,
        });
      }
      if (decoded.functionName === 'baseTokenPriceFeed') {
        return encodeFunctionResult({
          abi: COMPOUND_COMET_ABI,
          functionName: 'baseTokenPriceFeed',
          result: COMET_BASE_PRICE_FEED,
        });
      }
      expect(decoded.args).toEqual([WETH]);
      return encodeFunctionResult({
        abi: COMPOUND_COMET_ABI,
        functionName: 'getAssetInfoByAddress',
        result: {
          offset: 0,
          asset: WETH,
          priceFeed: COMET_WETH_PRICE_FEED,
          scale: 10n ** 18n,
          borrowCollateralFactor: 800_000_000_000_000_000n,
          liquidateCollateralFactor: 900_000_000_000_000_000n,
          liquidationFactor: 950_000_000_000_000_000n,
          supplyCap: 11_000n * 10n ** 18n,
        },
      });
    });

    const result = await assessBaseLendingGuard(
      {
        protocolId: 'compound-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 4_000,
      },
      { checkOracle: jest.fn().mockResolvedValue(oracle) as never }
    );

    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: {
        parameterSource: 'compound-comet',
        maxLtv: 0.8,
        liquidationLtv: 0.9,
        oracleAddress: COMET_WETH_PRICE_FEED,
      },
    });
    expect(mockedReadContract).toHaveBeenCalledTimes(3);
  });

  it('uses Moonwell Comptroller listing, collateral factor, and oracle identity from live wire hex', async () => {
    const moonwellOracle = '0xec942be8a8114bfd0396a5052c36027f2ca6a9d0' as const;
    expect((MOONWELL_MARKETS_USDC_LIVE_HEX.length - 2) / 2).toBe(64);
    mockedReadContract.mockImplementation(async (_chainId, target, data) => {
      expect(target.toLowerCase()).toBe(MOONWELL_COMPTROLLER);
      const decoded = decodeFunctionData({
        abi: MOONWELL_COMPTROLLER_ABI,
        data: data as `0x${string}`,
      });
      if (decoded.functionName === 'oracle') {
        return `0x000000000000000000000000${moonwellOracle.slice(2)}` as `0x${string}`;
      }
      expect(String(decoded.args[0]).toLowerCase()).toBe(MOONWELL_USDC);
      return MOONWELL_MARKETS_USDC_LIVE_HEX as `0x${string}`;
    });

    const result = await assessBaseLendingGuard(
      {
        protocolId: 'moonwell-base',
        action: 'borrow',
        collateralSymbol: 'USDC',
        loanSymbol: 'WETH',
        collateralValueUsd: 10_000,
        debtValueUsd: 4_000,
      },
      { checkOracle: jest.fn().mockResolvedValue(oracle) as never }
    );

    expect(result).toMatchObject({
      verdict: 'ALLOW',
      market: {
        parameterSource: 'moonwell-market',
        maxLtv: 0.88,
        liquidationLtv: 0.88,
        oracleAddress: moonwellOracle,
      },
    });
    expect(mockedReadContract).toHaveBeenCalledTimes(2);
  });
});
