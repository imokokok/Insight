import { after, type NextRequest, NextResponse } from 'next/server';

import { type HTTPAdapter, type HTTPResponseInstructions } from '@x402/core/server';
import { z } from 'zod';

import { extractClientIp } from '@/lib/api/middleware/rateLimitMiddleware';
import { rateLimitStore } from '@/lib/api/middleware/rateLimitStore';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createLogger } from '@/lib/utils/logger';

import {
  getX402PaymentOptions,
  X402_EVM_NETWORK_IDS,
  SOLANA_MAINNET_CAIP2,
  tokenDecimalsForNetwork,
  X402_EVM_PAYMENT_NETWORK_IDS,
  type X402Config,
  type X402NetworkId,
} from './config';
import { X402_ONBOARDING_HEADER_NAMES, type X402OnboardingHeaderName } from './corsExposeHeaders';
import {
  HYPERCORE_X402_MAINNET,
  coreUsdAmountFromAtomic,
  createHypercoreFacilitatorClient,
  hypercorePayloadFromHeader,
  type HypercoreX402Config,
} from './hypercore';
import { getX402HttpServer } from './resourceServer';
import { isSolanaPublicKey, isSolanaSignature } from './solanaEncoding';

const logger = createLogger('x402-guard');

function unsupportedNetworksForRailError(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || error.name !== 'X402PaymentRailUnavailableError')
    return undefined;
  const networks = (error as Error & { networks?: unknown }).networks;
  return Array.isArray(networks) && networks.every((network) => typeof network === 'string')
    ? networks
    : undefined;
}

// Settlement audits are useful evidence, but never payment-path correctness
// requirements. Bound their database work tightly so an unavailable database
// cannot retain Vercel functions for the default PostgREST timeout or keep
// adding pressure to Supabase's Disk I/O budget.
const X402_AUDIT_TIMEOUT_MS = 2_000;
const X402_AUDIT_BACKOFF_MS = 5 * 60_000;
let x402AuditUnavailableUntil = 0;

// Anonymous quote probes are expected for a pay-per-call API. A directory may
// make a HEAD request and then the advertised method for every public resource
// in one discovery sweep. The current manifest has 20 resources, so permit one
// complete two-request sweep with a small margin while keeping the limit
// identity-wide rather than per endpoint.
const X402_QUOTE_RATE_LIMIT = { windowMs: 60 * 60_000, maxRequests: 48 };
// A valid payer can make more calls, while this still bounds malformed payment
// signature floods before they repeatedly reach the facilitator.
const X402_PAYMENT_RATE_LIMIT = { windowMs: 60_000, maxRequests: 60 };

// Unsigned quote requests are expected during client discovery and cannot
// change payment state. Preserve a representative operational signal without
// paying application-log CPU for every repeated probe. Signed rejections keep
// their full log and audit trail below.
const UNSIGNED_QUOTE_LOG_SAMPLE_EVERY = 100;
let unsignedQuoteLogCount = 0;

function logUnsignedQuoteSample(requestId: string, path: string): void {
  unsignedQuoteLogCount += 1;
  if (
    unsignedQuoteLogCount !== 1 &&
    unsignedQuoteLogCount % UNSIGNED_QUOTE_LOG_SAMPLE_EVERY !== 0
  ) {
    return;
  }
  logger.info('x402 payment quote issued', {
    requestId,
    path,
    sampleEvery: UNSIGNED_QUOTE_LOG_SAMPLE_EVERY,
    sampleOrdinal: unsignedQuoteLogCount,
  });
}

export const X402_ACQUISITION_SOURCES = [
  'direct',
  'docs',
  'bazaar',
  'mcp',
  'sdk',
  'skill',
  'wallet_mcp',
  'sendaifun',
  'solana_directory',
  'unknown',
] as const;
export type X402AcquisitionSource = (typeof X402_ACQUISITION_SOURCES)[number];

/**
 * Accept only a small, non-identifying attribution vocabulary. This label is
 * advisory analytics metadata: it never controls access, prices, verification,
 * or settlement, and it intentionally cannot carry a wallet, campaign ID, IP,
 * user agent, or free-form client value.
 *
 * The self-declared `x-insight-entry-source` header is honored first. Because
 * most x402 clients never send it (every real external payer to date landed as
 * `unknown`), passive signals are derived next and mapped strictly onto the
 * same fixed vocabulary — a referer/origin on our docs paths maps to `docs`,
 * a referer/origin from a known discovery/listing host maps to `bazaar`, an
 * x402 SDK user-agent maps to `sdk`, and an interactive browser user-agent
 * maps to `direct`. Raw referer/UA strings are never persisted; everything
 * unmapped stays `unknown`.
 */
export function x402AcquisitionSource(
  request: Pick<NextRequest, 'headers'>
): X402AcquisitionSource {
  const value = request.headers.get('x-insight-entry-source')?.trim().toLowerCase();
  if (X402_ACQUISITION_SOURCES.some((source) => source === value)) {
    return value as X402AcquisitionSource;
  }
  return passiveAcquisitionSource(request);
}

/**
 * Advisory headers returned on a bare 402. Pure and side-effect free so the
 * onboarding vocabulary is unit-testable without constructing a resource
 * server. Nothing here changes the payment body, price, accepts[] or the
 * verify/settle path; these are hints for machine clients only.
 *
 * `x-insight-mcp-install` points at the published `oracle-insight-mcp`
 * launcher, which pins the hosted endpoint and the `mcp` attribution label.
 * `x-insight-no-wallet` points at the existing one-time signup grant
 * (`POST /api/billing/signup-grant`, 400 credits after email verification,
 * never resets) plus the `X-API-Key` credit rail. It deliberately does not create an
 * anonymous free tier: a per-account, verified, idempotent grant is the only
 * wallet-free entitlement, and plans.ts, quotaMiddleware.ts and
 * mcp/middleware.ts all state "no recurring free tier".
 */
/** UVD facilitator settlement receipt/purchase id header. */
export const UVD_PURCHASE_HEADER = 'X-UVD-Purchase';

/** Re-expose a settlement receipt id under the canonical `X-Credit-Receipt`. */
export function attachX402ReceiptHeader(
  response: Response,
  receiptId: string | null | undefined
): void {
  if (receiptId) response.headers.set('X-Credit-Receipt', receiptId);
}

export function x402OnboardingHeaders(): Record<string, string> {
  // The explicit key type makes a missing or renamed hint a compile error:
  // every emitted name must also appear in the shared CORS expose list.
  const values: Record<X402OnboardingHeaderName, string> = {
    'x-insight-entry-source-hint': `optional self-attribution header x-insight-entry-source: ${X402_ACQUISITION_SOURCES.join('|')}`,
    'x-insight-quickstart': 'https://www.oracleinsight.xyz/docs/x402',
    'x-insight-mcp-install': 'npx -y --package=oracle-insight-mcp insight-mcp',
    'x-insight-no-wallet':
      'X-API-Key credit wallet: signup + email verification grants 400 credits once (~20 C3 calls, never resets), no wallet or USDC needed; https://www.oracleinsight.xyz/docs/x402',
  };
  // Iterate the shared name list, not the object's own keys: the same list is
  // what CORS exposes, so an added hint can never become unreadable in a browser.
  return Object.fromEntries(X402_ONBOARDING_HEADER_NAMES.map((name) => [name, values[name]]));
}

/** Discovery/listing surfaces known to send human or agent traffic to paid routes. */
const DISCOVERY_HOST_PATTERN = /(x402scan\.com|bazaar\.|agent402\.tools|x402-list\.com)/i;
const INSIGHT_DOCS_PATTERN = /oracleinsight\.xyz\/(docs|ai)\b/i;
const BROWSER_UA_PATTERN = /mozilla\/|chrome\/|safari\/|firefox\/|edg\//i;

// Agent-native surfaces are invisible to the referral-based rules above: a
// Skill package or an MCP bridge calls paid routes directly with a generic
// Node user-agent. Keep these patterns deliberately narrow. A miss is a
// harmless `unknown`, while a false positive would corrupt attribution.
// `skill` and `wallet_mcp` are intentionally left to the self-declared header
// in those packages; there is no reliable passive signal for either.
const SENDAI_SKILL_HOST_PATTERN = /(sendaifun|claude\.ai\/skills|anthropic\.com\/skills)/i;
const SOLANA_DIRECTORY_HOST_PATTERN = /(awesome-solana|solana-foundation|solana\.com\/developers)/i;
const MCP_CLIENT_UA_PATTERN = /(@modelcontextprotocol|mcp-remote|mcp\/|claude-code|insight-mcp)/i;

function passiveAcquisitionSource(request: Pick<NextRequest, 'headers'>): X402AcquisitionSource {
  const discovery = `${request.headers.get('referer') ?? ''} ${request.headers.get('origin') ?? ''}`;
  if (INSIGHT_DOCS_PATTERN.test(discovery)) return 'docs';
  if (DISCOVERY_HOST_PATTERN.test(discovery)) return 'bazaar';
  if (SOLANA_DIRECTORY_HOST_PATTERN.test(discovery)) return 'solana_directory';
  if (SENDAI_SKILL_HOST_PATTERN.test(discovery)) return 'sendaifun';
  const userAgent = request.headers.get('user-agent') ?? '';
  if (MCP_CLIENT_UA_PATTERN.test(userAgent)) return 'mcp';
  if (/x402/i.test(userAgent)) return 'sdk';
  if (BROWSER_UA_PATTERN.test(userAgent)) return 'direct';
  return 'unknown';
}

/**
 * Request-path payment guard for the x402 keyless paid tier.
 *
 * Three-way dispatch lives in the route file; this module owns everything
 * x402-specific: header detection, the verify→business→settle orchestration
 * (settle only after a 2xx business response, so a failed check never
 * charges), 402 instruction translation, and best-effort settlement audit.
 */

/** Minimal HTTPAdapter bridge from NextRequest into the x402 core server. */
class NextRequestAdapter implements HTTPAdapter {
  constructor(private readonly request: NextRequest) {}

  getHeader(name: string): string | undefined {
    return this.request.headers.get(name) ?? undefined;
  }

  getMethod(): string {
    return this.request.method;
  }

  getPath(): string {
    return this.request.nextUrl.pathname;
  }

  getUrl(): string {
    return this.request.nextUrl.toString();
  }

  getAcceptHeader(): string {
    return this.request.headers.get('accept') ?? '';
  }

  getUserAgent(): string {
    return this.request.headers.get('user-agent') ?? '';
  }

  getQueryParams(): Record<string, string> {
    return Object.fromEntries(this.request.nextUrl.searchParams.entries());
  }
}

/**
 * True when the request carries an x402 v2 payment signature header. v2 uses
 * `PAYMENT-SIGNATURE` (base64 JSON); the legacy v1 `X-PAYMENT` header is
 * deliberately NOT accepted — anonymous v1 agents get a fresh v2 402 quote.
 */
export function isPaidRequest(request: NextRequest): boolean {
  return request.headers.has('payment-signature');
}

async function checkX402RateLimit(request: NextRequest): Promise<NextResponse | null> {
  const paid = isPaidRequest(request);
  const limit = paid ? X402_PAYMENT_RATE_LIMIT : X402_QUOTE_RATE_LIMIT;
  const identity = `x402:${paid ? 'payment' : 'quote'}:${extractClientIp(request)}`;
  const result = await rateLimitStore.increment(identity, limit.windowMs);
  if (result.count <= limit.maxRequests) return null;

  const retryAfter = Math.max(1, Math.ceil((result.resetTime - Date.now()) / 1000));
  return NextResponse.json(
    {
      error: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many payment or quote requests. Please retry later.',
      retryAfter,
    },
    {
      status: 429,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(limit.maxRequests),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.floor(result.resetTime / 1000)),
      },
    }
  );
}

/**
 * True when the request looks like it targets the legacy API-key path
 * (x-api-key header, or any Authorization header). Anything with such a
 * header goes to the existing authenticated handler even when the paid tier
 * is armed, so partner integrations are untouched.
 */
export function hasAuthCredentials(request: NextRequest): boolean {
  return request.headers.has('x-api-key') || request.headers.has('authorization');
}

/**
 * Body for an x402 HTTP response, with a v1-era compatibility unwrap for 402
 * challenges: x402 v2 carries the quote in the base64 PAYMENT-REQUIRED header
 * and many servers send an empty JSON body. Some directory validators and
 * crawlers only parse a JSON body with an `accepts` array, so when the header
 * decodes to a challenge we mirror it into the body. Purely additive — the
 * header stays authoritative and any body that already carries `accepts` is
 * returned untouched.
 */
/**
 * Agent retry manual attached to every 402 challenge body. Agent wallets
 * double-pay when a response is lost and the request is re-signed; stating
 * the retry semantics in the 402 itself is the cheapest available fix.
 * Purely additive: the PAYMENT-REQUIRED header stays the authoritative
 * challenge, and any body that already carries a string `guidance` field is
 * returned untouched.
 */
export const X402_AGENT_RETRY_MANUAL =
  'Save the signed payment and the exact request before sending. Never sign a new payment for an unknown outcome.';

function withAgentRetryManual(value: object): unknown {
  if ('guidance' in value && typeof (value as { guidance?: unknown }).guidance === 'string') {
    return value;
  }
  return { ...value, guidance: X402_AGENT_RETRY_MANUAL };
}

export function x402ResponseBody(instructions: HTTPResponseInstructions): unknown {
  const body = instructions.body === undefined ? null : instructions.body;
  if (instructions.status !== 402) return body;

  if (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Array.isArray((body as { accepts?: unknown }).accepts)
  ) {
    return withAgentRetryManual(body);
  }

  const headers = instructions.headers ?? {};
  const raw = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === 'payment-required'
  )?.[1];
  if (typeof raw !== 'string' || raw.length === 0) return body;

  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as unknown;
    if (
      decoded !== null &&
      typeof decoded === 'object' &&
      !Array.isArray(decoded) &&
      Array.isArray((decoded as { accepts?: unknown }).accepts)
    ) {
      return withAgentRetryManual(decoded);
    }
  } catch {
    // Undecodable header: keep the original body rather than guessing.
  }
  return body;
}

/** Translate x402 HTTP response instructions into a NextResponse. */
export function toNextResponse(instructions: HTTPResponseInstructions): NextResponse {
  const body = x402ResponseBody(instructions);
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const response = new NextResponse(payload, { status: instructions.status });
  for (const [key, value] of Object.entries(instructions.headers ?? {})) {
    response.headers.set(key, value);
  }
  return response;
}

/**
 * Count this payer's prior settled x402 payments (excluding the in-flight one,
 * whose audit row is written after-response). Best-effort monetization signal:
 * a count >= 1 means a repeat payer, surfaced to the client as the
 * `x-insight-paid-calls` response header. Returns null when the audit store is
 * unavailable — the header is simply omitted.
 */
async function countSettledCallsForPayer(payer: string): Promise<number | null> {
  try {
    const client = createServiceRoleClient();
    const { count, error } = await client
      .from('x402_settlements')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'settled')
      .ilike('payer', payer)
      .abortSignal(AbortSignal.timeout(X402_AUDIT_TIMEOUT_MS));
    if (error) return null;
    return count;
  } catch {
    return null;
  }
}

/**
 * Canonical verdict values accepted in the settlement audit ledger.
 *
 * REST guards emit uppercase verdicts (PASS/CAUTION/BLOCK) while the
 * execution-preflight surface uses lowercase (allow/caution/block). Both are
 * valid product verdicts, so normalize on write instead of letting the audit
 * table fragment into case variants that break downstream aggregation.
 * Unknown values are dropped rather than guessed: `resource` already records
 * which paid surface produced the row.
 */
type AuditVerdict = 'PASS' | 'CAUTION' | 'BLOCK' | 'ALLOW' | 'DANGER';
const AUDIT_VERDICT_VALUES: ReadonlySet<string> = new Set<AuditVerdict>([
  'PASS',
  'CAUTION',
  'BLOCK',
  'ALLOW',
  'DANGER',
]);

export function normalizeAuditVerdict(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const upper = value.trim().toUpperCase();
  return AUDIT_VERDICT_VALUES.has(upper) ? upper : undefined;
}

export interface X402SettlementAudit {
  requestId: string;
  protocol?: 'x402' | 'mpp';
  status:
    | 'quote_issued'
    | 'payment_rejected'
    | 'payment_verified'
    | 'business_failed'
    | 'business_succeeded'
    | 'settled'
    | 'settlement_failed'
    | 'verify_failed';
  surface?: 'rest' | 'mcp' | 'legacy';
  resource?: string;
  responseTimeMs?: number;
  txHash?: string;
  payer?: string;
  amountUsdc?: string;
  network: string | null;
  asset?: string;
  verdict?: string;
  errorReason?: string;
  acquisitionSource?: X402AcquisitionSource;
}

const X402SettlementAuditSchema = z
  .object({
    requestId: z.string().regex(/^req_[a-f0-9]{32}$/),
    protocol: z.enum(['x402', 'mpp']).optional(),
    status: z.enum([
      'quote_issued',
      'payment_rejected',
      'payment_verified',
      'business_failed',
      'business_succeeded',
      'settled',
      'settlement_failed',
      'verify_failed',
    ]),
    surface: z.enum(['rest', 'mcp', 'legacy']).optional(),
    resource: z.string().max(512).optional(),
    responseTimeMs: z.number().int().min(0).max(2_147_483_647).optional(),
    txHash: z.string().max(128).optional(),
    payer: z.string().max(64).optional(),
    amountUsdc: z
      .string()
      .regex(/^\d+(?:\.\d{1,6})?$/)
      .optional(),
    // Historical rows remain readable after a rail is retired. New verified
    // payment requirements are separately restricted below.
    network: z
      .enum([
        ...X402_EVM_NETWORK_IDS,
        SOLANA_MAINNET_CAIP2,
        'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
        HYPERCORE_X402_MAINNET,
        'hyperliquid:testnet',
      ] as const)
      .nullable(),
    asset: z.string().max(64).optional(),
    verdict: z.string().max(128).optional(),
    errorReason: z.string().max(512).optional(),
    acquisitionSource: z.enum(X402_ACQUISITION_SOURCES).optional(),
  })
  .strict()
  .superRefine((audit, context) => {
    const isSolana = audit.network?.startsWith('solana:') ?? false;
    const isHypercore = audit.network?.startsWith('hyperliquid:') ?? false;
    const valid = (value: string | undefined, validator: (candidate: string) => boolean) =>
      value === undefined || validator(value);

    const validTxHash = valid(
      audit.txHash,
      isHypercore
        ? (value) => /^hcx_[0-9a-f]{32}$/.test(value)
        : isSolana
          ? isSolanaSignature
          : (value) => /^0x[a-f0-9]{64}$/i.test(value)
    );
    const validPayer = valid(
      audit.payer,
      isSolana ? isSolanaPublicKey : (value) => /^0x[a-f0-9]{40}$/i.test(value)
    );
    const validAsset = valid(
      audit.asset,
      isHypercore
        ? (value) => value === 'USDC'
        : isSolana
          ? isSolanaPublicKey
          : (value) => /^0x[a-f0-9]{40}$/i.test(value)
    );

    if (!validTxHash || !validPayer || !validAsset) {
      context.addIssue({
        code: 'custom',
        message: 'x402 audit facts do not match the network format',
      });
    }
    if (audit.network === null && (audit.txHash || audit.payer || audit.asset)) {
      context.addIssue({
        code: 'custom',
        message: 'network is required for chain-specific audit facts',
      });
    }
  });

const SupportedX402NetworkSchema = z.enum([
  ...X402_EVM_PAYMENT_NETWORK_IDS,
  SOLANA_MAINNET_CAIP2,
  HYPERCORE_X402_MAINNET,
] as const);

type SupportedX402Network = z.infer<typeof SupportedX402NetworkSchema>;

interface PaymentRequirementAuditInput {
  network: string;
  asset: string;
  amount: string;
}

/** Convert the verified requirement into chain-aware audit facts. */
export function paymentAuditFields(requirement: PaymentRequirementAuditInput): {
  network: SupportedX402Network | null;
  asset?: string;
  amountUsdc?: string;
} {
  const network = SupportedX402NetworkSchema.safeParse(requirement.network);
  if (!network.success || !/^\d+$/.test(requirement.amount)) {
    logger.warn('x402 payment requirement rejected by audit validation');
    return { network: null };
  }

  const isSolana = network.data.startsWith('solana:');
  const validAsset = isSolana
    ? isSolanaPublicKey(requirement.asset)
    : /^0x[a-fA-F0-9]{40}$/.test(requirement.asset);
  if (!validAsset) {
    logger.warn('x402 payment asset rejected by audit validation', { network: network.data });
    return { network: null };
  }

  try {
    return {
      network: network.data,
      asset: requirement.asset,
      // 18-decimal Binance-Peg tokens (BNB Smart Chain) must not be read on
      // the 6-decimal USDC grid, or audit rows carry a 10^12-scaled amount.
      amountUsdc: atomicUnitsToUsdc(
        requirement.amount,
        isSolana ? 6 : tokenDecimalsForNetwork(network.data as X402NetworkId)
      ),
    };
  } catch {
    logger.warn('x402 payment amount rejected by audit validation', { network: network.data });
    return { network: null };
  }
}

/** A quote can be attributed only when the route advertises one payment option. */
export function quoteAuditFields(
  cfg: X402Config,
  amountOverride?: string
): {
  network: SupportedX402Network | null;
  asset?: string;
  amountUsdc?: string;
} {
  const options = getX402PaymentOptions(cfg, amountOverride);
  if (options.length !== 1) return { network: null };
  const [option] = options;
  return option
    ? paymentAuditFields({
        network: option.network,
        asset: option.asset,
        amount: option.amountAtomic,
      })
    : { network: null };
}

/**
 * Best-effort lifecycle audit row. Uses the service-role client (RLS-denied
 * table) and never throws: billing must not break the paid response path.
 * `after()` extends the serverless lifetime; outside a request work store
 * (unit tests) it degrades to a fire-and-forget promise.
 */
export function recordX402Settlement(audit: X402SettlementAudit): void {
  const validation = X402SettlementAuditSchema.safeParse(audit);
  if (!validation.success) {
    logger.warn('x402 lifecycle audit rejected by validation');
    return;
  }
  if (Date.now() < x402AuditUnavailableUntil) {
    logger.debug('x402 lifecycle audit skipped while Supabase is unavailable');
    return;
  }
  const validAudit = validation.data;

  const task = async () => {
    try {
      const client = createServiceRoleClient();
      const { error } = await client
        .from('x402_settlements')
        .insert({
          request_id: validAudit.requestId,
          protocol: validAudit.protocol ?? 'x402',
          status: validAudit.status,
          tx_hash: validAudit.txHash ?? null,
          payer: validAudit.payer ?? null,
          amount_usdc: validAudit.amountUsdc ?? null,
          network: validAudit.network,
          asset: validAudit.asset ?? null,
          surface: validAudit.surface ?? 'legacy',
          resource: validAudit.resource ?? null,
          response_time_ms: validAudit.responseTimeMs ?? null,
          verdict: normalizeAuditVerdict(validAudit.verdict) ?? null,
          error_reason: validAudit.errorReason ?? null,
          acquisition_source: validAudit.acquisitionSource ?? 'unknown',
        })
        .abortSignal(AbortSignal.timeout(X402_AUDIT_TIMEOUT_MS));
      if (error) {
        x402AuditUnavailableUntil = Date.now() + X402_AUDIT_BACKOFF_MS;
        logger.warn('x402 settlement audit insert failed', { error: error.message });
        return;
      }
      x402AuditUnavailableUntil = 0;
    } catch (error) {
      // Missing SUPABASE_SERVICE_ROLE_KEY in dev is expected — audit is
      // advisory, never load-bearing.
      x402AuditUnavailableUntil = Date.now() + X402_AUDIT_BACKOFF_MS;
      logger.warn('x402 settlement audit unavailable', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  try {
    after(task);
  } catch {
    void task();
  }
}

/** Format token atomic units as a decimal string without floating-point rounding. */
export function atomicUnitsToUsdc(atomic: string, decimals = 6): string {
  const units = BigInt(atomic);
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const fraction = String(units % scale)
    .padStart(decimals, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function newRequestId(): string {
  return `req_${crypto.randomUUID().replace(/-/g, '')}`;
}

/**
 * Surface the facilitator's Bazaar indexing verdict. The `EXTENSION-RESPONSES`
 * header on verify/settle responses is the ONLY signal that discovery metadata
 * was accepted (`{"bazaar":{"status":"processing"}}`) or silently rejected
 * (`{"bazaar":{"status":"rejected","rejectedReason":...}}`) — without this log
 * an invalid discovery extension would never be noticed. Best-effort: any
 * decode failure logs the raw header and moves on. Shared with the MCP paid
 * bridge, which settles through the same facilitator stack.
 */
export function logBazaarExtensionStatus(
  requestId: string,
  headers: Record<string, string> | undefined
): void {
  const raw = headers?.['extension-responses'] ?? headers?.['EXTENSION-RESPONSES'];
  if (!raw) {
    return;
  }
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as {
      bazaar?: { status?: string; rejectedReason?: string };
    };
    if (decoded.bazaar?.status === 'rejected') {
      logger.warn('x402 bazaar discovery extension rejected by facilitator', {
        requestId,
        rejectedReason: decoded.bazaar.rejectedReason,
      });
    } else {
      logger.info('x402 bazaar extension status', {
        requestId,
        status: decoded.bazaar?.status ?? 'unknown',
      });
    }
  } catch (error) {
    logger.warn('x402 bazaar extension header undecodable', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Facts of one successfully settled x402 payment, for optional post-settle
 * hooks (e.g. ERC-8004 reputation anchoring). Read-only; hooks run after the
 * response is dispatched and must never throw into the payment path.
 */
export interface SettledHookContext {
  requestId: string;
  /** Payer address from the settlement (empty string if facilitator omitted it). */
  payer: string;
  txHash: string | null;
  amountUsdc: string;
  network: string | null;
  asset: string | null;
  verdict: string | undefined;
  attestationUid: string | undefined;
}

export interface HandlePaidOptions {
  /** Invoked once per successful settlement (after-response, best-effort). */
  onSettled?: (context: SettledHookContext) => void | Promise<void>;
  /**
   * Per-route price override in USDC atomic units. Routes registered with an
   * amount override in resourceServer.ts (e.g. the monitored-window purchase)
   * must pass the SAME amount here, or the HyperCore quote/settlement path
   * would fall back to the merchant-wide per-call price and charge a
   * materially different number than the EVM/SVM quote advertised.
   */
  amountAtomic?: string;
}

function encodePaymentHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

async function hypercorePaymentRequired(
  request: NextRequest,
  config: HypercoreX402Config,
  amountAtomic: string,
  error = 'Payment required'
): Promise<NextResponse> {
  const client = createHypercoreFacilitatorClient(config);
  const requirement = await client.quote(
    request.nextUrl.toString(),
    coreUsdAmountFromAtomic(amountAtomic)
  );
  const body = {
    x402Version: 2,
    error,
    resource: {
      url: request.nextUrl.toString(),
      mimeType: 'application/json',
      serviceName: 'Insight Oracle',
    },
    accepts: [requirement],
  };
  return NextResponse.json(body, {
    status: 402,
    headers: { 'payment-required': encodePaymentHeader(body), 'cache-control': 'no-store' },
  });
}

/**
 * Run Core-USDC payments outside the stock EVM x402 scheme. The signature is
 * verified by the self-hosted facilitator; this layer only preserves the
 * business-before-settle ordering used by the regular x402 lifecycle.
 */
async function handleHypercorePayment(
  request: NextRequest,
  cfg: X402Config,
  requestId: string,
  acquisitionSource: X402AcquisitionSource,
  runBusiness: (requestId: string) => Promise<NextResponse>,
  options?: HandlePaidOptions
): Promise<NextResponse | null> {
  const config = cfg.hypercore;
  if (!config) return null;
  const amountAtomic = options?.amountAtomic ?? cfg.amountAtomic;
  const paymentPayload = hypercorePayloadFromHeader(
    request.headers.get('payment-signature'),
    config
  );
  if (!paymentPayload) return null;
  const startedAt = Date.now();
  const client = createHypercoreFacilitatorClient(config);
  let verification: { isValid: boolean; payer?: string; invalidReason?: string };
  try {
    verification = await client.verify(paymentPayload);
  } catch (error) {
    logger.warn('HyperCore facilitator verification unavailable', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'HYPERCORE_FACILITATOR_UNAVAILABLE', requestId },
      { status: 503, headers: { 'cache-control': 'no-store' } }
    );
  }
  if (!verification.isValid) {
    recordX402Settlement({
      requestId,
      status: 'payment_rejected',
      network: config.network,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - startedAt,
      errorReason: verification.invalidReason ?? 'facilitator_rejected_payment',
      acquisitionSource,
    });
    const response = await hypercorePaymentRequired(
      request,
      config,
      amountAtomic,
      'Payment verification failed'
    );
    response.headers.set('X-Request-Id', requestId);
    return response;
  }

  const amountUsdc = coreUsdAmountFromAtomic(amountAtomic);
  recordX402Settlement({
    requestId,
    status: 'payment_verified',
    network: config.network,
    asset: 'USDC',
    amountUsdc,
    payer: verification.payer,
    surface: 'rest',
    resource: request.nextUrl.pathname,
    responseTimeMs: Date.now() - startedAt,
    acquisitionSource,
  });
  let businessResponse: NextResponse;
  try {
    businessResponse = await runBusiness(requestId);
  } catch (error) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: verification.payer,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      errorReason: `handler_error:${error instanceof Error ? error.name : 'unknown'}`,
      acquisitionSource,
    });
    throw error;
  }
  if (businessResponse.status < 200 || businessResponse.status >= 300) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: verification.payer,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      errorReason: `handler_failed:${businessResponse.status}`,
      acquisitionSource,
    });
    businessResponse.headers.set('X-Request-Id', requestId);
    return businessResponse;
  }

  let settlement: Awaited<ReturnType<typeof client.settle>>;
  try {
    settlement = await client.settle(paymentPayload);
  } catch (error) {
    logger.warn('HyperCore facilitator settlement unavailable', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    businessResponse.headers.set(
      'payment-response',
      encodePaymentHeader({
        success: false,
        network: config.network,
        errorReason: 'settlement_pending',
      })
    );
    businessResponse.headers.set('X-Request-Id', requestId);
    return businessResponse;
  }
  businessResponse.headers.set('payment-response', encodePaymentHeader(settlement));
  if (settlement.success) {
    let verdict: string | undefined;
    let attestationUid: string | undefined;
    try {
      const body = (await businessResponse.clone().json()) as {
        data?: { verdict?: unknown; attestation?: { uid?: unknown } | null };
        verdict?: unknown;
      };
      const raw = body?.data?.verdict ?? body?.verdict;
      if (typeof raw === 'string') verdict = raw;
      const uid = body?.data?.attestation?.uid;
      if (typeof uid === 'string') attestationUid = uid;
    } catch {
      // The response may not be JSON; settlement remains valid without these
      // best-effort audit fields.
    }
    recordX402Settlement({
      requestId,
      status: 'settled',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: settlement.payer ?? verification.payer,
      txHash: settlement.transaction,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - startedAt,
      verdict,
      acquisitionSource,
    });
    if (options?.onSettled) {
      const hook = options.onSettled;
      const hookTask = async (): Promise<void> => {
        try {
          await hook({
            requestId,
            payer: settlement.payer ?? verification.payer ?? '',
            txHash: settlement.transaction,
            amountUsdc,
            network: config.network,
            asset: 'USDC',
            verdict,
            attestationUid,
          });
        } catch (error) {
          logger.warn('x402 onSettled hook failed', {
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      try {
        after(hookTask);
      } catch {
        void hookTask();
      }
    }
  } else {
    recordX402Settlement({
      requestId,
      status: 'settlement_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: settlement.payer ?? verification.payer,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - startedAt,
      errorReason: settlement.errorReason ?? 'settlement_pending',
      acquisitionSource,
    });
  }
  businessResponse.headers.set('X-Request-Id', requestId);
  return businessResponse;
}

/**
 * Run the x402 lifecycle for one pre-trade request.
 *
 * - No/invalid payment → the core server produces a 402 quote
 *   (`PAYMENT-REQUIRED` header + machine-readable accepts); returned as-is.
 * - Valid payment → `runBusiness` executes, and only a 2xx response triggers
 *   settlement. Settlement headers (`PAYMENT-RESPONSE`, containing the on-chain
 *   tx hash) are attached to the business response. A settlement failure after
 *   a 2xx business result keeps the 200 but carries the failure header, so the
 *   client was not charged and can retry.
 */
export async function handlePaidPreTradeRequest(
  request: NextRequest,
  cfg: X402Config,
  runBusiness: (requestId: string) => Promise<NextResponse>,
  options?: HandlePaidOptions
): Promise<NextResponse> {
  const requestId = newRequestId();
  let rateLimited: NextResponse | null;
  try {
    rateLimited = await checkX402RateLimit(request);
  } catch (error) {
    // Rate limiting is fail-closed: an unavailable shared store must never
    // turn into an unhandled 500 or silently fall back to per-isolate memory.
    // Report it as a retryable infrastructure failure so deploy smoke checks
    // can distinguish it from a broken payment challenge.
    logger.warn('x402 rate limit store unavailable', {
      requestId,
      path: request.nextUrl.pathname,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    const response = NextResponse.json(
      {
        error: 'RATE_LIMIT_STORE_UNAVAILABLE',
        message: 'The payment rate limit service is temporarily unavailable. Please retry shortly.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
    response.headers.set('X-Request-Id', requestId);
    return response;
  }
  if (rateLimited) return rateLimited;

  const acquisitionSource = x402AcquisitionSource(request);
  const hypercoreResponse = await handleHypercorePayment(
    request,
    cfg,
    requestId,
    acquisitionSource,
    runBusiness,
    options
  );
  if (hypercoreResponse) return hypercoreResponse;
  let httpServer: Awaited<ReturnType<typeof getX402HttpServer>>;
  try {
    httpServer = await getX402HttpServer(cfg);
  } catch (error) {
    // A chain-scoped route must never recover from an unavailable facilitator
    // by emitting a quote on another configured rail. Return a retryable,
    // explicit failure instead of leaking the initializer error or turning a
    // configuration gap into an opaque 500.
    const unsupportedNetworks = unsupportedNetworksForRailError(error);
    logger.warn('x402 payment rail unavailable', {
      requestId,
      path: request.nextUrl.pathname,
      errorName: error instanceof Error ? error.name : 'unknown',
      ...(unsupportedNetworks ? { unsupportedNetworks } : {}),
    });
    const response = NextResponse.json(
      {
        error: 'X402_PAYMENT_RAIL_UNAVAILABLE',
        message:
          'The matching x402 payment rail is temporarily unavailable. Insight will not substitute another chain.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
    response.headers.set('X-Request-Id', requestId);
    return response;
  }
  const requestStartedAt = Date.now();

  const result = await httpServer.processHTTPRequest({
    adapter: new NextRequestAdapter(request),
    path: request.nextUrl.pathname,
    method: request.method,
  });

  if (result.type === 'payment-error') {
    const hasPaymentSignature = request.headers.has('payment-signature');
    // A payment rejection is an auditable lifecycle event. A bare quote is
    // not: recording every crawler quote with after() keeps the function alive
    // and turns public discovery traffic into a Supabase write workload.
    if (hasPaymentSignature) {
      recordX402Settlement({
        requestId,
        status: 'payment_rejected',
        network: null,
        surface: 'rest',
        resource: request.nextUrl.pathname,
        responseTimeMs: Date.now() - requestStartedAt,
        errorReason: 'facilitator_rejected_payment',
        acquisitionSource,
      });
      logger.warn('x402 payment rejected', {
        requestId,
        path: request.nextUrl.pathname,
      });
    } else {
      logUnsignedQuoteSample(requestId, request.nextUrl.pathname);
    }
    const response = toNextResponse(result.response);
    if (!hasPaymentSignature) {
      // A bare 402 leaves an agent with no machine-readable next step. These
      // are advisory headers for SDK/agent clients, not browser-facing UI, and
      // never touch the x402 payment body or the quote's price/accepts.
      for (const [name, value] of Object.entries(x402OnboardingHeaders())) {
        response.headers.set(name, value);
      }
    }
    // HyperCore quotes are deliberately NOT appended to bare-402 accepts[]:
    // `hyperliquid:mainnet` is an application protocol identifier, not a
    // CAIP-2 network, and one malformed entry fails CDP/Bazaar discovery
    // validation for the whole manifest (observed 2026-11-15). Core-USDC
    // payments remain fully accepted through the payment-signature path,
    // with requirements obtained directly from the self-hosted HyperCore
    // facilitator (its own, separately discoverable resource). This mirrors
    // the discovery manifest rule that request-bound quotes are disclosed as
    // dynamicPaymentOptions, never fabricated into accepts[].
    response.headers.set('X-Request-Id', requestId);
    return response;
  }

  if (result.type === 'no-payment-required') {
    // The only registered route is protected, so this branch is defensive.
    logger.warn('x402 server classified protected request as unpaid', { requestId });
    const response = toNextResponse({
      status: 402,
      headers: { 'Cache-Control': 'no-store' },
      body: { error: 'X402_PAYMENT_REQUIRED' },
    });
    response.headers.set('X-Request-Id', requestId);
    return response;
  }

  recordX402Settlement({
    requestId,
    status: 'payment_verified',
    ...paymentAuditFields(result.paymentRequirements),
    surface: 'rest',
    resource: request.nextUrl.pathname,
    responseTimeMs: Date.now() - requestStartedAt,
    acquisitionSource,
  });

  // payment-verified: business first, settle only on 2xx.
  const businessStartedAt = Date.now();
  let businessResponse: NextResponse;
  try {
    businessResponse = await runBusiness(requestId);
  } catch (error) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - businessStartedAt,
      errorReason: `handler_error:${error instanceof Error ? error.name : 'unknown'}`,
      acquisitionSource,
    });
    throw error;
  }

  if (businessResponse.status < 200 || businessResponse.status >= 300) {
    // Payment verified but the check did not complete (4xx/5xx): do not
    // settle. Nothing was charged; audit as a verify-only record so the
    // operator can see how often paid requests fail business-side.
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - businessStartedAt,
      errorReason: `handler_failed:${businessResponse.status}`,
      acquisitionSource,
    });
    logger.info('x402 business response non-2xx, settlement skipped', {
      requestId,
      status: businessResponse.status,
    });
    businessResponse.headers.set('X-Request-Id', requestId);
    return businessResponse;
  }

  recordX402Settlement({
    requestId,
    status: 'business_succeeded',
    ...paymentAuditFields(result.paymentRequirements),
    surface: 'rest',
    resource: request.nextUrl.pathname,
    responseTimeMs: Date.now() - businessStartedAt,
    acquisitionSource,
  });

  const settlementStartedAt = Date.now();
  const settle = await httpServer.processSettlement(
    result.paymentPayload,
    result.paymentRequirements
  );

  for (const [key, value] of Object.entries(settle.headers ?? {})) {
    businessResponse.headers.set(key, value);
  }
  logBazaarExtensionStatus(requestId, settle.headers);

  if (settle.success) {
    // UVD returns a purchase/receipt id on settlement. Copying settle.headers
    // already lands it on the response; also mirror it into the canonical
    // receipt header so buyers have one documented place to reconcile gas and
    // sponsorship after the fact.
    attachX402ReceiptHeader(businessResponse, businessResponse.headers.get(UVD_PURCHASE_HEADER));

    // The CDP v2 settle response omits `amount`, and the exact scheme always
    // settles the issued requirements, so the configured atomic amount is the
    // deterministic charge. Verdict is lifted from the business body
    // (best-effort clone) so audit rows carry the check outcome.
    const atomic = settle.amount ?? result.paymentRequirements.amount;
    const requirementAudit = paymentAuditFields(result.paymentRequirements);
    const amountUsdc = requirementAudit.amountUsdc ?? atomicUnitsToUsdc(String(atomic));
    let verdict: string | undefined;
    let attestationUid: string | undefined;
    try {
      const body = (await businessResponse.clone().json()) as {
        data?: { verdict?: unknown; attestation?: { uid?: unknown } | null };
        verdict?: unknown;
      };
      const raw = body?.data?.verdict ?? body?.verdict;
      if (typeof raw === 'string') verdict = raw;
      const uid = body?.data?.attestation?.uid;
      if (typeof uid === 'string') attestationUid = uid;
    } catch {
      // Body parse is best-effort; the audit row stays useful without it.
    }
    recordX402Settlement({
      requestId,
      status: 'settled',
      txHash: settle.transaction,
      payer: settle.payer,
      amountUsdc,
      network: requirementAudit.network,
      asset: requirementAudit.asset,
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - settlementStartedAt,
      verdict,
      acquisitionSource,
    });
    if (settle.payer) {
      // Repeat-payer signal on the response path: the header only appears
      // once a payer has at least one prior settled payment. Best-effort —
      // a count failure must never delay or break the paid response.
      const priorCalls = await countSettledCallsForPayer(settle.payer);
      if (priorCalls !== null && priorCalls >= 1) {
        businessResponse.headers.set('x-insight-paid-calls', String(priorCalls));
      }
    }
    if (options?.onSettled) {
      const hookContext: SettledHookContext = {
        requestId,
        payer: settle.payer ?? '',
        txHash: settle.transaction ?? null,
        amountUsdc,
        network: requirementAudit.network,
        asset: requirementAudit.asset ?? null,
        verdict,
        attestationUid,
      };
      const hook = options.onSettled;
      const hookTask = async (): Promise<void> => {
        try {
          await hook(hookContext);
        } catch (error) {
          logger.warn('x402 onSettled hook failed', {
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      try {
        after(hookTask);
      } catch {
        void hookTask();
      }
    }
  } else {
    recordX402Settlement({
      requestId,
      status: 'settlement_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'rest',
      resource: request.nextUrl.pathname,
      responseTimeMs: Date.now() - settlementStartedAt,
      errorReason: settle.errorReason,
      acquisitionSource,
    });
    logger.warn('x402 settlement failed after successful check', {
      requestId,
      errorReason: settle.errorReason,
    });
  }

  businessResponse.headers.set('X-Request-Id', requestId);
  return businessResponse;
}
