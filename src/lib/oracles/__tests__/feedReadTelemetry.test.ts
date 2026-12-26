import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import {
  installFeedCriticalSinkRuntime,
  resetFeedCriticalSinkForTests,
} from '../feedCriticalEventSink';
import {
  classifyFeedReadFailure,
  getFeedReadTelemetrySnapshot,
  recordFeedReadFailure,
  recordUnknownSourceTimeBypass,
  resetFeedReadTelemetryForTests,
} from '../feedReadTelemetry';
import { readPublicFeedPrice } from '../readPublicFeedPrice';

const basePrice = (): PriceData => ({
  symbol: 'BTC/USD',
  price: 60000,
  decimals: 8,
  timestamp: Date.now(),
  provider: OracleProvider.CHAINLINK,
  confidence: 1,
  feedId: '0xnative-feed-1',
  verification: {
    type: 'on-chain',
    contractAddress: '0x1111111111111111111111111111111111111111',
    chainId: 8453,
    timestamp: Date.now(),
    sourceTimestamp: Math.floor(Date.now() / 1000),
  },
});

describe('feed read telemetry', () => {
  beforeEach(() => {
    resetFeedCriticalSinkForTests();
    resetFeedReadTelemetryForTests();
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetFeedCriticalSinkForTests();
    jest.restoreAllMocks();
  });

  it('classifies fixed low-cardinality failure reasons', () => {
    expect(classifyFeedReadFailure(new Error('Feed source ID does not match registry'))).toBe(
      'identity_mismatch'
    );
    expect(classifyFeedReadFailure(new Error('Feed identity does not match registry'))).toBe(
      'identity_mismatch'
    );
    expect(
      classifyFeedReadFailure(new Error('Feed observation block does not match target block'))
    ).toBe('block_mismatch');
    expect(classifyFeedReadFailure(new Error('Feed registry snapshot expired'))).toBe(
      'registry_expired'
    );
    expect(classifyFeedReadFailure(new Error('Feed observation is stale'))).toBe(
      'stale_observation'
    );
    expect(classifyFeedReadFailure(new Error('Feed read aborted'))).toBe('read_aborted');
    expect(classifyFeedReadFailure(new Error('socket hang up'))).toBe('upstream_error');
  });

  it('keeps the recent ring buffer bounded at 100 and rate-limits critical warn logs', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 120; i++) {
      recordFeedReadFailure({
        provider: 'chainlink',
        error: new Error('Feed identity does not match registry'),
        chainId: 8453,
        feedSymbol: `BTC/USD-${i}`,
      });
    }
    const snap = getFeedReadTelemetrySnapshot();
    expect(snap.totalRejections).toBe(120);
    expect(snap.recentRejections).toHaveLength(100);
    expect(snap.recentRejections[0].feedSymbol).toBe('BTC/USD-20');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(warnSpy.mock.calls[0][0]));
    expect(payload.event).toBe('feed_read_rejection');
    expect(payload.alertable).toBe(true);

    recordUnknownSourceTimeBypass('band');
    recordUnknownSourceTimeBypass('unlisted-provider');
    const afterBypass = getFeedReadTelemetrySnapshot();
    expect(afterBypass.rejectionsByReason.unknown_source_time_bypass).toBe(2);
    expect(afterBypass.rejectionsByProvider.other.unknown_source_time_bypass).toBe(1);
    // Unknown-time bypasses are counted separately, never flooding the rejection ring buffer.
    expect(afterBypass.recentRejections).toHaveLength(100);
  });

  it('records rejections from the shared read layer end to end', async () => {
    await expect(
      readPublicFeedPrice({
        provider: OracleProvider.CHAINLINK,
        chain: Blockchain.BASE,
        chainId: 8453,
        feedSymbol: 'BTC/USD',
        feedAddress: '0x1111111111111111111111111111111111111111',
        feedDecimals: 8,
        registeredSourceId: '0xnative-feed-1',
        registeredMetadata: { feedId: '0xnative-feed-1' },
        targetBlockNumber: 100,
        registryVersionHash: 'hash-1',
        freshnessDeadlineMs: Date.now() + 60_000,
        load: async () => ({ ...basePrice(), blockNumber: 99 }),
      })
    ).rejects.toThrow('block does not match target block');

    const snap = getFeedReadTelemetrySnapshot();
    expect(snap.rejectionsByReason.block_mismatch).toBe(1);
    expect(snap.rejectionsByProvider.chainlink.block_mismatch).toBe(1);
    expect(snap.recentRejections.at(-1)?.reason).toBe('block_mismatch');
  });

  it('forwards only critical identity/block failures to the durable D1 sink', async () => {
    const tasks: Array<Promise<unknown>> = [];
    const runMock = jest.fn(async () => ({ success: true, meta: { changes: 1 } }));
    const preparedSql: string[] = [];
    installFeedCriticalSinkRuntime({
      getDatabase: () => ({
        prepare: (sql: string) => {
          preparedSql.push(sql);
          return {
            bind() {
              return this;
            },
            run: runMock,
            all: async () => ({ success: true, results: [] }),
          };
        },
      }),
      waitUntil: (p) => {
        tasks.push(p);
      },
    });

    recordFeedReadFailure({
      provider: 'chainlink',
      error: new Error('Feed identity does not match registry'),
      feedSymbol: 'ETH/USD',
    });
    recordFeedReadFailure({
      provider: 'pyth',
      error: new Error('Feed observation is stale'),
    });
    recordFeedReadFailure({
      provider: 'chainlink',
      error: new Error('socket hang up'),
    });
    await Promise.all(tasks);

    const insertStatements = preparedSql.filter((sql) => /^\s*INSERT\b/i.test(sql));
    expect(insertStatements).toHaveLength(1);
    expect(preparedSql.some((sql) => /^\s*SELECT\b/i.test(sql))).toBe(false);
  });
});
