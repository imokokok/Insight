import { OracleProvider, type PriceData } from '@/types/oracle';

import { verifyRegisteredPriceIdentity } from '../utils/feedIdentityVerification';

const now = 1_800_000_000_000;

function basePrice(provider: OracleProvider, overrides: Partial<PriceData> = {}): PriceData {
  return {
    provider,
    chain: 'ethereum' as never,
    symbol: 'BTC/USD',
    price: 80_000,
    timestamp: now - 1_000,
    decimals: 8,
    dataSource: 'real',
    ...overrides,
  };
}

/**
 * Every registered provider must prove its exact native identity through the
 * shared read layer. These cases pin the contract that replaced the provider-
 * specific bypasses in #1230 / #1233 / #1234 / this architecture round.
 */
const registeredCases: Array<{
  name: string;
  identity: Parameters<typeof verifyRegisteredPriceIdentity>[0];
  valid: PriceData;
  invalid: PriceData;
}> = [
  {
    name: 'Chainlink EVM proxy address',
    identity: {
      provider: OracleProvider.CHAINLINK,
      chainId: 1,
      feedSymbol: 'BTC/USD',
      feedAddress: '0x1234567890abcdef1234567890abcdef12345678',
      feedDecimals: 8,
    },
    valid: basePrice(OracleProvider.CHAINLINK, {
      verification: {
        type: 'on-chain',
        contractAddress: '0x1234567890ABCDEF1234567890ABCDEF12345678',
        chainId: 1,
        explorerUrl: 'example',
        method: 'latestRoundData',
      },
    }),
    invalid: basePrice(OracleProvider.CHAINLINK, {
      verification: {
        type: 'on-chain',
        contractAddress: '0x9999999990abcdef1234567890abcdef12345678',
        chainId: 1,
        explorerUrl: 'example',
        method: 'latestRoundData',
      },
    }),
  },
  {
    name: 'Pyth feed ID',
    identity: {
      provider: OracleProvider.PYTH,
      chainId: 1,
      feedSymbol: 'BTC/USD',
      feedAddress: '0xabcdef',
      feedDecimals: 8,
      registeredSourceId: '0xfeed',
    },
    valid: basePrice(OracleProvider.PYTH, { feedId: '0xfeed' }),
    invalid: basePrice(OracleProvider.PYTH, { feedId: '0x0000' }),
  },
  {
    name: 'Band signal ID',
    identity: {
      provider: OracleProvider.BAND,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: 'CS:BTC-USD',
      feedDecimals: 8,
      registeredSourceId: 'CS:BTC-USD',
    },
    valid: basePrice(OracleProvider.BAND, { feedId: 'CS:BTC-USD' }),
    invalid: basePrice(OracleProvider.BAND, { feedId: 'CS:ETH-USD' }),
  },
  {
    name: 'API3 dAPI name and proxy address',
    identity: {
      provider: OracleProvider.API3,
      chainId: 8453,
      feedSymbol: 'BTC/USD',
      feedAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      feedDecimals: 8,
      registeredSourceId: 'BTC/USD',
      metadata: { dapiName: 'BTC/USD' },
    },
    valid: basePrice(OracleProvider.API3, {
      dapiName: 'BTC/USD',
      verification: {
        type: 'on-chain',
        contractAddress: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        chainId: 8453,
        explorerUrl: 'example',
        method: 'readDataFeed',
      },
    }),
    invalid: basePrice(OracleProvider.API3, {
      dapiName: 'ETH/USD',
      verification: {
        type: 'on-chain',
        contractAddress: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        chainId: 8453,
        explorerUrl: 'example',
        method: 'readDataFeed',
      },
    }),
  },
  {
    name: 'DIA pinned blockchain and asset address',
    identity: {
      provider: OracleProvider.DIA,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      feedDecimals: 8,
      registeredSourceId: 'ethereum:0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      metadata: { blockchain: 'ethereum' },
    },
    valid: basePrice(OracleProvider.DIA, {
      feedId: 'Ethereum:0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    }),
    invalid: basePrice(OracleProvider.DIA, {
      feedId: 'bsc:0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    }),
  },
  {
    name: 'Flare native feedId (shared FTSO coordinator)',
    identity: {
      provider: OracleProvider.FLARE,
      chainId: 14,
      feedSymbol: 'BTC/USD',
      feedAddress: '0x0000000000000000000000000000000000000000000000000000000000000001',
      feedDecimals: 8,
      registeredSourceId: '0x0000000000000000000000000000000000000000000000000000000000000001',
    },
    valid: basePrice(OracleProvider.FLARE, {
      feedId: '0x0000000000000000000000000000000000000000000000000000000000000001',
      verification: {
        type: 'on-chain',
        contractAddress: '0xcccccccccccccccccccccccccccccccccccccccc',
        chainId: 14,
        explorerUrl: 'example',
        method: 'getFeedById',
        feedHash: '0x0000000000000000000000000000000000000000000000000000000000000001',
      },
    }),
    invalid: basePrice(OracleProvider.FLARE, {
      feedId: '0x0000000000000000000000000000000000000000000000000000000000000002',
      verification: {
        type: 'on-chain',
        contractAddress: '0xcccccccccccccccccccccccccccccccccccccccc',
        chainId: 14,
        explorerUrl: 'example',
        method: 'getFeedById',
      },
    }),
  },
  {
    name: 'Supra DORA pair index',
    identity: {
      provider: OracleProvider.SUPRA,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: '123',
      feedDecimals: 8,
      registeredSourceId: '123',
      metadata: { pairIndex: 123 },
    },
    valid: basePrice(OracleProvider.SUPRA, { pairIndex: 123 }),
    invalid: basePrice(OracleProvider.SUPRA, { pairIndex: 999 }),
  },
  {
    name: 'RedStone Push aggregator address',
    identity: {
      provider: OracleProvider.REDSTONE,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
      feedDecimals: 8,
      registeredSourceId: '0xdddddddddddddddddddddddddddddddddddddddd',
      metadata: { deploymentChainId: 8453 },
    },
    valid: basePrice(OracleProvider.REDSTONE, {
      verification: {
        type: 'on-chain',
        contractAddress: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        chainId: 8453,
        explorerUrl: 'example',
        method: 'aggregator-v3-latestRoundData',
      },
    }),
    invalid: basePrice(OracleProvider.REDSTONE, {
      verification: {
        type: 'on-chain',
        contractAddress: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        chainId: 8453,
        explorerUrl: 'example',
        method: 'aggregator-v3-latestRoundData',
      },
    }),
  },
  {
    name: 'RedStone Push chain-agnostic row on a different EVM request chain',
    identity: {
      provider: OracleProvider.REDSTONE,
      chainId: 56,
      feedSymbol: 'ETH/USD',
      feedAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
      feedDecimals: 8,
      registeredSourceId: '0xdddddddddddddddddddddddddddddddddddddddd',
      metadata: { deploymentChainId: 8453 },
    },
    valid: basePrice(OracleProvider.REDSTONE, {
      verification: {
        type: 'on-chain',
        contractAddress: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        chainId: 8453,
        explorerUrl: 'example',
        method: 'aggregator-v3-latestRoundData',
      },
    }),
    invalid: basePrice(OracleProvider.REDSTONE, {
      verification: {
        type: 'on-chain',
        contractAddress: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        chainId: 1,
        explorerUrl: 'example',
        method: 'aggregator-v3-latestRoundData',
      },
    }),
  },
  {
    name: 'WINkLink TRON aggregator address',
    identity: {
      provider: OracleProvider.WINKLINK,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7',
      feedDecimals: 8,
      registeredSourceId: 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7',
    },
    valid: basePrice(OracleProvider.WINKLINK, {
      verification: {
        type: 'on-chain',
        contractAddress: 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7',
        chainId: 728126428,
        explorerUrl: 'example',
        method: 'latestAnswer',
      },
    }),
    invalid: basePrice(OracleProvider.WINKLINK, {
      verification: {
        type: 'on-chain',
        contractAddress: 'TR2yWYWovJaSM7TfZq7L7sT7ZRugdJJQmL',
        chainId: 728126428,
        explorerUrl: 'example',
        method: 'latestAnswer',
      },
    }),
  },
  {
    name: 'Reflector Soroban contract ID',
    identity: {
      provider: OracleProvider.REFLECTOR,
      chainId: 0,
      feedSymbol: 'BTC/USD',
      feedAddress: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      feedDecimals: 14,
      registeredSourceId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      metadata: { contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC' },
    },
    valid: basePrice(OracleProvider.REFLECTOR, {
      verification: {
        type: 'on-chain',
        contractAddress: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
        chainId: -1,
        explorerUrl: 'example',
        method: 'lastprice',
      },
    }),
    invalid: basePrice(OracleProvider.REFLECTOR, {
      verification: {
        type: 'on-chain',
        contractAddress: 'CBKGPWGKCJZC4QL4WYJBWP3VNRQ7PNUH3V6P2VJHQTRHFR4F5ZWCJZC',
        chainId: -1,
        explorerUrl: 'example',
        method: 'lastprice',
      },
    }),
  },
];

describe('registered feed identity contract', () => {
  it.each(registeredCases)(
    'proves and rejects identity for $name',
    ({ identity, valid, invalid }) => {
      expect(() => verifyRegisteredPriceIdentity(identity, valid)).not.toThrow();
      expect(() => verifyRegisteredPriceIdentity(identity, invalid)).toThrow();
    }
  );

  it('rejects an adapter response that omits its native source ID', () => {
    const identity = registeredCases[1].identity;
    expect(() => verifyRegisteredPriceIdentity(identity, basePrice(OracleProvider.PYTH))).toThrow(
      'source ID does not match registry'
    );
  });

  it('rejects an on-chain EVM address on the wrong chain', () => {
    const identity = registeredCases[0].identity;
    const wrongChain = basePrice(OracleProvider.CHAINLINK, {
      verification: {
        type: 'on-chain',
        contractAddress: identity.feedAddress,
        chainId: 8453,
        explorerUrl: 'example',
        method: 'latestRoundData',
      },
    });
    expect(() => verifyRegisteredPriceIdentity(identity, wrongChain)).toThrow(
      'identity does not match registry'
    );
  });

  it('fails closed when a registry row has no verifiable native identity', () => {
    const identity = {
      provider: OracleProvider.PYTH,
      chainId: 1,
      feedSymbol: 'BTC/USD',
      feedAddress: '',
      feedDecimals: 8,
    };
    expect(() => verifyRegisteredPriceIdentity(identity, basePrice(OracleProvider.PYTH))).toThrow(
      'identity does not match registry'
    );
  });

  it('rejects a non-EVM on-chain contract mismatch even when a metadata alias matches', () => {
    const identity = registeredCases[9].identity; // Reflector Soroban contract
    const wrongContract = basePrice(OracleProvider.REFLECTOR, {
      feedId: identity.registeredSourceId,
      verification: {
        type: 'on-chain',
        contractAddress: 'CBKGPWGKCJZC4QL4WYJBWP3VNRQ7PNUH3V6P2VJHQTRHFR4F5ZWCJZC',
        chainId: -1,
        explorerUrl: 'example',
        method: 'lastprice',
      },
    });
    expect(() => verifyRegisteredPriceIdentity(identity, wrongContract)).toThrow(
      'identity does not match registry'
    );
  });
});
