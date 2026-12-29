import { fetchPriceWithDatabase } from '@/lib/oracles/base/databaseOperations';
import { extractFeedSourceTime } from '@/lib/oracles/feedSourceTime';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import { chainlinkSymbolCandidates, readChainlinkPriceAtBlock } from '../sameBlockOraclePrice';

jest.mock('@/lib/oracles/base/databaseOperations', () => ({
  fetchPriceWithDatabase: jest.fn(),
}));
jest.mock('@/lib/oracles/feedSourceTime', () => ({
  extractFeedSourceTime: jest.fn(),
}));

const mockFetchPrice = fetchPriceWithDatabase as jest.Mock;
const mockExtractSourceTime = extractFeedSourceTime as jest.Mock;

const TARGET = 30_000_000;
const priceAt = (blockNumber: number): PriceData =>
  ({
    provider: OracleProvider.CHAINLINK,
    chain: Blockchain.BASE,
    symbol: 'ETH/USD',
    price: 3000,
    timestamp: Date.now() - 2_000,
    decimals: 8,
    blockNumber,
  }) as PriceData;

describe('sameBlockOraclePrice symbol resolution and fail-closed policy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtractSourceTime.mockReturnValue({
      sourceType: 'push_oracle',
      sourceUpdatedAtMs: 1_800_000_000_000,
    });
  });

  it('maps reviewed wrapped token aliases for candidate lookup', () => {
    expect(chainlinkSymbolCandidates('WETH')).toEqual(['WETH', 'ETH']);
    expect(chainlinkSymbolCandidates('wbtc')).toEqual(['wbtc', 'BTC']);
    expect(chainlinkSymbolCandidates('ETH/USD')).toEqual(['ETH/USD']);
    // Chain-scoped aliases only activate on their verified deployment chain.
    expect(chainlinkSymbolCandidates('WBNB', 56)).toEqual(['WBNB', 'BNB']);
    expect(chainlinkSymbolCandidates('WBNB', 1)).toEqual(['WBNB']);
    expect(chainlinkSymbolCandidates('WHYPE', 999)).toEqual(['WHYPE', 'HYPE']);
    expect(chainlinkSymbolCandidates('WHYPE', 1)).toEqual(['WHYPE']);
    expect(chainlinkSymbolCandidates('WPOL', 137)).toEqual(['WPOL', 'POL']);
    expect(chainlinkSymbolCandidates('WMATIC', 137)).toEqual(['WMATIC', 'POL']);
    expect(chainlinkSymbolCandidates('WMATIC', 1)).toEqual(['WMATIC']);
  });

  it('falls back from WETH to ETH only when Registry has no WETH Chainlink feed', async () => {
    mockFetchPrice
      .mockRejectedValueOnce(
        Object.assign(new Error("Symbol 'WETH' is not supported by chainlink"), {
          code: 'UNSUPPORTED_SYMBOL',
        })
      )
      .mockResolvedValueOnce(priceAt(TARGET));

    const result = await readChainlinkPriceAtBlock('WETH', 8453, TARGET);
    expect(result.aligned).toBe(true);
    expect(result.observedBlockNumber).toBe(TARGET);
    expect(result.price).toBe(3000);
    expect(mockFetchPrice.mock.calls.map((call) => call[1])).toEqual(['WETH', 'ETH']);
  });

  it('binds the verified feed identity into the same-block summary', async () => {
    const feed = '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70';
    mockFetchPrice.mockResolvedValueOnce({
      ...priceAt(TARGET),
      verification: {
        contractAddress: feed,
        chainId: 8453,
        method: 'latestRoundData',
      },
    });

    const result = await readChainlinkPriceAtBlock('WETH', 8453, TARGET);
    expect(result.aligned).toBe(true);
    expect(result.source).toEqual({
      provider: OracleProvider.CHAINLINK,
      contractAddress: feed.toLowerCase(),
      method: 'latestRoundData',
      chainId: 8453,
    });
  });

  it('does not bind an invalid contract address as provenance', async () => {
    mockFetchPrice.mockResolvedValueOnce({
      ...priceAt(TARGET),
      verification: {
        contractAddress: 'not-an-address',
        chainId: 8453,
        method: 'latestRoundData',
      },
    });

    const result = await readChainlinkPriceAtBlock('WETH', 8453, TARGET);
    expect(result.aligned).toBe(true);
    expect(result.source?.contractAddress).toBeNull();
  });

  it('does not mask block-mismatch or RPC failures by retrying the alias', async () => {
    mockFetchPrice.mockRejectedValueOnce(
      new Error('Feed observation block does not match target block')
    );

    const result = await readChainlinkPriceAtBlock('WETH', 8453, TARGET);
    expect(result.aligned).toBe(false);
    expect(result.reason).toContain('block does not match target block');
    expect(mockFetchPrice).toHaveBeenCalledTimes(1);
  });
});
