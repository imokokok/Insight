import { after } from 'next/server';

import { type HTTPAdapter, type HTTPResponseInstructions } from '@x402/core/server';

import { applyCreditBillingHeaders } from '@/lib/billing/billingHeaders';
import {
  BILLING_ZERO_REASONS,
  assessProductOutcome,
  rejectedEvidenceDowngradeEnvelope,
  type BillingZeroReason,
  type RejectedEvidenceItem,
} from '@/lib/billing/exemptions';
import { isFreeVerifyCall } from '@/lib/billing/freeVerify';
import { getMcpToolBillableItems } from '@/lib/billing/metering';
import {
  isEntitlementCoveredMcpTool,
  resolveMcpCallPrice,
  type McpCallPrice,
} from '@/lib/billing/productPricing';
import { recordRejectedOutcome } from '@/lib/billing/rejectedOutcomeMonitor';
import { enqueueReputationAnchor } from '@/lib/erc8004/reputationAnchor';
import { createLogger } from '@/lib/utils/logger';

import {
  x402ConfigForPaymentScope,
  x402PaymentScopeForMcpTool,
  X402_PAYMENT_SCOPE,
  type X402PaymentScope,
} from './capabilityPayment';
import {
  effectiveNetworkMinAmountAtomic,
  getX402PaymentOptions,
  isX402EvmPaymentNetwork,
  type X402Config,
  usdToAtomicUnits,
  X402_CREDIT_USD,
  X402_MCP_ROUTE,
} from './config';
import {
  atomicUnitsToUsdc,
  attachX402ReceiptHeader,
  logBazaarExtensionStatus,
  paymentAuditFields,
  recordX402Settlement,
  UVD_PURCHASE_HEADER,
  x402AcquisitionSource,
  x402OnboardingHeaders,
  x402ResponseBody,
} from './guard';
import {
  coreUsdAmountFromAtomic,
  createHypercoreFacilitatorClient,
  hypercorePayloadFromHeader,
  type HypercoreX402Config,
} from './hypercore';
import { getMcpX402HttpServer, MCP_INDEXER_QUOTE_TOOL } from './resourceServer';

const logger = createLogger('x402-mcp-bridge');

function unsupportedNetworksForRailError(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || error.name !== 'X402PaymentRailUnavailableError')
    return undefined;
  const networks = (error as Error & { networks?: unknown }).networks;
  return Array.isArray(networks) && networks.every((network) => typeof network === 'string')
    ? networks
    : undefined;
}

// Directory crawlers legitimately ask for unsigned quotes before deciding to
// pay. Sample those routine events, but keep every signed rejection and every
// completed-payment lifecycle event visible to operators.
const UNSIGNED_MCP_QUOTE_LOG_SAMPLE_EVERY = 100;
let unsignedMcpQuoteLogCount = 0;

function logUnsignedMcpQuoteSample(
  event: 'indexer quote issued' | 'payment quote issued',
  fields: { requestId: string; priceAtomic: string; toolName?: string }
): void {
  unsignedMcpQuoteLogCount += 1;
  if (
    unsignedMcpQuoteLogCount !== 1 &&
    unsignedMcpQuoteLogCount % UNSIGNED_MCP_QUOTE_LOG_SAMPLE_EVERY !== 0
  ) {
    return;
  }
  logger.info(`x402 MCP ${event}`, {
    ...fields,
    sampleEvery: UNSIGNED_MCP_QUOTE_LOG_SAMPLE_EVERY,
    sampleOrdinal: unsignedMcpQuoteLogCount,
  });
}

/**
 * x402 pay-per-call bridge for the MCP streamable-HTTP endpoint.
 *
 * Unauthenticated `tools/call` requests on /api/mcp are metered on-chain via
 * x402 v2 instead of credit wallets:
 *   1. no PAYMENT-SIGNATURE → a 402 quote whose amount is derived from the
 *      tool's metering class (the "pricing bridge": 1 credit = $0.001,
 *      anchored to the REST pre-trade tier's $0.02 for C3);
 *   2. valid PAYMENT-SIGNATURE → the JSON-RPC call is dispatched first and
 *      settlement runs only after a 2xx response whose JSON-RPC result is not
 *      `isError` — a failed tool call never charges.
 *
 * Both POSTs in the 402 handshake carry the identical JSON-RPC body, so the
 * tool name (and therefore the price) is stable across quote and settle.
 */

/** Minimal HTTPAdapter bridge from a plain Request into the x402 core server. */
class PlainRequestAdapter implements HTTPAdapter {
  constructor(private readonly request: Request) {}

  getHeader(name: string): string | undefined {
    return this.request.headers.get(name) ?? undefined;
  }

  getMethod(): string {
    return this.request.method;
  }

  getPath(): string {
    // The route is fixed: /api/mcp is served both by the Next.js route and by
    // the standalone MCP HTTP server, whose URLs differ in origin/port.
    return X402_MCP_ROUTE;
  }

  getUrl(): string {
    return this.request.url;
  }

  getAcceptHeader(): string {
    return this.request.headers.get('accept') ?? '';
  }

  getUserAgent(): string {
    return this.request.headers.get('user-agent') ?? '';
  }

  getQueryParams(): Record<string, string> {
    return Object.fromEntries(new URL(this.request.url).searchParams.entries());
  }
}

/** Translate x402 HTTP response instructions into a plain Response. */
export function toResponse(instructions: HTTPResponseInstructions): Response {
  const body = x402ResponseBody(instructions);
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(payload, {
    status: instructions.status,
    headers: instructions.headers ?? {},
  });
}

/**
 * USDC atomic units (6 decimals) for one call of `toolName`: the product list
 * price for a product begin tool, otherwise credit cost × the per-credit USD
 * factor, floored onto the micro-dollar grid with integer math. A zero/negative
 * result can only come from a zero cost, which the metering table never
 * produces (C1 = 2); still guarded so a misconfigured table can never mint a
 * free-quote. Free-by-design verification kinds quote zero explicitly.
 */
export function atomicFromMcpPrice(price: McpCallPrice): string {
  if (price.free) return '0';
  if (price.usd !== undefined) {
    // Product purchases quote the plan's USD list price directly — the same
    // value the REST begin route charges — never a per-call class price.
    return usdToAtomicUnits(price.usd);
  }
  // Batch tools charge per requested item, so the quote must scale with the
  // item count carried in the arguments. Non-batch tools are one item.
  const microUsd = Math.round(price.credits * X402_CREDIT_USD * 1_000_000);
  return String(Math.max(1, microUsd));
}

/** Quote one call; canonicalizes the alias once for both the USD and credit sides. */
export function priceAtomicForTool(toolName: string, args?: unknown): string {
  return atomicFromMcpPrice(resolveMcpCallPrice(toolName, args));
}

/**
 * Quote an unauthenticated GET probe of the MCP endpoint. Directory indexers
 * (CDP Bazaar's validator among them) probe the resource URL with GET and
 * require the x402 402 challenge; the streamable transport's protocol 405
 * reads as "unindexable" to them. The challenge mirrors the canonical POST
 * tools/call quote for the flagship tool so the discovery metadata keeps the
 * resource's real method and shape; the actual per-tool price is still issued
 * by the POST handshake, where the requested tool name is known.
 *
 * A bare GET declares no tool, so the challenge names the flagship catalog
 * tool. It must never name a legacy alias: Bazaar indexes (URL, toolName),
 * and an alias absent from `tools/list` produces an unservable listing.
 */
export async function handleMcpIndexerQuote(request: Request, cfg: X402Config): Promise<Response> {
  const requestId = newRequestId();
  // Quote the product's flagship pre-trade op so the bare shelf price stays
  // the C4 $0.040 safety-gate price rather than an oracle-read C1 price.
  const price = priceAtomicForTool(MCP_INDEXER_QUOTE_TOOL, { op: 'check_safety' });
  // The directory's bare GET is the x402 Bazaar shelf, not a tools/call for
  // `trade_guard`: with no arguments there is no per-chain scope to derive, so
  // the quote advertises every configured rail the price clears. Per-network
  // floors still drop rails that cannot settle this amount.
  const quoteConfig = x402ConfigForPaymentScope(cfg, X402_PAYMENT_SCOPE.multichain) ?? cfg;
  const httpServer = await getMcpX402HttpServer(quoteConfig, price, MCP_INDEXER_QUOTE_TOOL);
  const result = await httpServer.processHTTPRequest({
    adapter: new PlainRequestAdapter(request),
    path: X402_MCP_ROUTE,
    method: 'POST',
  });
  if (result.type !== 'payment-error' || request.headers.has('payment-signature')) {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed.' },
        id: null,
      }),
      { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } }
    );
  }
  // A directory's initial GET is only a non-binding quote. Persisting every
  // crawl through after() keeps the Vercel function alive for a Supabase
  // write without adding settlement evidence. Match the REST x402 guard:
  // audit signatures that were rejected and all verified/settled payments,
  // but leave an unsigned quote to request logs and edge metrics.
  logUnsignedMcpQuoteSample('indexer quote issued', { requestId, priceAtomic: price });
  return attachRequestId(attachOnboardingHeaders(toResponse(result.response)), requestId);
}

type McpBusinessAssessment = {
  response: Response;
  failed: boolean;
  downgradedFromRejected: boolean;
  missingEvidence: readonly RejectedEvidenceItem[];
  outcome: 'rejected' | 'unavailable' | null;
};

/**
 * Assess the JSON-RPC business response before the settlement decision. A
 * structured `rejected` outcome with all five reproducibility items is a
 * delivered judgement and settles even when `isError` is set. A rejection
 * missing any item is downgraded in the response the customer receives and
 * never settles. Structured `unavailable` never charges. Best-effort: an
 * unparseable body counts as failed — never charge on ambiguity.
 */
async function assessMcpBusinessResponse(response: Response): Promise<McpBusinessAssessment> {
  if (response.status < 200 || response.status >= 300) {
    return {
      response,
      failed: true,
      downgradedFromRejected: false,
      missingEvidence: [],
      outcome: null,
    };
  }
  try {
    const body = (await response.clone().json()) as {
      error?: unknown;
      result?: {
        isError?: unknown;
        content?: { type?: unknown; text?: unknown }[];
      };
    };
    if (body?.error != null) {
      return {
        response,
        failed: true,
        downgradedFromRejected: false,
        missingEvidence: [],
        outcome: null,
      };
    }
    const resultText = Array.isArray(body?.result?.content)
      ? body.result.content
          .map((block) => (typeof block?.text === 'string' ? block.text : ''))
          .join('\n')
      : '';
    const assessment = assessProductOutcome(resultText);
    if (!assessment.downgradedFromRejected) {
      return {
        response,
        failed:
          assessment.outcome === 'unavailable' ||
          (assessment.outcome !== 'rejected' && body?.result?.isError === true),
        downgradedFromRejected: false,
        missingEvidence: [],
        outcome: assessment.outcome,
      };
    }

    const downgraded = {
      ...body,
      result: {
        ...body.result,
        isError: false,
        content: [
          {
            type: 'text',
            text: rejectedEvidenceDowngradeEnvelope(assessment.missingEvidence),
          },
        ],
      },
    };
    const headers = new Headers(response.headers);
    // The rewritten body has a different length and no content encoding.
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.delete('transfer-encoding');
    return {
      response: new Response(JSON.stringify(downgraded), {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      failed: true,
      downgradedFromRejected: true,
      missingEvidence: assessment.missingEvidence,
      outcome: assessment.outcome,
    };
  } catch {
    return {
      response,
      failed: true,
      downgradedFromRejected: false,
      missingEvidence: [],
      outcome: null,
    };
  }
}

/**
 * Tools whose arguments carry the ERC-8004 reputation opt-in: the unified
 * `check_trade_safety` tool and its legacy `pre_trade_safety_check` alias.
 */
const REPUTATION_OPT_IN_TOOLS: ReadonlySet<string> = new Set([
  'trade_guard',
  'check_trade_safety',
  'pre_trade_safety_check',
]);

type ReputationOptInArguments = {
  reputation_opt_in?: unknown;
  reputation_agent_id?: unknown;
  reputationOptIn?: unknown;
  reputationAgentId?: unknown;
};

/**
 * Read one reputation field from either spelling. Unified tools send
 * snake_case; the legacy alias keeps its camelCase compatibility shape. When
 * a caller sends both, the unified snake_case field wins so the outcome is
 * deterministic rather than order-dependent.
 */
function reputationArgument(
  args: ReputationOptInArguments,
  unified: 'reputation_opt_in' | 'reputation_agent_id',
  legacy: 'reputationOptIn' | 'reputationAgentId'
): unknown {
  const unifiedValue = args[unified];
  return unifiedValue !== undefined ? unifiedValue : args[legacy];
}

/**
 * Read the caller's ERC-8004 reputation opt-in from the JSON-RPC arguments
 * without consuming the original request (the transport still needs the body,
 * hence the clone). Returns a no-op result for every other tool, an opt-in that
 * is absent or not literally `true`, a missing or invalid agentId, or an
 * unparseable body — anchoring then never happens.
 */
async function extractReputationOptIn(
  request: Request,
  toolName: string
): Promise<{ optedIn: boolean; agentId: number | null }> {
  if (!REPUTATION_OPT_IN_TOOLS.has(toolName)) return { optedIn: false, agentId: null };
  try {
    const body = (await request.clone().json()) as {
      params?: { arguments?: ReputationOptInArguments };
    };
    const args = body?.params?.arguments;
    if (!args) return { optedIn: false, agentId: null };
    if (reputationArgument(args, 'reputation_opt_in', 'reputationOptIn') !== true) {
      return { optedIn: false, agentId: null };
    }
    const agentId = Number(reputationArgument(args, 'reputation_agent_id', 'reputationAgentId'));
    if (!Number.isInteger(agentId) || agentId <= 0) return { optedIn: false, agentId: null };
    return { optedIn: true, agentId };
  } catch {
    return { optedIn: false, agentId: null };
  }
}

/** Read JSON-RPC arguments from a clone so the MCP transport retains the body. */
async function extractMcpToolArguments(request: Request): Promise<unknown> {
  try {
    const body = (await request.clone().json()) as { params?: { arguments?: unknown } };
    return body?.params?.arguments;
  } catch {
    return undefined;
  }
}

/**
 * Explain a floor-driven exclusion, if that is why no option survived.
 * Only EVM and Solana rails participate in `X402_NETWORK_MIN_AMOUNT`; other
 * scopes keep the generic "rail not configured" reason.
 */
function floorExclusionForScope(
  cfg: X402Config,
  scope: X402PaymentScope,
  priceAtomic: string
): { reason: 'floor_excluded'; floorAtomic: string } | null {
  if (scope.kind === 'evm' && !isX402EvmPaymentNetwork(scope.network)) {
    // This execution chain has no native x402 rail. Its quote uses the
    // merchant's configured supported EVM rails, so explain their floors
    // instead of looking up a retired chain's floor.
    const configuredNetworks = Array.from(
      new Set(cfg.evmNetworks?.length ? cfg.evmNetworks : [cfg.network])
    ).filter(isX402EvmPaymentNetwork);
    const floors = configuredNetworks.map((network) =>
      effectiveNetworkMinAmountAtomic(cfg, network)
    );
    if (floors.length > 0 && floors.every((floor) => floor !== null)) {
      const floorValues = floors.map((floor) => BigInt(floor!));
      if (floorValues.every((floor) => BigInt(priceAtomic) < floor)) {
        const lowestFloor = floorValues.reduce((lowest, floor) =>
          floor < lowest ? floor : lowest
        );
        return { reason: 'floor_excluded', floorAtomic: lowestFloor.toString() };
      }
    }
    return null;
  }

  const network =
    scope.kind === 'evm'
      ? scope.network
      : scope.kind === 'solana'
        ? cfg.solana?.network
        : scope.kind === 'configured'
          ? cfg.network
          : null;
  if (!network) return null;
  const floor = effectiveNetworkMinAmountAtomic(cfg, network);
  if (!floor) return null;
  try {
    if (BigInt(priceAtomic) < BigInt(floor)) {
      return { reason: 'floor_excluded', floorAtomic: floor };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * No payment rail can cover this tool/data-chain combination. Per the pricing
 * audit (v2.1 §2.4) "chain not supported" must be a 402 with an empty
 * `accepts[]`, never a 5xx: 5xx is reserved for genuine service failures.
 */
function noEligibleChainResponse(
  toolName: string,
  scope: X402PaymentScope | null,
  priceAtomic: string,
  floorExclusion?: { reason: 'floor_excluded'; floorAtomic: string } | null
): Response {
  const body = {
    x402Version: 2,
    error: 'no_eligible_chain',
    accepts: [],
    extensions: {
      'insight.chain-policy': {
        tool: toolName,
        priceAtomic,
        declinedScope: scope?.label ?? null,
        eligible: [],
        excluded: scope
          ? [
              floorExclusion
                ? {
                    scope: scope.label,
                    reason: floorExclusion.reason,
                    floorAtomic: floorExclusion.floorAtomic,
                    priceAtomic,
                  }
                : { scope: scope.label, reason: 'payment_scope_not_configured' },
            ]
          : [{ scope: 'unknown', reason: 'no_declared_payment_scope' }],
        retryable: false,
      },
    },
  };
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'PAYMENT-REQUIRED': encodePaymentHeader(body),
    },
  });
}

/** Genuine facilitator initialisation failure: 503 is correct here. */
function unavailablePaymentScopeResponse(
  toolName: string,
  scope: X402PaymentScope | null
): Response {
  const scopeLabel = scope?.label ?? 'the declared execution chain';
  return new Response(
    JSON.stringify({
      error: 'X402_PAYMENT_RAIL_UNAVAILABLE',
      message: `${toolName} requires a matching x402 payment rail for ${scopeLabel}; Insight will not substitute another chain.`,
    }),
    {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
    }
  );
}

/**
 * Lift the verdict and attestation UID from the pre-trade tool's markdown
 * result text (best-effort clone of the JSON-RPC response). The verdict line
 * is `**Verdict: <emoji> PASS**`; the UID line is `- UID: 0x…64-hex…`. A parse
 * failure or absent fields simply anchor with `unknown` / a zero hash.
 */
async function extractMcpVerdictAndUid(
  response: Response
): Promise<{ verdict?: string; attestationUid?: string }> {
  try {
    const body = (await response.clone().json()) as {
      result?: { content?: Array<{ type?: unknown; text?: unknown }> };
    };
    const text = (body?.result?.content ?? [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('\n');
    const uidMatch = text.match(/UID:\s*(0x[0-9a-fA-F]{64})/);
    const verdictMatch = text.match(/Verdict:\s*(?:[^*\n]*?)\b(PASS|CAUTION|DANGER|BLOCK)\b/);
    return { verdict: verdictMatch?.[1], attestationUid: uidMatch?.[1] };
  } catch {
    return {};
  }
}

function newRequestId(): string {
  return `req_${crypto.randomUUID().replace(/-/g, '')}`;
}

function attachRequestId(response: Response, requestId: string): Response {
  response.headers.set('X-Request-Id', requestId);
  return response;
}

/**
 * Attach the same advisory onboarding headers the REST x402 guard emits. The
 * MCP endpoint is the surface agents actually probe first; without these, a
 * bare 402 there gives a machine client no install command and no wallet-free
 * credit path, even though the REST route does. Hints only — the payment body,
 * price, accepts[] and verify/settle path are untouched. Signed-but-rejected
 * requests keep the exact x402 lifecycle response shape, as on REST.
 */
function attachOnboardingHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(x402OnboardingHeaders())) {
    response.headers.set(name, value);
  }
  return response;
}

function encodePaymentHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

/** Canonical `X-Credit-*` receipt for an x402-paid MCP call. */
function attachX402BillingReceipt(
  response: Response,
  input: {
    toolName: string;
    priceCredits: number;
    priceAtomic: string;
    items: number;
    status: 'quote' | 'charged' | 'not_charged';
    exemption?: string;
    zeroReason?: BillingZeroReason;
  }
): void {
  applyCreditBillingHeaders(response.headers, {
    costCredits: input.zeroReason ? 0 : input.priceCredits,
    balance: null,
    balanceAfter: null,
    status: input.zeroReason
      ? 'waived'
      : input.exemption === 'insufficient_data'
        ? 'waived'
        : input.exemption
          ? 'not_charged'
          : input.status,
    zeroReason: input.zeroReason,
  });
  // The on-chain quote is the authoritative USD amount; keep it exact rather
  // than recomputing from the credits list price.
  response.headers.set('X-Credit-Price-USD', atomicUnitsToUsdc(input.priceAtomic));
}

/**
 * HyperCore Core-USDC lifecycle for MCP calls. Core `usdSend` is not an
 * ERC-20 transfer, so it cannot ride the stock exact-scheme x402 server; this
 * mirrors the REST guard's quote → verify → business → settle ordering with
 * plain Request/Response and the `mcp` audit surface.
 */
async function handleHypercoreMcpCall(input: {
  request: Request;
  config: HypercoreX402Config;
  toolName: string;
  priceAtomic: string;
  priceCredits: number;
  items: number;
  requestId: string;
  acquisitionSource: ReturnType<typeof x402AcquisitionSource>;
  runBusiness: () => Promise<Response>;
}): Promise<Response> {
  const { request, config, toolName, priceAtomic, priceCredits, items, requestId } = input;
  const client = createHypercoreFacilitatorClient(config);
  const paymentPayload = hypercorePayloadFromHeader(
    request.headers.get('payment-signature'),
    config
  );

  // No HyperCore payment attached: issue the canonical 402 quote. This is the
  // path that used to fail with X402_PAYMENT_RAIL_UNAVAILABLE.
  if (!paymentPayload) {
    try {
      const requirement = await client.quote(request.url, coreUsdAmountFromAtomic(priceAtomic));
      const body = {
        x402Version: 2,
        error: 'Payment required',
        resource: {
          url: request.url,
          mimeType: 'application/json',
          serviceName: 'Insight Oracle',
        },
        accepts: [requirement],
      };
      const response = new Response(JSON.stringify(body), {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'payment-required': encodePaymentHeader(body),
          'cache-control': 'no-store',
        },
      });
      attachOnboardingHeaders(response);
      attachX402BillingReceipt(response, {
        toolName,
        priceCredits,
        priceAtomic,
        items,
        status: 'quote',
      });
      logUnsignedMcpQuoteSample('payment quote issued', { requestId, toolName, priceAtomic });
      return attachRequestId(response, requestId);
    } catch (error) {
      logger.warn('HyperCore facilitator quote unavailable for MCP call', {
        requestId,
        toolName,
        error: error instanceof Error ? error.message : String(error),
      });
      return attachRequestId(unavailablePaymentScopeResponse(toolName, null), requestId);
    }
  }

  const startedAt = Date.now();
  let verification: { isValid: boolean; payer?: string; invalidReason?: string };
  try {
    verification = await client.verify(paymentPayload);
  } catch (error) {
    logger.warn('HyperCore facilitator verification unavailable', {
      requestId,
      toolName,
      error: error instanceof Error ? error.message : String(error),
    });
    return attachRequestId(
      new Response(JSON.stringify({ error: 'HYPERCORE_FACILITATOR_UNAVAILABLE', requestId }), {
        status: 503,
        headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
      }),
      requestId
    );
  }

  if (!verification.isValid) {
    recordX402Settlement({
      requestId,
      status: 'payment_rejected',
      network: config.network,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - startedAt,
      errorReason: verification.invalidReason ?? 'facilitator_rejected_payment',
      acquisitionSource: input.acquisitionSource,
    });
    const body = {
      x402Version: 2,
      error: 'Payment verification failed',
      resource: { url: request.url, mimeType: 'application/json', serviceName: 'Insight Oracle' },
      accepts: [await client.quote(request.url, coreUsdAmountFromAtomic(priceAtomic))],
    };
    const response = new Response(JSON.stringify(body), {
      status: 402,
      headers: {
        'content-type': 'application/json',
        'payment-required': encodePaymentHeader(body),
        'cache-control': 'no-store',
      },
    });
    attachX402BillingReceipt(response, {
      toolName,
      priceCredits,
      priceAtomic,
      items,
      status: 'not_charged',
      exemption: 'payment_rejected',
    });
    return attachRequestId(response, requestId);
  }

  const amountUsdc = coreUsdAmountFromAtomic(priceAtomic);
  recordX402Settlement({
    requestId,
    status: 'payment_verified',
    network: config.network,
    asset: 'USDC',
    amountUsdc,
    payer: verification.payer,
    surface: 'mcp',
    resource: `mcp:${toolName}`,
    responseTimeMs: Date.now() - startedAt,
    acquisitionSource: input.acquisitionSource,
  });

  const businessStartedAt = Date.now();
  let businessResponse: Response;
  try {
    businessResponse = await input.runBusiness();
  } catch (error) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: verification.payer,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      errorReason: `handler_error:${error instanceof Error ? error.name : 'unknown'}`,
      acquisitionSource: input.acquisitionSource,
    });
    throw error;
  }

  const toolFailed = businessResponse.status < 200 || businessResponse.status >= 300;
  const businessAssessment = await assessMcpBusinessResponse(businessResponse);
  businessResponse = businessAssessment.response;
  const jsonRpcFailed = businessAssessment.failed;
  if (businessAssessment.downgradedFromRejected) {
    recordRejectedOutcome({
      surface: 'x402',
      tool: toolName,
      kind: 'downgraded',
      missingEvidence: businessAssessment.missingEvidence,
    });
  } else if (businessAssessment.outcome === 'rejected') {
    recordRejectedOutcome({ surface: 'x402', tool: toolName, kind: 'billable' });
  }
  if (jsonRpcFailed) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: verification.payer,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      errorReason: businessAssessment.downgradedFromRejected
        ? BILLING_ZERO_REASONS.rejectedWithoutEvidence
        : toolFailed
          ? `handler_failed:${businessResponse.status}`
          : 'mcp_tool_error',
      acquisitionSource: input.acquisitionSource,
    });
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items,
      status: 'not_charged',
      exemption: businessAssessment.downgradedFromRejected ? undefined : 'failed',
      zeroReason: businessAssessment.downgradedFromRejected
        ? BILLING_ZERO_REASONS.rejectedWithoutEvidence
        : undefined,
    });
    return attachRequestId(businessResponse, requestId);
  }

  let settlement: Awaited<ReturnType<typeof client.settle>>;
  try {
    settlement = await client.settle(paymentPayload);
  } catch (error) {
    logger.warn('HyperCore facilitator settlement unavailable', {
      requestId,
      toolName,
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
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items,
      status: 'not_charged',
      exemption: 'settlement_pending',
    });
    return attachRequestId(businessResponse, requestId);
  }

  businessResponse.headers.set('payment-response', encodePaymentHeader(settlement));
  if (settlement.success) {
    // HyperCore settlement has no facilitator purchase id; the on-chain tx hash
    // is the reconcilable receipt.
    attachX402ReceiptHeader(businessResponse, settlement.transaction);
    recordX402Settlement({
      requestId,
      status: 'settled',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: settlement.payer ?? verification.payer,
      txHash: settlement.transaction,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - businessStartedAt,
      // Tool identity lives in `resource`; verdict is reserved for the
      // product verdict and must not be overloaded with an MCP tool name.
      acquisitionSource: input.acquisitionSource,
    });
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items,
      status: 'charged',
    });
  } else {
    recordX402Settlement({
      requestId,
      status: 'settlement_failed',
      network: config.network,
      asset: 'USDC',
      amountUsdc,
      payer: settlement.payer ?? verification.payer,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - businessStartedAt,
      errorReason: settlement.errorReason ?? 'settlement_pending',
      acquisitionSource: input.acquisitionSource,
    });
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items,
      status: 'not_charged',
      exemption: 'settlement_failed',
    });
  }
  return attachRequestId(businessResponse, requestId);
}

export interface McpPaidCallInput {
  request: Request;
  cfg: X402Config;
  toolName: string;
  /** Canonicalized tool arguments from the same JSON-RPC probe. */
  toolArgs?: unknown;
  /** Dispatch the JSON-RPC body through the MCP transport. */
  runBusiness: () => Promise<Response>;
}

/**
 * Run the x402 lifecycle for one MCP tools/call. Mirrors
 * handlePaidPreTradeRequest: quote on payment-error, business first, settle
 * only on a successful tool result. Never throws on payment failure paths —
 * only a genuine internal error propagates.
 */
export async function handleMcpPaidToolCall({
  request,
  cfg,
  toolName,
  toolArgs,
  runBusiness,
}: McpPaidCallInput): Promise<Response> {
  const requestId = newRequestId();
  const args = toolArgs ?? (await extractMcpToolArguments(request));
  // In-window product tools (poll/close/guard/receipt/close-summary) are
  // covered by the purchase that returned their one-time token; the token in
  // the tool arguments is the entitlement check and fails closed without it.
  // No x402 lifecycle runs, so a window buyer is never re-charged per call.
  if (isEntitlementCoveredMcpTool(toolName, args)) {
    return attachRequestId(await runBusiness(), requestId);
  }
  // Offline verification kinds need no upstream read, so they are free. A
  // caller that still attaches a payment signature is rejected explicitly
  // instead of silently settling a zero-value transfer.
  if (isFreeVerifyCall(toolName, args)) {
    if (request.headers.has('payment-signature')) {
      return attachRequestId(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'This verification kind is free; do not attach a payment-signature.',
            },
            id: null,
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        ),
        requestId
      );
    }
    return attachRequestId(await runBusiness(), requestId);
  }
  const quote = resolveMcpCallPrice(toolName, args);
  const priceAtomic = atomicFromMcpPrice(quote);
  const priceCredits = quote.credits;
  const billableItems = getMcpToolBillableItems(toolName, args);
  const paymentScope = x402PaymentScopeForMcpTool(toolName, args);
  const paymentConfig = paymentScope ? x402ConfigForPaymentScope(cfg, paymentScope) : null;
  if (!paymentConfig) {
    return attachRequestId(noEligibleChainResponse(toolName, paymentScope, priceAtomic), requestId);
  }

  // HyperCore Core-USDC has its own verify/settle lifecycle; it must never be
  // routed through the stock EVM x402 server.
  if (paymentScope?.kind === 'hypercore') {
    if (!cfg.hypercore) {
      return attachRequestId(
        noEligibleChainResponse(toolName, paymentScope, priceAtomic),
        requestId
      );
    }
    return handleHypercoreMcpCall({
      request,
      config: cfg.hypercore,
      toolName,
      priceAtomic,
      priceCredits,
      items: billableItems,
      requestId,
      acquisitionSource: x402AcquisitionSource(request),
      runBusiness,
    });
  }

  // No network can serve this amount (e.g. every eligible chain is below
  // `X402_NETWORK_MIN_AMOUNT`). Answer 402 + accepts:[] before the SDK builds
  // a scheme set, so an excluded chain can never surface as a 5xx.
  if (getX402PaymentOptions(paymentConfig, priceAtomic).length === 0) {
    return attachRequestId(
      noEligibleChainResponse(
        toolName,
        paymentScope,
        priceAtomic,
        paymentScope ? floorExclusionForScope(paymentConfig, paymentScope, priceAtomic) : null
      ),
      requestId
    );
  }

  let httpServer: Awaited<ReturnType<typeof getMcpX402HttpServer>>;
  try {
    // The per-call amount remains tool- and input-specific. Bazaar metadata is
    // reserved for the one bare GET product shelf, so a quote for each tool call
    // cannot turn into a separate marketplace item.
    httpServer = await getMcpX402HttpServer(paymentConfig, priceAtomic);
  } catch (error) {
    const unsupportedNetworks = unsupportedNetworksForRailError(error);
    logger.warn('x402 MCP payment rail unavailable', {
      requestId,
      toolName,
      paymentScope: paymentScope?.kind ?? 'undeclared',
      errorName: error instanceof Error ? error.name : 'unknown',
      ...(unsupportedNetworks ? { unsupportedNetworks } : {}),
    });
    return attachRequestId(unavailablePaymentScopeResponse(toolName, paymentScope), requestId);
  }
  const acquisitionSource = x402AcquisitionSource(request);
  const requestStartedAt = Date.now();
  // Clone-read before the transport consumes the body in runBusiness.
  const reputation = await extractReputationOptIn(request, toolName);

  const result = await httpServer.processHTTPRequest({
    adapter: new PlainRequestAdapter(request),
    path: X402_MCP_ROUTE,
    method: request.method,
  });

  if (result.type === 'payment-error') {
    const hasPaymentSignature = request.headers.has('payment-signature');
    // A bare quote is not a billing event. It is especially common when a
    // catalog crawler is deciding whether to pay, so do not turn it into an
    // after()-scheduled Supabase insert. A signed but rejected request is
    // materially different and remains an auditable payment lifecycle event.
    if (hasPaymentSignature) {
      recordX402Settlement({
        requestId,
        status: 'payment_rejected',
        network: null,
        surface: 'mcp',
        resource: `mcp:${toolName}`,
        responseTimeMs: Date.now() - requestStartedAt,
        errorReason: 'facilitator_rejected_payment',
        acquisitionSource,
      });
      logger.warn('x402 MCP payment rejected', { requestId, toolName, priceAtomic });
    } else {
      logUnsignedMcpQuoteSample('payment quote issued', { requestId, toolName, priceAtomic });
    }
    const response = toResponse(result.response);
    if (!hasPaymentSignature) {
      attachOnboardingHeaders(response);
    }
    attachX402BillingReceipt(response, {
      toolName,
      priceCredits,
      priceAtomic,
      items: billableItems,
      status: hasPaymentSignature ? 'not_charged' : 'quote',
      exemption: hasPaymentSignature ? 'payment_rejected' : undefined,
    });
    return attachRequestId(response, requestId);
  }

  if (result.type === 'no-payment-required') {
    // The route is registered and protected, so this branch is defensive.
    logger.warn('x402 server classified MCP request as unpaid', { requestId });
    return attachRequestId(
      toResponse({
        status: 402,
        headers: { 'Cache-Control': 'no-store' },
        body: { error: 'X402_PAYMENT_REQUIRED' },
      }),
      requestId
    );
  }

  recordX402Settlement({
    requestId,
    status: 'payment_verified',
    ...paymentAuditFields(result.paymentRequirements),
    surface: 'mcp',
    resource: `mcp:${toolName}`,
    responseTimeMs: Date.now() - requestStartedAt,
    acquisitionSource,
  });

  // payment-verified: dispatch first, settle only on success.
  const businessStartedAt = Date.now();
  let businessResponse: Response;
  try {
    businessResponse = await runBusiness();
  } catch (error) {
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - businessStartedAt,
      errorReason: `handler_error:${error instanceof Error ? error.name : 'unknown'}`,
      acquisitionSource,
    });
    throw error;
  }

  const toolFailed = businessResponse.status < 200 || businessResponse.status >= 300;
  const businessAssessment = await assessMcpBusinessResponse(businessResponse);
  businessResponse = businessAssessment.response;
  const jsonRpcFailed = businessAssessment.failed;

  if (businessAssessment.downgradedFromRejected) {
    recordRejectedOutcome({
      surface: 'x402',
      tool: toolName,
      kind: 'downgraded',
      missingEvidence: businessAssessment.missingEvidence,
    });
  } else if (businessAssessment.outcome === 'rejected') {
    recordRejectedOutcome({ surface: 'x402', tool: toolName, kind: 'billable' });
  }

  if (jsonRpcFailed) {
    // Verified signature but no completed tool result: nothing is charged.
    // Audit as verify-only so the operator can see paid-call failure rates.
    recordX402Settlement({
      requestId,
      status: 'business_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - businessStartedAt,
      errorReason: businessAssessment.downgradedFromRejected
        ? BILLING_ZERO_REASONS.rejectedWithoutEvidence
        : toolFailed
          ? `handler_failed:${businessResponse.status}`
          : 'mcp_tool_error',
      acquisitionSource,
    });
    logger.info('x402 MCP business failed, settlement skipped', {
      requestId,
      toolName,
      status: businessResponse.status,
      jsonRpcFailed,
      downgradedFromRejected: businessAssessment.downgradedFromRejected,
    });
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items: billableItems,
      status: 'not_charged',
      exemption: businessAssessment.downgradedFromRejected ? undefined : 'failed',
      zeroReason: businessAssessment.downgradedFromRejected
        ? BILLING_ZERO_REASONS.rejectedWithoutEvidence
        : undefined,
    });
    return attachRequestId(businessResponse, requestId);
  }

  recordX402Settlement({
    requestId,
    status: 'business_succeeded',
    ...paymentAuditFields(result.paymentRequirements),
    surface: 'mcp',
    resource: `mcp:${toolName}`,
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
    attachX402ReceiptHeader(businessResponse, businessResponse.headers.get(UVD_PURCHASE_HEADER));
    const atomic = settle.amount ?? result.paymentRequirements.amount;
    const requirementAudit = paymentAuditFields(result.paymentRequirements);
    const amountUsdc = requirementAudit.amountUsdc ?? atomicUnitsToUsdc(String(atomic));
    recordX402Settlement({
      requestId,
      status: 'settled',
      txHash: settle.transaction,
      payer: settle.payer,
      amountUsdc,
      network: requirementAudit.network,
      asset: requirementAudit.asset,
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - settlementStartedAt,
      // Tool identity lives in `resource`; do not overload the verdict column.
      acquisitionSource,
    });

    if (reputation.optedIn && reputation.agentId != null) {
      // Best-effort: parse the result in-request, defer only the DB insert
      // past the response via after() (same pattern as the REST pre-trade
      // hook). enqueueReputationAnchor never throws.
      const observed = await extractMcpVerdictAndUid(businessResponse);
      const anchorInput = {
        requestId,
        payer: settle.payer ?? '',
        agentId: reputation.agentId,
        verdict: observed.verdict,
        attestationUid: observed.attestationUid,
        paymentNetwork: requirementAudit.network,
        paymentTxHash: settle.transaction ?? null,
        amountUsdc,
      };
      try {
        after(() => enqueueReputationAnchor(anchorInput));
      } catch {
        void enqueueReputationAnchor(anchorInput);
      }
    }
  } else {
    recordX402Settlement({
      requestId,
      status: 'settlement_failed',
      ...paymentAuditFields(result.paymentRequirements),
      surface: 'mcp',
      resource: `mcp:${toolName}`,
      responseTimeMs: Date.now() - settlementStartedAt,
      errorReason: settle.errorReason,
      acquisitionSource,
    });
    logger.warn('x402 MCP settlement failed after successful tool call', {
      requestId,
      toolName,
      errorReason: settle.errorReason,
    });
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items: billableItems,
      status: 'not_charged',
      exemption: 'settlement_failed',
    });
  }

  if (settle.success) {
    attachX402BillingReceipt(businessResponse, {
      toolName,
      priceCredits,
      priceAtomic,
      items: billableItems,
      status: 'charged',
    });
  }

  return attachRequestId(businessResponse, requestId);
}
