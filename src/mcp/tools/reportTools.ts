/**
 * Retired 2026-12-23 together with the legacy Supabase oracle_feeds /
 * reputation_history stores: get_incidents aggregated point-in-time feed
 * health from those tables. The D1 feed registry does not track per-feed
 * incident health; the unified `oracle_data` scope=incidents surface returns
 * a retired notice instead (see unified/adapters.ts).
 */
export {};
