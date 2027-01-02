import { AaveV3Base, AaveV3Ethereum } from '@aave-dao/aave-address-book';

export const SOURCE_METHOD = 'Pool.getConfiguration(address)';
export const SOURCE_SCHEMA = 'aave-v3-pool-configuration-v1';
export const ORACLE_SOURCE_SCHEMA = 'aave-v3-oracle-price-source-v1';
export const ORACLE_SOURCE_METHOD =
  'AaveOracle.getAssetsPrices/getSourceOfAsset + feed.description/latestRoundData + price-cap configuration';
export const MAX_AGE_SECONDS = 300;

export type AavePilotProtocolId = 'aave-v3-ethereum' | 'aave-v3-base';

export type FeedPolicy = {
  provider: 'Chainlink';
  description: 'ETH / USD' | 'USDC / USD';
  admin: 'Aave governance';
  feedAddress: string;
  heartbeatSeconds: number;
  deviationThresholdPercent: '0.5' | '0.25';
  referenceUrl: string;
  referenceSnapshotDate: string;
};

export type AavePilotConfig = {
  protocolId: AavePilotProtocolId;
  chainId: 1 | 8453;
  sourceEndpoint: string;
  replayEndpoint: string;
  /** Confirmation depth applied to the pinned source block before replay. */
  pinDepthBlocks: number;
  sourceId: string;
  oracleProviderPrefix: string;
  pool: string;
  oracle: string;
  collateral: { assetAddress: string; sourceAddress: string };
  loan: { assetAddress: string; sourceAddress: string; priceCap?: bigint };
  oracleMaxAgeSeconds: { collateral: number; loan: number };
  feedPolicies: { collateral: FeedPolicy; loan: FeedPolicy };
  reserveSchema: string;
  oracleSchema: string;
};

// Reviewed Aave oracle-configuration snapshots. Feed descriptions and
// heartbeats were read from the Chainlink reference-data directory on
// 2026-12-31; per-asset deviation bounds come from the reviewed market
// configuration snapshot dated 2026-12-18. The feed address is an explicit allowlist and the
// heartbeat is enforced at the pinned block. Deviation trigger history is not
// replayed.
const AAVE_PILOT_CONFIGS: Record<AavePilotProtocolId, AavePilotConfig> = {
  'aave-v3-ethereum': {
    protocolId: 'aave-v3-ethereum',
    chainId: 1,
    // eth.drpc.org free plan rejects JSON-RPC batches > 3 with HTTP 400.
    // Prefer the provisioned Alchemy endpoint (mirrors aave-v3-base) and fall
    // back to publicnode hosts, which serve 16-call batches in ~0.5s.
    sourceEndpoint: process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum.publicnode.com',
    replayEndpoint:
      process.env.ALCHEMY_ETHEREUM_RPC?.trim() || 'https://ethereum-rpc.publicnode.com',
    pinDepthBlocks: 0,
    sourceId: 'aave-v3-ethereum-pool',
    oracleProviderPrefix: 'aave-v3-ethereum-oracle',
    pool: AaveV3Ethereum.POOL.toLowerCase(),
    oracle: AaveV3Ethereum.ORACLE.toLowerCase(),
    collateral: {
      assetAddress: AaveV3Ethereum.ASSETS.WETH.UNDERLYING.toLowerCase(),
      sourceAddress: AaveV3Ethereum.ASSETS.WETH.ORACLE.toLowerCase(),
    },
    loan: {
      assetAddress: AaveV3Ethereum.ASSETS.USDC.UNDERLYING.toLowerCase(),
      sourceAddress: AaveV3Ethereum.ASSETS.USDC.ORACLE.toLowerCase(),
    },
    oracleMaxAgeSeconds: { collateral: 3_600, loan: 82_800 },
    feedPolicies: {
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
    },
    reserveSchema: 'insight.aave-ethereum-reserve-evidence.v1',
    oracleSchema: 'insight.aave-ethereum-oracle-evidence.v1',
  },
  'aave-v3-base': {
    protocolId: 'aave-v3-base',
    chainId: 8453,
    // ALCHEMY_BASE_RPC is provisioned to the production Worker by the release
    // workflow; the public endpoint is a local-only fallback when unset.
    // Replay uses the same provisioned endpoint as collection: the fixed public
    // replay node (base.publicnode.com) rate-limited the production Worker
    // egress with HTTP 429, leaving protocol_parameters not_attempted.
    sourceEndpoint: process.env.ALCHEMY_BASE_RPC?.trim() || 'https://mainnet.base.org',
    replayEndpoint: process.env.ALCHEMY_BASE_RPC?.trim() || 'https://mainnet.base.org',
    pinDepthBlocks: 2,
    sourceId: 'aave-v3-base-pool',
    oracleProviderPrefix: 'aave-v3-base-oracle',
    pool: AaveV3Base.POOL.toLowerCase(),
    oracle: AaveV3Base.ORACLE.toLowerCase(),
    collateral: {
      assetAddress: AaveV3Base.ASSETS.WETH.UNDERLYING.toLowerCase(),
      sourceAddress: AaveV3Base.ASSETS.WETH.ORACLE.toLowerCase(),
    },
    loan: {
      assetAddress: AaveV3Base.ASSETS.USDC.UNDERLYING.toLowerCase(),
      sourceAddress: AaveV3Base.ASSETS.USDC.ORACLE.toLowerCase(),
      priceCap: 104_000_000n,
    },
    oracleMaxAgeSeconds: { collateral: 1_200, loan: 82_800 },
    feedPolicies: {
      collateral: {
        provider: 'Chainlink',
        description: 'ETH / USD',
        admin: 'Aave governance',
        feedAddress: AaveV3Base.ASSETS.WETH.ORACLE.toLowerCase(),
        heartbeatSeconds: 1_200,
        deviationThresholdPercent: '0.5',
        referenceUrl:
          'https://app.aave.com/reserve-overview/?marketName=proto_base_v3&underlyingAsset=0x4200000000000000000000000000000000000006',
        referenceSnapshotDate: '2026-12-18',
      },
      loan: {
        provider: 'Chainlink',
        description: 'USDC / USD',
        admin: 'Aave governance',
        feedAddress: '0x1550207eAeB590D1557a6E6C066D3d57B5A4Dc65'.toLowerCase(),
        heartbeatSeconds: 82_800,
        deviationThresholdPercent: '0.25',
        referenceUrl:
          'https://app.aave.com/reserve-overview/?marketName=proto_base_v3&underlyingAsset=0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        referenceSnapshotDate: '2026-12-18',
      },
    },
    reserveSchema: 'insight.aave-base-reserve-evidence.v1',
    oracleSchema: 'insight.aave-base-oracle-evidence.v1',
  },
};

export function aaveConfig(protocolId: AavePilotProtocolId): AavePilotConfig {
  return AAVE_PILOT_CONFIGS[protocolId];
}
