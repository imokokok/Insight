// Shared row types for data that still lives in Supabase, plus the
// user-profile query helper. The legacy feed-store query surface (price-record
// cache, oracle_feeds CRUD, feed-health lifecycle) was removed with the
// retired runtime — the D1 feed registry and D1 hourly snapshots are the
// canonical stores now. The row types remain because the D1 registry, API
// surfaces and diagnostics still model rows with them.

import { type SupabaseClient } from '@supabase/supabase-js';

import { createLogger, normalizeError } from '@/lib/utils/logger';
import { type UserProfile, type UserPreferences } from '@/types/analytics';
import { type OracleProvider, type Blockchain } from '@/types/oracle';
import type { OnChainVerification } from '@/types/oracle/price';

const logger = createLogger('supabase-queries');

export interface PriceRecord {
  id?: string;
  provider: string;
  symbol: string;
  chain?: string | null;
  price: number;
  timestamp: string;
  decimals?: number | null;
  confidence?: number | null;
  source?: string | null;
  verification?: OnChainVerification | null;
  ingestion_timestamp?: string | null;
  metadata_fallback?: boolean | null;
  failure_mode?: string | null;
  signal_vector?: Record<string, number> | null;
  created_at?: string;
  ttl?: string;
}

export interface PriceRecordInsert {
  provider: OracleProvider | string;
  symbol: string;
  chain?: Blockchain | string | null;
  price: number;
  timestamp: number | string;
  decimals?: number | null;
  confidence?: number | null;
  source?: string | null;
  verification?: OnChainVerification | null;
  ingestion_timestamp?: number | string | null;
  metadata_fallback?: boolean | null;
  failure_mode?: string | null;
  signal_vector?: Record<string, number> | null;
  ttl?: string;
}

export interface OracleFeed {
  id?: string;
  provider: string;
  symbol: string;
  chain_id: number;
  address: string;
  name: string;
  decimals: number;
  category: string;
  is_active: boolean;
  source: string;
  metadata: Record<string, unknown> | null;
  consecutive_failures?: number;
  last_success_at?: string | null;
  last_failure_at?: string | null;
  // Lifecycle observability (migration 0025)
  deactivated_reason?: string | null;
  deactivated_at?: string | null;
  absent_discovery_runs?: number;
  last_discovery_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

/**
 * A registry read must distinguish an authoritative empty result from an
 * unavailable database. Callers that operate the live price path can safely
 * fall back to their reviewed static catalog only in the latter case.
 */
export interface OracleFeedsReadResult {
  feeds: OracleFeed[];
  errored: boolean;
}

export interface OracleFeedInsert {
  provider: string;
  symbol: string;
  chain_id: number;
  address: string;
  name: string;
  decimals: number;
  category: string;
  is_active?: boolean;
  source?: string;
  metadata?: Record<string, unknown> | null;
  // Optional lifecycle fields — set by the discover/upsert pass so a
  // rediscovered feed resets its absent counter and stamps last_discovery_at.
  deactivated_reason?: string | null;
  deactivated_at?: string | null;
  absent_discovery_runs?: number;
  last_discovery_at?: string | null;
}

export interface UserProfileUpdate {
  display_name?: string;
  preferences?: UserPreferences;
}

export class UserProfileStoreUnavailableError extends Error {
  readonly code = 'USER_PROFILE_STORE_UNAVAILABLE';

  constructor(cause?: unknown) {
    super('User profile storage is temporarily unavailable', { cause });
    this.name = 'UserProfileStoreUnavailableError';
  }
}

/**
 * User-profile queries only. The former admin surface (price-record cache,
 * oracle_feeds CRUD, feed-health lifecycle) was retired with the legacy feed
 * stores; user-owned data must go through the RLS-enforced user client.
 */
export class DatabaseQueries {
  constructor(private client: SupabaseClient) {}

  async getUserProfile(userId: string): Promise<UserProfile | null> {
    const { data, error } = await this.client
      .from('user_profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      logger.error('Failed to get user profile', normalizeError(error));
      throw new UserProfileStoreUnavailableError(error);
    }

    return data;
  }

  async upsertUserProfile(userId: string, data: UserProfileUpdate): Promise<UserProfile | null> {
    const { data: upserted, error } = await this.client
      .from('user_profiles')
      .upsert({
        id: userId,
        ...data,
        updated_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) {
      logger.error('Failed to upsert user profile', normalizeError(error));
      throw new UserProfileStoreUnavailableError(error);
    }

    return upserted;
  }
}

export function createQueries(client: SupabaseClient): DatabaseQueries {
  return new DatabaseQueries(client);
}
