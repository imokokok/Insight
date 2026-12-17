import { keccak256, toBytes } from 'viem';
import { z } from 'zod';

const isoDateTime = z.string().datetime({ offset: true });

export const TelegramAssessmentEvidenceContractSchema = z
  .object({
    schema: z.literal('insight.telegram-assessment-evidence.v2'),
    version: z.literal(2),
    requestHash: z.string().regex(/^0x[\da-f]{64}$/i),
    request: z.record(z.string(), z.unknown()),
    evaluatedAt: isoDateTime,
    inputSources: z
      .array(
        z
          .object({
            path: z.string().min(1).max(120),
            kind: z.enum(['user_declared', 'user_selected', 'reviewed_configuration']),
          })
          .strict()
      )
      .min(1)
      .max(32),
    observations: z
      .array(
        z
          .object({
            kind: z.enum([
              'protocol_parameters',
              'oracle_assessment',
              'venue_market',
              'onchain_quote',
              'account_state',
            ]),
            provider: z.string().min(1).max(100),
            status: z.enum(['observed', 'unavailable']),
            retrievedAt: isoDateTime,
            observedAt: isoDateTime.nullable(),
            freshnessSeconds: z.number().finite().nonnegative().nullable(),
            chain: z
              .object({
                chainId: z.number().int().positive(),
                blockNumber: z
                  .string()
                  .regex(/^(0|[1-9][0-9]*)$/)
                  .nullable(),
                blockHash: z
                  .string()
                  .regex(/^0x[\da-f]{64}$/i)
                  .nullable(),
                readWindow: z
                  .object({
                    startBlock: z
                      .string()
                      .regex(/^(0|[1-9][0-9]*)$/)
                      .nullable(),
                    endBlock: z
                      .string()
                      .regex(/^(0|[1-9][0-9]*)$/)
                      .nullable(),
                  })
                  .strict()
                  .nullable(),
              })
              .strict()
              .nullable(),
            attestation: z
              .object({
                uid: z.string().min(1).max(200),
                attester: z.string().min(1).max(200),
              })
              .strict()
              .nullable(),
          })
          .strict()
      )
      .min(1)
      .max(24),
    accountState: z.enum(['not_read', 'public_read', 'unavailable']),
    transactionAuthority: z.literal('none'),
  })
  .strict();

export type TelegramAssessmentEvidenceContract = z.infer<
  typeof TelegramAssessmentEvidenceContractSchema
>;

type Scenario =
  | 'base_lending'
  | 'hyperliquid_perps'
  | 'dex_swap'
  | 'polymarket_market'
  | 'polymarket_binary'
  | 'kalshi'
  | 'hyperliquid_outcome'
  | 'multi_outcome_market';
type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('Telegram assessment request is not canonical JSON');
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function finiteAge(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const MAX_ATTESTATION_SECONDS = 30 * 86_400;
const MAX_CLOCK_SKEW_SECONDS = 30;

export function normalizeInsightScenarioRequest(value: unknown): JsonRecord | null {
  if (!isRecord(value) || !isRecord(value.input) || typeof value.scenario !== 'string') return null;
  const input = { ...value.input };
  if (typeof input.accountAddress === 'string') {
    input.accountAddressHash = keccak256(toBytes(input.accountAddress.toLowerCase()));
    delete input.accountAddress;
  }
  return { ...value, input };
}

/** Validate the bounded read-only evidence contract and bind it to the exact request. */
export function isValidInsightScenarioEvidenceContract(
  value: unknown,
  requestValue: unknown,
  nowMs = Date.now()
): boolean {
  const request = normalizeInsightScenarioRequest(requestValue);
  const parsed = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (!request || !parsed.success) return false;

  const contract = parsed.data;
  try {
    const requestJson = canonical(request);
    const contractRequestJson = canonical(contract.request);
    const requestDigest = keccak256(toBytes(contractRequestJson));
    if (
      requestJson !== contractRequestJson ||
      requestDigest.toLowerCase() !== contract.requestHash.toLowerCase() ||
      contract.transactionAuthority !== 'none'
    )
      return false;

    const evaluatedAt = Date.parse(contract.evaluatedAt);
    if (
      !Number.isFinite(evaluatedAt) ||
      evaluatedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000 ||
      evaluatedAt < nowMs - MAX_ATTESTATION_SECONDS * 1_000
    )
      return false;

    for (const observation of contract.observations) {
      const retrievedAt = Date.parse(observation.retrievedAt);
      if (!Number.isFinite(retrievedAt) || retrievedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000)
        return false;
    }

    const accountRows = contract.observations.filter((row) => row.kind === 'account_state');
    if (contract.accountState === 'not_read') return accountRows.length === 0;
    return (
      accountRows.length === 1 &&
      accountRows[0]?.status ===
        (contract.accountState === 'public_read' ? 'observed' : 'unavailable')
    );
  } catch {
    return false;
  }
}

function observedTime(value: unknown, retrievedAt: string) {
  const observedAt = validDate(value);
  if (!observedAt) return { observedAt: null, freshnessSeconds: null };
  const freshnessSeconds = (Date.parse(retrievedAt) - Date.parse(observedAt)) / 1_000;
  if (freshnessSeconds < 0) return { observedAt: null, freshnessSeconds: null };
  return { observedAt, freshnessSeconds };
}

function sourceRow(
  kind: TelegramAssessmentEvidenceContract['observations'][number]['kind'],
  provider: string,
  retrievedAt: string,
  fields: Partial<TelegramAssessmentEvidenceContract['observations'][number]> = {}
): TelegramAssessmentEvidenceContract['observations'][number] {
  return {
    kind,
    provider,
    status: fields.status ?? 'observed',
    retrievedAt,
    observedAt: fields.observedAt ?? null,
    freshnessSeconds: fields.freshnessSeconds ?? null,
    chain: fields.chain ?? null,
    attestation: fields.attestation ?? null,
  };
}

function oracleRows(value: unknown, retrievedAt: string) {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([name, raw]) => {
    if (!isRecord(raw)) return [];
    const attestationUid = raw.attestationUid;
    const attester = raw.attester;
    if (typeof attestationUid !== 'string' || typeof attester !== 'string') return [];
    return [
      sourceRow('oracle_assessment', `insight-oracle:${name}`, retrievedAt, {
        attestation: { uid: attestationUid, attester },
      }),
    ];
  });
}

function inputSources(
  scenario: Scenario,
  input: JsonRecord,
  callerPolicy?: unknown
): TelegramAssessmentEvidenceContract['inputSources'] {
  if (scenario === 'multi_outcome_market') {
    return [
      { path: '/input/venue', kind: 'user_selected' },
      { path: '/input/groupId', kind: 'user_selected' },
      { path: '/input/network', kind: 'reviewed_configuration' },
    ];
  }
  if (scenario === 'polymarket_market') {
    return [
      { path: '/input/marketId', kind: 'user_selected' },
      { path: '/input/outcome', kind: 'user_selected' },
    ];
  }
  if (scenario === 'polymarket_binary') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/marketSlug', kind: 'user_selected' },
      { path: '/input/action', kind: 'user_declared' },
    ];
  }
  if (scenario === 'kalshi') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/marketTicker', kind: 'user_selected' },
      { path: '/input/action', kind: 'user_declared' },
    ];
  }
  if (scenario === 'hyperliquid_outcome') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/outcomeId', kind: 'user_selected' },
      { path: '/input/action', kind: 'user_declared' },
    ];
  }
  if (scenario === 'base_lending') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/chainId', kind: 'reviewed_configuration' },
      { path: '/input/action', kind: 'user_declared' },
      { path: '/input/collateralSymbol', kind: 'user_selected' },
      { path: '/input/loanSymbol', kind: 'user_selected' },
      { path: '/input/collateralValueUsd', kind: 'user_declared' },
      { path: '/input/debtValueUsd', kind: 'user_declared' },
      ...(typeof input.accountAddressHash === 'string'
        ? [{ path: '/input/accountAddressHash', kind: 'user_declared' as const }]
        : []),
      ...(isRecord(callerPolicy)
        ? [{ path: '/callerPolicy', kind: 'user_declared' as const }]
        : []),
    ];
  }
  if (scenario === 'hyperliquid_perps') {
    return [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      { path: '/input/assetSymbol', kind: 'user_selected' },
      { path: '/input/action', kind: 'user_declared' },
      { path: '/input/sizeUsd', kind: 'user_declared' },
      { path: '/input/marginValueUsd', kind: 'user_declared' },
      ...(typeof input.accountAddressHash === 'string'
        ? [{ path: '/input/accountAddressHash', kind: 'user_declared' as const }]
        : []),
      ...(isRecord(callerPolicy)
        ? [{ path: '/callerPolicy', kind: 'user_declared' as const }]
        : []),
    ];
  }
  return [
    { path: '/input/profileId', kind: 'reviewed_configuration' },
    { path: '/input/direction', kind: 'user_declared' },
    { path: '/input/amountIn', kind: 'user_declared' },
    ...(Object.hasOwn(input, 'maxSlippageBps')
      ? [{ path: '/input/maxSlippageBps', kind: 'user_declared' as const }]
      : []),
    { path: '/input/deadlineUnixSeconds', kind: 'user_declared' },
    ...(isRecord(callerPolicy) ? [{ path: '/callerPolicy', kind: 'user_declared' as const }] : []),
  ];
}

type ObservationRows = TelegramAssessmentEvidenceContract['observations'];

function polymarketMarketObservations(
  assessment: JsonRecord,
  retrievedAt: string
): ObservationRows {
  const market = isRecord(assessment.market) ? assessment.market : {};
  const quotes = isRecord(assessment.quotes) ? assessment.quotes : {};
  const timing = observedTime(quotes.timestamp, retrievedAt);
  return [
    sourceRow('venue_market', 'polymarket-gamma', retrievedAt, {
      status: typeof market.id === 'string' ? 'observed' : 'unavailable',
    }),
    sourceRow('venue_market', 'polymarket-clob', retrievedAt, {
      status: timing.observedAt && typeof quotes.hash === 'string' ? 'observed' : 'unavailable',
      ...timing,
    }),
  ];
}

function polymarketBinaryObservations(
  assessment: JsonRecord,
  retrievedAt: string
): ObservationRows {
  const market = isRecord(assessment.market) ? assessment.market : {};
  const quotes = isRecord(assessment.quotes) ? assessment.quotes : {};
  const timing = observedTime(quotes.orderBookTimestamp, retrievedAt);
  return [
    sourceRow('venue_market', 'polymarket-gamma', retrievedAt, {
      status: typeof market.marketSlug === 'string' ? 'observed' : 'unavailable',
    }),
    sourceRow('venue_market', 'polymarket-clob', retrievedAt, {
      status: timing.observedAt ? 'observed' : 'unavailable',
      ...timing,
    }),
  ];
}

function kalshiObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const market = isRecord(assessment.market) ? assessment.market : {};
  const timing = isRecord(assessment.timing) ? assessment.timing : {};
  const snapshotRetrievedAt = validDate(timing.quoteRetrievedAt) ?? retrievedAt;
  const quoteSourceTimestamp = validDate(timing.quoteSourceTimestamp);
  const quoteSourceReceivedAt = validDate(timing.quoteSourceReceivedAt);
  const realtimeTiming =
    quoteSourceTimestamp && quoteSourceReceivedAt
      ? observedTime(quoteSourceTimestamp, quoteSourceReceivedAt)
      : { observedAt: null, freshnessSeconds: null };
  const hasRealtimeQuoteTime = realtimeTiming.observedAt !== null;
  return [
    sourceRow(
      'venue_market',
      hasRealtimeQuoteTime ? 'kalshi-orderbook-websocket' : 'kalshi-public-api',
      hasRealtimeQuoteTime ? quoteSourceReceivedAt! : snapshotRetrievedAt,
      {
        status:
          typeof market.ticker === 'string' && market.ticker.length > 0
            ? 'observed'
            : 'unavailable',
        ...realtimeTiming,
      }
    ),
  ];
}

function multiOutcomeObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const venue = typeof assessment.venue === 'string' ? assessment.venue : 'unknown';
  const fetchedAt = validDate(assessment.evaluatedAt) ?? retrievedAt;
  if (venue !== 'kalshi')
    return [sourceRow('venue_market', `prediction-market:${venue}`, fetchedAt)];
  const restRetrievedAt = validDate(assessment.kalshiRestRetrievedAt) ?? fetchedAt;
  const websocketRetrievedAt = validDate(assessment.kalshiWebSocketRetrievedAt) ?? fetchedAt;

  const candidates = Array.isArray(assessment.candidates)
    ? assessment.candidates.filter(isRecord)
    : [];
  const realtimeTimes = candidates.map((candidate) =>
    candidate.quoteSource === 'kalshi-orderbook-websocket-snapshot'
      ? validDate(candidate.observedAt)
      : null
  );
  const realtimeReceivedTimes = candidates.map((candidate) =>
    candidate.quoteSource === 'kalshi-orderbook-websocket-snapshot'
      ? validDate(candidate.quoteReceivedAt)
      : null
  );
  const completeRealtimeSet =
    candidates.length >= 2 &&
    realtimeTimes.every((value) => value !== null) &&
    realtimeReceivedTimes.every((value) => value !== null);
  const observedAt = completeRealtimeSet
    ? new Date(Math.min(...realtimeTimes.map((value) => Date.parse(value!)))).toISOString()
    : null;
  const websocketTiming =
    observedAt && completeRealtimeSet ? observedTime(observedAt, websocketRetrievedAt) : null;
  return [
    sourceRow('venue_market', 'kalshi-events-api', restRetrievedAt, {
      status: candidates.length > 0 ? 'observed' : 'unavailable',
    }),
    sourceRow('venue_market', 'kalshi-orderbook-websocket', websocketRetrievedAt, {
      status: completeRealtimeSet && websocketTiming?.observedAt ? 'observed' : 'unavailable',
      observedAt: websocketTiming?.observedAt ?? null,
      freshnessSeconds: websocketTiming?.freshnessSeconds ?? null,
    }),
  ];
}

function lendingObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const market = isRecord(assessment.market) ? assessment.market : {};
  const provider =
    typeof market.parameterSource === 'string' ? market.parameterSource : 'unavailable';
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const readWindow = isRecord(assessment.chainReadWindow) ? assessment.chainReadWindow : null;
  const chainId = typeof scope.chainId === 'number' ? scope.chainId : null;
  const chain =
    chainId === null
      ? null
      : {
          chainId,
          blockNumber: null,
          blockHash: null,
          readWindow:
            readWindow && readWindow.chainId === chainId
              ? {
                  startBlock:
                    typeof readWindow.startBlock === 'string' ? readWindow.startBlock : null,
                  endBlock: typeof readWindow.endBlock === 'string' ? readWindow.endBlock : null,
                }
              : null,
        };
  const observations: ObservationRows = [
    sourceRow('protocol_parameters', provider, retrievedAt, {
      status: provider === 'unavailable' || provider === 'fallback' ? 'unavailable' : 'observed',
      chain,
    }),
    ...oracleRows(assessment.oracleChecks, retrievedAt),
  ];
  if (isRecord(assessment.accountRead)) {
    observations.push(
      sourceRow('account_state', 'evm-protocol-contracts', retrievedAt, {
        status: assessment.accountRead.status === 'observed' ? 'observed' : 'unavailable',
        chain:
          chainId === null
            ? null
            : { chainId, blockNumber: null, blockHash: null, readWindow: null },
      })
    );
  }
  return observations;
}

function perpetualObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const venue = isRecord(assessment.venue) ? assessment.venue : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const provider = typeof scope.protocolId === 'string' ? scope.protocolId : 'venue-market';
  const observations: ObservationRows = [
    sourceRow('venue_market', provider, retrievedAt, {
      status: venue.status === 'observed' ? 'observed' : 'unavailable',
      observedAt: validDate(venue.observedAt),
      freshnessSeconds: finiteAge(venue.sourceFreshnessSeconds),
    }),
    ...oracleRows(assessment.oracleChecks, retrievedAt),
  ];
  if (isRecord(assessment.accountRead)) {
    observations.push(
      sourceRow(
        'account_state',
        typeof assessment.accountRead.provider === 'string'
          ? assessment.accountRead.provider
          : scope.protocolId === 'hyperliquid-perps-mainnet'
            ? 'hyperliquid-info-api'
            : 'venue-public-account-api',
        retrievedAt,
        {
          status: assessment.accountRead.status === 'observed' ? 'observed' : 'unavailable',
        }
      )
    );
  }
  const liquidity = isRecord(assessment.liquidity) ? assessment.liquidity : null;
  if (liquidity && typeof liquidity.source === 'string') {
    observations.push(
      sourceRow('venue_market', liquidity.source, retrievedAt, {
        status: liquidity.status === 'observed' ? 'observed' : 'unavailable',
        observedAt: validDate(liquidity.observedAt),
        freshnessSeconds: finiteAge(liquidity.sourceFreshnessSeconds),
      })
    );
  }
  return observations;
}

function dexObservations(assessment: JsonRecord, retrievedAt: string): ObservationRows {
  const quote = isRecord(assessment.quote) ? assessment.quote : {};
  const market = isRecord(assessment.market) ? assessment.market : {};
  const scope = isRecord(assessment.scope) ? assessment.scope : {};
  const block = isRecord(quote.block) ? quote.block : {};
  if (typeof market.profileId !== 'string') throw new Error('SCENARIO_EVIDENCE_INVALID');
  const blockHash =
    typeof block.hash === 'string' && /^0x[\da-f]{64}$/i.test(block.hash) ? block.hash : null;
  return [
    sourceRow(
      'onchain_quote',
      typeof scope.venue === 'string' ? scope.venue : 'unknown-dex',
      retrievedAt,
      {
        observedAt: validDate(quote.observedAt) ?? validDate(block.timestamp),
        freshnessSeconds: finiteAge(quote.sourceFreshnessSeconds),
        chain:
          typeof scope.chainId === 'number'
            ? {
                chainId: scope.chainId,
                blockNumber:
                  typeof block.number === 'string' && /^(0|[1-9][0-9]*)$/.test(block.number)
                    ? block.number
                    : null,
                blockHash,
                readWindow: null,
              }
            : null,
      }
    ),
  ];
}

function sourceObservations(
  scenario: Scenario,
  assessment: JsonRecord,
  retrievedAt: string
): ObservationRows {
  switch (scenario) {
    case 'multi_outcome_market': {
      return multiOutcomeObservations(assessment, retrievedAt);
    }
    case 'polymarket_market':
      return polymarketMarketObservations(assessment, retrievedAt);
    case 'polymarket_binary':
      return polymarketBinaryObservations(assessment, retrievedAt);
    case 'kalshi':
      return kalshiObservations(assessment, retrievedAt);
    case 'hyperliquid_outcome': {
      const quotes = isRecord(assessment.quotes) ? assessment.quotes : {};
      const evaluatedAt = validDate(assessment.evaluatedAt) ?? retrievedAt;
      const observed = validDate(quotes.observedAt);
      return [
        sourceRow('venue_market', 'hyperliquid-info-l2Book', evaluatedAt, {
          status:
            quotes.source === 'hyperliquid-info-l2Book' && observed ? 'observed' : 'unavailable',
          observedAt: observed,
          freshnessSeconds:
            observed && Date.parse(evaluatedAt) >= Date.parse(observed)
              ? (Date.parse(evaluatedAt) - Date.parse(observed)) / 1_000
              : null,
        }),
      ];
    }
    case 'base_lending':
      return lendingObservations(assessment, retrievedAt);
    case 'hyperliquid_perps':
      return perpetualObservations(assessment, retrievedAt);
    case 'dex_swap':
      return dexObservations(assessment, retrievedAt);
  }
}

export function createTelegramAssessmentEvidenceContract(args: {
  scenario: Scenario;
  input: JsonRecord;
  callerPolicy?: unknown;
  assessment: JsonRecord;
}): TelegramAssessmentEvidenceContract {
  const retrievedAt = new Date().toISOString();
  const evaluatedAt = validDate(args.assessment.evaluatedAt) ?? retrievedAt;
  if (args.callerPolicy !== undefined && !isRecord(args.callerPolicy))
    throw new Error('SCENARIO_EVIDENCE_INVALID');
  const request = {
    scenario: args.scenario,
    input: args.input,
    ...(isRecord(args.callerPolicy) ? { callerPolicy: args.callerPolicy } : {}),
  };
  const contract = {
    schema: 'insight.telegram-assessment-evidence.v2' as const,
    version: 2 as const,
    requestHash: keccak256(toBytes(canonical(request))),
    request,
    evaluatedAt,
    inputSources: inputSources(args.scenario, args.input, args.callerPolicy),
    observations: sourceObservations(args.scenario, args.assessment, retrievedAt),
    accountState:
      args.assessment.accountRead && isRecord(args.assessment.accountRead)
        ? args.assessment.accountRead.status === 'observed'
          ? ('public_read' as const)
          : ('unavailable' as const)
        : ('not_read' as const),
    transactionAuthority: 'none' as const,
  };
  return TelegramAssessmentEvidenceContractSchema.parse(contract);
}
