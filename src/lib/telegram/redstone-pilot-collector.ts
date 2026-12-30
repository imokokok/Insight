import {
  extractSignedDataPackagesForFeedId,
  getSignersForDataServiceId,
  requestDataPackages,
  type DataPackagesResponse,
} from '@redstone-finance/sdk';
import { keccak256, toBytes } from 'viem';

import {
  REDSTONE_AUTHENTICATED_GATEWAY_URL,
  REDSTONE_DATA_SERVICE_ID,
  REDSTONE_MAX_PACKAGE_AGE_MS,
} from '@/lib/oracles/services/redstoneGateway';

import {
  REDSTONE_PILOT_FEEDS,
  REDSTONE_PILOT_MAX_AGE_SECONDS,
  REDSTONE_PILOT_METHOD,
  REDSTONE_PILOT_SCHEMA_VERSION,
  serializeRedstonePilotPayload,
  verifyRedstonePilotPayload,
  type RedstonePilotAsset,
} from './redstone-pilot-evidence';

const MINIMUM_SIGNERS = 3;
const MAXIMUM_SIGNERS = 5;
const REQUEST_TIMEOUT_MS = 7_000;

export type RedstonePilotMarket = {
  chainId: number;
  marketId: string;
  collateralAssetId: string;
  loanAssetId: string;
};

const DEFAULT_MARKET: RedstonePilotMarket = {
  chainId: 1,
  marketId:
    'eip155:1/aave-v3:0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  collateralAssetId: 'eip155:1/erc20:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  loanAssetId: 'eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
};

type RequestPackages = (
  params: Parameters<typeof requestDataPackages>[0]
) => Promise<DataPackagesResponse>;

function assetId(asset: RedstonePilotAsset, market: RedstonePilotMarket): string {
  return asset === 'collateral' ? market.collateralAssetId : market.loanAssetId;
}

function unavailableEvidence(
  asset: RedstonePilotAsset,
  retrievedAt: string,
  reason: string,
  market: RedstonePilotMarket
) {
  const feed = REDSTONE_PILOT_FEEDS[asset];
  return {
    observation: {
      kind: 'oracle_assessment' as const,
      provider: `${REDSTONE_DATA_SERVICE_ID}:${asset}`,
      retrievedAt,
      observedAt: null,
      source: {
        sourceType: 'signed_attestation' as const,
        sourceId: `${REDSTONE_DATA_SERVICE_ID}:${asset}`,
        endpoint: REDSTONE_AUTHENTICATED_GATEWAY_URL,
        contractAddress: null,
        method: REDSTONE_PILOT_METHOD,
        schemaVersion: REDSTONE_PILOT_SCHEMA_VERSION,
        marketId: market.marketId,
        assetIds: [assetId(asset, market)],
      },
      rawPayload: null,
      payloadLocator: null,
      payloadDigest: null,
      maxAgeSeconds: REDSTONE_PILOT_MAX_AGE_SECONDS,
      verification: {
        method: 'provider_attestation' as const,
        status: 'not_attempted' as const,
        reference: `unavailable:${reason}`,
        independent: true,
      },
    },
    status: 'UNAVAILABLE' as const,
    dataFeedId: feed.dataFeedId,
    priceUsd: null,
    signerCount: 0,
    reason,
  };
}

/** Collect only ETH and USDC signed packages from the authenticated production gateway. */
export async function collectRedstonePilotEvidence(
  options: {
    requestPackages?: RequestPackages;
    apiKey?: string;
    nowMs?: number;
    authorizedSigners?: readonly string[];
    market?: RedstonePilotMarket;
  } = {}
) {
  const nowMs = options.nowMs ?? Date.now();
  const retrievedAt = new Date(nowMs).toISOString();
  const market = options.market ?? DEFAULT_MARKET;
  const apiKey = options.apiKey ?? process.env.REDSTONE_GATEWAY_API_KEY?.trim();
  if (!apiKey) {
    return (['collateral', 'loan'] as const).map((asset) =>
      unavailableEvidence(asset, retrievedAt, 'gateway_key_missing', market)
    );
  }

  let authorizedSigners: readonly string[];
  try {
    authorizedSigners =
      options.authorizedSigners ?? getSignersForDataServiceId(REDSTONE_DATA_SERVICE_ID);
  } catch {
    return (['collateral', 'loan'] as const).map((asset) =>
      unavailableEvidence(asset, retrievedAt, 'signer_registry_unavailable', market)
    );
  }
  if (authorizedSigners.length < MINIMUM_SIGNERS) {
    return (['collateral', 'loan'] as const).map((asset) =>
      unavailableEvidence(asset, retrievedAt, 'signer_registry_incomplete', market)
    );
  }

  try {
    const response = await (options.requestPackages ?? requestDataPackages)({
      dataServiceId: REDSTONE_DATA_SERVICE_ID,
      dataPackagesIds: ['ETH', 'USDC'],
      uniqueSignersCount: MINIMUM_SIGNERS,
      authorizedSigners: [...authorizedSigners],
      maxTimestampDeviationMS: REDSTONE_MAX_PACKAGE_AGE_MS,
      singleGatewayTimeoutMs: REQUEST_TIMEOUT_MS,
      disableMultiPhaseFetching: true,
      authenticatedGateways: [{ url: REDSTONE_AUTHENTICATED_GATEWAY_URL, apiKey }],
    });

    return (['collateral', 'loan'] as const).map((asset) => {
      const feed = REDSTONE_PILOT_FEEDS[asset];
      const { dataFeedId } = feed;
      const packages = extractSignedDataPackagesForFeedId(response, dataFeedId).slice(
        0,
        MAXIMUM_SIGNERS
      );
      if (packages.length < MINIMUM_SIGNERS) {
        return unavailableEvidence(asset, retrievedAt, 'signer_quorum_missing', market);
      }

      const sortedPackages = [...packages].sort((left, right) =>
        left.getSignerAddress().localeCompare(right.getSignerAddress())
      );
      const rawPayload = serializeRedstonePilotPayload(dataFeedId, sortedPackages);
      const price = verifyRedstonePilotPayload(rawPayload, dataFeedId, {
        nowMs,
        authorizedSigners,
      });
      if (!price || price.signerCount < MINIMUM_SIGNERS) {
        return unavailableEvidence(
          asset,
          retrievedAt,
          'signed_package_verification_failed',
          market
        );
      }
      const digest = keccak256(toBytes(rawPayload));

      return {
        observation: {
          kind: 'oracle_assessment' as const,
          provider: `${REDSTONE_DATA_SERVICE_ID}:${asset}`,
          retrievedAt,
          observedAt: price.observedAt,
          source: {
            sourceType: 'signed_attestation' as const,
            sourceId: `${REDSTONE_DATA_SERVICE_ID}:${asset}`,
            endpoint: REDSTONE_AUTHENTICATED_GATEWAY_URL,
            contractAddress: null,
            method: REDSTONE_PILOT_METHOD,
            schemaVersion: REDSTONE_PILOT_SCHEMA_VERSION,
            marketId: market.marketId,
            assetIds: [assetId(asset, market)],
          },
          rawPayload,
          payloadLocator: null,
          payloadDigest: digest,
          maxAgeSeconds: REDSTONE_PILOT_MAX_AGE_SECONDS,
          verification: {
            method: 'provider_attestation' as const,
            status: 'passed' as const,
            reference: `${REDSTONE_DATA_SERVICE_ID};${price.signerCount}-of-${authorizedSigners.length}-authorized-signers;max-deviation=${feed.maxDeviationPct}%`,
            independent: true,
          },
        },
        status: 'VERIFIED' as const,
        dataFeedId,
        priceUsd: price.priceUsd,
        signerCount: price.signerCount,
      };
    });
  } catch {
    return (['collateral', 'loan'] as const).map((asset) =>
      unavailableEvidence(asset, retrievedAt, 'gateway_unavailable', market)
    );
  }
}

export type RedstonePilotEvidence = Awaited<
  ReturnType<typeof collectRedstonePilotEvidence>
>[number];
