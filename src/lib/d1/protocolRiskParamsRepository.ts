import {
  getProtocolRiskD1BaseAsset,
  isProtocolRiskD1BaseAsset,
  isProtocolRiskD1Scoped,
  PROTOCOL_RISK_D1_PROTOCOL_IDS,
} from '@/lib/protocols/protocolRiskScope';
import type { ProtocolRiskParamsResult } from '@/lib/protocols/services/protocolRiskParamsService';

import {
  validateMorphoMarketRiskParams,
  writeMorphoMarketRiskParams,
} from './morphoMarketRiskRepository';

export interface RiskD1Result<T = Record<string, unknown>> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
export interface RiskD1Statement {
  bind(...values: (string | number)[]): RiskD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<RiskD1Result<T>>;
  run(): Promise<RiskD1Result>;
}
export interface RiskD1Database {
  prepare(sql: string): RiskD1Statement;
}

type RiskBindingResolver = () => unknown | Promise<unknown>;
let riskBindingResolver: RiskBindingResolver | undefined;

/** Installed by the Worker entrypoint. Node runtimes have no D1 binding. */
export function installProtocolRiskWorkerBindingResolver(resolver: RiskBindingResolver): void {
  riskBindingResolver = resolver;
}

export async function resolveProtocolRiskWorkerBinding(): Promise<RiskD1Database | null> {
  const binding = riskBindingResolver ? await riskBindingResolver() : null;
  return binding &&
    typeof binding === 'object' &&
    typeof (binding as RiskD1Database).prepare === 'function'
    ? (binding as RiskD1Database)
    : null;
}

export const CREATE_RISK_PUBLICATION = `INSERT INTO protocol_risk_publications
  (publication_id, observed_at_ms, expected_assets, expected_markets) VALUES (?, ?, ?, ?)`;
export const INSERT_RISK_ASSETS = `INSERT INTO protocol_risk_assets
  (publication_id, protocol_id, asset_symbol, liquidation_threshold, max_ltv, collateral_factor, exchange_rate, source)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
    json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'),
    json_extract(value, '$[6]'), json_extract(value, '$[7]') FROM json_each(?)`;
export const ACTIVATE_RISK_PUBLICATION = `INSERT INTO protocol_risk_active
  (singleton, publication_id, observed_at_ms)
  SELECT 1, publication_id, observed_at_ms FROM protocol_risk_publications AS p
  WHERE publication_id = ?
    AND expected_assets = (SELECT count(*) FROM protocol_risk_assets WHERE publication_id = p.publication_id)
    AND expected_markets = (SELECT count(*) FROM morpho_market_risk_params WHERE publication_id = p.publication_id)
  ON CONFLICT(singleton) DO UPDATE SET publication_id = excluded.publication_id,
    observed_at_ms = excluded.observed_at_ms
  WHERE excluded.observed_at_ms > protocol_risk_active.observed_at_ms`;
export const READ_RISK_ACTIVE = `SELECT publication_id, observed_at_ms FROM protocol_risk_active WHERE singleton = 1`;
export const READ_RISK_ASSETS = `SELECT a.publication_id, a.observed_at_ms, r.protocol_id, r.asset_symbol,
  r.liquidation_threshold, r.max_ltv, r.collateral_factor, r.exchange_rate, r.source
  FROM protocol_risk_active AS a LEFT JOIN protocol_risk_assets AS r
    ON r.publication_id = a.publication_id AND r.protocol_id IN (SELECT value FROM json_each(?))
  WHERE a.singleton = 1 LIMIT 4097`;

const BATCH = 32;
const MAX_ASSETS = 4096;
const MAX_MARKETS = 1024;
// The existing schema stores opaque publication IDs as TEXT. Older IDs cannot
// attest to the base-token verification performed by this writer.
const PUBLICATION_PREFIX = 'compound-base-v1:';
function isVerifiedPublicationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(PUBLICATION_PREFIX) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value.slice(PUBLICATION_PREFIX.length)
    )
  );
}
function isBaseRiskValues(
  liquidationThreshold: unknown,
  maxLtv: unknown,
  collateralFactor: unknown,
  exchangeRate: unknown
): boolean {
  return liquidationThreshold === 0 && maxLtv === 0 && collateralFactor === 0 && exchangeRate === 1;
}
function label(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    value.trim() === value &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
function timeMs(value: string): number {
  const n = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || new Date(n).toISOString() !== value)
    throw new Error('Invalid risk observation time');
  return n;
}
async function changes(
  db: RiskD1Database,
  sql: string,
  args: (string | number)[],
  expected: number
) {
  const result = await db
    .prepare(sql)
    .bind(...args)
    .run();
  if (result.success !== true || result.meta?.changes !== expected)
    throw new Error('Risk publication write count differs');
}

/** Stage immutable rows and activate only after both table counts match. */
export async function publishProtocolRiskParams(
  db: RiskD1Database,
  results: readonly ProtocolRiskParamsResult[],
  observedAt: string
): Promise<{ publicationId: string; assets: number; markets: number }> {
  const observed = timeMs(observedAt);
  const publicationId = PUBLICATION_PREFIX + crypto.randomUUID();
  const assets: (string | number)[][] = [];
  const markets: NonNullable<ProtocolRiskParamsResult['morphoMarkets']> = [];
  const protocols = new Set<string>();
  const keys = new Set<string>();
  if (!Array.isArray(results) || results.length !== PROTOCOL_RISK_D1_PROTOCOL_IDS.length)
    throw new Error('Risk results do not match the publication scope');
  for (const result of results) {
    if (
      !result ||
      !label(result.protocolId) ||
      !isProtocolRiskD1Scoped(result.protocolId) ||
      protocols.has(result.protocolId) ||
      result.source !== 'on-chain' ||
      result.error !== undefined ||
      !Array.isArray(result.params) ||
      result.params.length === 0
    )
      throw new Error('Invalid protocol risk result');
    const expectedBase = getProtocolRiskD1BaseAsset(result.protocolId);
    const identity = result.compoundBaseIdentity;
    if (
      !expectedBase ||
      !identity ||
      identity.chainId !== expectedBase.chainId ||
      identity.comet !== expectedBase.comet ||
      identity.baseToken !== expectedBase.baseToken ||
      identity.symbol !== expectedBase.symbol
    )
      throw new Error('Verified Compound base identity is unavailable');
    protocols.add(result.protocolId);
    let baseCount = 0;
    let collateralCount = 0;
    for (const p of result.params) {
      if (
        !p ||
        !label(p.symbol) ||
        ![p.liquidationThreshold, p.maxLtv, p.collateralFactor, p.exchangeRate].every(
          (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0
        )
      )
        throw new Error('Invalid risk asset');
      if (isProtocolRiskD1BaseAsset(result.protocolId, p.symbol)) {
        baseCount++;
        if (!isBaseRiskValues(p.liquidationThreshold, p.maxLtv, p.collateralFactor, p.exchangeRate))
          throw new Error('Invalid Compound base risk values');
      } else {
        collateralCount++;
      }
      const key = JSON.stringify([result.protocolId, p.symbol]);
      if (keys.has(key)) throw new Error('Duplicate risk asset');
      keys.add(key);
      assets.push([
        publicationId,
        result.protocolId,
        p.symbol,
        p.liquidationThreshold,
        p.maxLtv,
        p.collateralFactor,
        p.exchangeRate,
        result.source,
      ]);
    }
    if (baseCount !== 1 || collateralCount === 0)
      throw new Error('Incomplete Compound risk result');
    if (
      result.protocolId.startsWith('morpho-blue') &&
      (result.source !== 'on-chain' ||
        !Array.isArray(result.morphoMarkets) ||
        !result.morphoMarkets.length)
    ) {
      throw new Error('Morpho market evidence is unavailable: ' + result.protocolId);
    }
    if (result.morphoMarkets !== undefined) {
      if (
        !result.protocolId.startsWith('morpho-blue') ||
        result.source !== 'on-chain' ||
        !Array.isArray(result.morphoMarkets)
      )
        throw new Error('Invalid Morpho risk source');
      markets.push(...result.morphoMarkets);
    }
  }
  if (PROTOCOL_RISK_D1_PROTOCOL_IDS.some((id) => !protocols.has(id)))
    throw new Error('Risk results lack a scoped protocol');
  if (!assets.length || assets.length > MAX_ASSETS || markets.length > MAX_MARKETS)
    throw new Error('Risk publication exceeds bounds or is empty');
  // Validate all market identities before creating the publication.
  validateMorphoMarketRiskParams(publicationId, markets);
  await changes(
    db,
    CREATE_RISK_PUBLICATION,
    [publicationId, observed, assets.length, markets.length],
    1
  );
  for (let i = 0; i < assets.length; i += BATCH) {
    const batch = assets.slice(i, i + BATCH);
    await changes(db, INSERT_RISK_ASSETS, [JSON.stringify(batch)], batch.length);
  }
  const writtenMarkets = await writeMorphoMarketRiskParams(db, publicationId, markets);
  if (writtenMarkets !== markets.length) throw new Error('Risk market count differs');
  await changes(db, ACTIVATE_RISK_PUBLICATION, [publicationId], 1);
  const active = await db
    .prepare(READ_RISK_ACTIVE)
    .first<{ publication_id: string; observed_at_ms: number }>();
  if (!active || active.publication_id !== publicationId || active.observed_at_ms !== observed)
    throw new Error('Risk publication was not activated');
  return { publicationId, assets: assets.length, markets: markets.length };
}

export interface ProtocolRiskAssetRow {
  protocol_id: string;
  asset_symbol: string;
  liquidation_threshold: number;
  max_ltv: number;
  collateral_factor: number;
  exchange_rate: number;
  fetched_at: string;
}
export async function readProtocolRiskAssets(
  db: RiskD1Database,
  ids: readonly string[]
): Promise<ProtocolRiskAssetRow[]> {
  if (
    ids.length > 256 ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => label(id) && isProtocolRiskD1Scoped(id))
  )
    throw new Error('Invalid protocol risk read scope');
  if (!ids.length) return [];
  const result = await db
    .prepare(READ_RISK_ASSETS)
    .bind(JSON.stringify(ids))
    .all<Record<string, unknown>>();
  if (
    result.success !== true ||
    !Array.isArray(result.results) ||
    !result.results.length ||
    result.results.length > MAX_ASSETS
  )
    throw new Error('Active protocol risk publication is unavailable or invalid');
  const rows: ProtocolRiskAssetRow[] = [];
  const keys = new Set<string>();
  const baseProtocols = new Set<string>();
  const collateralProtocols = new Set<string>();
  let publicationId: string | undefined;
  for (const row of result.results) {
    const t = row.observed_at_ms;
    if (
      !isVerifiedPublicationId(row.publication_id) ||
      (publicationId !== undefined && publicationId !== row.publication_id) ||
      typeof t !== 'number' ||
      !Number.isSafeInteger(t) ||
      t < 0 ||
      t > 8_640_000_000_000_000
    )
      throw new Error('Invalid active risk publication');
    publicationId = row.publication_id;
    if (row.protocol_id === null && row.asset_symbol === null) continue;
    if (
      !label(row.protocol_id) ||
      !ids.includes(row.protocol_id) ||
      !label(row.asset_symbol) ||
      row.source !== 'on-chain' ||
      ![row.liquidation_threshold, row.max_ltv, row.collateral_factor, row.exchange_rate].every(
        (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0
      )
    )
      throw new Error('Invalid stored protocol risk asset');
    const key = JSON.stringify([row.protocol_id, row.asset_symbol]);
    if (keys.has(key)) throw new Error('Duplicate stored protocol risk asset');
    keys.add(key);
    if (isProtocolRiskD1BaseAsset(row.protocol_id, row.asset_symbol)) {
      if (
        !isBaseRiskValues(
          row.liquidation_threshold,
          row.max_ltv,
          row.collateral_factor,
          row.exchange_rate
        )
      )
        throw new Error('Invalid stored Compound base risk values');
      baseProtocols.add(row.protocol_id);
    } else {
      collateralProtocols.add(row.protocol_id);
    }
    rows.push({
      protocol_id: row.protocol_id,
      asset_symbol: row.asset_symbol,
      liquidation_threshold: row.liquidation_threshold as number,
      max_ltv: row.max_ltv as number,
      collateral_factor: row.collateral_factor as number,
      exchange_rate: row.exchange_rate as number,
      fetched_at: new Date(t).toISOString(),
    });
  }
  const found = new Set(rows.map((row) => row.protocol_id));
  if (ids.some((id) => !found.has(id) || !baseProtocols.has(id) || !collateralProtocols.has(id)))
    throw new Error('Active risk publication lacks requested protocol assets');
  return rows;
}
