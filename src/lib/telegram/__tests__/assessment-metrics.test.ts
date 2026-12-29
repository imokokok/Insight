import { AssessmentMetricsRecorder } from '../assessment-metrics';
import { buildDataCatalog } from '../data-catalog';

import { makeObservation, makeV3Contract } from './evidence-fixtures';

describe('assessment metrics', () => {
  it('records per-market request counts, bytes, and failure reasons', () => {
    const recorder = new AssessmentMetricsRecorder({
      scenario: 'base_lending',
      marketConfigId: 'aave-v3-base-weth-usdc',
      startedAtMs: 1_000,
    });
    recorder.observeEvidenceContract(
      makeV3Contract([
        makeObservation({
          kind: 'protocol_parameters',
          provider: 'on-chain',
          sourceType: 'evm_rpc',
          chainId: 8453,
          payload: '{"a":1}',
        }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          sourceType: 'signed_attestation',
          payload: '{"b":2}',
        }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:loan',
          sourceType: 'signed_attestation',
          status: 'UNAVAILABLE',
        }),
      ])
    );

    const snapshot = recorder.snapshot(4_000);
    expect(snapshot.schema).toBe('insight.telegram-assessment-metrics.v1');
    expect(snapshot.requestCount).toBe(3);
    expect(snapshot.rpcCallCount).toBe(1);
    expect(snapshot.readBytes).toBeGreaterThan(0);
    expect(snapshot.writeBytes).toBe(0);
    expect(snapshot.failureReasons).toEqual(['UNAVAILABLE']);
    expect(snapshot.durationMs).toBe(3_000);
    expect(snapshot.marketConfigId).toBe('aave-v3-base-weth-usdc');
    expect(snapshot.bounded).toBe(false);
  });

  it('counts a reused reference price separately from a fresh read', () => {
    const recorder = new AssessmentMetricsRecorder({
      scenario: 'base_lending',
      marketConfigId: null,
    });
    recorder.observeEvidenceContract(
      makeV3Contract([
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          status: 'SOURCE_REPORTED',
        }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:loan',
          status: 'SOURCE_REPORTED',
        }),
        makeObservation({
          kind: 'protocol_parameters',
          provider: 'on-chain',
          status: 'VERIFIED',
        }),
      ]),
      buildDataCatalog(
        makeV3Contract([
          makeObservation({
            kind: 'oracle_assessment',
            provider: 'insight-oracle:collateral',
            status: 'SOURCE_REPORTED',
          }),
          makeObservation({
            kind: 'oracle_assessment',
            provider: 'insight-oracle:loan',
            status: 'SOURCE_REPORTED',
          }),
          makeObservation({
            kind: 'protocol_parameters',
            provider: 'on-chain',
            status: 'VERIFIED',
          }),
        ])
      )
    );

    const snapshot = recorder.snapshot();
    // Both price legs come from one upstream, so the second leg is a reuse of
    // an upstream that already answered, not a second independent source.
    expect(snapshot.reusedReferencePrices).toBe(1);
    expect(snapshot.distinctPriceUpstreams).toBe(1);
  });

  it('records the price providers that were actually consulted', () => {
    const recorder = new AssessmentMetricsRecorder({
      scenario: 'base_lending',
      marketConfigId: 'aave-v3-base-weth-usdc',
    });
    recorder.observeOracleFanout({
      oracleChecks: {
        collateral: {
          providerFanout: {
            consulted: 4,
            succeeded: 2,
            unsupported: 1,
            failed: 1,
            quorum: 2,
            sources: ['chainlink', 'redstone'],
            failures: ['chainlink/USDC on base: symbol not supported'],
          },
        },
      },
    });

    const snapshot = recorder.snapshot();
    expect(snapshot.providerFanout).toEqual({
      consulted: 4,
      succeeded: 2,
      failed: 1,
      unsupported: 1,
      quorum: 2,
    });
    expect(snapshot.failureReasons).toContain('chainlink/USDC on base: symbol not supported');
  });

  it('stays bounded when a degraded upstream returns many rows', () => {
    const recorder = new AssessmentMetricsRecorder({
      scenario: 'dex_swap',
      marketConfigId: null,
    });
    for (let index = 0; index < 80; index += 1) {
      recorder.recordRequest({
        kind: 'http_api',
        readBytes: 10,
        writeBytes: 0,
        retries: 0,
        ok: true,
        reason: null,
        reusedReferencePrice: false,
      });
    }
    const snapshot = recorder.snapshot();
    expect(snapshot.requestCount).toBe(64);
    expect(snapshot.bounded).toBe(true);
  });

  it('clamps hostile byte and retry counters', () => {
    const recorder = new AssessmentMetricsRecorder({
      scenario: 'dex_swap',
      marketConfigId: null,
    });
    recorder.recordRequest({
      kind: 'http_api',
      readBytes: 10_000_000,
      writeBytes: -5,
      retries: 900,
      ok: false,
      reason: 'x'.repeat(400),
      reusedReferencePrice: false,
    });
    const snapshot = recorder.snapshot();
    expect(snapshot.readBytes).toBe(65_536);
    expect(snapshot.writeBytes).toBe(0);
    expect(snapshot.retryCount).toBe(32);
    expect(snapshot.failureReasons[0]?.length).toBe(160);
  });
});
