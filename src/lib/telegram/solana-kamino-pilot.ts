import { keccak256, toHex } from 'viem';
import { z } from 'zod';

import { getRpcEndpoints } from '@/lib/execution/rpcEndpoints';

import { RETRY_429_BACKOFF_MS } from './http-replay-primitives.ts';
import { SOLANA_KAMINO_PILOT_IDENTITY } from './solana-kamino-identity.ts';

// Re-export for existing consumers; the value now lives in an alias-free module
// so evidence-contract.ts can import it from the Telegram Worker's native tests.
export { SOLANA_KAMINO_PILOT_IDENTITY } from './solana-kamino-identity.ts';
const KAMINO_MAINNET_PROGRAM = SOLANA_KAMINO_PILOT_IDENTITY.programId;
const SCOPE_MAINNET_PROGRAM = SOLANA_KAMINO_PILOT_IDENTITY.scopeProgramId;
const MAIN_MARKET = SOLANA_KAMINO_PILOT_IDENTITY.marketAddress;
const MAIN_USDC_RESERVE = SOLANA_KAMINO_PILOT_IDENTITY.reserveAddress;
const USDC_MINT = SOLANA_KAMINO_PILOT_IDENTITY.usdcMint;
const SPL_TOKEN_PROGRAM = SOLANA_KAMINO_PILOT_IDENTITY.tokenProgramId;
const MAINNET_GENESIS_HASH = SOLANA_KAMINO_PILOT_IDENTITY.genesisHash;
const MARKET_DISCRIMINATOR = 'f6723262489d1c78';
const RESERVE_DISCRIMINATOR = '2bf2ccca1af73b7f';
const ORACLE_PRICES_DISCRIMINATOR = '598076dd0648b492';
const ORACLE_MAPPINGS_DISCRIMINATOR = '28f46e50ffd6f3bc';
const MARKET_ID = `solana:${MAINNET_GENESIS_HASH}/kamino-lend:${MAIN_MARKET}:${MAIN_USDC_RESERVE}`;
const ASSET_ID = `solana:${MAINNET_GENESIS_HASH}/spl-token:${USDC_MINT}`;
const COINBASE_PRODUCT = 'USDC-USD';
const COINBASE_URL = 'https://api.coinbase.com/api/v3/brokerage/market/products';
const COINBASE_MARKET_ID = 'coinbase:spot:USDC-USD';
const RPC_TIMEOUT_MS = 6_000;
const REQUEST_BUDGET_MS = 12_000;
const MAX_RPC_RESPONSE_BYTES = 128 * 1_024;
const MAX_COINBASE_RESPONSE_BYTES = 24 * 1_024;
const MAX_PRICE_AGE_SECONDS = 60;
const MAX_PRICE_DEVIATION_PCT = 0.25;
const MAX_SLOT_AGE = 150;
const FIXED_SCALE = 1n << 60n;
const ZERO_PUBKEY = '1'.repeat(32);
const COINBASE_LIMIT = 5;
const COINBASE_REQUIRED_TRADES = 3;

const JsonRpcReplySchema = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.number().int().positive(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number().int(), message: z.string().max(1_000) })
      .strict()
      .optional(),
  })
  .strict();

const SolanaAccountSchema = z
  .object({
    owner: z.string().min(32).max(64),
    executable: z.boolean(),
    lamports: z.number().int().nonnegative(),
    data: z.tuple([z.string().max(100_000), z.literal('base64')]),
  })
  .passthrough();

const MultipleAccountsSchema = z
  .object({
    context: z.object({ slot: z.number().int().nonnegative() }).passthrough(),
    value: z.array(SolanaAccountSchema.nullable()).min(1).max(5),
  })
  .passthrough();

const CoinbaseTradeSchema = z
  .object({
    trade_id: z.string().min(1).max(128),
    product_id: z.literal(COINBASE_PRODUCT),
    price: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
    size: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/),
    time: z.string().datetime({ offset: true }),
  })
  .passthrough();

const CoinbaseResponseSchema = z
  .object({ trades: z.array(CoinbaseTradeSchema).max(COINBASE_LIMIT) })
  .passthrough();

const HashSchema = z.string().regex(/^0x[\da-f]{64}$/i);
const KaminoEvidencePayloadSchema = z
  .object({
    schema: z.literal('insight.kamino-main-usdc-evidence.v1'),
    market: z.literal(MAIN_MARKET),
    reserveAddress: z.literal(MAIN_USDC_RESERVE),
    mint: z.literal(USDC_MINT),
    slot: z.number().int().nonnegative(),
    replaySlot: z.number().int().nonnegative(),
    accountDigests: z
      .object({
        market: HashSchema,
        reserve: HashSchema,
        mint: HashSchema,
        scopePrices: HashSchema,
        scopeMappings: HashSchema,
      })
      .strict(),
    reserve: z
      .object({
        status: z.number().int(),
        emergencyMode: z.boolean(),
        ltvPct: z.number().int(),
        decimals: z.number().int(),
        depositLimit: z.string().regex(/^(0|[1-9][0-9]*)$/),
        availableAmount: z.string().regex(/^(0|[1-9][0-9]*)$/),
        borrowedAmountSf: z.string().regex(/^(0|[1-9][0-9]*)$/),
        marketPriceUsd: z.number().positive(),
        marketPriceUpdatedAt: z.number().int().nonnegative(),
        scopeFeed: z.string().min(32).max(64),
        scopePriceChain: z.array(z.number().int().nonnegative()).length(4),
        scopeTwapChain: z.array(z.number().int().nonnegative()).length(4),
        maxAgePriceSeconds: z.number().int().positive(),
      })
      .strict(),
    scope: z
      .object({
        mappingAccount: z.string().min(32).max(64),
        sourceAccount: z.string().min(32).max(64),
        priceType: z.number().int().positive(),
        frozen: z.literal(false),
        priceUsd: z.number().positive(),
        observedAt: z.number().int().nonnegative(),
        observedSlot: z.number().int().nonnegative(),
      })
      .strict(),
    benchmark: z
      .object({
        endpoint: z.string().url(),
        observedAt: z.string().datetime({ offset: true }),
        priceUsd: z.number().positive(),
        tradeCount: z.number().int().min(COINBASE_REQUIRED_TRADES).max(COINBASE_LIMIT),
        rawPayloadHash: HashSchema,
      })
      .strict(),
  })
  .strict();

const CoinbaseEvidencePayloadSchema = z
  .object({
    schema: z.literal('insight.coinbase-usdc-market-trades.v1'),
    productId: z.literal(COINBASE_PRODUCT),
    start: z.string().regex(/^(0|[1-9][0-9]*)$/),
    end: z.string().regex(/^(0|[1-9][0-9]*)$/),
    limit: z.literal(COINBASE_LIMIT),
    selectedTrades: z.array(CoinbaseTradeSchema).length(COINBASE_REQUIRED_TRADES),
  })
  .strict();

type FetchLike = typeof fetch;
type SourceEvidence = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;
type Account = z.infer<typeof SolanaAccountSchema>;

interface RpcSnapshot {
  slot: number;
  market: Account;
  reserve: Account;
  mint: Account;
  prices: Account;
  mappings: Account;
  accountDigests: Record<string, string>;
  replayPassed: boolean;
  replaySlot: number;
  reserveState: {
    decimals: number;
    availableAmount: bigint;
    borrowedAmount: bigint;
    depositLimit: bigint;
    marketPriceUsd: number;
    marketPriceUpdatedAt: number;
    reserveLastUpdateSlot: number;
    reserveLastUpdateTimestamp: number;
    reserveStale: boolean;
    reserveStatus: number;
    reserveEmergencyMode: boolean;
    loanToValuePct: number;
    priceMaxAgeSeconds: number;
    scopeFeed: string;
    priceChain: number[];
    scopeTwapChain: number[];
  };
  scopeState: {
    mappingAccount: string;
    sourceAccount: string;
    priceType: number;
    frozen: boolean;
    priceUsd: number;
    observedAt: number;
    observedSlot: number;
  };
}

interface CoinbaseBenchmark {
  endpoint: string;
  rawPayload: string;
  observedAt: string;
  retrievedAt: string;
  priceUsd: number;
  tradeCount: number;
  fresh: boolean;
}

export interface SolanaKaminoPilotResult {
  state: 'verified' | 'unavailable' | 'replay_incomplete' | 'stale' | 'conflict';
  slot: number | null;
  chainReadWindow: { startBlock: string | null; endBlock: string | null };
  marketPriceUsd: number | null;
  scopePriceUsd: number | null;
  benchmarkPriceUsd: number | null;
  remainingDepositCapacityUsd: number | null;
  verdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  reasons: string[];
  sourceEvidence: SourceEvidence[];
  limitations: string[];
}

export interface SolanaKaminoPilotDependencies {
  fetch?: FetchLike;
  rpcEndpoints?: readonly string[];
  now?: () => Date;
}

function bytesToBase58(bytes: Uint8Array): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = alphabet[remainder] + encoded;
    value /= 58n;
  }
  let leadingZeroes = 0;
  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) leadingZeroes += 1;
  return `${'1'.repeat(leadingZeroes)}${encoded}`;
}

function decodeBase64(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    throw new Error('KAMINO_ACCOUNT_BASE64_INVALID');
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function digestAccount(account: Account): string {
  return keccak256(toHex(decodeBase64(account.data[0])));
}

function readU8(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset >= data.length) throw new Error('KAMINO_ACCOUNT_LAYOUT_INVALID');
  return data[offset]!;
}

function readU16(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 2 > data.length) throw new Error('KAMINO_ACCOUNT_LAYOUT_INVALID');
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(offset, true);
}

function readU32(data: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 4 > data.length) throw new Error('KAMINO_ACCOUNT_LAYOUT_INVALID');
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset, true);
}

function readU64(data: Uint8Array, offset: number): bigint {
  if (offset < 0 || offset + 8 > data.length) throw new Error('KAMINO_ACCOUNT_LAYOUT_INVALID');
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

function readU128(data: Uint8Array, offset: number): bigint {
  return readU64(data, offset) | (readU64(data, offset + 8) << 64n);
}

function expectDiscriminator(data: Uint8Array, expectedHex: string, expectedLength: number) {
  if (data.byteLength !== expectedLength || toHex(data.subarray(0, 8)) !== `0x${expectedHex}`)
    throw new Error('KAMINO_ACCOUNT_IDENTITY_INVALID');
}

function parseMarket(data: Uint8Array) {
  expectDiscriminator(data, MARKET_DISCRIMINATOR, 4_664);
  const quote = new TextDecoder('utf-8', { fatal: true })
    .decode(data.subarray(88, 120))
    .replace(/\0+$/, '');
  if (quote !== 'USD' || readU8(data, 122) !== 0)
    throw new Error('KAMINO_MARKET_NOT_USD_OR_EMERGENCY');
}

function parseMint(data: Uint8Array) {
  if (data.byteLength !== 82 || readU8(data, 44) !== 6 || readU8(data, 45) !== 1)
    throw new Error('KAMINO_USDC_MINT_INVALID');
}

function parseReserve(data: Uint8Array): RpcSnapshot['reserveState'] {
  expectDiscriminator(data, RESERVE_DISCRIMINATOR, 8_624);
  const market = bytesToBase58(data.subarray(32, 64));
  const mint = bytesToBase58(data.subarray(128, 160));
  const tokenProgram = bytesToBase58(data.subarray(408, 440));
  const decimalsValue = readU64(data, 272);
  const priceUpdatedAt = readU64(data, 264);
  const priceRaw = readU128(data, 248);
  const maxAge = readU64(data, 5_096);
  const scopeFeed = bytesToBase58(data.subarray(5_112, 5_144));
  const priceChain = [0, 1, 2, 3].map((index) => readU16(data, 5_144 + index * 2));
  const scopeTwapChain = [0, 1, 2, 3].map((index) => readU16(data, 5_152 + index * 2));
  const hasSwitchboardOracle =
    bytesToBase58(data.subarray(5_160, 5_192)) !== ZERO_PUBKEY ||
    bytesToBase58(data.subarray(5_192, 5_224)) !== ZERO_PUBKEY;
  const hasPythOracle = bytesToBase58(data.subarray(5_224, 5_256)) !== ZERO_PUBKEY;
  if (
    market !== MAIN_MARKET ||
    mint !== USDC_MINT ||
    tokenProgram !== SPL_TOKEN_PROGRAM ||
    decimalsValue !== 6n ||
    priceRaw === 0n ||
    priceUpdatedAt > BigInt(Number.MAX_SAFE_INTEGER) ||
    maxAge === 0n ||
    maxAge > BigInt(Number.MAX_SAFE_INTEGER) ||
    scopeFeed === ZERO_PUBKEY ||
    hasSwitchboardOracle ||
    hasPythOracle ||
    scopeTwapChain.some((index) => index !== 65_535) ||
    priceChain.filter((index) => index !== 65_535).length !== 1
  ) {
    throw new Error('KAMINO_RESERVE_IDENTITY_INVALID');
  }
  const activeChainIndex = priceChain.find((index) => index !== 65_535)!;
  if (activeChainIndex >= 512) throw new Error('KAMINO_SCOPE_INDEX_INVALID');

  const reserveStatus = readU8(data, 4_856);
  const reserveEmergencyMode = readU8(data, 4_864) !== 0;
  const loanToValuePct = readU8(data, 4_872);
  const depositLimit = readU64(data, 5_016);
  const availableAmount = readU64(data, 224);
  const borrowedAmount = readU128(data, 232);
  const priceMaxAgeSeconds = Number(maxAge);
  if (reserveStatus !== 0 || reserveEmergencyMode || depositLimit === 0n)
    throw new Error('KAMINO_RESERVE_PAUSED_OR_LIMITED');
  return {
    decimals: Number(decimalsValue),
    availableAmount,
    borrowedAmount,
    depositLimit,
    marketPriceUsd: Number(priceRaw) / Number(FIXED_SCALE),
    marketPriceUpdatedAt: Number(priceUpdatedAt),
    reserveLastUpdateSlot: Number(readU64(data, 16)),
    reserveLastUpdateTimestamp: readU32(data, 28),
    reserveStale: readU8(data, 24) !== 0,
    reserveStatus,
    reserveEmergencyMode,
    loanToValuePct,
    priceMaxAgeSeconds,
    scopeFeed,
    priceChain,
    scopeTwapChain,
  };
}

function parseScopePrices(
  data: Uint8Array,
  expectedMappingAddress: string,
  index: number
): RpcSnapshot['scopeState'] {
  expectDiscriminator(data, ORACLE_PRICES_DISCRIMINATOR, 24_616);
  const mappingAccount = bytesToBase58(data.subarray(8, 40));
  if (mappingAccount !== expectedMappingAddress) throw new Error('KAMINO_SCOPE_MAPPING_MISMATCH');
  const entryOffset = 40 + index * 48;
  const value = readU64(data, entryOffset);
  const exponent = readU64(data, entryOffset + 8);
  const observedSlot = readU64(data, entryOffset + 16);
  const observedAt = readU64(data, entryOffset + 24);
  if (
    value === 0n ||
    exponent > 18n ||
    observedSlot > BigInt(Number.MAX_SAFE_INTEGER) ||
    observedAt > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new Error('KAMINO_SCOPE_PRICE_INVALID');
  }
  return {
    mappingAccount,
    sourceAccount: '',
    priceType: -1,
    frozen: false,
    priceUsd: Number(value) / 10 ** Number(exponent),
    observedAt: Number(observedAt),
    observedSlot: Number(observedSlot),
  };
}

function parseScopeMappings(
  data: Uint8Array,
  prices: RpcSnapshot['scopeState'],
  index: number
): RpcSnapshot['scopeState'] {
  const prefixSize = 8 + 512 * 32 + 512;
  if (
    data.byteLength < prefixSize ||
    toHex(data.subarray(0, 8)) !== `0x${ORACLE_MAPPINGS_DISCRIMINATOR}`
  ) {
    throw new Error('KAMINO_SCOPE_MAPPINGS_INVALID');
  }
  const sourceAccount = bytesToBase58(data.subarray(8 + index * 32, 40 + index * 32));
  const rawType = readU8(data, 8 + 512 * 32 + index);
  if (rawType === 0 || (rawType & 0x80) !== 0 || sourceAccount === ZERO_PUBKEY)
    throw new Error('KAMINO_SCOPE_MAPPING_FROZEN_OR_MISSING');
  return { ...prices, sourceAccount, priceType: rawType, frozen: false };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new Error('KAMINO_RESPONSE_TOO_LARGE');
  if (!response.body) throw new Error('KAMINO_RESPONSE_BODY_MISSING');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error('KAMINO_RESPONSE_TOO_LARGE');
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function rpcCall(
  endpoint: string,
  id: number,
  method: string,
  params: unknown[],
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<unknown> {
  const timeoutMs = Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now());
  if (timeoutMs <= 0) throw new Error('KAMINO_REQUEST_DEADLINE');
  const post = () => {
    const attemptMs = Math.max(Math.min(RPC_TIMEOUT_MS, deadlineAt - Date.now()), 1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptMs);
    return fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
  };
  // Transient upstream 429 no longer fails a whole replay: retry exactly once
  // after a bounded backoff while the deadline allows. 429 means the request
  // never executed, so comparison semantics are unchanged.
  let response = await post();
  if (response.status === 429 && deadlineAt - Date.now() > RETRY_429_BACKOFF_MS) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
    response = await post();
  }
  if (!response.ok) throw new Error('KAMINO_RPC_UNAVAILABLE');
  const raw: unknown = JSON.parse(await readBoundedText(response, MAX_RPC_RESPONSE_BYTES));
  const parsed = JsonRpcReplySchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id || parsed.data.error || !('result' in parsed.data))
    throw new Error('KAMINO_RPC_RESPONSE_INVALID');
  return parsed.data.result;
}

async function getAccounts(
  endpoint: string,
  addresses: string[],
  fetchImpl: FetchLike,
  deadlineAt: number,
  minContextSlot?: number
) {
  const params = [
    addresses,
    {
      commitment: 'finalized',
      encoding: 'base64',
      ...(minContextSlot === undefined ? {} : { minContextSlot }),
    },
  ];
  const result = await rpcCall(endpoint, 1, 'getMultipleAccounts', params, fetchImpl, deadlineAt);
  const parsed = MultipleAccountsSchema.safeParse(result);
  if (!parsed.success || parsed.data.value.length !== addresses.length)
    throw new Error('KAMINO_RPC_RESPONSE_INVALID');
  return { slot: parsed.data.context.slot, accounts: parsed.data.value };
}

function accountData(account: Account): Uint8Array {
  return decodeBase64(account.data[0]);
}

function verifyAccountOwners(
  market: Account,
  reserve: Account,
  mint: Account,
  scope: Account,
  mappings: Account
) {
  if (
    market.owner !== KAMINO_MAINNET_PROGRAM ||
    reserve.owner !== KAMINO_MAINNET_PROGRAM ||
    mint.owner !== SPL_TOKEN_PROGRAM ||
    scope.owner !== SCOPE_MAINNET_PROGRAM ||
    mappings.owner !== SCOPE_MAINNET_PROGRAM ||
    market.executable ||
    reserve.executable ||
    mint.executable ||
    scope.executable ||
    mappings.executable
  ) {
    throw new Error('KAMINO_ACCOUNT_OWNER_INVALID');
  }
}

function verifyPrimaryAccountOwners(market: Account, reserve: Account, mint: Account) {
  if (
    market.owner !== KAMINO_MAINNET_PROGRAM ||
    reserve.owner !== KAMINO_MAINNET_PROGRAM ||
    mint.owner !== SPL_TOKEN_PROGRAM ||
    market.executable ||
    reserve.executable ||
    mint.executable
  ) {
    throw new Error('KAMINO_ACCOUNT_OWNER_INVALID');
  }
}

async function loadSnapshot(
  endpoint: string,
  fetchImpl: FetchLike,
  deadlineAt: number
): Promise<RpcSnapshot> {
  const genesis = await rpcCall(endpoint, 2, 'getGenesisHash', [], fetchImpl, deadlineAt);
  if (genesis !== MAINNET_GENESIS_HASH) throw new Error('KAMINO_CLUSTER_MISMATCH');
  const identityAddresses = [MAIN_MARKET, MAIN_USDC_RESERVE, USDC_MINT];
  const first = await getAccounts(endpoint, identityAddresses, fetchImpl, deadlineAt);
  const [marketFirst, reserveFirst, mintFirst] = first.accounts;
  if (!marketFirst || !reserveFirst || !mintFirst)
    throw new Error('KAMINO_REQUIRED_ACCOUNT_MISSING');
  verifyPrimaryAccountOwners(marketFirst, reserveFirst, mintFirst);
  parseMarket(accountData(marketFirst));
  const firstReserveState = parseReserve(accountData(reserveFirst));
  parseMint(accountData(mintFirst));

  const oracleAddresses = [...identityAddresses, firstReserveState.scopeFeed];
  const second = await getAccounts(endpoint, oracleAddresses, fetchImpl, deadlineAt, first.slot);
  const [marketSecond, reserveSecond, mintSecond, pricesSecond] = second.accounts;
  if (
    second.slot < first.slot ||
    !marketSecond ||
    !reserveSecond ||
    !mintSecond ||
    !pricesSecond ||
    digestAccount(marketFirst) !== digestAccount(marketSecond) ||
    digestAccount(reserveFirst) !== digestAccount(reserveSecond) ||
    digestAccount(mintFirst) !== digestAccount(mintSecond)
  ) {
    throw new Error('KAMINO_CONFIG_CHANGED_DURING_READ');
  }
  if (pricesSecond.owner !== SCOPE_MAINNET_PROGRAM || pricesSecond.executable)
    throw new Error('KAMINO_SCOPE_ACCOUNT_OWNER_INVALID');
  const pricesSecondData = accountData(pricesSecond);
  expectDiscriminator(pricesSecondData, ORACLE_PRICES_DISCRIMINATOR, 24_616);
  const mappingAddress = bytesToBase58(pricesSecondData.subarray(8, 40));
  const scopeIndex = firstReserveState.priceChain.find((index) => index !== 65_535)!;

  const third = await getAccounts(
    endpoint,
    [...oracleAddresses, mappingAddress],
    fetchImpl,
    deadlineAt,
    second.slot
  );
  const [market, reserve, mint, prices, mappings] = third.accounts;
  if (third.slot < second.slot || !market || !reserve || !mint || !prices || !mappings) {
    throw new Error('KAMINO_REQUIRED_ACCOUNT_MISSING');
  }
  verifyAccountOwners(market, reserve, mint, prices, mappings);
  if (
    digestAccount(marketSecond) !== digestAccount(market) ||
    digestAccount(reserveSecond) !== digestAccount(reserve) ||
    digestAccount(mintSecond) !== digestAccount(mint) ||
    digestAccount(pricesSecond) !== digestAccount(prices)
  ) {
    throw new Error('KAMINO_REPLAY_MISMATCH');
  }
  parseMarket(accountData(market));
  parseMint(accountData(mint));
  const reserveAgain = parseReserve(accountData(reserve));
  const scopeAccountState = parseScopePrices(accountData(prices), mappingAddress, scopeIndex);
  const scopeState = parseScopeMappings(accountData(mappings), scopeAccountState, scopeIndex);
  if (scopeState.mappingAccount !== mappingAddress)
    throw new Error('KAMINO_SCOPE_MAPPING_MISMATCH');
  if (reserveAgain.scopeFeed !== firstReserveState.scopeFeed)
    throw new Error('KAMINO_REPLAY_MISMATCH');
  const accountDigests = {
    market: digestAccount(market),
    reserve: digestAccount(reserve),
    mint: digestAccount(mint),
    scopePrices: digestAccount(prices),
    scopeMappings: digestAccount(mappings),
  };
  return {
    slot: third.slot,
    market,
    reserve,
    mint,
    prices,
    mappings,
    accountDigests,
    replayPassed: true,
    replaySlot: third.slot,
    reserveState: reserveAgain,
    scopeState,
  };
}

function coinbaseEndpoint(start: number, end: number): string {
  const url = new URL(`${COINBASE_URL}/${COINBASE_PRODUCT}/ticker`);
  url.searchParams.set('start', String(start));
  url.searchParams.set('end', String(end));
  url.searchParams.set('limit', String(COINBASE_LIMIT));
  return url.toString();
}

async function readCoinbaseBenchmark(
  fetchImpl: FetchLike,
  now: Date,
  deadlineAt: number,
  window?: { start: number; end: number }
): Promise<CoinbaseBenchmark> {
  const end = window?.end ?? Math.floor(now.getTime() / 1_000);
  const start = window?.start ?? end - MAX_PRICE_AGE_SECONDS;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    end - start > MAX_PRICE_AGE_SECONDS ||
    end > Math.floor(now.getTime() / 1_000) + 30
  ) {
    throw new Error('KAMINO_COINBASE_WINDOW_INVALID');
  }
  const endpoint = coinbaseEndpoint(start, end);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(4_000, deadlineAt - Date.now()));
  try {
    // Bounded single retry on transient 429 while the deadline allows.
    let response = await fetchImpl(endpoint, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (response.status === 429 && deadlineAt - Date.now() > RETRY_429_BACKOFF_MS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_429_BACKOFF_MS));
      response = await fetchImpl(endpoint, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
    }
    if (!response.ok) throw new Error('KAMINO_COINBASE_UNAVAILABLE');
    const raw = JSON.parse(await readBoundedText(response, MAX_COINBASE_RESPONSE_BYTES));
    const parsed = CoinbaseResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.trades.length < COINBASE_REQUIRED_TRADES)
      throw new Error('KAMINO_COINBASE_RESPONSE_INVALID');
    const selectedTrades = parsed.data.trades
      .slice()
      .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
      .slice(0, COINBASE_REQUIRED_TRADES);
    const observedAt = selectedTrades[0]!.time;
    const prices = selectedTrades.map((trade) => Number(trade.price)).sort((a, b) => a - b);
    const priceUsd = prices[1]!;
    if (!Number.isFinite(priceUsd) || priceUsd <= 0)
      throw new Error('KAMINO_COINBASE_PRICE_INVALID');
    const oldestAge = (now.getTime() - Date.parse(selectedTrades.at(-1)!.time)) / 1_000;
    const newestAge = (now.getTime() - Date.parse(observedAt)) / 1_000;
    const rawPayload = JSON.stringify({
      schema: 'insight.coinbase-usdc-market-trades.v1',
      productId: COINBASE_PRODUCT,
      start: String(start),
      end: String(end),
      limit: COINBASE_LIMIT,
      selectedTrades,
    });
    if (new TextEncoder().encode(rawPayload).byteLength > 8_192)
      throw new Error('KAMINO_COINBASE_EVIDENCE_TOO_LARGE');
    return {
      endpoint,
      rawPayload,
      observedAt: new Date(Date.parse(observedAt)).toISOString(),
      retrievedAt: now.toISOString(),
      priceUsd,
      tradeCount: selectedTrades.length,
      fresh: newestAge >= 0 && oldestAge <= MAX_PRICE_AGE_SECONDS,
    };
  } finally {
    clearTimeout(timer);
  }
}

function deviationPct(left: number, right: number): number {
  return (Math.abs(left - right) / Math.max(Math.abs(right), Number.EPSILON)) * 100;
}

function ageSeconds(observedAt: number, now: Date): number {
  return Math.floor(now.getTime() / 1_000) - observedAt;
}

function availableCapacity(snapshot: RpcSnapshot): { amount: bigint; usd: number } {
  const { depositLimit, availableAmount, borrowedAmount, decimals, marketPriceUsd } =
    snapshot.reserveState;
  const borrowedWhole = (borrowedAmount + FIXED_SCALE - 1n) / FIXED_SCALE;
  const outstanding = availableAmount + borrowedWhole;
  const amount = depositLimit > outstanding ? depositLimit - outstanding : 0n;
  return {
    amount,
    usd: (Number(amount) / 10 ** decimals) * marketPriceUsd,
  };
}

function requestedBaseUnits(valueUsd: number, priceUsd: number, decimals: number): bigint {
  const usdScaled = BigInt(valueUsd.toFixed(9).replace('.', ''));
  const usdScale = 1_000_000_000n;
  const priceScaled = BigInt(Math.round(priceUsd * Number(FIXED_SCALE)));
  const numerator = usdScaled * FIXED_SCALE * 10n ** BigInt(decimals);
  const denominator = usdScale * priceScaled;
  return (numerator + denominator - 1n) / denominator;
}

function evidencePayload(snapshot: RpcSnapshot, benchmark: CoinbaseBenchmark) {
  return JSON.stringify({
    schema: 'insight.kamino-main-usdc-evidence.v1',
    market: MAIN_MARKET,
    reserveAddress: MAIN_USDC_RESERVE,
    mint: USDC_MINT,
    slot: snapshot.slot,
    replaySlot: snapshot.replaySlot,
    accountDigests: snapshot.accountDigests,
    reserve: {
      status: snapshot.reserveState.reserveStatus,
      emergencyMode: snapshot.reserveState.reserveEmergencyMode,
      ltvPct: snapshot.reserveState.loanToValuePct,
      decimals: snapshot.reserveState.decimals,
      depositLimit: snapshot.reserveState.depositLimit.toString(),
      availableAmount: snapshot.reserveState.availableAmount.toString(),
      borrowedAmountSf: snapshot.reserveState.borrowedAmount.toString(),
      marketPriceUsd: snapshot.reserveState.marketPriceUsd,
      marketPriceUpdatedAt: snapshot.reserveState.marketPriceUpdatedAt,
      scopeFeed: snapshot.reserveState.scopeFeed,
      scopePriceChain: snapshot.reserveState.priceChain,
      scopeTwapChain: snapshot.reserveState.scopeTwapChain,
      maxAgePriceSeconds: snapshot.reserveState.priceMaxAgeSeconds,
    },
    scope: {
      mappingAccount: snapshot.scopeState.mappingAccount,
      sourceAccount: snapshot.scopeState.sourceAccount,
      priceType: snapshot.scopeState.priceType,
      frozen: snapshot.scopeState.frozen,
      priceUsd: snapshot.scopeState.priceUsd,
      observedAt: snapshot.scopeState.observedAt,
      observedSlot: snapshot.scopeState.observedSlot,
    },
    benchmark: {
      endpoint: benchmark.endpoint,
      observedAt: benchmark.observedAt,
      priceUsd: benchmark.priceUsd,
      tradeCount: benchmark.tradeCount,
      rawPayloadHash: keccak256(toHex(benchmark.rawPayload)),
    },
  });
}

function chainEvidence(
  kind: string,
  provider: string,
  now: Date,
  snapshot: RpcSnapshot,
  benchmark: CoinbaseBenchmark,
  status: 'passed' | 'failed',
  reference: string | null,
  observedAt: string | null
): SourceEvidence {
  const rawPayload = evidencePayload(snapshot, benchmark);
  return {
    kind,
    provider,
    retrievedAt: now.toISOString(),
    observedAt,
    source: {
      sourceType: 'solana_rpc',
      sourceId: provider,
      endpoint: null,
      contractAddress: KAMINO_MAINNET_PROGRAM,
      method: 'finalized getMultipleAccounts; fixed-layout account-byte identity and replay',
      schemaVersion: 'kamino-klend-reserve-main-usdc-v1',
      marketId: MARKET_ID,
      assetIds: [ASSET_ID],
    },
    rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toHex(rawPayload)),
    maxAgeSeconds: MAX_PRICE_AGE_SECONDS,
    verification: {
      method: 'chain_state_replay',
      status,
      reference,
      independent: true,
    },
  };
}

function coinbaseEvidence(benchmark: CoinbaseBenchmark, snapshot: RpcSnapshot, deviation: number) {
  const rawPayload = benchmark.rawPayload;
  const accepted = benchmark.fresh && deviation <= MAX_PRICE_DEVIATION_PCT;
  return {
    kind: 'oracle_assessment',
    provider: 'coinbase-public-trades:usdc',
    retrievedAt: benchmark.retrievedAt,
    observedAt: benchmark.observedAt,
    source: {
      sourceType: 'http_api',
      sourceId: 'coinbase-public-trades:usdc',
      endpoint: benchmark.endpoint,
      contractAddress: null,
      method: 'GET public USDC-USD market trades; bounded 60 second window',
      schemaVersion: 'coinbase-public-market-trades-v1',
      marketId: COINBASE_MARKET_ID,
      assetIds: [ASSET_ID],
    },
    rawPayload,
    payloadLocator: null,
    payloadDigest: keccak256(toHex(rawPayload)),
    maxAgeSeconds: MAX_PRICE_AGE_SECONDS,
    verification: {
      method: 'api_payload_replay',
      status: accepted ? 'passed' : 'failed',
      reference: `kamino-scope=${snapshot.scopeState.priceUsd.toFixed(8)}; kamino-cache=${snapshot.reserveState.marketPriceUsd.toFixed(8)}; coinbase=${benchmark.priceUsd.toFixed(8)}; deviation=${deviation.toFixed(4)}%; max=${MAX_PRICE_DEVIATION_PCT}%; trades=${benchmark.tradeCount}`,
      independent: true,
    },
  };
}

function assessmentState(
  snapshot: RpcSnapshot,
  benchmark: CoinbaseBenchmark,
  now: Date,
  valueUsd: number
) {
  const scopeAge = ageSeconds(snapshot.scopeState.observedAt, now);
  const marketPriceAge = ageSeconds(snapshot.reserveState.marketPriceUpdatedAt, now);
  const reserveStateAge = ageSeconds(snapshot.reserveState.reserveLastUpdateTimestamp, now);
  const configuredMaxAge = Math.min(
    snapshot.reserveState.priceMaxAgeSeconds,
    MAX_PRICE_AGE_SECONDS
  );
  const chainPriceDeviation = deviationPct(
    snapshot.scopeState.priceUsd,
    snapshot.reserveState.marketPriceUsd
  );
  const benchmarkDeviation = deviationPct(snapshot.reserveState.marketPriceUsd, benchmark.priceUsd);
  const fresh =
    scopeAge >= 0 &&
    scopeAge <= configuredMaxAge &&
    marketPriceAge >= 0 &&
    marketPriceAge <= configuredMaxAge &&
    reserveStateAge >= 0 &&
    reserveStateAge <= configuredMaxAge &&
    snapshot.slot >= snapshot.scopeState.observedSlot &&
    snapshot.slot - snapshot.scopeState.observedSlot <= MAX_SLOT_AGE &&
    snapshot.slot >= snapshot.reserveState.reserveLastUpdateSlot &&
    snapshot.slot - snapshot.reserveState.reserveLastUpdateSlot <= MAX_SLOT_AGE &&
    !snapshot.reserveState.reserveStale &&
    benchmark.fresh;
  const scopeMatchesReserve = chainPriceDeviation <= MAX_PRICE_DEVIATION_PCT;
  const benchmarkMatchesReserve = benchmarkDeviation <= MAX_PRICE_DEVIATION_PCT;
  const capacity = availableCapacity(snapshot);
  const requested = requestedBaseUnits(
    valueUsd,
    snapshot.reserveState.marketPriceUsd,
    snapshot.reserveState.decimals
  );
  const withinCapacity = requested <= capacity.amount;
  return {
    fresh,
    scopeMatchesReserve,
    benchmarkMatchesReserve,
    capacity,
    withinCapacity,
    scopeAge,
    marketPriceAge,
    reserveStateAge,
    chainPriceDeviation,
    benchmarkDeviation,
  };
}

function collectSourceRows(
  snapshot: RpcSnapshot,
  benchmark: CoinbaseBenchmark,
  now: Date,
  sourceChecks: ReturnType<typeof assessmentState>
) {
  const accepted =
    snapshot.replayPassed &&
    sourceChecks.fresh &&
    sourceChecks.scopeMatchesReserve &&
    sourceChecks.benchmarkMatchesReserve;
  const oldestObservedAt = Math.min(
    snapshot.reserveState.reserveLastUpdateTimestamp,
    snapshot.reserveState.marketPriceUpdatedAt,
    snapshot.scopeState.observedAt
  );
  const reference = `slot=${snapshot.slot}; replaySlot=${snapshot.replaySlot}; scope=${snapshot.scopeState.sourceAccount}; scopePrice=${snapshot.scopeState.priceUsd.toFixed(8)}; cache=${snapshot.reserveState.marketPriceUsd.toFixed(8)}`;
  const failureReference = !snapshot.replayPassed
    ? 'account replay mismatch'
    : !sourceChecks.fresh
      ? 'stale reserve, Scope, or Coinbase data'
      : !sourceChecks.scopeMatchesReserve || !sourceChecks.benchmarkMatchesReserve
        ? 'independent price sources disagree'
        : reference;
  return [
    chainEvidence(
      'protocol_parameters',
      'kamino-main-usdc-reserve',
      now,
      snapshot,
      benchmark,
      accepted ? 'passed' : 'failed',
      accepted ? reference : failureReference,
      new Date(oldestObservedAt * 1_000).toISOString()
    ),
    chainEvidence(
      'oracle_assessment',
      'kamino-main-usdc-reserve:cached-price',
      now,
      snapshot,
      benchmark,
      accepted ? 'passed' : 'failed',
      accepted ? reference : failureReference,
      new Date(oldestObservedAt * 1_000).toISOString()
    ),
    coinbaseEvidence(benchmark, snapshot, sourceChecks.benchmarkDeviation),
  ];
}

function unavailableResult(
  state: SolanaKaminoPilotResult['state'],
  reasons: string[]
): SolanaKaminoPilotResult {
  return {
    state,
    slot: null,
    chainReadWindow: { startBlock: null, endBlock: null },
    marketPriceUsd: null,
    scopePriceUsd: null,
    benchmarkPriceUsd: null,
    remainingDepositCapacityUsd: null,
    verdict: 'CAUTION',
    reasons,
    sourceEvidence: [],
    limitations: [
      'The Kamino Main Market USDC reserve and Scope feed must be confirmed by current finalized Solana account reads; this assessment does not prove a live market identity when the RPC path is unavailable.',
      'This route is supply-only and read-only. The amount is user-declared, no wallet position or transaction is read, signed, or submitted, and the assessment does not guarantee an executable deposit.',
    ],
  };
}

/** Read one pinned Kamino reserve. Any identity, replay, freshness, or price failure withholds ALLOW. */
export async function collectSolanaKaminoPilotEvidence(
  valueUsd: number,
  dependencies: SolanaKaminoPilotDependencies = {}
): Promise<SolanaKaminoPilotResult> {
  const fetchImpl = dependencies.fetch ?? fetch;
  const now = dependencies.now?.() ?? new Date();
  const deadlineAt = Date.now() + REQUEST_BUDGET_MS;
  const endpoints = (dependencies.rpcEndpoints ?? getRpcEndpoints(0) ?? []).slice(0, 2);
  if (!Number.isFinite(valueUsd) || valueUsd <= 0 || valueUsd > 1_000_000_000_000)
    return unavailableResult('unavailable', ['The declared USDC supply amount is invalid.']);
  if (!endpoints.length)
    return unavailableResult('unavailable', ['No Solana mainnet RPC endpoint is configured.']);

  let snapshot: RpcSnapshot | null = null;
  for (const endpoint of endpoints) {
    try {
      snapshot = await loadSnapshot(endpoint, fetchImpl, deadlineAt);
      break;
    } catch {
      // Try one configured endpoint at most; the fixed retry count is bounded above.
    }
  }
  if (!snapshot)
    return unavailableResult('unavailable', [
      'Finalized Kamino/Solana/Scope account reads were unavailable or failed identity checks.',
    ]);

  let benchmark: CoinbaseBenchmark;
  try {
    benchmark = await readCoinbaseBenchmark(fetchImpl, now, deadlineAt);
  } catch {
    return unavailableResult('unavailable', [
      'The independent Coinbase USDC-USD trade window was unavailable.',
    ]);
  }
  const checks = assessmentState(snapshot, benchmark, now, valueUsd);
  const sourceEvidence = collectSourceRows(snapshot, benchmark, now, checks);
  const reasons: string[] = [];
  if (!checks.fresh)
    reasons.push('Kamino reserve, Scope price, or Coinbase trade evidence is stale.');
  if (!checks.scopeMatchesReserve || !checks.benchmarkMatchesReserve)
    reasons.push(
      'Kamino Scope, cached reserve price, and independent Coinbase USDC price disagree.'
    );
  if (!checks.withinCapacity)
    reasons.push(
      'The declared supply exceeds the reserve deposit capacity remaining at this snapshot.'
    );
  const sourcesVerified =
    snapshot.replayPassed &&
    checks.fresh &&
    checks.scopeMatchesReserve &&
    checks.benchmarkMatchesReserve;
  if (!sourcesVerified) {
    return {
      state: checks.fresh ? 'conflict' : 'stale',
      slot: snapshot.slot,
      chainReadWindow: {
        startBlock: String(snapshot.slot),
        endBlock: String(snapshot.replaySlot),
      },
      marketPriceUsd: snapshot.reserveState.marketPriceUsd,
      scopePriceUsd: snapshot.scopeState.priceUsd,
      benchmarkPriceUsd: benchmark.priceUsd,
      remainingDepositCapacityUsd: checks.capacity.usd,
      verdict: 'BLOCK',
      reasons,
      sourceEvidence,
      limitations: [
        'The on-chain reserve price is the value used by Kamino for this market snapshot. It is compared with the reserve’s configured Scope feed and fresh Coinbase USDC-USD trades; divergence, stale data, or replay mismatch blocks ALLOW.',
        'This route is supply-only and read-only. The amount is user-declared, no wallet position or transaction is read, signed, or submitted, and the assessment does not guarantee an executable deposit.',
      ],
    };
  }
  const withinCapacity = checks.withinCapacity;
  return {
    state: 'verified',
    slot: snapshot.slot,
    chainReadWindow: {
      startBlock: String(snapshot.slot),
      endBlock: String(snapshot.replaySlot),
    },
    marketPriceUsd: snapshot.reserveState.marketPriceUsd,
    scopePriceUsd: snapshot.scopeState.priceUsd,
    benchmarkPriceUsd: benchmark.priceUsd,
    remainingDepositCapacityUsd: checks.capacity.usd,
    verdict: withinCapacity ? 'ALLOW' : 'BLOCK',
    reasons: withinCapacity ? [] : reasons,
    sourceEvidence,
    limitations: [
      'This assessment covers only the pinned Kamino Main Market USDC reserve. Reserve parameters, reserve price, Scope feed identity and price, and mint/program identity were read from finalized Solana account data and replayed with the same account bytes; USDC price is independently checked against a fresh Coinbase USDC-USD trade window using an Insight 0.25% deviation limit.',
      'This route is supply-only and read-only. The amount is user-declared, no wallet position or transaction is read, signed, or submitted, and the assessment does not guarantee an executable deposit.',
    ],
  };
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function kaminoEvidenceRow(rows: unknown[], kind: string, provider: string): JsonRecord | null {
  const matches = rows.filter(
    (row) => isRecord(row) && row.kind === kind && row.provider === provider
  );
  if (matches.length !== 1 || !isRecord(matches[0])) return null;
  const row = matches[0];
  if (
    !['VERIFIED', 'SOURCE_REPORTED', 'UNAVAILABLE', 'STALE', 'UNMAPPED', 'CONFLICT'].includes(
      String(row.status)
    )
  ) {
    return null;
  }
  return row;
}

function rowPayload(row: JsonRecord): string | null {
  return isRecord(row.rawEvidence) && typeof row.rawEvidence.payload === 'string'
    ? row.rawEvidence.payload
    : null;
}

function sourceMatches(
  row: JsonRecord,
  expected: {
    provider: string;
    marketId: string;
    sourceType: string;
    assetId: string;
    contractAddress: string | null;
    endpoint: string | null;
    method: string;
    schemaVersion: string;
  }
): boolean {
  if (!isRecord(row.source)) return false;
  const source = row.source;
  return (
    source.sourceId === expected.provider &&
    source.sourceType === expected.sourceType &&
    source.marketId === expected.marketId &&
    Array.isArray(source.assetIds) &&
    source.assetIds.length === 1 &&
    source.assetIds[0] === expected.assetId &&
    source.contractAddress === expected.contractAddress &&
    source.endpoint === expected.endpoint &&
    source.method === expected.method &&
    source.schemaVersion === expected.schemaVersion
  );
}

function snapshotMatchesEvidence(
  snapshot: RpcSnapshot,
  evidence: z.infer<typeof KaminoEvidencePayloadSchema>
): boolean {
  const currentDigests = snapshot.accountDigests;
  const expectedDigests = evidence.accountDigests;
  const reserve = snapshot.reserveState;
  const scope = snapshot.scopeState;
  return (
    (['market', 'reserve', 'mint', 'scopePrices', 'scopeMappings'] as const).every(
      (key) => currentDigests[key] === expectedDigests[key]
    ) &&
    evidence.reserve.status === reserve.reserveStatus &&
    evidence.reserve.emergencyMode === reserve.reserveEmergencyMode &&
    evidence.reserve.ltvPct === reserve.loanToValuePct &&
    evidence.reserve.decimals === reserve.decimals &&
    evidence.reserve.depositLimit === reserve.depositLimit.toString() &&
    evidence.reserve.availableAmount === reserve.availableAmount.toString() &&
    evidence.reserve.borrowedAmountSf === reserve.borrowedAmount.toString() &&
    evidence.reserve.marketPriceUsd === reserve.marketPriceUsd &&
    evidence.reserve.marketPriceUpdatedAt === reserve.marketPriceUpdatedAt &&
    evidence.reserve.scopeFeed === reserve.scopeFeed &&
    JSON.stringify(evidence.reserve.scopePriceChain) === JSON.stringify(reserve.priceChain) &&
    JSON.stringify(evidence.reserve.scopeTwapChain) === JSON.stringify(reserve.scopeTwapChain) &&
    evidence.reserve.maxAgePriceSeconds === reserve.priceMaxAgeSeconds &&
    evidence.scope.mappingAccount === scope.mappingAccount &&
    evidence.scope.sourceAccount === scope.sourceAccount &&
    evidence.scope.priceType === scope.priceType &&
    evidence.scope.frozen === scope.frozen &&
    evidence.scope.priceUsd === scope.priceUsd &&
    evidence.scope.observedAt === scope.observedAt &&
    evidence.scope.observedSlot === scope.observedSlot
  );
}

interface KaminoReplayInput {
  protocolRow: JsonRecord;
  cachedPriceRow: JsonRecord;
  coinbaseRow: JsonRecord;
  chainPayload: z.infer<typeof KaminoEvidencePayloadSchema> | null;
  coinbasePayload: z.infer<typeof CoinbaseEvidencePayloadSchema> | null;
  coinbasePayloadText: string | null;
  chainReplayNeeded: boolean;
  coinbaseReplayNeeded: boolean;
}

function kaminoReplayMetadataMatches(
  protocolRow: JsonRecord,
  cachedPriceRow: JsonRecord,
  coinbaseRow: JsonRecord,
  chainPayload: z.infer<typeof KaminoEvidencePayloadSchema> | null,
  coinbasePayload: z.infer<typeof CoinbaseEvidencePayloadSchema> | null
): boolean {
  const chainSourceExpected = {
    sourceType: 'solana_rpc',
    assetId: ASSET_ID,
    contractAddress: KAMINO_MAINNET_PROGRAM,
    endpoint: null,
    method: 'finalized getMultipleAccounts; fixed-layout account-byte identity and replay',
    schemaVersion: 'kamino-klend-reserve-main-usdc-v1',
  };
  const chainMarketMatches = (row: JsonRecord, provider: string, kind: string) =>
    row.kind === kind &&
    sourceMatches(row, {
      ...chainSourceExpected,
      provider,
      marketId: MARKET_ID,
    });
  const expectedCoinbaseEndpoint =
    chainPayload?.benchmark.endpoint ??
    (coinbasePayload
      ? coinbaseEndpoint(Number(coinbasePayload.start), Number(coinbasePayload.end))
      : null);
  return (
    chainMarketMatches(protocolRow, 'kamino-main-usdc-reserve', 'protocol_parameters') &&
    chainMarketMatches(
      cachedPriceRow,
      'kamino-main-usdc-reserve:cached-price',
      'oracle_assessment'
    ) &&
    sourceMatches(coinbaseRow, {
      provider: 'coinbase-public-trades:usdc',
      marketId: COINBASE_MARKET_ID,
      sourceType: 'http_api',
      assetId: ASSET_ID,
      contractAddress: null,
      endpoint: expectedCoinbaseEndpoint,
      method: 'GET public USDC-USD market trades; bounded 60 second window',
      schemaVersion: 'coinbase-public-market-trades-v1',
    }) &&
    (chainPayload === null ||
      [protocolRow, cachedPriceRow].every(
        (row) =>
          isRecord(row.chain) &&
          row.chain.chainId === 0 &&
          isRecord(row.chain.readWindow) &&
          row.chain.readWindow.startBlock === String(chainPayload.slot) &&
          row.chain.readWindow.endBlock === String(chainPayload.replaySlot)
      )) &&
    coinbaseRow.chain === null
  );
}

function prepareKaminoReplay(value: unknown): KaminoReplayInput | null {
  const contract = z
    .object({
      schema: z.literal('insight.telegram-assessment-evidence.v3'),
      observations: z.array(z.unknown()).min(3).max(64),
    })
    .passthrough()
    .safeParse(value);
  if (!contract.success) return null;
  const rows = contract.data.observations;
  const protocolRow = kaminoEvidenceRow(rows, 'protocol_parameters', 'kamino-main-usdc-reserve');
  const cachedPriceRow = kaminoEvidenceRow(
    rows,
    'oracle_assessment',
    'kamino-main-usdc-reserve:cached-price'
  );
  const coinbaseRow = kaminoEvidenceRow(rows, 'oracle_assessment', 'coinbase-public-trades:usdc');
  if (!protocolRow || !cachedPriceRow || !coinbaseRow) return null;

  const chainPayloadText = rowPayload(protocolRow);
  const cachedPayloadText = rowPayload(cachedPriceRow);
  const coinbasePayloadText = rowPayload(coinbaseRow);
  const chainReplayNeeded = [protocolRow, cachedPriceRow].some((row) =>
    ['VERIFIED', 'CONFLICT'].includes(String(row.status))
  );
  const coinbaseReplayNeeded = ['VERIFIED', 'CONFLICT'].includes(String(coinbaseRow.status));
  if (
    chainPayloadText !== cachedPayloadText ||
    (chainReplayNeeded && !chainPayloadText) ||
    (coinbaseReplayNeeded && !coinbasePayloadText) ||
    (chainPayloadText !== null && new TextEncoder().encode(chainPayloadText).byteLength > 8_192) ||
    (coinbasePayloadText !== null &&
      new TextEncoder().encode(coinbasePayloadText).byteLength > 8_192)
  ) {
    return null;
  }
  const parsedChain = chainPayloadText
    ? KaminoEvidencePayloadSchema.safeParse(JSON.parse(chainPayloadText))
    : null;
  const parsedCoinbase = coinbasePayloadText
    ? CoinbaseEvidencePayloadSchema.safeParse(JSON.parse(coinbasePayloadText))
    : null;
  if ((parsedChain && !parsedChain.success) || (parsedCoinbase && !parsedCoinbase.success))
    return null;
  const chainPayload = parsedChain?.success ? parsedChain.data : null;
  const coinbasePayload = parsedCoinbase?.success ? parsedCoinbase.data : null;
  if (
    (chainReplayNeeded && !chainPayload) ||
    (coinbaseReplayNeeded && !coinbasePayload) ||
    (chainPayload !== null && chainPayload.slot !== chainPayload.replaySlot) ||
    (chainPayload !== null &&
      coinbasePayload !== null &&
      chainPayload.benchmark.tradeCount !== coinbasePayload.selectedTrades.length) ||
    (chainPayload !== null &&
      coinbasePayload !== null &&
      chainPayload.benchmark.endpoint !==
        coinbaseEndpoint(Number(coinbasePayload.start), Number(coinbasePayload.end))) ||
    (chainPayload !== null &&
      coinbasePayloadText !== null &&
      chainPayload.benchmark.rawPayloadHash.toLowerCase() !==
        keccak256(toHex(coinbasePayloadText)).toLowerCase()) ||
    (chainPayload !== null &&
      chainPayload.benchmark.endpoint !==
        (isRecord(coinbaseRow.source) ? coinbaseRow.source.endpoint : null))
  ) {
    return null;
  }

  if (
    !kaminoReplayMetadataMatches(
      protocolRow,
      cachedPriceRow,
      coinbaseRow,
      chainPayload,
      coinbasePayload
    )
  )
    return null;

  return {
    protocolRow,
    cachedPriceRow,
    coinbaseRow,
    chainPayload,
    coinbasePayload,
    coinbasePayloadText,
    chainReplayNeeded,
    coinbaseReplayNeeded,
  };
}

async function replayKaminoChainSnapshot(
  prepared: KaminoReplayInput,
  fetchImpl: FetchLike,
  deadlineAt: number,
  endpoints: readonly string[]
): Promise<boolean> {
  if (!prepared.chainReplayNeeded) return true;
  if (!prepared.chainPayload) return false;
  let snapshot: RpcSnapshot | null = null;
  for (const endpoint of endpoints.slice(0, 2)) {
    try {
      snapshot = await loadSnapshot(endpoint, fetchImpl, deadlineAt);
      break;
    } catch {
      // A single bounded fallback is allowed when an RPC endpoint is unavailable.
    }
  }
  return snapshot !== null && snapshotMatchesEvidence(snapshot, prepared.chainPayload);
}

async function replayKaminoCoinbaseWindow(
  prepared: KaminoReplayInput,
  fetchImpl: FetchLike,
  now: Date,
  deadlineAt: number
): Promise<boolean> {
  if (!prepared.coinbaseReplayNeeded) return true;
  if (!prepared.coinbasePayload || !prepared.coinbasePayloadText) return false;
  const source = prepared.coinbaseRow.source;
  if (!isRecord(source)) return false;
  const benchmark = await readCoinbaseBenchmark(fetchImpl, now, deadlineAt, {
    start: Number(prepared.coinbasePayload.start),
    end: Number(prepared.coinbasePayload.end),
  });
  const expectedChainEndpoint = prepared.chainPayload?.benchmark.endpoint ?? source.endpoint;
  return (
    benchmark.rawPayload === prepared.coinbasePayloadText &&
    benchmark.endpoint === source.endpoint &&
    benchmark.endpoint === expectedChainEndpoint &&
    benchmark.tradeCount === prepared.coinbasePayload.selectedTrades.length &&
    (!prepared.chainPayload ||
      (benchmark.tradeCount === prepared.chainPayload.benchmark.tradeCount &&
        benchmark.priceUsd === prepared.chainPayload.benchmark.priceUsd &&
        benchmark.observedAt === prepared.chainPayload.benchmark.observedAt)) &&
    benchmark.fresh
  );
}

/** Re-read the exact Kamino accounts and Coinbase trade window attached to a signed contract. */
export async function verifySolanaKaminoPilotEvidence(
  value: unknown,
  options: {
    fetchImpl?: FetchLike;
    rpcEndpoints?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<boolean> {
  try {
    const prepared = prepareKaminoReplay(value);
    if (!prepared) return false;
    const fetchImpl = options.fetchImpl ?? fetch;
    const now = new Date(options.nowMs ?? Date.now());
    const deadlineAt = Date.now() + REQUEST_BUDGET_MS;
    const endpoints = (options.rpcEndpoints ?? getRpcEndpoints(0) ?? []).slice(0, 2);
    if (!(await replayKaminoChainSnapshot(prepared, fetchImpl, deadlineAt, endpoints)))
      return false;
    return replayKaminoCoinbaseWindow(prepared, fetchImpl, now, deadlineAt);
  } catch {
    return false;
  }
}
