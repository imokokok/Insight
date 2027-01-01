import type { ForwardOnlyD1Database } from './forwardOnlyFeedRegistryPublisher';

let cadenceWorkerBindingResolver: (() => unknown | Promise<unknown>) | undefined;

/** Install the Worker-only binding lookup from the Worker entrypoint. */
export function installFeedCadenceWorkerBindingResolver(
  resolver: () => unknown | Promise<unknown>
): void {
  if (typeof resolver !== 'function') throw new TypeError('Invalid D1 binding resolver');
  cadenceWorkerBindingResolver = resolver;
}

export async function resolveFeedCadenceWorkerBinding(): Promise<unknown> {
  return cadenceWorkerBindingResolver ? await cadenceWorkerBindingResolver() : null;
}

const WINDOW_MS = 48 * 60 * 60 * 1000;
const MIN_SAMPLES = 12;
const MAX_SAMPLES = 10_000;
const PAGE_SIZE = 16;
const REGISTRY_KEY = 'active-oracle-feeds';

export interface FeedIdentity {
  providerId: string;
  networkId: string;
  naturalKey: string;
}

export interface FeedPriceObservation extends FeedIdentity {
  registryVersion: string;
  symbol: string;
  source: string;
  priceE8: string;
  sourceTimestampMs: number;
  observedAtMs: number;
  ttlMs: number;
  /** True only for a verified oracle update timestamp, never a source publish time. */
  sourceTimestampIsOracleUpdate: boolean;
  confidenceE4?: number;
}

function identity(value: FeedIdentity): FeedIdentity {
  if (!value || typeof value !== 'object') throw new Error('Invalid feed identity');
  for (const [part, max] of [
    [value.providerId, 128],
    [value.networkId, 256],
    [value.naturalKey, 256],
  ] as const) {
    if (
      typeof part !== 'string' ||
      part.length > max ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(part)
    ) {
      throw new Error('Invalid feed identity');
    }
  }
  return value;
}

function feedKey(value: FeedIdentity): string {
  const { providerId, networkId, naturalKey } = identity(value);
  return JSON.stringify([providerId, networkId, naturalKey]);
}

function version(value: string): string {
  if (typeof value !== 'string' || !/^v1-[0-9]+-[a-f0-9]{64}$/.test(value)) {
    throw new Error('Invalid registry version');
  }
  return value;
}

function integer(value: number, name: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid ' + name);
  return value;
}

function text(value: string, name: string, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > max ||
    value.trim() !== value
  ) {
    throw new Error('Invalid ' + name);
  }
  return value;
}

function prepareFeedPriceObservation(
  database: ForwardOnlyD1Database,
  input: FeedPriceObservation
): { statement: ReturnType<ForwardOnlyD1Database['prepare']>; verifyReplay: () => Promise<void> } {
  const key = feedKey(input);
  const registryVersion = version(input.registryVersion);
  const symbol = text(input.symbol, 'symbol', 256);
  const source = text(input.source, 'source', 256);
  if (typeof input.priceE8 !== 'string' || !/^[1-9][0-9]{0,77}$/.test(input.priceE8)) {
    throw new Error('Invalid price');
  }
  const sourceMs = integer(input.sourceTimestampMs, 'source timestamp');
  const observedMs = integer(input.observedAtMs, 'observation timestamp');
  const ttlMs = integer(input.ttlMs, 'TTL', 1);
  if (sourceMs > observedMs || typeof input.sourceTimestampIsOracleUpdate !== 'boolean') {
    // Include bounded, non-secret identity context so a future failure is
    // diagnosable from the log instead of an undifferentiated message.
    throw new Error(
      'Invalid observation time evidence: ' +
        `provider=${input.providerId} network=${input.networkId} ` +
        `naturalKey=${input.naturalKey} symbol=${symbol} source=${source} ` +
        `sourceTimestampMs=${sourceMs} observedAtMs=${observedMs} ` +
        `driftMs=${sourceMs - observedMs}`
    );
  }
  const confidence =
    input.confidenceE4 === undefined ? null : integer(input.confidenceE4, 'confidence');
  if (confidence !== null && confidence > 10000) throw new Error('Invalid confidence');
  const age = input.sourceTimestampIsOracleUpdate
    ? Math.floor((observedMs - sourceMs) / 1000)
    : null;
  const sql = [
    'INSERT INTO price_records (provider, symbol, chain, price_e8, timestamp_ms, confidence_e4,',
    'source, created_at_ms, ttl_ms, ingestion_timestamp_ms, feed_key, observed_at_ms, data_age_seconds, registry_version)',
    'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?',
    'WHERE EXISTS (SELECT 1 FROM feed_registry_state AS s JOIN feed_registry_rows AS r',
    'ON r.registry_key = s.registry_key AND r.version = s.active_version',
    'WHERE s.registry_key = ? AND s.active_version = ? AND r.provider_id = ? AND r.network_id = ? AND r.natural_key = ?',
    `AND json_extract(r.projection_json, '$.symbol') = ? AND json_extract(r.projection_json, '$.source') = ?)`,
    'ON CONFLICT(feed_key, observed_at_ms) DO NOTHING',
  ].join(' ');
  const statement = database
    .prepare(sql)
    .bind(
      input.providerId,
      symbol,
      input.networkId,
      input.priceE8,
      sourceMs,
      confidence,
      source,
      observedMs,
      ttlMs,
      observedMs,
      key,
      observedMs,
      age,
      registryVersion,
      REGISTRY_KEY,
      registryVersion,
      input.providerId,
      input.networkId,
      input.naturalKey,
      symbol,
      source
    );
  const verifyReplay = async () => {
    const existing = await database
      .prepare(
        [
          'SELECT provider, symbol, chain, price_e8, timestamp_ms, confidence_e4, source, ttl_ms,',
          'data_age_seconds, registry_version FROM price_records WHERE feed_key = ? AND observed_at_ms = ?',
        ].join(' ')
      )
      .bind(key, observedMs)
      .first<{
        provider: string;
        symbol: string;
        chain: string;
        price_e8: string;
        timestamp_ms: number;
        confidence_e4: number | null;
        source: string;
        ttl_ms: number;
        data_age_seconds: number | null;
        registry_version: string;
      }>();
    if (
      !existing ||
      existing.provider !== input.providerId ||
      existing.symbol !== symbol ||
      existing.chain !== input.networkId ||
      existing.price_e8 !== input.priceE8 ||
      existing.timestamp_ms !== sourceMs ||
      existing.confidence_e4 !== confidence ||
      existing.source !== source ||
      existing.ttl_ms !== ttlMs ||
      existing.data_age_seconds !== age ||
      existing.registry_version !== registryVersion
    ) {
      throw new Error('Observation is not active or conflicts with an existing observation');
    }
  };
  return { statement, verifyReplay };
}

/** Store one observation. A retry must reuse the original observation time. */
export async function recordFeedPriceObservation(
  database: ForwardOnlyD1Database,
  input: FeedPriceObservation
): Promise<'inserted' | 'replayed'> {
  const prepared = prepareFeedPriceObservation(database, input);
  const result = await prepared.statement.run();
  if (result.success !== true) throw new Error('D1 observation write failed');
  if (result.meta?.changes === 1) return 'inserted';
  if (result.meta?.changes !== 0) throw new Error('D1 observation write result is unknown');
  await prepared.verifyReplay();
  return 'replayed';
}

/** Persist a bounded snapshot in small D1 batches. Replays must match the stored row. */
export async function recordFeedPriceObservations(
  database: ForwardOnlyD1Database,
  inputs: readonly FeedPriceObservation[]
): Promise<{ inserted: number; replayed: number }> {
  if (inputs.length > 10_000) throw new Error('Too many feed observations');
  const prepared = inputs.map((input) => prepareFeedPriceObservation(database, input));
  let inserted = 0;
  let replayed = 0;
  for (let offset = 0; offset < prepared.length; offset += 50) {
    const page = prepared.slice(offset, offset + 50);
    const results = await database.batch(page.map((entry) => entry.statement));
    if (results.length !== page.length)
      throw new Error('D1 observation batch result is incomplete');
    for (let i = 0; i < page.length; i++) {
      const result = results[i];
      if (result.success !== true) throw new Error('D1 observation batch failed');
      if (result.meta?.changes === 1) inserted++;
      else if (result.meta?.changes === 0) {
        await page[i].verifyReplay();
        replayed++;
      } else throw new Error('D1 observation batch result is unknown');
    }
  }
  return { inserted, replayed };
}

function percentile90(values: number[]): number | null {
  if (values.length < MIN_SAMPLES) return null;
  values.sort((a, b) => a - b);
  const position = 0.9 * (values.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return Math.round(values[lower] + (position - lower) * (values[upper] - values[lower]));
}

export interface CadencePage {
  registryVersion: string;
  nextOrdinal: number | null;
  updated: number;
  usable: number;
}

/**
 * Refresh one bounded page of active identities. Continue with the returned version
 * and ordinal. A changed registry or excessive sample count aborts the page.
 */
export async function refreshFeedCadencePage(
  database: ForwardOnlyD1Database,
  options: { nowMs?: number; afterOrdinal?: number; registryVersion?: string } = {}
): Promise<CadencePage> {
  const now = integer(options.nowMs ?? Date.now(), 'clock', WINDOW_MS);
  const after = options.afterOrdinal ?? -1;
  if (!Number.isSafeInteger(after) || after < -1 || after > 9999) throw new Error('Invalid cursor');
  if (after >= 0 && (!options.registryVersion || options.nowMs === undefined)) {
    throw new Error('Continuation requires the registry version and original clock');
  }
  const state = await database
    .prepare('SELECT active_version FROM feed_registry_state WHERE registry_key = ?')
    .bind(REGISTRY_KEY)
    .first<{ active_version: string }>();
  if (!state) throw new Error('Active feed registry is unavailable');
  const active = version(state.active_version);
  if (options.registryVersion !== undefined && version(options.registryVersion) !== active) {
    throw new Error('Feed registry changed during cadence refresh');
  }
  const page = await database
    .prepare(
      [
        'SELECT row_ordinal, provider_id, network_id, natural_key FROM feed_registry_rows',
        'WHERE registry_key = ? AND version = ? AND row_ordinal > ? ORDER BY row_ordinal LIMIT ?',
      ].join(' ')
    )
    .bind(REGISTRY_KEY, active, after, PAGE_SIZE + 1)
    .all<{
      row_ordinal: number;
      provider_id: string;
      network_id: string;
      natural_key: string;
    }>();
  if (page.success !== true || !page.results || page.results.length > PAGE_SIZE + 1) {
    throw new Error('Invalid registry page');
  }
  const rows = page.results.slice(0, PAGE_SIZE);
  const start = now - WINDOW_MS;
  const writes: ReturnType<ForwardOnlyD1Database['prepare']>[] = [];
  let previous = after;
  let usable = 0;
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row.row_ordinal) ||
      row.row_ordinal <= previous ||
      row.row_ordinal > 9999
    ) {
      throw new Error('Invalid registry ordinal');
    }
    previous = row.row_ordinal;
    const feed = identity({
      providerId: row.provider_id,
      networkId: row.network_id,
      naturalKey: row.natural_key,
    });
    const samples = await database
      .prepare(
        [
          'SELECT data_age_seconds FROM price_records INDEXED BY price_records_feed_age_idx',
          'WHERE feed_key = ? AND feed_key IS NOT NULL AND data_age_seconds IS NOT NULL',
          'AND observed_at_ms >= ? AND observed_at_ms <= ? ORDER BY observed_at_ms DESC LIMIT ?',
        ].join(' ')
      )
      .bind(feedKey(feed), start, now, MAX_SAMPLES + 1)
      .all<{ data_age_seconds: number }>();
    if (samples.success !== true || !samples.results || samples.results.length > MAX_SAMPLES) {
      throw new Error('Cadence sample limit exceeded or query failed');
    }
    const ages = samples.results.map((sample) => integer(sample.data_age_seconds, 'sample age'));
    const p90 = percentile90(ages);
    if (p90 !== null && p90 > 0) usable++;
    writes.push(
      database
        .prepare(
          [
            'INSERT INTO feed_cadence_baselines',
            '(provider_id, network_id, natural_key, registry_version, p90_seconds, sample_count, window_start_ms, calculated_at_ms)',
            'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS',
            '(SELECT 1 FROM feed_registry_state WHERE registry_key = ? AND active_version = ?)',
            'ON CONFLICT(provider_id, network_id, natural_key) DO UPDATE SET',
            'registry_version = excluded.registry_version, p90_seconds = excluded.p90_seconds,',
            'sample_count = excluded.sample_count, window_start_ms = excluded.window_start_ms,',
            'calculated_at_ms = excluded.calculated_at_ms',
            'WHERE feed_cadence_baselines.calculated_at_ms <= excluded.calculated_at_ms',
          ].join(' ')
        )
        .bind(
          feed.providerId,
          feed.networkId,
          feed.naturalKey,
          active,
          p90,
          ages.length,
          start,
          now,
          REGISTRY_KEY,
          active
        )
    );
  }
  if (writes.length) {
    const results = await database.batch(writes);
    if (
      results.length !== writes.length ||
      results.some((result) => result.success !== true || result.meta?.changes !== 1)
    ) {
      throw new Error('Cadence page was not fully written');
    }
  }
  return {
    registryVersion: active,
    nextOrdinal: page.results.length > PAGE_SIZE ? previous : null,
    updated: rows.length,
    usable,
  };
}

/** Read only a current baseline for the exact feed identity. */
export async function readFeedCadenceBaseline(
  database: ForwardOnlyD1Database,
  feed: FeedIdentity,
  nowMs = Date.now(),
  maxAgeMs = 26 * 60 * 60 * 1000
): Promise<number | null> {
  identity(feed);
  integer(nowMs, 'clock');
  integer(maxAgeMs, 'maximum baseline age', 1);
  const row = await database
    .prepare(
      [
        'SELECT b.p90_seconds, b.calculated_at_ms FROM feed_cadence_baselines AS b',
        'JOIN feed_registry_state AS s ON s.registry_key = ? AND s.active_version = b.registry_version',
        'WHERE b.provider_id = ? AND b.network_id = ? AND b.natural_key = ?',
      ].join(' ')
    )
    .bind(REGISTRY_KEY, feed.providerId, feed.networkId, feed.naturalKey)
    .first<{ p90_seconds: number | null; calculated_at_ms: number }>();
  if (!row) return null;
  const age = nowMs - integer(row.calculated_at_ms, 'calculation time');
  if (age < 0 || age > maxAgeMs || row.p90_seconds === null) return null;
  return integer(row.p90_seconds, 'baseline');
}
