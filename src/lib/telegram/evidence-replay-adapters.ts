import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

import {
  REDSTONE_AUTHENTICATED_GATEWAY_URL,
  REDSTONE_DATA_SERVICE_ID,
} from '@/lib/oracles/services/redstoneGateway';

import {
  AAVE_PILOT_REQUEST_BUDGET_MS,
  AaveOracleReplayPayloadSchema,
  aaveOracleAssets,
  assetId,
  decodeAaveOracleBaseCurrencyUnit,
  decodeAaveOracleFeed,
  decodeAaveOraclePrices,
  marketId as aavePilotMarketId,
  reserveAssets,
  usdPriceFromBaseUnit,
  verifyAaveOracleEvidenceSet,
  verifyAavePilotEvidence,
} from './aave-ethereum-pilot.ts';
import { aaveConfig, type AavePilotConfig } from './aave-pilot-config.ts';
import {
  hasRequiredTelegramEvidenceCoverage,
  TelegramAssessmentEvidenceContractSchema,
  type TelegramAssessmentEvidenceContractV3,
} from './evidence-contract.ts';
import {
  deviationBps,
  LATEST_VALUE_REPLAY_WINDOW_SECONDS,
  readBoundedJson,
  verifyCoinbaseExchangeTickerReplay,
  verifyKrakenOhlc1mReplay,
} from './http-replay-primitives.ts';
import {
  REDSTONE_PILOT_FEEDS,
  REDSTONE_PILOT_MAX_AGE_SECONDS,
  REDSTONE_PILOT_METHOD,
  REDSTONE_PILOT_SCHEMA_VERSION,
  type RedstonePilotAsset,
  verifyRedstonePilotPayload,
} from './redstone-pilot-evidence.ts';
import { hasReviewedReplayRow } from './reviewed-evidence-profiles.ts';
import { verifySolanaKaminoPilotEvidence } from './solana-kamino-pilot.ts';
import { verifySparkEthereumPilotEvidence } from './spark-ethereum-pilot.ts';

type Observation = TelegramAssessmentEvidenceContractV3['observations'][number];
type ReplayOptions = {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  deadlineAt?: number;
  authorizedSigners?: readonly string[];
  /** Optional sink for failed provider names, used by ops probes only. */
  replayDiagnostics?: string[];
  /** Optional sink for bounded failure reason codes, used by ops probes only. */
  replayFailureReasons?: string[];
};

const MAX_HTTP_BYTES = 4_000_000;

const hyperliquidSummarySchema = z.object({
  marketId: z.string(),
  coin: z.string(),
  assetIndex: z.number().int().nonnegative(),
  markPx: z.number().finite().positive(),
  oraclePx: z.number().finite().positive(),
  openInterest: z.number().finite().nonnegative(),
  bestBid: z.number().finite().positive(),
  bestAsk: z.number().finite().positive(),
  inputDigests: z.object({
    // readJsonLegacy emits keccak256 hex with a 0x prefix (66 chars), while the
    // local summaryDigest fallback emits bare 64-char sha256 hex. Accept both.
    contexts: z.string().regex(/^(0x)?[0-9a-f]{64}$/i),
    book: z.string().regex(/^(0x)?[0-9a-f]{64}$/i),
  }),
});

export function isRegisteredReplayAdapter(row: Observation): boolean {
  return hasReviewedReplayRow(row);
}

/**
 * Replay Hyperliquid info metaAndAssetCtxs + l2Book for source identity plus
 * time and price continuity. The venue only returns the latest values, so the
 * captured response digests and exact prices cannot be re-observed: replay
 * instead requires the same universe entry and coin, book time at or after
 * capture within the replay window, and mark/oracle/book-top prices inside a
 * deviation band of the captured summary (same band the independent benchmark
 * uses against this venue).
 */
export async function verifyHyperliquidInfoReplay(
  row: Observation,
  options: ReplayOptions = {}
): Promise<boolean> {
  const fail = (code: string): false => {
    options.replayFailureReasons?.push(`hyperliquid-info-api:${code}`);
    return false;
  };
  if (
    row.kind !== 'venue_market' ||
    row.provider !== 'hyperliquid-info-api' ||
    row.source.sourceType !== 'http_api' ||
    row.source.sourceId !== row.provider ||
    row.source.endpoint !== 'https://api.hyperliquid.xyz/info' ||
    row.source.schemaVersion !== 'hyperliquid-hyperliquid-perp-v1' ||
    row.source.method === null ||
    !row.source.method.includes('metaAndAssetCtxs') ||
    !row.source.method.includes('l2Book') ||
    row.verification.method !== 'api_payload_replay' ||
    row.rawEvidence.payload === null ||
    row.rawEvidence.digest === null ||
    keccak256(toBytes(row.rawEvidence.payload)).toLowerCase() !==
      row.rawEvidence.digest.toLowerCase()
  )
    return fail('source_identity');
  let captured: unknown;
  try {
    captured = JSON.parse(row.rawEvidence.payload);
  } catch {
    return fail('payload_json');
  }
  const summary = hyperliquidSummarySchema.safeParse(captured);
  if (
    !summary.success ||
    summary.data.marketId !== row.source.marketId ||
    !row.source.assetIds.includes(`hyperliquid:asset:${summary.data.coin.replace(/^xyz:/, '')}`)
  )
    return fail('summary_identity');
  const capturedMs = Date.parse(row.observedAt ?? '');
  const nowMs = options.nowMs ?? Date.now();
  if (
    !Number.isFinite(capturedMs) ||
    capturedMs > nowMs ||
    nowMs - capturedMs > LATEST_VALUE_REPLAY_WINDOW_SECONDS * 1_000
  )
    return fail('capture_window');
  const fetchImpl = options.fetchImpl ?? fetch;
  const dex = summary.data.coin.startsWith('xyz:') ? 'xyz' : undefined;
  const infoUrl = 'https://api.hyperliquid.xyz/info';
  try {
    const [contexts, book] = await Promise.all([
      readBoundedJson(infoUrl, fetchImpl, MAX_HTTP_BYTES, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'metaAndAssetCtxs', ...(dex ? { dex } : {}) }),
      }),
      readBoundedJson(infoUrl, fetchImpl, MAX_HTTP_BYTES, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'l2Book', coin: summary.data.coin }),
      }),
    ]);
    const metaAndCtxs = z
      .tuple([
        z.object({ universe: z.array(z.unknown()).max(10_000) }),
        z.array(z.unknown()).max(10_000),
      ])
      .safeParse(contexts.data);
    const flexibleNumber = z
      .union([z.string().regex(/^-?\d+(?:\.\d+)?$/), z.number()])
      .transform(Number);
    const l2 = z
      .object({
        coin: z.string(),
        time: z.number().int().positive(),
        levels: z.tuple([
          z.array(z.object({ px: flexibleNumber, sz: flexibleNumber })).min(1),
          z.array(z.object({ px: flexibleNumber, sz: flexibleNumber })).min(1),
        ]),
      })
      .safeParse(book.data);
    if (!metaAndCtxs.success || !l2.success) return fail('replay_schema');
    const [meta, ctxs] = metaAndCtxs.data;
    if (meta.universe.length !== ctxs.length || summary.data.assetIndex >= ctxs.length)
      return fail('universe_length');
    const universeEntry = meta.universe[summary.data.assetIndex];
    const ctx = z
      .object({
        markPx: flexibleNumber,
        oraclePx: flexibleNumber,
        openInterest: flexibleNumber,
      })
      .safeParse(ctxs[summary.data.assetIndex]);
    if (
      !ctx.success ||
      !universeEntry ||
      typeof universeEntry !== 'object' ||
      (universeEntry as { name?: unknown }).name !== summary.data.coin ||
      l2.data.coin !== summary.data.coin ||
      l2.data.time < capturedMs ||
      l2.data.time - capturedMs > LATEST_VALUE_REPLAY_WINDOW_SECONDS * 1_000
    )
      return fail('replay_time_or_identity');
    // The Hyperliquid mark is the venue's own price; the same 150 bps band the
    // independent benchmark uses against this venue binds replay continuity.
    const HL_REPLAY_MAX_DEVIATION_BPS = 150;
    const bestBid = l2.data.levels[0][0]?.px;
    const bestAsk = l2.data.levels[1][0]?.px;
    if (bestBid === undefined || bestAsk === undefined) return fail('book_levels');
    return deviationBps(ctx.data.markPx, summary.data.markPx) <= HL_REPLAY_MAX_DEVIATION_BPS &&
      deviationBps(ctx.data.oraclePx, summary.data.oraclePx) <= HL_REPLAY_MAX_DEVIATION_BPS &&
      deviationBps(bestBid, summary.data.bestBid) <= HL_REPLAY_MAX_DEVIATION_BPS &&
      deviationBps(bestAsk, summary.data.bestAsk) <= HL_REPLAY_MAX_DEVIATION_BPS
      ? true
      : fail('deviation');
  } catch (error) {
    const code = error instanceof Error ? error.message : 'unknown';
    return fail(code.startsWith('REPLAY_HTTP_UNAVAILABLE') ? 'http_unavailable' : 'http_error');
  }
}

const HTTP_REPLAY_ADAPTERS: Record<
  'coinbase-exchange-ticker' | 'hyperliquid-info-api',
  (row: Observation, options: ReplayOptions) => Promise<boolean>
> = {
  'coinbase-exchange-ticker': verifyCoinbaseExchangeTickerReplay,
  'hyperliquid-info-api': verifyHyperliquidInfoReplay,
};

/**
 * Fail-closed replay dispatch: every VERIFIED observation must hit a registered
 * adapter that actually replays successfully. Unregistered rows never pass.
 */
export async function dispatchTelegramEvidenceReplay(
  value: unknown,
  options: ReplayOptions = {}
): Promise<boolean> {
  const parsed = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.schema !== 'insight.telegram-assessment-evidence.v3' ||
    !hasRequiredTelegramEvidenceCoverage(parsed.data)
  ) {
    options.replayFailureReasons?.push('dispatch:contract_or_coverage');
    return false;
  }
  const contract = parsed.data;
  const rawInput: unknown = contract.request.input;
  const input =
    rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const protocolId = typeof input.protocolId === 'string' ? input.protocolId : null;
  const verified = contract.observations.filter((row) => row.status === 'VERIFIED');
  if (verified.length === 0) return true;
  if (verified.some((row) => !isRegisteredReplayAdapter(row))) {
    for (const row of verified)
      if (!isRegisteredReplayAdapter(row))
        options.replayFailureReasons?.push(`unregistered:${row.provider}`);
    return false;
  }

  if (protocolId === 'aave-v3-ethereum' || protocolId === 'aave-v3-base')
    return verifyTelegramEvidenceReplay(contract, options);
  if (protocolId === 'kamino-lend-main-usdc')
    return verifySolanaKaminoPilotEvidence(contract, options);
  if (protocolId === 'spark-lend-ethereum')
    return verifySparkEthereumPilotEvidence(contract, options);

  const tasks: Array<{ provider: string; result: Promise<boolean> }> = [];
  for (const row of verified) {
    if (row.provider === 'hyperliquid-info-api')
      tasks.push({
        provider: row.provider,
        result: HTTP_REPLAY_ADAPTERS['hyperliquid-info-api'](row, options),
      });
    else if (/^coinbase-exchange-ticker:[A-Z0-9]+-USD$/.test(row.provider))
      tasks.push({
        provider: row.provider,
        result: HTTP_REPLAY_ADAPTERS['coinbase-exchange-ticker'](row, options),
      });
    else if (/^kraken-ohlc-1m:(ETH-USD|USDC-USD)$/.test(row.provider))
      tasks.push({ provider: row.provider, result: verifyKrakenOhlc1mReplay(row, options) });
    else {
      options.replayDiagnostics?.push(`unregistered:${row.provider}`);
      return false;
    }
  }
  const outcomes = await Promise.all(
    tasks.map(async (task) => ({ provider: task.provider, ok: await task.result }))
  );
  for (const outcome of outcomes)
    if (!outcome.ok) options.replayDiagnostics?.push(outcome.provider);
  return outcomes.every((outcome) => outcome.ok);
}

// eslint-disable-next-line complexity -- Keep source identity, signature, freshness, status and price cross-checks fail-closed together.
async function verifyRedstonePilotEvidenceSet(
  config: AavePilotConfig,
  rows: TelegramAssessmentEvidenceContractV3['observations'],
  aaveRows: TelegramAssessmentEvidenceContractV3['observations'],
  options: { nowMs?: number; authorizedSigners?: readonly string[] }
): Promise<boolean> {
  if (rows.length === 0 || aaveRows.length !== 2) return false;
  const nowMs = options.nowMs ?? Date.now();
  const aavePrices = new Map<RedstonePilotAsset, number>();
  for (const row of aaveRows) {
    if (
      row.provider !== `${config.oracleProviderPrefix}:collateral` &&
      row.provider !== `${config.oracleProviderPrefix}:loan`
    )
      return false;
    let payload: z.infer<typeof AaveOracleReplayPayloadSchema>;
    try {
      payload = AaveOracleReplayPayloadSchema.parse(JSON.parse(row.rawEvidence.payload ?? ''));
    } catch {
      return false;
    }
    const assetName = row.provider.endsWith(':collateral') ? 'collateral' : 'loan';
    const asset = aaveOracleAssets(config).find((candidate) => candidate.name === assetName);
    if (!asset) return false;
    try {
      const prices = decodeAaveOraclePrices(payload.priceCall.result);
      const price = prices[assetName === 'collateral' ? 0 : 1];
      if (price === undefined) return false;
      decodeAaveOracleFeed(config, payload.feedCall.result, asset, payload, price);
      aavePrices.set(
        assetName,
        usdPriceFromBaseUnit(
          price,
          decodeAaveOracleBaseCurrencyUnit(payload.baseCurrencyUnitCall.result)
        )
      );
    } catch {
      return false;
    }
  }
  if (aavePrices.size !== 2) return false;

  const seen = new Set<string>();
  for (const row of rows) {
    const asset = row.provider.endsWith(':collateral') ? 'collateral' : 'loan';
    const feed = REDSTONE_PILOT_FEEDS[asset];
    if (seen.has(asset)) return false;
    seen.add(asset);
    const rawPayload = row.rawEvidence.payload;
    const digest = row.rawEvidence.digest;
    const [collateralAsset, loanAsset] = reserveAssets(config);
    const expectedAssetId = assetId(config, asset === 'collateral' ? collateralAsset : loanAsset);
    if (
      row.kind !== 'oracle_assessment' ||
      row.provider !== `${REDSTONE_DATA_SERVICE_ID}:${asset}` ||
      row.source.sourceId !== row.provider ||
      row.source.sourceType !== 'signed_attestation' ||
      row.source.endpoint !== REDSTONE_AUTHENTICATED_GATEWAY_URL ||
      row.source.contractAddress !== null ||
      row.source.method !== REDSTONE_PILOT_METHOD ||
      row.source.schemaVersion !== REDSTONE_PILOT_SCHEMA_VERSION ||
      row.source.marketId !== aavePilotMarketId(config) ||
      JSON.stringify(row.source.assetIds) !== JSON.stringify([expectedAssetId]) ||
      row.maxAgeSeconds !== REDSTONE_PILOT_MAX_AGE_SECONDS ||
      !rawPayload ||
      !digest ||
      keccak256(toBytes(rawPayload)).toLowerCase() !== digest.toLowerCase() ||
      row.attestation?.uid !== digest ||
      row.attestation.attester !== REDSTONE_DATA_SERVICE_ID
    )
      return false;

    const verifiedPrice = verifyRedstonePilotPayload(rawPayload, feed.dataFeedId, {
      nowMs,
      authorizedSigners: options.authorizedSigners,
    });
    if (
      !verifiedPrice ||
      verifiedPrice.signerCount < 3 ||
      row.observedAt !== verifiedPrice.observedAt
    )
      return false;
    const observedAt = Date.parse(verifiedPrice.observedAt);
    const retrievedAt = Date.parse(row.retrievedAt);
    if (
      !Number.isFinite(observedAt) ||
      !Number.isFinite(retrievedAt) ||
      retrievedAt < observedAt ||
      retrievedAt - observedAt > REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000 ||
      nowMs - observedAt > REDSTONE_PILOT_MAX_AGE_SECONDS * 1_000
    )
      return false;

    const aavePrice = aavePrices.get(asset);
    if (!aavePrice) return false;
    const deviationPct =
      (Math.abs(aavePrice - verifiedPrice.priceUsd) / verifiedPrice.priceUsd) * 100;
    const conflict = deviationPct > feed.maxDeviationPct;
    if (
      (conflict && (row.status !== 'CONFLICT' || row.verification.status !== 'failed')) ||
      (!conflict && (row.status !== 'VERIFIED' || row.verification.status !== 'passed')) ||
      row.verification.method !== 'provider_attestation' ||
      !row.verification.independent ||
      !row.verification.reference ||
      !row.verification.reference.includes(`max-deviation=${feed.maxDeviationPct}%`)
    )
      return false;
    if (
      conflict &&
      !row.verification.reference.includes(
        `price-deviation=${deviationPct.toFixed(4)}% exceeds=${feed.maxDeviationPct}%`
      )
    )
      return false;
  }
  return seen.size === rows.length;
}

/** Replay every VERIFIED Aave observation through the reviewed market verifier; unknown markets fail closed. */
export async function verifyTelegramEvidenceReplay(
  value: unknown,
  options: ReplayOptions = {}
): Promise<boolean> {
  const contract = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (
    !contract.success ||
    contract.data.schema !== 'insight.telegram-assessment-evidence.v3' ||
    !hasRequiredTelegramEvidenceCoverage(contract.data)
  )
    return false;
  const input = contract.data.request.input;
  const protocolId =
    input && typeof input === 'object' && 'protocolId' in input
      ? (input as { protocolId?: unknown }).protocolId
      : null;
  if (protocolId !== 'aave-v3-ethereum' && protocolId !== 'aave-v3-base') return false;
  const config = aaveConfig(protocolId);
  const verified = contract.data.observations.filter((row) => row.status === 'VERIFIED');
  const isBenchmarkProvider = (provider: string) =>
    provider.startsWith(`${REDSTONE_DATA_SERVICE_ID}:`) ||
    provider.startsWith('coinbase-exchange-ticker:') ||
    provider.startsWith('kraken-ohlc-1m:');
  const benchmarkConflicts = contract.data.observations.filter(
    (row) => row.status === 'CONFLICT' && isBenchmarkProvider(row.provider)
  );
  const replayRows = [...verified, ...benchmarkConflicts];
  if (replayRows.length === 0) return true;
  if (
    benchmarkConflicts.some(
      (row) =>
        row.kind !== 'oracle_assessment' ||
        ![
          'redstone-primary-prod:collateral',
          'redstone-primary-prod:loan',
          'coinbase-exchange-ticker:ETH-USD',
          'coinbase-exchange-ticker:USDC-USD',
          'kraken-ohlc-1m:ETH-USD',
          'kraken-ohlc-1m:USDC-USD',
        ].includes(row.provider)
    )
  )
    return false;
  const protocolRows = verified.filter((row) => row.kind === 'protocol_parameters');
  const oracleRows = verified.filter(
    (row) =>
      row.kind === 'oracle_assessment' && row.provider.startsWith(`${config.oracleProviderPrefix}:`)
  );
  const benchmarkRows = [...verified, ...benchmarkConflicts].filter(
    (row) => row.kind === 'oracle_assessment' && isBenchmarkProvider(row.provider)
  );
  const deadlineAt = options.deadlineAt ?? Date.now() + AAVE_PILOT_REQUEST_BUDGET_MS;
  const isRedstoneSet =
    benchmarkRows.length === 2 &&
    benchmarkRows.every((row) => row.provider.startsWith(`${REDSTONE_DATA_SERVICE_ID}:`));
  const isCoinbaseSet =
    benchmarkRows.length === 2 &&
    benchmarkRows.every((row) => row.provider.startsWith('coinbase-exchange-ticker:'));
  const isKrakenSet =
    benchmarkRows.length === 2 &&
    benchmarkRows.every((row) => row.provider.startsWith('kraken-ohlc-1m:'));
  const aaveFail = (code: string): false => {
    options.replayFailureReasons?.push(`aave-evidence:${code}`);
    return false;
  };
  if (
    protocolRows.length !== 1 ||
    oracleRows.length !== 2 ||
    !(isRedstoneSet || isCoinbaseSet || isKrakenSet) ||
    protocolRows.length + oracleRows.length + benchmarkRows.length !== replayRows.length
  )
    return aaveFail('row_shape');
  if (
    verified.some((row) =>
      row.kind === 'protocol_parameters'
        ? row.provider !== config.sourceId
        : row.kind === 'oracle_assessment'
          ? !row.provider.startsWith(`${config.oracleProviderPrefix}:`) &&
            !isBenchmarkProvider(row.provider)
          : true
    )
  )
    return false;
  const pilotDiagnostics = new Set<string>();
  const pilotOptions = { ...options, deadlineAt, diagnostics: pilotDiagnostics };
  // Run protocol, oracle and benchmark replay concurrently rather than
  // chaining benchmark after the RPC replays: total wall time is bounded by
  // the slowest branch instead of their sum, and all share one deadlineAt.
  const [[protocolResults, oracleResults], benchmarkOutcomes] = await Promise.all([
    Promise.all([
      Promise.all(
        protocolRows.map((row) => verifyAavePilotEvidence(protocolId, row, pilotOptions))
      ),
      Promise.all([verifyAaveOracleEvidenceSet(protocolId, oracleRows, pilotOptions)]),
    ]),
    (async () => {
      if (isRedstoneSet)
        return [
          await verifyRedstonePilotEvidenceSet(config, benchmarkRows, oracleRows, {
            nowMs: options.nowMs,
            authorizedSigners: options.authorizedSigners,
          }),
        ];
      return Promise.all(
        benchmarkRows.map((row) =>
          isKrakenSet
            ? verifyKrakenOhlc1mReplay(row, options)
            : verifyCoinbaseExchangeTickerReplay(row, options)
        )
      );
    })(),
  ]);
  for (const code of pilotDiagnostics) options.replayFailureReasons?.push(`pilot:${code}`);
  if (!protocolResults.every(Boolean)) aaveFail('protocol_parameters');
  if (!oracleResults.every(Boolean)) aaveFail('oracle_set');
  if (!benchmarkOutcomes.every(Boolean)) {
    for (let index = 0; index < benchmarkRows.length; index += 1)
      if (!benchmarkOutcomes[0] && isRedstoneSet) aaveFail('redstone_set');
      else if (!isRedstoneSet && !benchmarkOutcomes[index])
        aaveFail(`benchmark:${benchmarkRows[index]?.provider}`);
  }
  return (
    protocolResults.every(Boolean) &&
    oracleResults.every(Boolean) &&
    benchmarkOutcomes.every(Boolean)
  );
}
