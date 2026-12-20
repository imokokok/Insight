import { SignedDataPackage, type SignedDataPackagePlainObj } from '@redstone-finance/protocol';
import { getSignersForDataServiceId } from '@redstone-finance/sdk';
import { z } from 'zod';

import {
  REDSTONE_DATA_SERVICE_ID,
  REDSTONE_MAX_PACKAGE_AGE_MS,
} from '@/lib/oracles/services/redstoneGateway';

export const REDSTONE_PILOT_MAX_AGE_SECONDS = REDSTONE_MAX_PACKAGE_AGE_MS / 1_000;
export const REDSTONE_PILOT_SCHEMA_VERSION = 'redstone-primary-prod-signed-packages-v1';
export const REDSTONE_PILOT_METHOD = 'signed data packages / median';

export const REDSTONE_PILOT_FEEDS = {
  collateral: { dataFeedId: 'ETH', maxDeviationPct: 0.5 },
  loan: { dataFeedId: 'USDC', maxDeviationPct: 0.25 },
} as const;

export type RedstonePilotAsset = keyof typeof REDSTONE_PILOT_FEEDS;

const MAX_INLINE_PACKAGE_BYTES = 8_192;
const MAX_SIGNED_PACKAGES = 5;
const MAX_SIGNER_TIMESTAMP_SPREAD_MS = 5_000;
const MAX_CLOCK_SKEW_MS = 30_000;

const RedstoneDataPointSchema = z
  .object({
    dataFeedId: z.string().min(1).max(80),
    value: z.number().finite().positive(),
    decimals: z.number().int().min(0).max(18).optional(),
    valueByteSize: z.number().int().min(1).max(32).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const RedstoneSignedPackageSchema = z
  .object({
    dataPackageId: z.string().min(1).max(128),
    timestampMilliseconds: z.number().int().positive().safe(),
    dataPoints: z.array(RedstoneDataPointSchema).length(1),
    signature: z
      .string()
      .min(80)
      .max(256)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .passthrough();

const RedstonePayloadSchema = z
  .object({
    schema: z.literal('insight.redstone-signed-data-packages.v1'),
    dataFeedId: z.enum(['ETH', 'USDC']),
    packages: z.array(RedstoneSignedPackageSchema).min(3).max(MAX_SIGNED_PACKAGES),
  })
  .strict();

export interface VerifiedRedstonePilotPrice {
  dataFeedId: 'ETH' | 'USDC';
  priceUsd: number;
  observedAt: string;
  signerCount: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 0
      ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
      : (sorted[middle] ?? 0);
  if (!Number.isFinite(value) || value <= 0) throw new Error('REDSTONE_PILOT_PRICE_INVALID');
  return value;
}

/**
 * Verify the exact signed RedStone package set retained in a Telegram
 * assessment. Every package must come from a distinct signer in the
 * RedStone primary production registry and contain only the requested feed.
 */
export function verifyRedstonePilotPayload(
  rawPayload: string,
  expectedFeedId: RedstonePilotPriceFeedId,
  options: { nowMs?: number; authorizedSigners?: readonly string[] } = {}
): VerifiedRedstonePilotPrice | null {
  if (new TextEncoder().encode(rawPayload).byteLength > MAX_INLINE_PACKAGE_BYTES) return null;

  let untrusted: unknown;
  try {
    untrusted = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  const parsed = RedstonePayloadSchema.safeParse(untrusted);
  if (!parsed.success || parsed.data.dataFeedId !== expectedFeedId) return null;

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return null;
  let authorizedSigners: Set<string>;
  try {
    authorizedSigners = new Set(
      (options.authorizedSigners ?? getSignersForDataServiceId(REDSTONE_DATA_SERVICE_ID)).map(
        (signer) => signer.toLowerCase()
      )
    );
  } catch {
    return null;
  }
  if (authorizedSigners.size < 3) return null;

  const signers = new Set<string>();
  const prices: number[] = [];
  const timestamps: number[] = [];
  for (const item of parsed.data.packages) {
    const point = item.dataPoints[0];
    if (!point || point.dataFeedId !== expectedFeedId || point.value <= 0) return null;

    try {
      const signedPackage = SignedDataPackage.fromObj(item as SignedDataPackagePlainObj);
      const signer = signedPackage.getSignerAddress().toLowerCase();
      if (!authorizedSigners.has(signer) || signers.has(signer)) return null;
      signers.add(signer);
    } catch {
      return null;
    }

    prices.push(point.value);
    timestamps.push(item.timestampMilliseconds);
  }

  if (signers.size < 3 || prices.length !== parsed.data.packages.length) return null;
  const oldestTimestamp = Math.min(...timestamps);
  const newestTimestamp = Math.max(...timestamps);
  if (
    newestTimestamp - oldestTimestamp > MAX_SIGNER_TIMESTAMP_SPREAD_MS ||
    oldestTimestamp > nowMs + MAX_CLOCK_SKEW_MS ||
    nowMs - oldestTimestamp > REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000
  )
    return null;

  try {
    return {
      dataFeedId: expectedFeedId,
      priceUsd: median(prices),
      observedAt: new Date(oldestTimestamp).toISOString(),
      signerCount: signers.size,
    };
  } catch {
    return null;
  }
}

export type RedstonePilotPriceFeedId =
  (typeof REDSTONE_PILOT_FEEDS)[RedstonePilotAsset]['dataFeedId'];

/** Serialize bounded signed packages in the stable format consumed by the Bot verifier. */
export function serializeRedstonePilotPayload(
  dataFeedId: RedstonePilotPriceFeedId,
  packages: Array<{ toObj: () => SignedDataPackagePlainObj }>
): string {
  const payload = JSON.stringify({
    schema: 'insight.redstone-signed-data-packages.v1',
    dataFeedId,
    packages: packages.map((signedPackage) => signedPackage.toObj()),
  });
  if (new TextEncoder().encode(payload).byteLength > MAX_INLINE_PACKAGE_BYTES)
    throw new Error('REDSTONE_PILOT_EVIDENCE_TOO_LARGE');
  return payload;
}
