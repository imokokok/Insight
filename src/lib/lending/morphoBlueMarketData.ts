import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem';

export type MorphoBlueChainId = 1 | 4663;

// Morpho's published deployment addresses, per chain.
const DEPLOYMENTS = {
  1: {
    address: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    rpc: 'https://ethereum.publicnode.com',
  },
  4663: {
    address: '0x9d53d5e3bd5e8d4cbfa6db1ca238aea02e651010',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
  },
} as const;

/** Public deployment addresses pinned per supported chain. */
export const MORPHO_BLUE_DEPLOYMENTS = DEPLOYMENTS;

export const MORPHO_BLUE_MARKET_METHOD =
  'eth_call idToMarketParams(bytes32) + market(bytes32) at pinned block';

const abi = parseAbi([
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
]);
type Params = readonly [Address, Address, Address, Address, bigint];
type State = readonly [bigint, bigint, bigint, bigint, bigint, bigint];
const zero = /^0x0{40}$/i;
const marketIdPattern = /^0x[0-9a-f]{64}$/i;

/** Build a source-reported snapshot. An oracle address is not a NAV or price verification. */
export function describeMorphoBlueMarket(
  chainId: MorphoBlueChainId,
  marketId: Hex,
  params: Params,
  state: State,
  block: { number: bigint; hash: Hex; timestamp: bigint }
) {
  if (!(chainId in DEPLOYMENTS) || !marketIdPattern.test(marketId)) {
    throw new Error('MORPHO_MARKET_ID_INVALID');
  }
  const [loanToken, collateralToken, oracle, irm, lltv] = params;
  const [supplyAssets, supplyShares, borrowAssets, borrowShares, lastUpdate, fee] = state;
  if (
    [loanToken, collateralToken, oracle].some((address) => zero.test(address)) ||
    lltv <= 0n ||
    lltv >= 10n ** 18n ||
    lastUpdate <= 0n ||
    borrowAssets > supplyAssets ||
    block.timestamp < lastUpdate
  ) {
    throw new Error('MORPHO_MARKET_UNAVAILABLE');
  }
  return {
    chainId,
    marketId,
    deployment: DEPLOYMENTS[chainId].address,
    loanToken,
    collateralToken,
    oracle,
    irm,
    lltvWad: lltv.toString(),
    state: {
      totalSupplyAssets: supplyAssets.toString(),
      totalSupplyShares: supplyShares.toString(),
      totalBorrowAssets: borrowAssets.toString(),
      totalBorrowShares: borrowShares.toString(),
      lastUpdate: lastUpdate.toString(),
      feeWad: fee.toString(),
    },
    blockNumber: block.number.toString(),
    blockHash: block.hash,
    observedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
    oracleAssessment: 'unavailable' as const,
  };
}

/** Read only the canonical Blue deployment at a single block on the requested network. */
export async function readMorphoBlueMarket(
  chainId: MorphoBlueChainId,
  marketId: Hex,
  rpcUrl?: string
) {
  if (!(chainId in DEPLOYMENTS) || !marketIdPattern.test(marketId)) {
    throw new Error('MORPHO_MARKET_ID_INVALID');
  }
  const deployment = DEPLOYMENTS[chainId];
  const client = createPublicClient({
    transport: http(rpcUrl ?? deployment.rpc, { timeout: 8000, retryCount: 0 }),
  });
  if ((await client.getChainId()) !== chainId) throw new Error('MORPHO_CHAIN_MISMATCH');
  const block = await client.getBlock({ blockTag: 'latest' });
  const [params, state] = await Promise.all([
    client.readContract({
      address: deployment.address,
      abi,
      functionName: 'idToMarketParams',
      args: [marketId],
      blockNumber: block.number,
    }),
    client.readContract({
      address: deployment.address,
      abi,
      functionName: 'market',
      args: [marketId],
      blockNumber: block.number,
    }),
  ]);
  return {
    ...describeMorphoBlueMarket(chainId, marketId, params, state, {
      number: block.number,
      hash: block.hash,
      timestamp: block.timestamp,
    }),
    retrievedAt: new Date().toISOString(),
  };
}
