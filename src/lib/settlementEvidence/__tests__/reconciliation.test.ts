import {
  planSettlementReconciliation,
  type SettlementCandleRecord,
  type SettlementEvidencePackRecord,
  type SettlementWatchRecord,
} from '../reconciliation';

const watch = (overrides: Partial<SettlementWatchRecord> = {}): SettlementWatchRecord => ({
  market_slug: 'btc-updown-5m',
  gamma_id: 'gamma-1',
  question: 'BTC up or down?',
  asset: 'BTC',
  window_seconds: 300,
  window_start_ms: 1_000,
  window_end_ms: 2_000,
  settlement_venue: 'chainlink-stream',
  resolution_source_url: null,
  closed: true,
  declared_outcome: null,
  outcome_prices_json: null,
  first_seen_ms: 100,
  updated_at_ms: 2_100,
  ...overrides,
});

const candle = (overrides: Partial<SettlementCandleRecord> = {}): SettlementCandleRecord => ({
  market_slug: 'btc-updown-5m',
  venue: 'kraken',
  interval_seconds: 60,
  bucket_ts: 1_000,
  open: '1',
  high: '2',
  low: '1',
  close: '2',
  volume: null,
  rights_scope: 'derived-analytics-only',
  delivery_policy: 'internal',
  collected_at_ms: 2_100,
  ...overrides,
});

const pack = (
  overrides: Partial<SettlementEvidencePackRecord> = {}
): SettlementEvidencePackRecord => ({
  market_slug: 'btc-updown-5m',
  schema_version: 1,
  canonical_payload: '{"schemaVersion":1}',
  payload_hash: 'hash-v1',
  uid: null,
  attester: null,
  signature: null,
  grade: 'consistent',
  created_at_ms: 2_100,
  ...overrides,
});

describe('planSettlementReconciliation', () => {
  it('merges a newer watch row while preserving the first seen time and prior outcome', () => {
    const older = watch({ declared_outcome: 'Up', first_seen_ms: 100 });
    const newer = watch({ updated_at_ms: 2_200, declared_outcome: null, first_seen_ms: 150 });

    const plan = planSettlementReconciliation({
      turso: { watches: [older], candles: [], packs: [] },
      neon: { watches: [newer], candles: [], packs: [] },
    });

    expect(plan.watches.conflicts).toEqual([]);
    expect(plan.watches.writeToTurso).toEqual([
      { ...newer, first_seen_ms: 100, declared_outcome: 'Up' },
    ]);
    expect(plan.watches.writeToNeon).toEqual([
      { ...newer, first_seen_ms: 100, declared_outcome: 'Up' },
    ]);
  });

  it('stops on same-timestamp watch field conflicts', () => {
    const plan = planSettlementReconciliation({
      turso: { watches: [watch()], candles: [], packs: [] },
      neon: { watches: [watch({ question: 'Different question' })], candles: [], packs: [] },
    });

    expect(plan.watches.writeToTurso).toEqual([]);
    expect(plan.watches.writeToNeon).toEqual([]);
    expect(plan.watches.conflicts).toEqual([
      {
        key: 'btc-updown-5m',
        reason: 'watch fields differ at the same updated_at_ms',
      },
    ]);
  });

  it('stops on immutable candle conflicts and never plans an overwrite', () => {
    const plan = planSettlementReconciliation({
      turso: { watches: [], candles: [candle()], packs: [] },
      neon: { watches: [], candles: [candle({ close: '1.9' })], packs: [] },
    });

    expect(plan.candles.writeToTurso).toEqual([]);
    expect(plan.candles.writeToNeon).toEqual([]);
    expect(plan.candles.conflicts).toHaveLength(1);
  });

  it('keeps composite candle keys distinct when fields contain separators', () => {
    const first = candle({ market_slug: 'a|b', venue: 'c' });
    const second = candle({ market_slug: 'a', venue: 'b|c' });
    const plan = planSettlementReconciliation({
      turso: { watches: [], candles: [first, second], packs: [] },
      neon: { watches: [], candles: [], packs: [] },
    });

    expect(plan.candles.writeToNeon).toEqual([second, first]);
    expect(plan.candles.conflicts).toEqual([]);
  });

  it('chooses a newer evidence pack but stops on equal-time signed evidence conflicts', () => {
    const older = pack();
    const newer = pack({ created_at_ms: 2_200, payload_hash: 'hash-v2' });
    const newerPlan = planSettlementReconciliation({
      turso: { watches: [], candles: [], packs: [older] },
      neon: { watches: [], candles: [], packs: [newer] },
    });
    expect(newerPlan.packs.writeToTurso).toEqual([newer]);
    expect(newerPlan.packs.writeToNeon).toEqual([]);

    const conflictPlan = planSettlementReconciliation({
      turso: { watches: [], candles: [], packs: [older] },
      neon: { watches: [], candles: [], packs: [pack({ payload_hash: 'other-hash' })] },
    });
    expect(conflictPlan.packs.conflicts).toHaveLength(1);
    expect(conflictPlan.packs.writeToTurso).toEqual([]);
    expect(conflictPlan.packs.writeToNeon).toEqual([]);
  });

  it('stops rather than replacing signed evidence with a newer unsigned pack', () => {
    const signed = pack({
      uid: 'uid-1',
      attester: '0xattester',
      signature: 'signature-v1',
    });
    const newerUnsigned = pack({
      created_at_ms: 2_300,
      payload_hash: 'hash-v2',
      canonical_payload: '{"schemaVersion":1,"revision":2}',
    });
    const plan = planSettlementReconciliation({
      turso: { watches: [], candles: [], packs: [signed] },
      neon: { watches: [], candles: [], packs: [newerUnsigned] },
    });

    expect(plan.packs.conflicts).toEqual([
      {
        key: 'btc-updown-5m',
        reason: 'signed evidence pack rows differ; automatic overwrite is unsafe',
      },
    ]);
    expect(plan.packs.writeToTurso).toEqual([]);
    expect(plan.packs.writeToNeon).toEqual([]);
  });

  it('plans missing records for both stores without deleting anything', () => {
    const onlyTurso = watch();
    const plan = planSettlementReconciliation({
      turso: { watches: [onlyTurso], candles: [], packs: [] },
      neon: { watches: [], candles: [], packs: [] },
    });

    expect(plan.watches.writeToNeon).toEqual([onlyTurso]);
    expect(plan.watches.writeToTurso).toEqual([]);
    expect(plan.watches.conflicts).toEqual([]);
  });
});
