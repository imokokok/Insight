import { encodeAbiParameters, keccak256 } from 'viem';

import type { MorphoMarketRiskIdentity } from '@/lib/protocols/services/protocolRiskParamsService';

import type { RiskD1Database } from './protocolRiskParamsRepository';

const MAX_BATCH_ROWS = 32;
const MAX_TOTAL_ROWS = 1024;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MARKET_ID = /^0x[0-9a-fA-F]{64}$/;
const MAX_UINT256 = (1n << 256n) - 1n;

export const INSERT_RISK_MARKETS = `INSERT INTO morpho_market_risk_params
  (publication_id, chain_id, morpho_address, market_id, collateral_token, loan_token,
    oracle_address, irm_address, lltv_wad, collateral_symbol)
  SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
    json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'),
    json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]'),
    json_extract(value, '$[9]') FROM json_each(?)`;
export const READ_RISK_MARKET = `SELECT r.chain_id, r.morpho_address, r.market_id, r.collateral_token,
  r.loan_token, r.oracle_address, r.irm_address, r.lltv_wad, r.collateral_symbol, a.observed_at_ms
  FROM protocol_risk_active AS a JOIN morpho_market_risk_params AS r ON r.publication_id = a.publication_id
  WHERE a.singleton = 1 AND r.chain_id = ? AND r.morpho_address = ? AND r.market_id = ?`;

function address(value: unknown): `0x${string}` {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new Error('Invalid Morpho address');
  return value.toLowerCase() as `0x${string}`;
}

function values(row: MorphoMarketRiskIdentity, publicationId: string): (string | number)[] {
  if (
    !row ||
    !Number.isSafeInteger(row.chainId) ||
    row.chainId <= 0 ||
    typeof row.marketId !== 'string' ||
    !MARKET_ID.test(row.marketId) ||
    typeof row.lltvWad !== 'string' ||
    !/^(0|[1-9][0-9]{0,77})$/.test(row.lltvWad) ||
    BigInt(row.lltvWad) > MAX_UINT256 ||
    typeof row.collateralSymbol !== 'string' ||
    row.collateralSymbol.length < 1 ||
    row.collateralSymbol.length > 64 ||
    row.collateralSymbol.trim() !== row.collateralSymbol ||
    Array.from(row.collateralSymbol).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  ) {
    throw new Error('Invalid Morpho market identity');
  }
  const morpho = address(row.morpho);
  const collateral = address(row.collateralToken);
  const loan = address(row.loanToken);
  const oracle = address(row.oracle);
  const irm = address(row.irm);
  const marketId = row.marketId.toLowerCase();
  // Morpho's market ID is the hash of the ABI-encoded MarketParams tuple.
  const encoded = encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'address' },
      { type: 'address' },
      { type: 'address' },
      { type: 'uint256' },
    ],
    [loan, collateral, oracle, irm, BigInt(row.lltvWad)]
  );
  if (keccak256(encoded) !== marketId) throw new Error('Morpho market ID mismatch');
  return [
    publicationId,
    row.chainId,
    morpho,
    marketId,
    collateral,
    loan,
    oracle,
    irm,
    row.lltvWad,
    row.collateralSymbol,
  ];
}

export function validateMorphoMarketRiskParams(
  publicationId: string,
  rows: readonly MorphoMarketRiskIdentity[]
): (string | number)[][] {
  if (!Array.isArray(rows) || rows.length > MAX_TOTAL_ROWS)
    throw new Error('Invalid Morpho market count');
  const entries = rows.map((row) => values(row, publicationId));
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify(entry.slice(1, 4));
    if (keys.has(key)) throw new Error('Duplicate Morpho market identity');
    keys.add(key);
  }
  return entries;
}

export async function writeMorphoMarketRiskParams(
  db: RiskD1Database,
  publicationId: string,
  rows: readonly MorphoMarketRiskIdentity[]
): Promise<number> {
  const entries = validateMorphoMarketRiskParams(publicationId, rows);
  let written = 0;
  for (let offset = 0; offset < entries.length; offset += MAX_BATCH_ROWS) {
    const batch = entries.slice(offset, offset + MAX_BATCH_ROWS);
    const result = await db.prepare(INSERT_RISK_MARKETS).bind(JSON.stringify(batch)).run();
    if (result.success !== true || result.meta?.changes !== batch.length)
      throw new Error('Morpho market write count differs');
    written += batch.length;
  }
  return written;
}

export interface MorphoMarketRiskKey {
  chainId: number;
  morpho: string;
  marketId: `0x${string}`;
}

/** Return only the active publication's exact market identity. */
export async function readMorphoMarketRiskParams(
  db: RiskD1Database,
  key: MorphoMarketRiskKey
): Promise<{ identity: MorphoMarketRiskIdentity; observedAt: string } | null> {
  if (
    !key ||
    !Number.isSafeInteger(key.chainId) ||
    key.chainId <= 0 ||
    typeof key.marketId !== 'string' ||
    !MARKET_ID.test(key.marketId)
  )
    throw new Error('Invalid Morpho market key');
  const morpho = address(key.morpho);
  const marketId = key.marketId.toLowerCase() as `0x${string}`;
  const row = await db
    .prepare(READ_RISK_MARKET)
    .bind(key.chainId, morpho, marketId)
    .first<Record<string, unknown>>();
  if (!row) return null;
  if (
    row.chain_id !== key.chainId ||
    row.morpho_address !== morpho ||
    row.market_id !== marketId ||
    typeof row.lltv_wad !== 'string' ||
    typeof row.collateral_symbol !== 'string' ||
    typeof row.observed_at_ms !== 'number' ||
    !Number.isSafeInteger(row.observed_at_ms) ||
    row.observed_at_ms < 0 ||
    row.observed_at_ms > 8_640_000_000_000_000
  )
    throw new Error('Invalid stored Morpho market');
  const identity: MorphoMarketRiskIdentity = {
    chainId: key.chainId,
    morpho,
    marketId,
    collateralToken: address(row.collateral_token),
    loanToken: address(row.loan_token),
    oracle: address(row.oracle_address),
    irm: address(row.irm_address),
    lltvWad: row.lltv_wad,
    collateralSymbol: row.collateral_symbol,
  };
  values(identity, '');
  return { identity, observedAt: new Date(row.observed_at_ms).toISOString() };
}
