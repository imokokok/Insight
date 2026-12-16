import { z } from 'zod';

import {
  HYPERLIQUID_HIP4_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_INFO_URL,
  HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID,
  HYPERLIQUID_HIP4_PROTOCOL_ID,
} from './hyperliquidOutcomeGuard';
import {
  DEFAULT_KALSHI_BASE_URL,
  discoverKalshiEvents,
  discoverKalshiMutuallyExclusiveEvents,
  fetchKalshiEvent,
  type KalshiMarket,
} from './kalshi';
import {
  discoverPolymarketEvents,
  getPolymarketEventGroupBySlug,
  getPolymarketOrderBooks,
  type PolymarketBatchBook,
  type NormalizedPolymarketMarket,
} from './polymarketV2/market';

export const MultiOutcomeVenueSchema = z.enum(['polymarket', 'kalshi', 'hyperliquid_hip4']);

export const MultiOutcomeAssessmentInputSchema = z
  .object({
    kind: z.literal('multi_outcome'),
    venue: MultiOutcomeVenueSchema,
    groupId: z.string().trim().min(1).max(256),
    network: z.enum(['mainnet', 'testnet']).default('mainnet'),
  })
  .superRefine((value, context) => {
    if (value.venue !== 'hyperliquid_hip4' && value.network !== 'mainnet') {
      context.addIssue({
        code: 'custom',
        path: ['network'],
        message: 'Only HIP-4 supports a selectable testnet',
      });
    }
    if (value.venue === 'polymarket' && !/^[a-z0-9][a-z0-9_-]{1,199}$/i.test(value.groupId)) {
      context.addIssue({
        code: 'custom',
        path: ['groupId'],
        message: 'Invalid Polymarket event slug',
      });
    }
    if (value.venue === 'kalshi' && !/^[A-Za-z0-9._:-]{1,256}$/.test(value.groupId)) {
      context.addIssue({
        code: 'custom',
        path: ['groupId'],
        message: 'Invalid Kalshi event ticker',
      });
    }
    if (value.venue === 'hyperliquid_hip4' && !/^(0|[1-9][0-9]{0,11})$/.test(value.groupId)) {
      context.addIssue({ code: 'custom', path: ['groupId'], message: 'Invalid HIP-4 question id' });
    }
  });
export type MultiOutcomeAssessmentInput = z.infer<typeof MultiOutcomeAssessmentInputSchema>;

export const MultiOutcomeDiscoveryInputSchema = z
  .object({
    venue: MultiOutcomeVenueSchema,
    query: z.string().trim().min(1).max(120),
    limit: z.coerce.number().int().min(1).max(12).default(8),
    cursor: z.string().min(1).max(4096).optional(),
    network: z.enum(['mainnet', 'testnet']).default('mainnet'),
    includeRelated: z.boolean().default(false),
  })
  .superRefine((value, context) => {
    if (value.venue !== 'hyperliquid_hip4' && value.network !== 'mainnet') {
      context.addIssue({
        code: 'custom',
        path: ['network'],
        message: 'Only HIP-4 supports a selectable testnet',
      });
    }
    if (value.cursor && value.venue === 'polymarket') {
      context.addIssue({
        code: 'custom',
        path: ['cursor'],
        message: 'Cursor is not supported for Polymarket',
      });
    }
    if (
      value.venue === 'hyperliquid_hip4' &&
      value.cursor !== undefined &&
      (!/^(0|[1-9][0-9]{0,5})$/.test(value.cursor) || Number(value.cursor) > 200_000)
    ) {
      context.addIssue({ code: 'custom', path: ['cursor'], message: 'Invalid HIP-4 page cursor' });
    }
  });
export type MultiOutcomeDiscoveryInput = z.infer<typeof MultiOutcomeDiscoveryInputSchema>;

export type PredictionMarketRelationship =
  | 'single_market'
  | 'mutually_exclusive'
  | 'related_markets'
  | 'unknown';

export function classifyPredictionMarketRelationship(input: {
  venue: 'polymarket' | 'kalshi' | 'hyperliquid_hip4';
  marketCount: number | null;
  explicitlyExclusive: boolean | null;
}): PredictionMarketRelationship {
  if (input.venue === 'hyperliquid_hip4') return 'mutually_exclusive';
  if (input.marketCount === 1) return 'single_market';
  if (input.explicitlyExclusive === true) return 'mutually_exclusive';
  if (input.marketCount !== null && input.marketCount > 1 && input.explicitlyExclusive === false)
    return 'related_markets';
  return 'unknown';
}

const MAX_GROUP_CANDIDATES = 101;
const MAX_HYPERLIQUID_OUTCOMES = 100_000;
const MAX_HYPERLIQUID_TEMPLATES = 500;
const MAX_INFO_RESPONSE_BYTES = 20_000_000;
const MAX_QUOTE_AGE_MS = 30_000;
// At most 32 small L2 reads per group, with at most 8 requests active at once.
const MAX_HIP4_GROUP_QUOTE_CANDIDATES = 16;
const MAX_HIP4_GROUP_QUOTE_CONCURRENCY = 8;
const MAX_HIP4_GROUP_QUOTE_RESPONSE_BYTES = 64 * 1024;
const HIP4_GROUP_QUOTE_TIMEOUT_MS = 3_000;
const MAX_HIP4_BOOK_LEVELS = 100;

type CheckStatus = 'pass' | 'caution' | 'block';
type Check = { id: string; status: CheckStatus; detail: string };
type Candidate = {
  id: string;
  name: string;
  lifecycle: 'open' | 'closed' | 'settled' | 'unknown';
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  yesPrice: number | null;
  noPrice: number | null;
  quoteSource: string;
  observedAt: string | null;
  volume24h: number | null;
  rules: {
    primary: string | null;
    secondary: string | null;
    sources: Array<{ name: string | null; url: string | null }>;
  };
  rulesComplete: boolean;
  warnings: string[];
};
type GroupData = {
  venue: MultiOutcomeAssessmentInput['venue'];
  network: string;
  groupId: string;
  title: string;
  category: string | null;
  fetchedAt: string;
  groupSemanticsVerified: boolean;
  expectedCandidates: number | null;
  candidateSetComplete: boolean;
  candidates: Candidate[];
  sourceUrls: string[];
  groupWarnings: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function probability(value: number | null): number | null {
  return value !== null && value >= 0 && value <= 1 ? value : null;
}

function midpoint(bid: number | null, ask: number | null): number | null {
  if (bid === null || ask === null || bid < 0 || ask > 1 || bid > ask) return null;
  return (bid + ask) / 2;
}

function iso(value: unknown): string | null {
  const date = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function httpsSource(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function marketName(market: NormalizedPolymarketMarket): string {
  return market.groupItemTitle?.trim() || market.question.trim();
}

function polymarketCandidate(market: NormalizedPolymarketMarket): Candidate {
  const yes = market.outcomes.find((outcome) => outcome.name.toLowerCase() === 'yes');
  const no = market.outcomes.find((outcome) => outcome.name.toLowerCase() === 'no');
  return {
    id: market.id,
    name: marketName(market),
    lifecycle:
      market.active === true && market.closed === false
        ? 'open'
        : market.closed === true || market.active === false
          ? 'closed'
          : 'unknown',
    yesBid: null,
    yesAsk: null,
    noBid: null,
    noAsk: null,
    yesPrice: null,
    noPrice: null,
    quoteSource: 'polymarket-clob-batch-books',
    observedAt: null,
    volume24h: market.volume24hr,
    rules: {
      primary: market.description.trim() || null,
      secondary: null,
      sources: [
        { name: 'Polymarket resolution source', url: httpsSource(market.resolutionSource) },
      ],
    },
    rulesComplete:
      Boolean(market.description.trim()) && Boolean(httpsSource(market.resolutionSource)),
    warnings: [
      ...(market.outcomes.length !== 2 || !yes || !no ? ['binary yes/no tokens unavailable'] : []),
      ...(!market.groupItemTitle?.trim()
        ? ['group item title is missing; market question is used as the label']
        : []),
    ],
  };
}

async function assessPolymarketGroup(input: MultiOutcomeAssessmentInput): Promise<GroupData> {
  const event = await getPolymarketEventGroupBySlug(input.groupId);
  if (!event) throw new Error('Polymarket event was not found');
  const candidates = event.markets.map(polymarketCandidate);
  const groupWarnings: string[] = [];
  if (event.negativeRisk !== true)
    groupWarnings.push('event is not explicitly marked as a NegRisk group');
  if (event.normalizationFailures > 0)
    groupWarnings.push('one or more event markets could not be normalized');
  if (event.marketCount > MAX_GROUP_CANDIDATES)
    groupWarnings.push('event exceeds the 100-candidate assessment bound');
  if (event.active !== true || event.closed !== false)
    groupWarnings.push('event is not active and open');

  const assessable = candidates.slice(0, MAX_GROUP_CANDIDATES);
  const requestedAssets = new Set<string>();
  for (const market of event.markets.slice(0, MAX_GROUP_CANDIDATES)) {
    for (const outcome of market.outcomes)
      if (outcome.assetId) requestedAssets.add(outcome.assetId);
  }
  const books = new Map<string, PolymarketBatchBook | null>();
  const assetIds = [...requestedAssets];
  if (assetIds.length > 202)
    groupWarnings.push('event token count exceeds the bounded batch-book capacity');
  // At most three public batch requests cover the group bound, without per-token fanout.
  const bookBatches = await Promise.all(
    Array.from({ length: Math.ceil(Math.min(assetIds.length, 202) / 100) }, (_, index) =>
      getPolymarketOrderBooks(assetIds.slice(index * 100, (index + 1) * 100))
    )
  );
  for (const batch of bookBatches) for (const [assetId, book] of batch) books.set(assetId, book);
  const byId = new Map(
    event.markets.slice(0, MAX_GROUP_CANDIDATES).map((market) => [market.id, market])
  );
  for (const candidate of assessable) {
    const market = byId.get(candidate.id);
    const yesAsset = market?.outcomes.find(
      (outcome) => outcome.name.toLowerCase() === 'yes'
    )?.assetId;
    const noAsset = market?.outcomes.find(
      (outcome) => outcome.name.toLowerCase() === 'no'
    )?.assetId;
    const yesBook = yesAsset ? books.get(yesAsset) : null;
    const noBook = noAsset ? books.get(noAsset) : null;
    if (yesBook) {
      candidate.yesBid = yesBook.bid?.price ?? null;
      candidate.yesAsk = yesBook.ask?.price ?? null;
      candidate.yesPrice = midpoint(candidate.yesBid, candidate.yesAsk);
      candidate.observedAt = iso(yesBook.timestamp);
    }
    if (noBook) {
      candidate.noBid = noBook.bid?.price ?? null;
      candidate.noAsk = noBook.ask?.price ?? null;
      candidate.noPrice = midpoint(candidate.noBid, candidate.noAsk);
      candidate.observedAt =
        candidate.observedAt && noBook.timestamp
          ? new Date(Math.max(Date.parse(candidate.observedAt), noBook.timestamp)).toISOString()
          : (candidate.observedAt ?? iso(noBook.timestamp));
    }
    if (!yesBook || !noBook) candidate.warnings.push('one or both outcome books are unavailable');
  }
  return {
    venue: 'polymarket',
    network: 'polygon-mainnet',
    groupId: event.slug,
    title: event.title,
    category: event.category,
    fetchedAt: event.fetchedAt,
    groupSemanticsVerified: event.negativeRisk === true,
    expectedCandidates: event.marketCount,
    candidateSetComplete:
      event.marketCount === event.markets.length &&
      event.normalizationFailures === 0 &&
      event.marketCount <= MAX_GROUP_CANDIDATES,
    candidates: assessable,
    sourceUrls: [
      `https://gamma-api.polymarket.com/events/slug/${encodeURIComponent(event.slug)}`,
      'https://clob.polymarket.com/books',
    ],
    groupWarnings,
  };
}

function kalshiCandidate(
  market: KalshiMarket,
  sources: Array<{ name: string | null; url: string | null }>
): Candidate {
  const yesBid = probability(market.yesBid ?? (market.noAsk === null ? null : 1 - market.noAsk));
  const yesAsk = probability(market.yesAsk ?? (market.noBid === null ? null : 1 - market.noBid));
  const yesPrice = midpoint(yesBid, yesAsk);
  return {
    id: market.ticker,
    name: market.subtitle?.trim() || market.title,
    lifecycle: ['active', 'open'].includes(market.status)
      ? 'open'
      : market.result
        ? 'settled'
        : 'closed',
    yesBid,
    yesAsk,
    noBid: probability(market.noBid),
    noAsk: probability(market.noAsk),
    yesPrice,
    noPrice: yesPrice === null ? null : 1 - yesPrice,
    quoteSource: 'kalshi-event-market-snapshot',
    observedAt: null,
    volume24h: market.volume24h,
    rules: {
      primary: market.rulesPrimary,
      secondary: market.rulesSecondary,
      sources,
    },
    rulesComplete:
      Boolean(market.rulesPrimary?.trim()) && sources.some((source) => Boolean(source.url)),
    warnings: [],
  };
}

async function assessKalshiGroup(input: MultiOutcomeAssessmentInput): Promise<GroupData> {
  const event = await fetchKalshiEvent(input.groupId);
  if (!event) throw new Error('Kalshi event was not found');
  const markets = event.markets.slice(0, MAX_GROUP_CANDIDATES);
  const candidates = markets.map((market) => kalshiCandidate(market, event.settlementSources));
  const groupWarnings: string[] = [];
  if (event.mutuallyExclusive !== true)
    groupWarnings.push('Kalshi event is not declared mutually exclusive');
  if (event.markets.length < 2) groupWarnings.push('event has fewer than two candidate markets');
  if (event.markets.length > MAX_GROUP_CANDIDATES)
    groupWarnings.push('event exceeds the 100-candidate assessment bound');
  if (event.markets.some((market) => market.marketType !== 'binary'))
    groupWarnings.push('event contains a non-binary market');
  const names = new Set(candidates.map((candidate) => candidate.name.toLocaleLowerCase('en-US')));
  if (names.size !== candidates.length) groupWarnings.push('candidate labels are not unique');
  return {
    venue: 'kalshi',
    network: 'kalshi-mainnet',
    groupId: event.eventTicker,
    title: event.title,
    category: event.category,
    fetchedAt: new Date().toISOString(),
    groupSemanticsVerified: event.mutuallyExclusive === true,
    expectedCandidates: event.markets.length,
    candidateSetComplete:
      event.markets.length === markets.length && event.markets.length <= MAX_GROUP_CANDIDATES,
    candidates,
    sourceUrls: [`${DEFAULT_KALSHI_BASE_URL}/events/${encodeURIComponent(event.eventTicker)}`],
    groupWarnings,
  };
}

type Hip4ProtocolId =
  | typeof HYPERLIQUID_HIP4_PROTOCOL_ID
  | typeof HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;

function hyperliquidInfoUrl(protocolId: Hip4ProtocolId): string {
  return protocolId === HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
    ? HYPERLIQUID_HIP4_MAINNET_INFO_URL
    : HYPERLIQUID_HIP4_INFO_URL;
}

async function hyperliquidInfo(
  protocolId: Hip4ProtocolId,
  body: Record<string, unknown>,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {}
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_INFO_RESPONSE_BYTES;
  const response = await fetch(hyperliquidInfoUrl(protocolId), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Hyperliquid info API returned ${response.status}`);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxResponseBytes)
    throw new Error('Hyperliquid info response exceeds the size bound');
  const text = await readBoundedResponseText(response, maxResponseBytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Hyperliquid info API returned invalid JSON');
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes)
      throw new Error('Hyperliquid info response exceeds the size bound');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Hyperliquid info response exceeds the size bound');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type Hip4BookQuote = { bid: number; ask: number; mid: number; time: number };

function parseHip4BookQuote(value: unknown, coin: string): Hip4BookQuote | null {
  if (
    !isRecord(value) ||
    value.coin !== coin ||
    !Array.isArray(value.levels) ||
    value.levels.length !== 2 ||
    !Array.isArray(value.levels[0]) ||
    !Array.isArray(value.levels[1]) ||
    value.levels[0].length > MAX_HIP4_BOOK_LEVELS ||
    value.levels[1].length > MAX_HIP4_BOOK_LEVELS
  )
    return null;

  const parseLevels = (levels: unknown[], side: 'bid' | 'ask'): number[] | null => {
    const prices: number[] = [];
    for (const level of levels) {
      if (!isRecord(level)) return null;
      const price = probability(finite(level.px));
      const size = finite(level.sz);
      if (price === null || price <= 0 || size === null || size <= 0) return null;
      const previous = prices.at(-1);
      if (previous !== undefined && (side === 'bid' ? price >= previous : price <= previous))
        return null;
      prices.push(price);
    }
    return prices;
  };

  const bids = parseLevels(value.levels[0], 'bid');
  const asks = parseLevels(value.levels[1], 'ask');
  const time = finite(value.time);
  const bid = bids?.[0];
  const ask = asks?.[0];
  if (
    bid === undefined ||
    ask === undefined ||
    bid > ask ||
    time === null ||
    !Number.isSafeInteger(time) ||
    time < 1
  )
    return null;
  return { bid, ask, mid: (bid + ask) / 2, time };
}

async function mapBounded<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, values.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= values.length) return;
        results[index] = await mapper(values[index]!);
      }
    })
  );
  return results;
}

function positiveId(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 1_000_000_000
    ? value
    : null;
}

function questionId(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000
    ? value
    : null;
}

function templateFields(value: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const part of value.split('|')) {
    const index = part.indexOf(':');
    if (index <= 0) return null;
    const key = part.slice(0, index).trim();
    const fieldValue = part.slice(index + 1).trim();
    if (!key || !fieldValue || key.length > 100 || fieldValue.length > 512 || fields.has(key))
      return null;
    fields.set(key, fieldValue);
  }
  return fields;
}

function hip4DisplayName(raw: Record<string, unknown>, fallback: boolean): string {
  if (fallback) return 'Other / fallback';
  const fields = typeof raw.description === 'string' ? templateFields(raw.description) : null;
  const values = fields ? [...fields.values()] : [];
  return values.length > 0
    ? values.join(' · ')
    : String(raw.name ?? `Outcome ${String(raw.outcome)}`);
}

type Hip4QuestionRecord = {
  question: number;
  name: string;
  fallbackOutcome: number;
  namedOutcomes: number[];
  settledNamedOutcomes: number[];
};

function parseHip4Question(value: unknown): Hip4QuestionRecord | null {
  if (!isRecord(value)) return null;
  const question = questionId(value.question);
  const fallbackOutcome = positiveId(value.fallbackOutcome);
  if (
    question === null ||
    fallbackOutcome === null ||
    typeof value.name !== 'string' ||
    value.name.length > 200 ||
    !Array.isArray(value.namedOutcomes) ||
    value.namedOutcomes.length < 1 ||
    value.namedOutcomes.length > 100 ||
    !Array.isArray(value.settledNamedOutcomes) ||
    value.settledNamedOutcomes.length > 100
  )
    return null;
  const namedOutcomes = value.namedOutcomes.map(positiveId);
  const settledNamedOutcomes = value.settledNamedOutcomes.map(positiveId);
  if (
    namedOutcomes.some((id) => id === null) ||
    settledNamedOutcomes.some((id) => id === null) ||
    new Set(namedOutcomes).size !== namedOutcomes.length ||
    new Set(settledNamedOutcomes).size !== settledNamedOutcomes.length ||
    namedOutcomes.includes(fallbackOutcome)
  )
    return null;
  return {
    question,
    name: value.name,
    fallbackOutcome,
    namedOutcomes: namedOutcomes as number[],
    settledNamedOutcomes: settledNamedOutcomes as number[],
  };
}

function parseHip4Templates(
  value: unknown
): Map<string, { role: string; parent: string | null }> | null {
  if (!Array.isArray(value) || value.length > MAX_HYPERLIQUID_TEMPLATES) return null;
  const result = new Map<string, { role: string; parent: string | null }>();
  for (const row of value) {
    if (!isRecord(row) || typeof row.id !== 'string' || row.id.length > 100) return null;
    let role = '';
    let parent: string | null = null;
    if (row.role === 'question') role = 'question';
    else if (
      isRecord(row.role) &&
      isRecord(row.role.questionOutcome) &&
      typeof row.role.questionOutcome.parent === 'string'
    ) {
      role = 'questionOutcome';
      parent = row.role.questionOutcome.parent;
    } else if (isRecord(row.role) && isRecord(row.role.standaloneOutcome))
      role = 'standaloneOutcome';
    else return null;
    if (result.has(row.id)) return null;
    result.set(row.id, { role, parent });
  }
  return result;
}

function hip4ContextMap(value: unknown): Map<string, { volume: number | null }> {
  const output = new Map<string, { volume: number | null }>();
  if (!Array.isArray(value) || value.length < 2 || !Array.isArray(value[1])) return output;
  for (const entry of value[1]) {
    if (!isRecord(entry) || typeof entry.coin !== 'string' || !/^#\d{1,12}$/.test(entry.coin))
      continue;
    const volume = finite(entry.dayNtlVlm);
    output.set(entry.coin, { volume: volume !== null && volume >= 0 ? volume : null });
  }
  return output;
}

async function assessHyperliquidQuestion(input: MultiOutcomeAssessmentInput): Promise<GroupData> {
  const protocolId =
    input.network === 'testnet'
      ? HYPERLIQUID_HIP4_PROTOCOL_ID
      : HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;
  const questionId = Number(input.groupId);
  const [metadataValue, templatesValue, contextsValue] = await Promise.all([
    hyperliquidInfo(protocolId, { type: 'outcomeMeta' }),
    hyperliquidInfo(protocolId, { type: 'outcomeTemplates' }),
    hyperliquidInfo(protocolId, { type: 'spotMetaAndAssetCtxs' }),
  ]);
  if (
    !isRecord(metadataValue) ||
    !Array.isArray(metadataValue.outcomes) ||
    metadataValue.outcomes.length > MAX_HYPERLIQUID_OUTCOMES ||
    !Array.isArray(metadataValue.questions) ||
    metadataValue.questions.length > MAX_HYPERLIQUID_OUTCOMES
  )
    throw new Error('Hyperliquid returned invalid HIP-4 question metadata');
  const rawQuestions = metadataValue.questions.map(parseHip4Question);
  if (rawQuestions.some((question) => question === null))
    throw new Error('Hyperliquid question metadata is malformed');
  const question = (rawQuestions as Hip4QuestionRecord[]).find(
    (row) => row.question === questionId
  );
  if (!question) throw new Error('Hyperliquid HIP-4 question was not found');
  const templates = parseHip4Templates(templatesValue);
  const outcomes = new Map<number, Record<string, unknown>>();
  for (const raw of metadataValue.outcomes) {
    if (!isRecord(raw)) throw new Error('Hyperliquid returned malformed HIP-4 outcome metadata');
    const outcome = positiveId(raw.outcome);
    if (
      outcome === null ||
      typeof raw.name !== 'string' ||
      raw.name.length > 200 ||
      typeof raw.description !== 'string' ||
      raw.description.length > 2_000 ||
      !Array.isArray(raw.sideSpecs) ||
      raw.sideSpecs.length !== 2 ||
      raw.sideSpecs.some(
        (side) => !isRecord(side) || typeof side.name !== 'string' || side.name.length > 100
      ) ||
      outcomes.has(outcome)
    )
      throw new Error('Hyperliquid returned invalid or duplicate HIP-4 outcomes');
    outcomes.set(outcome, raw);
  }
  const contexts = hip4ContextMap(contextsValue);
  const questionTemplateId = question.name.replace(/^template:/, '');
  const questionTemplate = templates?.get(questionTemplateId);
  const groupWarnings: string[] = [];
  if (!templates || questionTemplate?.role !== 'question')
    groupWarnings.push('question template role could not be verified');
  const settledIds = new Set(question.settledNamedOutcomes);
  const expectedIds = [...question.namedOutcomes, question.fallbackOutcome];
  const quoteIds = expectedIds
    .filter((outcomeId) => !settledIds.has(outcomeId) && outcomes.has(outcomeId))
    .slice(0, MAX_HIP4_GROUP_QUOTE_CANDIDATES);
  if (
    expectedIds.filter((outcomeId) => !settledIds.has(outcomeId)).length >
    MAX_HIP4_GROUP_QUOTE_CANDIDATES
  )
    groupWarnings.push(
      `HIP-4 per-outcome L2 quote acquisition is capped at ${MAX_HIP4_GROUP_QUOTE_CANDIDATES} outcomes per assessment`
    );

  const quoteRequests = quoteIds.flatMap((outcomeId) => {
    const side0 = 10 * outcomeId;
    return [
      { outcomeId, side: 0 as const, coin: `#${side0}` },
      { outcomeId, side: 1 as const, coin: `#${side0 + 1}` },
    ];
  });
  const quoteResults = await mapBounded(
    quoteRequests,
    MAX_HIP4_GROUP_QUOTE_CONCURRENCY,
    async ({ coin }) => {
      try {
        const value = await hyperliquidInfo(
          protocolId,
          { type: 'l2Book', coin },
          {
            timeoutMs: HIP4_GROUP_QUOTE_TIMEOUT_MS,
            maxResponseBytes: MAX_HIP4_GROUP_QUOTE_RESPONSE_BYTES,
          }
        );
        return parseHip4BookQuote(value, coin);
      } catch {
        return null;
      }
    }
  );
  const quotes = new Map<number, [Hip4BookQuote | null, Hip4BookQuote | null]>();
  quoteRequests.forEach(({ outcomeId, side }, index) => {
    const current = quotes.get(outcomeId) ?? [null, null];
    current[side] = quoteResults[index] ?? null;
    quotes.set(outcomeId, current);
  });

  const candidates: Candidate[] = expectedIds.map((outcomeId) => {
    const raw = outcomes.get(outcomeId);
    const isFallback = outcomeId === question.fallbackOutcome;
    const settled = settledIds.has(outcomeId);
    if (!raw) {
      return {
        id: String(outcomeId),
        name: isFallback ? 'Other / fallback' : `Unavailable outcome ${outcomeId}`,
        lifecycle: settled ? 'settled' : 'unknown',
        yesBid: null,
        yesAsk: null,
        noBid: null,
        noAsk: null,
        yesPrice: settled ? 0 : null,
        noPrice: settled ? 1 : null,
        quoteSource: settled
          ? 'hyperliquid-settled-named-outcome'
          : 'hyperliquid-info-l2Book-unavailable',
        observedAt: null,
        volume24h: null,
        rules: {
          primary: null,
          secondary: null,
          sources: [
            {
              name: 'Hyperliquid HIP-4 template',
              url: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/hip-4-deployer-actions',
            },
          ],
        },
        rulesComplete: false,
        warnings: ['outcome metadata or live quote is unavailable'],
      };
    }
    const templateId =
      typeof raw.name === 'string' && raw.name.startsWith('template:')
        ? raw.name.slice('template:'.length)
        : null;
    const template = templateId ? templates?.get(templateId) : undefined;
    const fields = typeof raw.description === 'string' ? templateFields(raw.description) : null;
    const templateValid =
      isFallback ||
      Boolean(
        template &&
        template.role === 'questionOutcome' &&
        template.parent === questionTemplateId &&
        fields
      );
    if (!templateValid)
      groupWarnings.push(`outcome ${outcomeId} template does not match its question`);
    const coin = `#${10 * outcomeId}`;
    const context = contexts.get(coin);
    const [yesQuote, noQuote] = quotes.get(outcomeId) ?? [null, null];
    const quoteAvailable = !settled && yesQuote !== null && noQuote !== null;
    const yesPrice = settled ? 0 : quoteAvailable ? yesQuote.mid : null;
    return {
      id: String(outcomeId),
      name: hip4DisplayName(raw, isFallback),
      lifecycle: settled ? 'settled' : 'open',
      yesBid: quoteAvailable ? yesQuote.bid : null,
      yesAsk: quoteAvailable ? yesQuote.ask : null,
      noBid: quoteAvailable ? noQuote.bid : null,
      noAsk: quoteAvailable ? noQuote.ask : null,
      yesPrice,
      noPrice: settled ? 1 : quoteAvailable ? noQuote.mid : null,
      quoteSource: settled
        ? 'hyperliquid-settled-named-outcome'
        : quoteAvailable
          ? 'hyperliquid-info-l2Book'
          : 'hyperliquid-info-l2Book-unavailable',
      observedAt: quoteAvailable
        ? new Date(Math.min(yesQuote.time, noQuote.time)).toISOString()
        : null,
      volume24h: context?.volume ?? null,
      rules: {
        primary: typeof raw.description === 'string' ? raw.description : null,
        secondary: typeof raw.name === 'string' ? raw.name : null,
        sources: [
          {
            name: 'Hyperliquid HIP-4 outcome template',
            url: 'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/hip-4-deployer-actions',
          },
        ],
      },
      rulesComplete: templateValid && fields !== null,
      warnings: [
        ...(!settled && !quoteAvailable
          ? ['per-outcome L2 quote is unavailable, invalid, or outside the acquisition bound']
          : []),
      ],
    };
  });
  if (question.settledNamedOutcomes.some((id) => !question.namedOutcomes.includes(id))) {
    groupWarnings.push('settled outcomes are not represented in the named candidate list');
  }
  if (candidates.length > MAX_GROUP_CANDIDATES)
    groupWarnings.push('question exceeds the 100-candidate assessment bound');
  return {
    venue: 'hyperliquid_hip4',
    network: input.network === 'testnet' ? 'hyperliquid-testnet' : 'hyperliquid-mainnet',
    groupId: String(question.question),
    title: question.name,
    category: null,
    fetchedAt: new Date().toISOString(),
    groupSemanticsVerified: Boolean(questionTemplate && questionTemplate.role === 'question'),
    expectedCandidates: expectedIds.length,
    candidateSetComplete:
      expectedIds.length >= 2 &&
      expectedIds.length <= MAX_GROUP_CANDIDATES &&
      candidates.every((candidate) => candidate.lifecycle !== 'unknown') &&
      !groupWarnings.some((warning) => warning.includes('settled outcomes are not represented')),
    candidates: candidates.slice(0, MAX_GROUP_CANDIDATES),
    sourceUrls: [
      `${hyperliquidInfoUrl(protocolId)} (outcomeMeta)`,
      `${hyperliquidInfoUrl(protocolId)} (spotMetaAndAssetCtxs)`,
      `${hyperliquidInfoUrl(protocolId)} (l2Book; up to ${MAX_HIP4_GROUP_QUOTE_CANDIDATES} outcomes)`,
      'https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/hip-4-deployer-actions',
    ],
    groupWarnings,
  };
}

function assessGroupCoverage(
  data: GroupData,
  reasons: string[]
): { complete: boolean; checks: Check[] } {
  const checks: Check[] = [];
  const uniqueIds = new Set(data.candidates.map((candidate) => candidate.id));
  const uniqueNames = new Set(
    data.candidates.map((candidate) => candidate.name.trim().toLocaleLowerCase('en-US'))
  );
  const complete =
    data.candidateSetComplete &&
    data.candidates.length >= 2 &&
    uniqueIds.size === data.candidates.length &&
    uniqueNames.size === data.candidates.length;
  checks.push({
    id: 'group-definition',
    status: data.groupSemanticsVerified ? 'pass' : 'block',
    detail: data.groupSemanticsVerified
      ? 'Venue metadata identifies a mutually exclusive outcome group.'
      : 'The venue does not provide a verified mutually exclusive group definition.',
  });
  if (!data.groupSemanticsVerified)
    reasons.push('mutually exclusive group semantics are unverified');
  checks.push({
    id: 'candidate-coverage',
    status: complete ? 'pass' : 'block',
    detail: complete
      ? `All ${data.candidates.length} candidates in the venue group are represented.`
      : `Candidate coverage is incomplete or ambiguous (${data.candidates.length} observed, ${data.expectedCandidates ?? 'unknown'} expected).`,
  });
  if (!complete)
    reasons.push('candidate set is incomplete, ambiguous, or exceeds the assessment bound');
  return { complete, checks };
}

function assessGroupLifecycleAndRules(data: GroupData, reasons: string[]): Check[] {
  const checks: Check[] = [];
  const lifecycleValid =
    data.candidates.length > 0 &&
    data.candidates.every(
      (candidate) => candidate.lifecycle === 'open' || candidate.lifecycle === 'settled'
    );
  const settledCandidates = data.candidates.filter(
    (candidate) => candidate.lifecycle === 'settled'
  ).length;
  checks.push({
    id: 'market-lifecycle',
    status: lifecycleValid ? 'pass' : 'block',
    detail: lifecycleValid
      ? settledCandidates > 0
        ? `${settledCandidates} candidates are explicitly settled; all remaining candidates are open.`
        : 'Every candidate is currently reported as open.'
      : 'At least one candidate is closed or missing from the live market catalog.',
  });
  if (!lifecycleValid) reasons.push('one or more candidate markets are not currently open');

  const hasRuleText =
    data.candidates.length > 0 &&
    data.candidates.every((candidate) =>
      Boolean(candidate.rules.primary?.trim() || candidate.rules.secondary?.trim())
    );
  const allRuleSources =
    data.candidates.length > 0 &&
    data.candidates.every((candidate) =>
      candidate.rules.sources.some((source) => Boolean(httpsSource(source.url)))
    );
  const rulesComplete =
    hasRuleText && allRuleSources && data.candidates.every((candidate) => candidate.rulesComplete);
  checks.push({
    id: 'rules-and-resolution-source',
    status: rulesComplete ? 'pass' : 'caution',
    detail: rulesComplete
      ? 'Each candidate carries venue rule text and a resolution/template source.'
      : 'Rule or resolution metadata is incomplete; this assessment does not independently determine event outcomes.',
  });
  if (!rulesComplete) reasons.push('rule or resolution-source metadata is incomplete');
  return checks;
}

function assessGroupQuotes(
  data: GroupData,
  reasons: string[]
): { checks: Check[]; sum: number | null } {
  const checks: Check[] = [];
  const quoteComplete =
    data.candidates.length > 0 && data.candidates.every((candidate) => candidate.yesPrice !== null);
  const timestamps = data.candidates.map((candidate) => candidate.observedAt);
  const timestamped = quoteComplete && timestamps.every((value) => value !== null);
  const stale =
    timestamped &&
    timestamps.some((value) => {
      const age = Date.now() - Date.parse(value!);
      return age < -60_000 || age > MAX_QUOTE_AGE_MS;
    });
  checks.push({
    id: 'quote-freshness',
    status: stale ? 'block' : timestamped ? 'pass' : 'caution',
    detail: stale
      ? 'At least one quote is older than the 30-second freshness window.'
      : timestamped
        ? 'Every candidate quote has a timestamp within the 30-second freshness window.'
        : 'The venue response does not expose a verifiable timestamp for every candidate quote.',
  });
  if (stale) reasons.push('one or more outcome quotes are stale');
  else if (!timestamped)
    reasons.push('quote timestamps are unavailable for one or more candidates');

  const quoteIntegrity = data.candidates.every((candidate) => {
    if (candidate.yesPrice === null || candidate.yesPrice < 0 || candidate.yesPrice > 1)
      return false;
    if (
      candidate.yesBid !== null &&
      candidate.yesAsk !== null &&
      candidate.yesBid > candidate.yesAsk
    )
      return false;
    if (candidate.noPrice !== null && Math.abs(candidate.yesPrice + candidate.noPrice - 1) > 0.1)
      return false;
    return true;
  });
  const wideSpread = data.candidates.some(
    (candidate) =>
      candidate.yesBid !== null &&
      candidate.yesAsk !== null &&
      candidate.yesAsk - candidate.yesBid > 0.15
  );
  checks.push({
    id: 'quote-integrity',
    status: !quoteComplete || !quoteIntegrity ? 'block' : wideSpread ? 'caution' : 'pass',
    detail:
      !quoteComplete || !quoteIntegrity
        ? 'One or more candidates lack a valid price or contain inconsistent Yes/No quotes.'
        : wideSpread
          ? 'At least one candidate has a Yes spread wider than 15 percentage points.'
          : 'Candidate prices are within the venue contract bounds and Yes/No pairs are consistent.',
  });
  if (!quoteComplete || !quoteIntegrity)
    reasons.push('one or more candidate quotes are missing or inconsistent');
  else if (wideSpread) reasons.push('one or more candidate spreads are wide');

  const sum = quoteComplete
    ? data.candidates.reduce((total, candidate) => total + candidate.yesPrice!, 0)
    : null;
  const sumValid = sum !== null && sum >= 0.9 && sum <= 1.1;
  checks.push({
    id: 'cross-outcome-pricing',
    status: sum === null ? 'caution' : sumValid ? 'pass' : 'caution',
    detail:
      sum === null
        ? 'The sum of candidate prices cannot be checked because one or more quotes are missing.'
        : sumValid
          ? `The sum of venue-implied candidate prices is ${sum.toFixed(4)}, within the 0.90–1.10 screening band.`
          : `The sum of venue-implied candidate prices is ${sum.toFixed(4)}, outside the 0.90–1.10 screening band.`,
  });
  if (sum !== null && !sumValid)
    reasons.push('candidate prices do not reconcile to an approximately exhaustive outcome group');
  if (sum === null) reasons.push('cross-outcome price reconciliation is unavailable');
  return { checks, sum };
}

function assessGroup(data: GroupData) {
  const reasons = [...data.groupWarnings];
  const coverage = assessGroupCoverage(data, reasons);
  const lifecycleAndRules = assessGroupLifecycleAndRules(data, reasons);
  const quotes = assessGroupQuotes(data, reasons);
  const checks: Check[] = [
    ...coverage.checks,
    ...lifecycleAndRules,
    ...quotes.checks,
    {
      id: 'execution-authority',
      status: 'pass',
      detail: 'This assessment is read-only and does not authorize or prepare a trade.',
    },
  ];
  const verdict = checks.some((check) => check.status === 'block')
    ? 'BLOCK'
    : checks.some((check) => check.status === 'caution')
      ? 'CAUTION'
      : 'ALLOW';
  return {
    schema: 'insight.multi-outcome-market-assessment.v1' as const,
    verdict,
    evaluatedAt: new Date().toISOString(),
    venue: data.venue,
    network: data.network,
    group: {
      id: data.groupId,
      title: data.title,
      category: data.category,
      semantics: 'mutually_exclusive_outcomes',
      expectedCandidates: data.expectedCandidates,
      observedCandidates: data.candidates.length,
      coverageComplete: coverage.complete,
    },
    candidates: data.candidates,
    marketPricing: {
      basis: 'venue_implied_contract_price',
      summedYesPrice: quotes.sum,
      interpretation:
        'Quoted contract prices only; Insight does not estimate the real-world probability of any outcome.',
    },
    sources: data.sourceUrls,
    checks,
    reasons: [...new Set(reasons)],
    scope: {
      oracleConsensus: 'not_applicable_to_event_markets',
      outcomeForecast: 'not_provided',
      settlementDetermination: 'not_performed',
      transactionAuthority: 'none',
      execution: 'not_performed',
    },
    disclosure:
      'This is a read-only assessment of market structure, candidate coverage, venue quotes, and rule-source availability. ALLOW is not a probability forecast, trade recommendation, or execution authorization.',
  };
}

export async function assessMultiOutcomeMarket(rawInput: MultiOutcomeAssessmentInput) {
  const input = MultiOutcomeAssessmentInputSchema.parse(rawInput);
  const group =
    input.venue === 'polymarket'
      ? await assessPolymarketGroup(input)
      : input.venue === 'kalshi'
        ? await assessKalshiGroup(input)
        : await assessHyperliquidQuestion(input);
  return assessGroup(group);
}

export async function discoverMultiOutcomeMarketGroups(rawInput: MultiOutcomeDiscoveryInput) {
  const input = MultiOutcomeDiscoveryInputSchema.parse(rawInput);
  if (input.venue === 'polymarket') {
    const result = await discoverPolymarketEvents({
      query: input.query,
      offset: 0,
      limit: Math.min(input.limit, 12),
    });
    const events = result.events
      .filter((event) => event.active === true && event.closed === false)
      .map((event) => {
        const marketCount = event.markets.length;
        const relationship = classifyPredictionMarketRelationship({
          venue: 'polymarket',
          marketCount,
          explicitlyExclusive: event.negativeRisk,
        });
        return {
          venue: 'polymarket' as const,
          network: 'polygon-mainnet',
          groupId: event.slug,
          title: event.title,
          category: event.category,
          candidateCount: marketCount,
          relationship,
          groupDefinition: relationship === 'mutually_exclusive' ? 'neg_risk' : null,
        };
      })
      .filter((event) => input.includeRelated || event.relationship === 'mutually_exclusive')
      .slice(0, input.limit);
    return {
      venue: input.venue,
      query: input.query,
      events,
      hasMore: result.hasMore,
      fetchedAt: result.fetchedAt,
    };
  }
  if (input.venue === 'kalshi') {
    const result = input.includeRelated
      ? await discoverKalshiEvents({
          query: input.query,
          limit: input.limit,
          cursor: input.cursor,
          exclusiveOnly: false,
        })
      : await discoverKalshiMutuallyExclusiveEvents({
          query: input.query,
          limit: input.limit,
          cursor: input.cursor,
        });
    const events = result.events.map((event) => {
      const marketCount: number | null =
        'marketCount' in event &&
        (event.marketCount === null || typeof event.marketCount === 'number')
          ? event.marketCount
          : null;
      const mutuallyExclusive: boolean | null =
        'mutuallyExclusive' in event &&
        (event.mutuallyExclusive === null || typeof event.mutuallyExclusive === 'boolean')
          ? event.mutuallyExclusive
          : true;
      const relationship = classifyPredictionMarketRelationship({
        venue: 'kalshi',
        marketCount,
        explicitlyExclusive: mutuallyExclusive,
      });
      return {
        venue: 'kalshi' as const,
        network: 'kalshi-mainnet',
        groupId: event.eventTicker,
        title: event.title,
        category: event.category,
        candidateCount: marketCount,
        relationship,
        groupDefinition: relationship === 'mutually_exclusive' ? 'kalshi_mutually_exclusive' : null,
      };
    });
    return {
      venue: input.venue,
      query: input.query,
      events,
      scanned: result.scanned,
      nextCursor: result.nextCursor,
      hasMore: Boolean(result.nextCursor),
      fetchedAt: new Date().toISOString(),
    };
  }
  const protocolId =
    input.network === 'testnet'
      ? HYPERLIQUID_HIP4_PROTOCOL_ID
      : HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID;
  const [value, templateValue] = await Promise.all([
    hyperliquidInfo(protocolId, { type: 'outcomeMeta' }),
    hyperliquidInfo(protocolId, { type: 'outcomeTemplates' }),
  ]);
  if (
    !isRecord(value) ||
    !Array.isArray(value.questions) ||
    value.questions.length > MAX_HYPERLIQUID_OUTCOMES ||
    !Array.isArray(value.outcomes) ||
    value.outcomes.length > MAX_HYPERLIQUID_OUTCOMES
  ) {
    throw new Error('Hyperliquid returned invalid HIP-4 question metadata');
  }
  const templates = parseHip4Templates(templateValue);
  if (!templates) throw new Error('Hyperliquid returned invalid HIP-4 outcome templates');
  const outcomeMap = new Map<number, Record<string, unknown>>();
  for (const raw of value.outcomes) {
    if (!isRecord(raw)) throw new Error('Hyperliquid returned malformed HIP-4 outcome metadata');
    const id = positiveId(raw.outcome);
    if (
      id === null ||
      typeof raw.name !== 'string' ||
      raw.name.length > 200 ||
      typeof raw.description !== 'string' ||
      raw.description.length > 2_000 ||
      outcomeMap.has(id)
    )
      throw new Error('Hyperliquid returned invalid or duplicate HIP-4 outcome metadata');
    outcomeMap.set(id, raw);
  }
  const needle = input.query.toLocaleLowerCase('en-US');
  const questions = value.questions
    .map(parseHip4Question)
    .filter((question): question is Hip4QuestionRecord => question !== null);
  const questionOutcomeIds = new Set<number>();
  for (const question of questions) {
    for (const outcomeId of [...question.namedOutcomes, question.fallbackOutcome])
      questionOutcomeIds.add(outcomeId);
  }
  const questionEvents = questions.flatMap((question) => {
    const namedLabels = question.namedOutcomes.map((id) => {
      const outcome = outcomeMap.get(id);
      return outcome ? hip4DisplayName(outcome, false) : `Unavailable outcome ${id}`;
    });
    const fallback = outcomeMap.get(question.fallbackOutcome);
    const labels = [
      ...namedLabels,
      fallback ? 'Other / fallback' : 'Other / fallback metadata unavailable',
    ];
    const missing = labels.filter(
      (label) => label.startsWith('Unavailable') || label.includes('metadata unavailable')
    ).length;
    if (!`${question.name} ${labels.join(' ')}`.toLocaleLowerCase('en-US').includes(needle))
      return [];
    return [
      {
        venue: 'hyperliquid_hip4' as const,
        network: input.network === 'testnet' ? 'hyperliquid-testnet' : 'hyperliquid-mainnet',
        groupId: String(question.question),
        title: question.name,
        category: null,
        candidateCount: question.namedOutcomes.length + 1,
        relationship: 'mutually_exclusive' as const,
        candidates: labels,
        groupDefinition: 'hip4_question_including_fallback' as const,
        missingOutcomeMetadata: missing,
      },
    ];
  });
  const standaloneEvents = [...outcomeMap.entries()].flatMap(([outcomeId, outcome]) => {
    if (questionOutcomeIds.has(outcomeId)) return [];
    const templateId =
      typeof outcome.name === 'string' && outcome.name.startsWith('template:')
        ? outcome.name.slice('template:'.length)
        : '';
    if (templates.get(templateId)?.role !== 'standaloneOutcome') return [];
    const title = `${hip4DisplayName(outcome, false)} · #${outcomeId}`;
    if (
      !`${title} ${String(outcome.description ?? '')}`.toLocaleLowerCase('en-US').includes(needle)
    )
      return [];
    return [
      {
        venue: 'hyperliquid_hip4' as const,
        network: input.network === 'testnet' ? 'hyperliquid-testnet' : 'hyperliquid-mainnet',
        groupId: String(outcomeId),
        title,
        category: null,
        candidateCount: 1,
        relationship: 'single_market' as const,
        groupDefinition: null,
      },
    ];
  });
  const matching = [...questionEvents, ...standaloneEvents];
  const offset = input.cursor === undefined ? 0 : Number(input.cursor);
  const events = matching.slice(offset, offset + input.limit);
  const hasMore = offset + input.limit < matching.length;
  return {
    venue: input.venue,
    network: input.network === 'testnet' ? 'hyperliquid-testnet' : 'hyperliquid-mainnet',
    query: input.query,
    events,
    hasMore,
    ...(hasMore ? { nextCursor: String(offset + input.limit) } : {}),
    fetchedAt: new Date().toISOString(),
  };
}
