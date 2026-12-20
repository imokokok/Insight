import { DataPackage, NumericDataPoint } from '@redstone-finance/protocol';

import {
  REDSTONE_PILOT_MAX_AGE_SECONDS,
  serializeRedstonePilotPayload,
  verifyRedstonePilotPayload,
} from '../redstone-pilot-evidence';

const PRIVATE_KEYS = [
  `0x${'1'.padStart(64, '0')}`,
  `0x${'2'.padStart(64, '0')}`,
  `0x${'3'.padStart(64, '0')}`,
] as const;

function signedPackages(feedId: 'ETH' | 'USDC', nowMs: number, value: number) {
  return PRIVATE_KEYS.map((privateKey, index) =>
    new DataPackage(
      [new NumericDataPoint({ dataFeedId: feedId, value: value + index * 0.1 })],
      nowMs - index * 1_000,
      `${feedId}-${index}`
    ).sign(privateKey)
  );
}

describe('RedStone pilot signed package verification', () => {
  const nowMs = Date.parse('2026-12-18T00:00:00.000Z');

  it('verifies an exact feed using three distinct authorized production signers', () => {
    const packages = signedPackages('ETH', nowMs - 10_000, 3_000);
    const authorizedSigners = packages.map((item) => item.getSignerAddress());
    const rawPayload = serializeRedstonePilotPayload('ETH', packages);

    expect(verifyRedstonePilotPayload(rawPayload, 'ETH', { nowMs, authorizedSigners })).toEqual({
      dataFeedId: 'ETH',
      priceUsd: 3_000.1,
      observedAt: new Date(nowMs - 12_000).toISOString(),
      signerCount: 3,
    });
  });

  it('rejects stale, wrong-feed, tampered, duplicate-signer, and undersized payloads', () => {
    const packages = signedPackages(
      'ETH',
      nowMs - REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000 - 1_000,
      3_000
    );
    const authorizedSigners = packages.map((item) => item.getSignerAddress());
    const rawPayload = serializeRedstonePilotPayload('ETH', packages);
    const parsed = JSON.parse(rawPayload) as {
      schema: string;
      dataFeedId: string;
      packages: unknown[];
    };
    const tampered = JSON.stringify({
      ...parsed,
      packages: parsed.packages.map((item, index) =>
        index === 0 && typeof item === 'object' && item !== null
          ? { ...item, timestampMilliseconds: nowMs }
          : item
      ),
    });

    expect(verifyRedstonePilotPayload(rawPayload, 'ETH', { nowMs, authorizedSigners })).toBeNull();
    expect(verifyRedstonePilotPayload(rawPayload, 'USDC', { nowMs, authorizedSigners })).toBeNull();
    expect(verifyRedstonePilotPayload(tampered, 'ETH', { nowMs, authorizedSigners })).toBeNull();

    const freshPackages = signedPackages('ETH', nowMs - 1_000, 3_000);
    const duplicateSignerPayload = serializeRedstonePilotPayload('ETH', [
      freshPackages[0]!,
      freshPackages[0]!,
      freshPackages[1]!,
    ]);
    expect(
      verifyRedstonePilotPayload(duplicateSignerPayload, 'ETH', {
        nowMs,
        authorizedSigners: freshPackages.map((item) => item.getSignerAddress()),
      })
    ).toBeNull();
    expect(
      verifyRedstonePilotPayload(
        serializeRedstonePilotPayload('ETH', freshPackages.slice(0, 2)),
        'ETH',
        { nowMs, authorizedSigners }
      )
    ).toBeNull();
  });

  it('rejects packages signed by a key outside the authorized signer set', () => {
    const packages = signedPackages('USDC', nowMs - 1_000, 1);
    const rawPayload = serializeRedstonePilotPayload('USDC', packages);
    const unauthorizedSigner = new DataPackage(
      [new NumericDataPoint({ dataFeedId: 'USDC', value: 1 })],
      nowMs - 1_000,
      'USDC-unauthorized'
    )
      .sign(`0x${'4'.padStart(64, '0')}`)
      .getSignerAddress();

    expect(
      verifyRedstonePilotPayload(rawPayload, 'USDC', {
        nowMs,
        authorizedSigners: [unauthorizedSigner],
      })
    ).toBeNull();
  });
});
