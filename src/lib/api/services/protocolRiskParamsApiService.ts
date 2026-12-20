/**
 * @fileoverview Protocol risk parameters API service
 * Maps enriched protocol configs (static registry + dynamic DB overrides)
 * into API response shapes for /api/v1/protocols/*risk-params endpoints.
 */

import {
  getAllProtocolsWithDynamicData,
  getProtocolByIdWithDynamicData,
  hasAvailableD1RiskAsset,
  type EnrichedProtocolConfig,
} from '@/lib/protocols/dynamicData';
import type { ProtocolAssetConfig } from '@/lib/protocols/protocolRegistry';
import { isProtocolRiskD1BaseAsset } from '@/lib/protocols/protocolRiskScope';

interface ProtocolAssetRiskParam {
  symbol: string;
  liquidationThreshold: number | null;
  maxLtv: number | null;
  collateralFactor: number | null;
  exchangeRate: number | null;
  source: 'on-chain' | 'registry' | 'unavailable';
  role?: 'borrow' | 'collateral';
  fetchedAt: string | null;
}

interface ProtocolRiskParamsResponse {
  protocolId: string;
  protocolName: string;
  chain: string;
  protocolType: 'lending' | 'dex';
  assetCount: number;
  fetchedAt: string | null;
  riskStatus?: 'available' | 'partial' | 'deferred' | 'unavailable';
  assets: ProtocolAssetRiskParam[];
}

function mapAssetToRiskParam(
  asset: ProtocolAssetConfig,
  enriched: EnrichedProtocolConfig,
  fetchedAt: string | null
): ProtocolAssetRiskParam {
  if (enriched.dynamicData?.riskStatus) {
    const available = hasAvailableD1RiskAsset(enriched.dynamicData, asset.symbol);
    const base = isProtocolRiskD1BaseAsset(enriched.id, asset.symbol);
    return {
      symbol: asset.symbol,
      liquidationThreshold: available && !base ? asset.liquidationThreshold : null,
      maxLtv: available && !base ? asset.maxLtv : null,
      collateralFactor: available && !base ? asset.collateralFactor : null,
      exchangeRate: available ? asset.exchangeRate : null,
      source: available ? 'on-chain' : 'unavailable',
      ...(available ? { role: base ? ('borrow' as const) : ('collateral' as const) } : {}),
      fetchedAt: available ? fetchedAt : null,
    };
  }
  const dynamicAsset = enriched.dynamicData?.assets[asset.symbol];
  const hasDynamicOverride =
    dynamicAsset != null &&
    (dynamicAsset.liquidationThreshold != null ||
      dynamicAsset.maxLtv != null ||
      dynamicAsset.collateralFactor != null ||
      dynamicAsset.exchangeRate != null);

  return {
    symbol: asset.symbol,
    liquidationThreshold: asset.liquidationThreshold,
    maxLtv: asset.maxLtv,
    collateralFactor: asset.collateralFactor,
    exchangeRate: asset.exchangeRate,
    source: hasDynamicOverride ? 'on-chain' : 'registry',
    fetchedAt,
  };
}

function mapProtocolToResponse(enriched: EnrichedProtocolConfig): ProtocolRiskParamsResponse {
  const fetchedAt = enriched.dynamicData?.riskParamsFetchedAt ?? null;

  return {
    protocolId: enriched.id,
    protocolName: enriched.name,
    chain: enriched.chain,
    protocolType: enriched.protocolType,
    assetCount: enriched.assets.length,
    fetchedAt,
    ...(enriched.dynamicData?.riskStatus ? { riskStatus: enriched.dynamicData.riskStatus } : {}),
    assets: enriched.assets.map((asset) => mapAssetToRiskParam(asset, enriched, fetchedAt)),
  };
}

export async function getProtocolRiskParamsById(
  id: string
): Promise<ProtocolRiskParamsResponse | null> {
  const enriched = await getProtocolByIdWithDynamicData(id, { allowUnavailableRisk: true });
  if (!enriched) return null;
  return mapProtocolToResponse(enriched);
}

export async function getAllProtocolRiskParams(): Promise<ProtocolRiskParamsResponse[]> {
  const allEnriched = await getAllProtocolsWithDynamicData();
  return allEnriched
    .filter((protocol) => protocol.protocolType === 'lending')
    .map(mapProtocolToResponse);
}
