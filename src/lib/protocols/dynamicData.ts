import {
  readProtocolRiskAssets,
  resolveProtocolRiskWorkerBinding,
} from '@/lib/d1/protocolRiskParamsRepository';
import {
  isProtocolRiskD1BaseAsset,
  isProtocolRiskD1Scoped,
} from '@/lib/protocols/protocolRiskScope';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { TTLCache } from '@/lib/utils/cache';
import { createLogger } from '@/lib/utils/logger';

import {
  PROTOCOL_REGISTRY,
  type ProtocolAssetConfig,
  type ProtocolConfig,
} from './protocolRegistry';

const logger = createLogger('protocol-dynamic-data');

// 服务端缓存：动态数据由 cron 每 4-6 小时更新，2 分钟 TTL 可有效吸收并发请求
const DYNAMIC_DATA_CACHE_TTL_MS = 2 * 60 * 1000;
const DYNAMIC_DATA_QUERY_TIMEOUT_MS = 6_000;
// The registry has a finite set of protocol ids, but keep this process-local
// cache bounded in case a future caller uses an ad-hoc subset key.
const dynamicDataCache = new TTLCache({ maxSize: 32, cleanupIntervalMs: 0 });
// A cache TTL does not protect the first request after expiry. Coalesce that
// miss so a burst of safety/API calls performs one pair of set-based reads,
// instead of two database queries per caller.
const dynamicDataInFlight = new Map<string, Promise<Record<string, DynamicProtocolData>>>();

/** Test seam — clears warm-instance cached protocol parameters and pending reads. */
export function resetDynamicDataCacheForTests(): void {
  dynamicDataCache.clear();
  dynamicDataInFlight.clear();
}

interface ProtocolMetricsRow {
  protocol_id: string;
  tvl_usd: number | null;
  fetched_at: string;
}

interface ProtocolAssetRiskParamsRow {
  protocol_id: string;
  asset_symbol: string;
  liquidation_threshold: number | null;
  max_ltv: number | null;
  collateral_factor: number | null;
  exchange_rate: number | null;
  fetched_at: string;
}

export interface DynamicProtocolData {
  protocolId?: string;
  tvlUsd?: number;
  assets: Partial<Record<string, Partial<ProtocolAssetConfig>>>;
  metricsFetchedAt?: string;
  riskParamsFetchedAt?: string;
  riskStatus?: 'available' | 'partial' | 'deferred' | 'unavailable';
  metricsStatus?: 'unavailable';
}

export interface EnrichedProtocolConfig extends ProtocolConfig {
  dynamicData?: DynamicProtocolData;
}

// The existing collector runs every six hours. Allow one missed interval
// before treating the published risk snapshot as unavailable.
const MAX_D1_RISK_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_D1_RISK_FUTURE_SKEW_MS = 60 * 1000;

function isFreshD1RiskObservation(value: string, now: number): boolean {
  const observed = Date.parse(value);
  return (
    Number.isFinite(observed) &&
    observed <= now + MAX_D1_RISK_FUTURE_SKEW_MS &&
    now - observed <= MAX_D1_RISK_AGE_MS
  );
}

function riskStorageMode(): 'd1' | 'legacy' {
  // The scheduled writer publishes risk observations to D1 only; D1 is also
  // the read default so the read side cannot silently pin stale legacy rows.
  const storage = process.env.PROTOCOL_RISK_STORAGE ?? 'd1';
  if (storage !== 'd1' && storage !== 'legacy') throw new Error('Invalid risk storage mode');
  return storage;
}

function hasCompleteRiskAsset(
  asset: Partial<ProtocolAssetConfig> | undefined,
  protocolId?: string,
  symbol?: string
): boolean {
  if (protocolId && symbol && isProtocolRiskD1BaseAsset(protocolId, symbol)) {
    return (
      !!asset &&
      asset.liquidationThreshold === 0 &&
      asset.maxLtv === 0 &&
      asset.collateralFactor === 0 &&
      asset.exchangeRate === 1
    );
  }
  return (
    !!asset &&
    [asset.liquidationThreshold, asset.maxLtv, asset.collateralFactor, asset.exchangeRate].every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
    )
  );
}

export function hasAvailableD1RiskAsset(
  data: DynamicProtocolData | undefined,
  symbol: string
): boolean {
  return (
    !!data?.riskStatus &&
    data.riskStatus !== 'deferred' &&
    data.riskStatus !== 'unavailable' &&
    hasCompleteRiskAsset(data.assets[symbol], data.protocolId, symbol)
  );
}

async function fetchLatestMetrics(
  protocolIds: string[]
): Promise<Record<string, ProtocolMetricsRow>> {
  if (riskStorageMode() === 'd1') return {};
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase
    .from('protocol_metrics')
    .select('protocol_id, tvl_usd, fetched_at')
    .in('protocol_id', protocolIds)
    .abortSignal(AbortSignal.timeout(DYNAMIC_DATA_QUERY_TIMEOUT_MS));

  if (error) {
    logger.error('Failed to fetch protocol metrics', error);
    return {};
  }

  const result: Record<string, ProtocolMetricsRow> = {};
  for (const row of (data ?? []) as ProtocolMetricsRow[]) {
    result[row.protocol_id] = row;
  }
  return result;
}

async function fetchLatestRiskParams(
  protocolIds: string[]
): Promise<Record<string, Record<string, ProtocolAssetRiskParamsRow>>> {
  const storage = riskStorageMode();
  if (storage === 'd1') {
    const riskIds = protocolIds.filter(isProtocolRiskD1Scoped);
    if (!riskIds.length) return {};
    try {
      const db = await resolveProtocolRiskWorkerBinding();
      if (!db) throw new Error('D1 risk binding unavailable');
      const rows = await readProtocolRiskAssets(db, riskIds);
      const now = Date.now();
      if (rows.some((row) => !isFreshD1RiskObservation(row.fetched_at, now))) {
        logger.warn('D1 protocol risk observation is stale or in the future');
        return {};
      }
      const result: Record<string, Record<string, ProtocolAssetRiskParamsRow>> = {};
      for (const row of rows) (result[row.protocol_id] ??= {})[row.asset_symbol] = row;
      return result;
    } catch {
      // Keep catalog metadata available and leave risk calculations unavailable.
      logger.warn('D1 protocol risk publication unavailable');
      return {};
    }
  }
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase
    .from('protocol_asset_risk_params')
    .select(
      'protocol_id, asset_symbol, liquidation_threshold, max_ltv, collateral_factor, exchange_rate, fetched_at'
    )
    .in('protocol_id', protocolIds)
    .abortSignal(AbortSignal.timeout(DYNAMIC_DATA_QUERY_TIMEOUT_MS));

  if (error) {
    logger.error('Failed to fetch protocol risk params', error);
    return {};
  }

  const result: Record<string, Record<string, ProtocolAssetRiskParamsRow>> = {};
  for (const row of (data ?? []) as ProtocolAssetRiskParamsRow[]) {
    const byProtocol = (result[row.protocol_id] ??= {});
    byProtocol[row.asset_symbol] = row;
  }
  return result;
}

async function getDynamicDataForProtocols(
  protocolIds: string[]
): Promise<Record<string, DynamicProtocolData>> {
  if (protocolIds.length === 0) return {};

  // Never sort the caller's array in place: registry arrays are shared by a
  // few request paths, and mutation makes cache optimization observable.
  const canonicalProtocolIds = [...new Set(protocolIds)].sort();
  const storage = riskStorageMode();
  const cacheKey = `${storage}:${canonicalProtocolIds.join(',')}`;
  const cached = dynamicDataCache.get<Record<string, DynamicProtocolData>>(cacheKey);
  if (cached) {
    const now = Date.now();
    if (
      storage !== 'd1' ||
      Object.values(cached).every(
        (entry) =>
          !entry.riskParamsFetchedAt || isFreshD1RiskObservation(entry.riskParamsFetchedAt, now)
      )
    )
      return cached;
    dynamicDataCache.delete(cacheKey);
  }

  const pending = dynamicDataInFlight.get(cacheKey);
  if (pending) return pending;

  const request = (async () => {
    const [metricsByProtocol, riskParamsByProtocol] = await Promise.all([
      fetchLatestMetrics(canonicalProtocolIds),
      fetchLatestRiskParams(canonicalProtocolIds),
    ]);

    const result: Record<string, DynamicProtocolData> = {};

    for (const protocolId of canonicalProtocolIds) {
      const metrics = metricsByProtocol[protocolId];
      const riskParams = riskParamsByProtocol[protocolId];

      const dynamicData: DynamicProtocolData = {
        assets: {},
      };
      if (storage === 'd1') {
        dynamicData.protocolId = protocolId;
        dynamicData.metricsStatus = 'unavailable';
        dynamicData.riskStatus = isProtocolRiskD1Scoped(protocolId) ? 'unavailable' : 'deferred';
      }

      if (metrics && metrics.tvl_usd != null && metrics.tvl_usd > 0) {
        dynamicData.tvlUsd = Number(metrics.tvl_usd);
        dynamicData.metricsFetchedAt = metrics.fetched_at;
      }

      if (riskParams && Object.keys(riskParams).length > 0) {
        for (const [symbol, row] of Object.entries(riskParams)) {
          const asset = {
            liquidationThreshold:
              row.liquidation_threshold != null ? Number(row.liquidation_threshold) : undefined,
            maxLtv: row.max_ltv != null ? Number(row.max_ltv) : undefined,
            collateralFactor:
              row.collateral_factor != null ? Number(row.collateral_factor) : undefined,
            exchangeRate: row.exchange_rate != null ? Number(row.exchange_rate) : undefined,
          };
          if (storage !== 'd1' || hasCompleteRiskAsset(asset, protocolId, symbol))
            dynamicData.assets[symbol] = asset;
        }
        dynamicData.riskParamsFetchedAt = Object.values(riskParams)[0]?.fetched_at;
        if (storage === 'd1') {
          const catalog = PROTOCOL_REGISTRY.find((protocol) => protocol.id === protocolId);
          const usable = (catalog?.assets ?? []).filter((asset) =>
            hasCompleteRiskAsset(dynamicData.assets[asset.symbol], protocolId, asset.symbol)
          ).length;
          dynamicData.riskStatus =
            usable === 0
              ? 'unavailable'
              : usable === catalog?.assets.length
                ? 'available'
                : 'partial';
          if (usable === 0) delete dynamicData.riskParamsFetchedAt;
        }
      }

      result[protocolId] = dynamicData;
    }

    dynamicDataCache.set(cacheKey, result, DYNAMIC_DATA_CACHE_TTL_MS);
    return result;
  })();

  dynamicDataInFlight.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (dynamicDataInFlight.get(cacheKey) === request) {
      dynamicDataInFlight.delete(cacheKey);
    }
  }
}

async function getDynamicDataForProtocol(protocolId: string): Promise<DynamicProtocolData> {
  const data = await getDynamicDataForProtocols([protocolId]);
  return (
    data[protocolId] ?? {
      assets: {},
    }
  );
}

/**
 * Merge static registry config with the latest dynamic data from the database.
 * Dynamic values only override static values when they are present and valid.
 */
export async function getProtocolByIdWithDynamicData(
  id: string,
  options: { allowUnavailableRisk?: boolean } = {}
): Promise<EnrichedProtocolConfig | undefined> {
  const protocol = PROTOCOL_REGISTRY.find((p) => p.id === id);
  if (!protocol) return undefined;

  const dynamicData = await getDynamicDataForProtocol(id);
  const enriched = mergeDynamicData(protocol, dynamicData);
  if (dynamicData.riskStatus && !options.allowUnavailableRisk) {
    if (dynamicData.riskStatus === 'deferred' || dynamicData.riskStatus === 'unavailable')
      throw new Error('Protocol risk data unavailable: ' + id);
    // Risk calculations must not consume catalog-only assets as live risk data.
    enriched.assets = enriched.assets.filter((asset) =>
      hasAvailableD1RiskAsset(dynamicData, asset.symbol)
    );
  }
  return enriched;
}

function mergeDynamicData(
  protocol: ProtocolConfig,
  dynamicData: DynamicProtocolData
): EnrichedProtocolConfig {
  const enriched: EnrichedProtocolConfig = {
    ...protocol,
    tvlUsd:
      dynamicData.metricsStatus === 'unavailable'
        ? undefined
        : (dynamicData.tvlUsd ?? protocol.tvlUsd),
    dynamicData,
    assets: protocol.assets.map((asset) => {
      const overrides = dynamicData.assets[asset.symbol];
      if (dynamicData.riskStatus) {
        const available = hasAvailableD1RiskAsset(dynamicData, asset.symbol);
        const liquidationThreshold = available ? overrides!.liquidationThreshold! : 0;
        return {
          ...asset,
          liquidationThreshold,
          maxLtv: available ? overrides!.maxLtv! : 0,
          collateralFactor: available ? overrides!.collateralFactor! : 0,
          exchangeRate: available ? overrides!.exchangeRate! : 0,
          get liquidationCollateralRatio() {
            return this.liquidationThreshold;
          },
        };
      }
      if (!overrides) return asset;
      return {
        ...asset,
        liquidationThreshold:
          overrides.liquidationThreshold && overrides.liquidationThreshold > 0
            ? overrides.liquidationThreshold
            : asset.liquidationThreshold,
        maxLtv: overrides.maxLtv && overrides.maxLtv > 0 ? overrides.maxLtv : asset.maxLtv,
        collateralFactor:
          overrides.collateralFactor && overrides.collateralFactor > 0
            ? overrides.collateralFactor
            : asset.collateralFactor,
        exchangeRate:
          overrides.exchangeRate && overrides.exchangeRate > 0
            ? overrides.exchangeRate
            : asset.exchangeRate,
      };
    }),
  };
  return enriched;
}

/**
 * Return all protocols enriched with the latest dynamic data.
 * Useful for cron jobs and reports that want a consistent snapshot.
 */
export async function getAllProtocolsWithDynamicData(): Promise<EnrichedProtocolConfig[]> {
  const protocolIds = PROTOCOL_REGISTRY.map((p) => p.id);
  const dynamicDataByProtocol = await getDynamicDataForProtocols(protocolIds);

  return PROTOCOL_REGISTRY.map((protocol) =>
    mergeDynamicData(protocol, dynamicDataByProtocol[protocol.id] ?? { assets: {} })
  );
}
