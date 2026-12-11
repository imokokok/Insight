import { appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

export const D1_DATABASE_ID = 'c23c2775-998b-48a5-b428-7b53e25a3d24';
export const D1_API_BASE = 'https://api.cloudflare.com/client/v4';
export const OBSERVATION_ROW_LIMIT = 25;
export const OBSERVATION_SQL =
  'SELECT timestamp_ms FROM price_records INDEXED BY price_records_timestamp_idx ORDER BY timestamp_ms DESC LIMIT 25';

type RecordValue = Record<string, unknown>;

export type QueryMetrics = {
  rows_read: number;
  rows_written: number;
  rows_returned: number;
  query_duration_ms: number | null;
};

export type ObservationOutcome =
  | 'pending'
  | 'configuration_error'
  | 'transport_error'
  | 'http_error'
  | 'invalid_response'
  | 'write_detected'
  | 'success';

export type ObservationRecord = {
  started_at_utc: string;
  account_id: string | null;
  database_id: string;
  http_status: number | null;
  outcome: ObservationOutcome;
  rows_read: number | null;
  rows_written: number | null;
  rows_returned: number | null;
  elapsed_ms: number;
  query_duration_ms: number | null;
};

function asRecord(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function resolveAccountId(value: string | undefined): string | null {
  return value && /^[a-f0-9]{32}$/i.test(value) ? value : null;
}

export function extractQueryMetrics(payload: unknown): Partial<QueryMetrics> {
  const envelope = asRecord(payload);
  const results = envelope && Array.isArray(envelope.result) ? envelope.result : null;
  const firstResult = results?.length === 1 ? asRecord(results[0]) : null;
  const meta = firstResult ? asRecord(firstResult.meta) : null;
  const returnedRows =
    firstResult && Array.isArray(firstResult.results) ? firstResult.results : null;
  const timings = meta ? asRecord(meta.timings) : null;
  const rowsRead = meta ? nonNegativeInteger(meta.rows_read) : null;
  const rowsWritten = meta ? nonNegativeInteger(meta.rows_written) : null;
  const queryDuration = timings ? nonNegativeNumber(timings.sql_duration_ms) : null;

  return {
    ...(rowsRead !== null ? { rows_read: rowsRead } : {}),
    ...(rowsWritten !== null ? { rows_written: rowsWritten } : {}),
    ...(returnedRows ? { rows_returned: returnedRows.length } : {}),
    ...(queryDuration !== null ? { query_duration_ms: queryDuration } : {}),
  };
}

export function validateQueryResponse(payload: unknown): QueryMetrics {
  const envelope = asRecord(payload);
  if (
    envelope?.success !== true ||
    !Array.isArray(envelope.result) ||
    envelope.result.length !== 1
  ) {
    throw new Error('Cloudflare D1 returned an unsuccessful or unexpected response envelope');
  }

  const result = asRecord(envelope.result[0]);
  if (
    result?.success !== true ||
    !Array.isArray(result.results) ||
    result.results.length > OBSERVATION_ROW_LIMIT
  ) {
    throw new Error('Cloudflare D1 returned an unsuccessful or unbounded query result');
  }

  const meta = asRecord(result.meta);
  if (!meta) throw new Error('Cloudflare D1 response is missing query metadata');

  const rowsRead = nonNegativeInteger(meta.rows_read);
  const rowsWritten = nonNegativeInteger(meta.rows_written);
  if (rowsRead === null || rowsWritten === null) {
    throw new Error('Cloudflare D1 response is missing valid rows_read or rows_written metadata');
  }
  if (rowsWritten !== 0) throw new Error('Cloudflare D1 reported rows_written other than zero');
  if (meta.changed_db === true) throw new Error('Cloudflare D1 reported that the database changed');
  if (meta.changes !== undefined && meta.changes !== 0) {
    throw new Error('Cloudflare D1 reported a non-zero change count');
  }

  const timings = asRecord(meta.timings);
  return {
    rows_read: rowsRead,
    rows_written: rowsWritten,
    rows_returned: result.results.length,
    query_duration_ms: timings ? nonNegativeNumber(timings.sql_duration_ms) : null,
  };
}

function observationSummary(record: ObservationRecord): string {
  return [
    '### D1 price records read-only observation',
    '',
    `- Started (UTC): ${record.started_at_utc}`,
    `- Database: ${record.database_id}`,
    `- Account: ${record.account_id ?? 'unavailable'}`,
    `- HTTP status: ${record.http_status ?? 'no response'}`,
    `- Outcome: ${record.outcome}`,
    `- Rows read: ${record.rows_read ?? 'unavailable'}`,
    `- Rows written: ${record.rows_written ?? 'unavailable'}`,
    `- Rows returned: ${record.rows_returned ?? 'unavailable'}`,
    `- Elapsed: ${record.elapsed_ms} ms`,
    `- D1 SQL duration: ${record.query_duration_ms === null ? 'unavailable' : `${record.query_duration_ms} ms`}`,
    '',
  ].join('\n');
}

export async function runObservation(): Promise<ObservationRecord> {
  const start = performance.now();
  const accountId = resolveAccountId(process.env.CLOUDFLARE_ACCOUNT_ID);
  const token = process.env.D1_OBSERVATION_API_TOKEN ?? '';
  const record: ObservationRecord = {
    started_at_utc: new Date().toISOString(),
    account_id: accountId,
    database_id: D1_DATABASE_ID,
    http_status: null,
    outcome: 'pending',
    rows_read: null,
    rows_written: null,
    rows_returned: null,
    elapsed_ms: 0,
    query_duration_ms: null,
  };
  let failure: Error | null = null;

  try {
    if (!accountId || !token) {
      record.outcome = 'configuration_error';
      throw new Error('CLOUDFLARE_ACCOUNT_ID and D1_OBSERVATION_API_TOKEN are required');
    }

    const endpoint = `${D1_API_BASE}/accounts/${accountId}/d1/database/${D1_DATABASE_ID}/query`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sql: OBSERVATION_SQL }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      record.outcome = 'transport_error';
      throw new Error('Cloudflare D1 observation request failed before receiving a response');
    }

    record.http_status = response.status;
    if (!response.ok) {
      record.outcome = 'http_error';
      throw new Error(`Cloudflare D1 observation returned HTTP ${response.status}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      record.outcome = 'invalid_response';
      throw new Error('Cloudflare D1 observation returned invalid JSON');
    }

    const extracted = extractQueryMetrics(payload);
    record.rows_read = extracted.rows_read ?? null;
    record.rows_written = extracted.rows_written ?? null;
    record.rows_returned = extracted.rows_returned ?? null;
    record.query_duration_ms = extracted.query_duration_ms ?? null;

    try {
      const metrics = validateQueryResponse(payload);
      Object.assign(record, metrics);
      record.outcome = 'success';
    } catch (error) {
      record.outcome =
        record.rows_written !== null && record.rows_written > 0
          ? 'write_detected'
          : 'invalid_response';
      throw error;
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error('D1 observation failed');
  }

  record.elapsed_ms = Math.max(0, Math.round(performance.now() - start));
  const artifactPath = join(
    process.env.RUNNER_TEMP ?? tmpdir(),
    'd1-price-records-observation.json'
  );
  let reportFailure: Error | null = null;
  try {
    writeFileSync(artifactPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) appendFileSync(summaryPath, `${observationSummary(record)}\n`, 'utf8');
    else process.stdout.write(observationSummary(record));
  } catch {
    reportFailure = new Error('Could not persist the D1 observation record');
  }

  if (failure)
    throw new Error(
      `D1 observation failed (${record.outcome}; HTTP ${record.http_status ?? 'none'})`
    );
  if (reportFailure) throw reportFailure;
  return record;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runObservation();
}
