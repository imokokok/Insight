/**
 * @fileoverview Internal signal monitoring used by Position Lifecycle.
 *
 * Polls use the lifecycle's one-time bearer token, enforce the stored poll
 * budget and cadence, and write the evidence used by the lifecycle close
 * summary. Position Lifecycle owns these polling and close operations.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

import { signPulseAttestation } from '@/lib/attestations/pulseAttestation';
import type { PulseAttestation } from '@/lib/attestations/pulseAttestation';
import { BLOCKCHAIN_TO_CHAIN_ID } from '@/lib/oracles/constants/chainMapping';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger } from '@/lib/utils/logger';
import type { Blockchain } from '@/types/oracle';

import { getOracleWatchSignal } from './oracleWatchService';
import { recordPositionMonitorCheck } from './positionMonitorAudit';
import { consumePollRate } from './productLimits';

import type { OracleWatchResult } from './oracleWatchService';

const logger = createLogger('position-monitor');

/** Lifecycle tokens also authenticate against their embedded monitor row. */
const TOKEN_PREFIX = 'plc_';

/** A raw window token is 32 random bytes, hex-encoded. */
const RAW_TOKEN_HEX_LENGTH = 64;

export interface PositionMonitorPollResult {
  signal: OracleWatchResult;
  attestation: PulseAttestation | null;
  monitor: {
    monitorId: string;
    pollCount: number;
    pollCap: number;
    expiresAt: string;
  };
}

export interface PositionMonitorSummary {
  monitorId: string;
  symbol: string;
  chain: string | null;
  status: 'closed';
  expired: boolean;
  openedAt: string;
  closedAt: string;
  expiresAt: string;
  /** Polls actually issued while the window was open and within budget. */
  pollsIssued: number;
  pollCap: number;
  verdictCounts: Record<'normal' | 'caution' | 'danger', number>;
  recommendationCounts: Record<'proceed' | 'proceed_with_caution' | 'halt', number>;
  haltCount: number;
  firstHaltAt: string | null;
  lastHaltAt: string | null;
}

export type PositionMonitorFailureCode =
  | 'NOT_FOUND'
  | 'INVALID_TOKEN'
  | 'WINDOW_CLOSED'
  | 'WINDOW_EXPIRED'
  | 'POLL_CAP_REACHED'
  | 'POLL_TOO_SOON';

/** A structured refusal; the route layer maps codes onto HTTP statuses. */
export class PositionMonitorError extends Error {
  constructor(
    readonly code: PositionMonitorFailureCode,
    readonly retryAfterSeconds?: number
  ) {
    super(`Position monitor failure: ${code}`);
    this.name = 'PositionMonitorError';
  }
}

/** SHA-256 hex of a raw token — the only token form ever persisted. */
function hashToken(presented: string): string | null {
  const raw = presented.startsWith(TOKEN_PREFIX) ? presented.slice(TOKEN_PREFIX.length) : presented;
  if (!new RegExp(`^[0-9a-f]{${RAW_TOKEN_HEX_LENGTH}}$`).test(raw)) return null;
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** Constant-time comparison of two sha256 hex digests. */
function tokenHashesMatch(presentedHash: string, storedHash: string): boolean {
  const a = Buffer.from(presentedHash, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

interface WindowRow {
  id: string;
  symbol: string;
  chain: string | null;
  status: 'active' | 'closed';
  token_hash: string;
  created_at: string;
  expires_at: string;
  closed_at: string | null;
  poll_count: number;
  last_poll_at: string | null;
  api_key_id: string | null;
  /** Terms snapshotted at purchase; existing windows keep their original cap. */
  poll_cap: number;
  min_poll_interval_seconds: number;
}

const WINDOW_ROW_COLUMNS =
  'id, symbol, chain, status, token_hash, created_at, expires_at, closed_at, poll_count, last_poll_at, api_key_id, poll_cap, min_poll_interval_seconds';

/** Load a window row or fail closed. */
async function loadWindow(
  client: ReturnType<typeof createServiceRoleClient>,
  monitorId: string,
  presentedToken: string
): Promise<WindowRow> {
  const presentedHash = hashToken(presentedToken);
  if (presentedHash === null) throw new PositionMonitorError('INVALID_TOKEN');

  const { data, error } = await client
    .from('oracle_watch_windows')
    .select(WINDOW_ROW_COLUMNS)
    .eq('id', monitorId)
    .maybeSingle();

  if (error) {
    logger.warn('Position monitor lookup failed', { monitorId, error: error.message });
    throw new PositionMonitorError('NOT_FOUND');
  }
  // Unknown id and known id answer identically to a wrong token: never reveal
  // whether a monitorId exists to an unauthenticated caller.
  if (!data || !tokenHashesMatch(presentedHash, (data as WindowRow).token_hash)) {
    throw new PositionMonitorError('INVALID_TOKEN');
  }
  return data as WindowRow;
}

function assertOpen(row: WindowRow): void {
  if (row.status === 'closed') throw new PositionMonitorError('WINDOW_CLOSED');
  if (Date.parse(row.expires_at) <= Date.now()) {
    throw new PositionMonitorError('WINDOW_EXPIRED');
  }
}

/**
 * Issue one signal inside an open window. The database RPC atomically checks
 * the current poll cap and minimum interval while reserving one poll slot.
 */
export async function pollPositionMonitorWindow(
  monitorId: string,
  presentedToken: string,
  source: 'rest' | 'mcp' = 'rest'
): Promise<PositionMonitorPollResult> {
  const client = createServiceRoleClient();
  const row = await loadWindow(client, monitorId, presentedToken);
  assertOpen(row);

  if (row.poll_count >= row.poll_cap) {
    throw new PositionMonitorError('POLL_CAP_REACHED');
  }

  const now = Date.now();
  if (row.last_poll_at) {
    const elapsedSeconds = (now - Date.parse(row.last_poll_at)) / 1000;
    if (elapsedSeconds < row.min_poll_interval_seconds) {
      throw new PositionMonitorError(
        'POLL_TOO_SOON',
        Math.ceil(row.min_poll_interval_seconds - elapsedSeconds)
      );
    }
  }

  // Per-key poll rate, checked after the read-only token/interval guards.
  // The database reservation below repeats the interval check atomically.
  await consumePollRate(row.api_key_id ? `key:${row.api_key_id}` : `window:${row.id}`);

  const { data, error } = await client.rpc('reserve_position_monitor_poll', {
    p_monitor_id: row.id,
  });
  if (error) {
    logger.warn('Position monitor poll accounting failed', { monitorId, error: error.message });
    throw new Error('Position monitor poll accounting failed', { cause: error });
  }
  const result = Array.isArray(data) ? data[0] : null;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Position monitor poll reservation returned an invalid result');
  }
  const reservation = result as Record<string, unknown>;
  if (reservation.outcome !== 'RESERVED') {
    if (reservation.outcome === 'NOT_FOUND') throw new PositionMonitorError('NOT_FOUND');
    if (reservation.outcome === 'WINDOW_CLOSED') throw new PositionMonitorError('WINDOW_CLOSED');
    if (reservation.outcome === 'WINDOW_EXPIRED') throw new PositionMonitorError('WINDOW_EXPIRED');
    if (reservation.outcome === 'POLL_CAP_REACHED')
      throw new PositionMonitorError('POLL_CAP_REACHED');
    if (reservation.outcome === 'POLL_TOO_SOON') {
      const retry = reservation.retry_after_seconds;
      throw new PositionMonitorError(
        'POLL_TOO_SOON',
        typeof retry === 'number' && Number.isSafeInteger(retry) ? Math.max(1, retry) : 1
      );
    }
    throw new Error('Position monitor poll reservation returned an unknown outcome');
  }
  if (
    typeof reservation.poll_count !== 'number' ||
    !Number.isSafeInteger(reservation.poll_count) ||
    reservation.poll_count < 1
  ) {
    throw new Error('Position monitor poll reservation returned an invalid count');
  }
  const pollCount = reservation.poll_count;

  const signal = await getOracleWatchSignal(row.symbol, row.chain ?? undefined);
  const subjectChainId = row.chain ? (BLOCKCHAIN_TO_CHAIN_ID[row.chain as Blockchain] ?? 0) : 0;
  const attestation = await signPulseAttestation({
    signal,
    providers: signal.providers,
    subjectChainId,
  });

  // The audit row is what the close summary is rebuilt from; a failed write
  // must not leave a billed window with unrecorded judgments.
  await recordPositionMonitorCheck(signal, attestation, {
    source,
    apiKeyId: row.api_key_id,
    monitorId: row.id,
    subjectChainId,
  });

  return {
    signal,
    attestation,
    monitor: {
      monitorId: row.id,
      pollCount,
      pollCap: row.poll_cap,
      expiresAt: row.expires_at,
    },
  };
}

/**
 * Close a window (idempotent) and return the summary rebuilt from the
 * per-issuance audit rows. Closing an already-closed window re-reads and
 * re-returns the same summary rather than erroring, so a lost response is
 * recoverable. Closing an expired window is also allowed — the summary is the
 * record of what the window covered.
 */
export async function closePositionMonitorWindow(
  monitorId: string,
  presentedToken: string
): Promise<PositionMonitorSummary> {
  const client = createServiceRoleClient();
  const row = await loadWindow(client, monitorId, presentedToken);
  const expired = Date.parse(row.expires_at) <= Date.now();

  let closedAt = row.closed_at;
  if (row.status === 'active') {
    closedAt = new Date(Date.now()).toISOString();
    const { error } = await client
      .from('oracle_watch_windows')
      .update({ status: 'closed', closed_at: closedAt })
      .eq('id', row.id)
      .eq('status', 'active');
    if (error) {
      logger.warn('Position monitor close failed', { monitorId, error: error.message });
      throw new Error('Position monitor close failed', { cause: error });
    }
  }

  const { data: checks, error: checksError } = await client
    .from('oracle_watch_checks')
    .select('verdict, recommendation, created_at')
    .eq('window_id', row.id)
    .order('created_at', { ascending: true });

  if (checksError) {
    logger.warn('Position monitor summary query failed', { monitorId, error: checksError.message });
    throw new Error('Position monitor summary query failed', { cause: checksError });
  }

  const verdictCounts = { normal: 0, caution: 0, danger: 0 };
  const recommendationCounts = { proceed: 0, proceed_with_caution: 0, halt: 0 };
  let firstHaltAt: string | null = null;
  let lastHaltAt: string | null = null;
  for (const check of (checks ?? []) as Array<{
    verdict: keyof typeof verdictCounts;
    recommendation: keyof typeof recommendationCounts;
    created_at: string;
  }>) {
    verdictCounts[check.verdict] = (verdictCounts[check.verdict] ?? 0) + 1;
    recommendationCounts[check.recommendation] =
      (recommendationCounts[check.recommendation] ?? 0) + 1;
    if (check.recommendation === 'halt') {
      firstHaltAt ??= check.created_at;
      lastHaltAt = check.created_at;
    }
  }

  logger.info('Position monitor closed', {
    monitorId: row.id,
    expired,
    pollsIssued: checks?.length ?? 0,
    haltCount: recommendationCounts.halt,
  });

  return {
    monitorId: row.id,
    symbol: row.symbol,
    chain: row.chain,
    status: 'closed',
    expired,
    openedAt: row.created_at,
    closedAt: closedAt ?? new Date().toISOString(),
    expiresAt: row.expires_at,
    pollsIssued: checks?.length ?? 0,
    pollCap: row.poll_cap,
    verdictCounts,
    recommendationCounts,
    haltCount: recommendationCounts.halt,
    firstHaltAt,
    lastHaltAt,
  };
}
