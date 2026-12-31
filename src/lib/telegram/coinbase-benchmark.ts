import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import { readBoundedJson } from './http-replay-primitives.ts';
import { AAVE_BASE_USDC_ASSET_ID, AAVE_BASE_WETH_ASSET_ID } from './reviewed-evidence-profiles.ts';

import type { AavePilotConfig } from './aave-pilot-config.ts';

export const AAVE_COINBASE_FALLBACK_FEEDS = {
  collateral: { product: 'ETH-USD', maxDeviationPct: 0.5 },
  loan: { product: 'USDC-USD', maxDeviationPct: 0.25 },
} as const;

export type AaveBenchmarkAsset = keyof typeof AAVE_COINBASE_FALLBACK_FEEDS;

const coinbaseTickerSchema = z.object({
  price: z.string().regex(/^\d+(?:\.\d+)?$/),
  time: z.string().datetime({ offset: true }),
});

export function coinbaseFallbackProvider(asset: AaveBenchmarkAsset): string {
  return `coinbase-exchange-ticker:${AAVE_COINBASE_FALLBACK_FEEDS[asset].product}`;
}

/** Reviewed, identity-bound Coinbase Exchange fallback benchmark for Aave WETH/USDC. */
export async function collectCoinbaseAaveFallbackBenchmark(args: {
  config: AavePilotConfig;
  aaveOraclePricesUsd: { collateral: number; loan: number };
  fetchImpl?: typeof fetch;
  nowMs?: number;
}) {
  const nowMs = args.nowMs ?? Date.now();
  const fetchImpl = args.fetchImpl ?? fetch;
  return Promise.all(
    (['collateral', 'loan'] as const).map(async (asset) => {
      const feed = AAVE_COINBASE_FALLBACK_FEEDS[asset];
      const provider = coinbaseFallbackProvider(asset);
      const expectedAssetId =
        args.config.chainId === 8453
          ? asset === 'collateral'
            ? AAVE_BASE_WETH_ASSET_ID
            : AAVE_BASE_USDC_ASSET_ID
          : `eip155:1/erc20:${asset === 'collateral' ? args.config.collateral.assetAddress : args.config.loan.assetAddress}`;
      const endpoint = `https://api.exchange.coinbase.com/products/${feed.product}/ticker`;
      const aavePrice = args.aaveOraclePricesUsd[asset];
      try {
        const { data, rawPayload } = await readBoundedJson(endpoint, fetchImpl, 8_192);
        const ticker = coinbaseTickerSchema.parse(data);
        const priceUsd = Number(ticker.price);
        const observedMs = Date.parse(ticker.time);
        if (
          !Number.isFinite(priceUsd) ||
          priceUsd <= 0 ||
          !Number.isFinite(observedMs) ||
          observedMs > nowMs ||
          nowMs - observedMs > 30_000
        ) {
          return unavailableRow(provider, feed.product, expectedAssetId, nowMs);
        }
        const observedAt = new Date(observedMs).toISOString();
        const deviationPct =
          Number.isFinite(aavePrice) && aavePrice > 0
            ? (Math.abs(aavePrice - priceUsd) / priceUsd) * 100
            : null;
        const conflict = deviationPct !== null && deviationPct > feed.maxDeviationPct;
        const digest = keccak256(toBytes(rawPayload));
        return {
          status: conflict ? ('CONFLICT' as const) : ('VERIFIED' as const),
          provider,
          priceUsd,
          deviationPct,
          observation: {
            kind: 'oracle_assessment',
            provider,
            retrievedAt: new Date(nowMs).toISOString(),
            observedAt,
            source: {
              sourceType: 'http_api',
              sourceId: provider,
              endpoint,
              contractAddress: null,
              method: 'GET /products/{product}/ticker; public last trade',
              schemaVersion: 'coinbase-exchange-ticker-v1',
              marketId: `coinbase:spot:${feed.product}`,
              assetIds: [expectedAssetId],
            },
            rawPayload,
            payloadLocator: null,
            payloadDigest: digest,
            maxAgeSeconds: 30,
            verification: {
              method: 'api_payload_replay',
              status: conflict ? ('failed' as const) : ('passed' as const),
              reference: conflict
                ? `Coinbase Exchange ${feed.product} last trade;max-deviation=${feed.maxDeviationPct}%;price-deviation=${deviationPct!.toFixed(4)}% exceeds=${feed.maxDeviationPct}%`
                : `Coinbase Exchange ${feed.product} last trade;max-deviation=${feed.maxDeviationPct}%`,
              independent: true,
            },
          },
        };
      } catch {
        return unavailableRow(provider, feed.product, expectedAssetId, nowMs);
      }
    })
  );
}

function unavailableRow(provider: string, product: string, assetId: string, nowMs: number) {
  return {
    status: 'UNAVAILABLE' as const,
    provider,
    priceUsd: null,
    deviationPct: null,
    observation: {
      kind: 'oracle_assessment',
      provider,
      retrievedAt: new Date(nowMs).toISOString(),
      observedAt: null,
      source: {
        sourceType: 'http_api',
        sourceId: provider,
        endpoint: `https://api.exchange.coinbase.com/products/${product}/ticker`,
        contractAddress: null,
        method: 'GET /products/{product}/ticker; public last trade',
        schemaVersion: 'coinbase-exchange-ticker-v1',
        marketId: `coinbase:spot:${product}`,
        assetIds: [assetId],
      },
      rawPayload: null,
      payloadLocator: null,
      payloadDigest: null,
      maxAgeSeconds: 30,
      verification: {
        method: 'api_payload_replay',
        status: 'not_attempted',
        reference: 'unavailable:coinbase_ticker_unavailable',
        independent: true,
      },
    },
  };
}
