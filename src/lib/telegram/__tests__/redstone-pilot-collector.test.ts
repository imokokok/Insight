import { DataPackage, NumericDataPoint } from '@redstone-finance/protocol';

import { collectRedstonePilotEvidence } from '../redstone-pilot-collector';

import type { DataPackagesResponse } from '@redstone-finance/sdk';

const PRIVATE_KEYS = [
  `0x${'1'.padStart(64, '0')}`,
  `0x${'2'.padStart(64, '0')}`,
  `0x${'3'.padStart(64, '0')}`,
] as const;

function packagesFor(feedId: 'ETH' | 'USDC', nowMs: number, price: number) {
  return PRIVATE_KEYS.map((privateKey, index) =>
    new DataPackage(
      [new NumericDataPoint({ dataFeedId: feedId, value: price + index * 0.1 })],
      nowMs - index * 1_000,
      `${feedId}-${index}`
    ).sign(privateKey)
  );
}

describe('RedStone pilot collector', () => {
  const nowMs = Date.parse('2026-12-18T00:00:00.000Z');
  const ethPackages = packagesFor('ETH', nowMs - 1_000, 3_000);
  const usdcPackages = packagesFor('USDC', nowMs - 1_000, 1);
  const authorizedSigners = [...ethPackages, ...usdcPackages]
    .slice(0, 3)
    .map((item) => item.getSignerAddress());

  it('requests only the pilot feeds and emits bounded signed evidence without the gateway key', async () => {
    let capturedParams: Record<string, unknown> | null = null;
    const rows = await collectRedstonePilotEvidence({
      apiKey: 'test-gateway-key',
      nowMs,
      authorizedSigners,
      requestPackages: async (params) => {
        capturedParams = params as unknown as Record<string, unknown>;
        return { ETH: ethPackages, USDC: usdcPackages } as DataPackagesResponse;
      },
    });

    expect(rows.map((row) => row.status)).toEqual(['VERIFIED', 'VERIFIED']);
    expect(rows.map((row) => row.observation.provider)).toEqual([
      'redstone-primary-prod:collateral',
      'redstone-primary-prod:loan',
    ]);
    expect(rows.map((row) => row.priceUsd)).toEqual([3_000.1, 1.1]);
    expect(capturedParams).toMatchObject({
      dataServiceId: 'redstone-primary-prod',
      dataPackagesIds: ['ETH', 'USDC'],
      uniqueSignersCount: 3,
      maxTimestampDeviationMS: 300_000,
      singleGatewayTimeoutMs: 7_000,
      disableMultiPhaseFetching: true,
    });
    const encodedEvidence = JSON.stringify(rows);
    expect(encodedEvidence).not.toContain('test-gateway-key');
    for (const row of rows) {
      expect(
        new TextEncoder().encode(row.observation.rawPayload ?? '').byteLength
      ).toBeLessThanOrEqual(8_192);
      expect(row.observation.payloadDigest).toMatch(/^0x[\da-f]{64}$/i);
    }
  });

  it('fails closed with explicit unavailable evidence when no key is configured', async () => {
    const requestPackages = jest.fn();
    const rows = await collectRedstonePilotEvidence({
      nowMs,
      apiKey: '',
      requestPackages,
    });

    expect(rows.map((row) => row.status)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
    expect(rows.map((row) => row.reason)).toEqual(['gateway_key_missing', 'gateway_key_missing']);
    expect(requestPackages).not.toHaveBeenCalled();
  });
});
