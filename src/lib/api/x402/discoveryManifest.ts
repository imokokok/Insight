import {
  X402_PAYMENT_SCOPE,
  X402_REST_PAYMENT_SCOPE_BY_PATH,
  x402ConfigForPaymentScope,
  type X402PaymentScope,
} from './capabilityPayment';
import { X402_MULTICHAIN_EVM_LENDING_GUARD_ROUTE } from './config';
import {
  getX402PaymentOptions,
  tokenDecimalsForNetwork,
  type X402Config,
  type X402PaymentOption,
  type X402NetworkId,
  X402_MCP_ROUTE,
} from './config';
import template from './discoveryManifest.template.json';
import { priceAtomicForTool } from './mcpBridge';
import { paidRestRouteAmountOverride } from './paidRouteAmounts';
import { MCP_INDEXER_QUOTE_TOOL } from './resourceServer';

type TemplateAcceptance = { amount: string };
type TemplateResource = {
  accepts: TemplateAcceptance[];
  description: string;
  method: string;
  url: string;
};
type TemplateManifest = {
  attestation: { type: string };
  description: string;
  discovery: {
    agentId: number;
    agentRegistry: string;
    builderCode: string;
    builderCodeStandard: string;
    capabilityCatalog: string;
  };
  docs: string;
  kind: string;
  name: string;
  resources: TemplateResource[];
  updated: string;
  x402Version: number;
};

export type DiscoveryAcceptance = {
  amount: string;
  asset: string;
  assetDecimals: number;
  assetSymbol: 'USDC' | 'USDT';
  extra?: { name: string; version: '2' };
  maxTimeoutSeconds: number;
  network: string;
  payTo: string;
  scheme: 'exact';
};

type DiscoveryResource = Omit<TemplateResource, 'accepts'> & { accepts: DiscoveryAcceptance[] };

export type X402DiscoveryManifest = Omit<TemplateManifest, 'resources'> & {
  dynamicPaymentOptions: Array<{
    asset: 'USDC';
    method: string;
    network: string;
    payTo: string;
    quoteRequired: true;
    resourceUrl: string;
    scheme: 'exact';
  }>;
  requestBoundResources: Array<{
    acceptsByChainId: Record<string, DiscoveryAcceptance[]>;
    description: string;
    method: string;
    paymentScope: 'validated-request-chain';
    url: string;
  }>;
  resources: DiscoveryResource[];
};

const manifestTemplate = template as TemplateManifest;

const X402_MANIFEST_UPDATED = '2026-12-04';
const X402_PRODUCT_DESCRIPTION =
  'Insight Pre-Trade Decision Intelligence is one x402 marketplace product, published as one marketplace resource through a unified MCP service that combines oracle evidence, risk analysis, and scenario-specific rules into explainable pre-trade decisions. Paid calls are dynamically priced by tool, operation, and billable inputs; the live HTTP 402 requirement is authoritative for each call. Optional signed assessment records are available. Advisory only (insightDoesNotEnforce: true): Insight never signs, broadcasts, or enforces actions.';
const X402_MCP_RESOURCE_DESCRIPTION =
  'The single listing is served via MCP streamable HTTP at POST /api/mcp. Free protocol discovery provides one catalog for oracle evidence, risk analysis, pre-trade decisions, proofs, and position lifecycle. Canonical tools: trade_guard, trade_proof, and position_lifecycle; 13 deprecated aliases remain callable until 2027-01-06. trade_guard check_safety returns PASS, CAUTION, DANGER, or BLOCK with reasons. The accepts amount is the representative flagship check_safety shelf quote. Paid tools/call quotes are dynamic by tool, operation, and billable inputs; the live HTTP 402 requirement is authoritative for each call. Configured EVM and Solana rails appear in accepts. Eligible HyperCore payments are request-bound and declared in dynamicPaymentOptions. Existing direct REST routes remain available with route-specific payment scopes and pricing, but are not separate marketplace listings. Advisory only: Insight never signs, broadcasts, or enforces actions.';

function pathFromUrl(url: string): string {
  return new URL(url).pathname;
}

function staticScopeForPath(path: string): X402PaymentScope {
  if (path === X402_MCP_ROUTE) return X402_PAYMENT_SCOPE.multichain;
  return X402_REST_PAYMENT_SCOPE_BY_PATH[path] ?? X402_PAYMENT_SCOPE.configured;
}

function symbolFor(option: X402PaymentOption): 'USDC' | 'USDT' {
  return option.tokenName === 'Tether USD' ? 'USDT' : 'USDC';
}

function toAcceptance(option: X402PaymentOption, cfg: X402Config): DiscoveryAcceptance {
  const isEvm = option.family === 'evm';
  return {
    amount: option.amountAtomic,
    asset: option.asset,
    assetDecimals: isEvm ? tokenDecimalsForNetwork(option.network as X402NetworkId) : 6,
    assetSymbol: symbolFor(option),
    ...(isEvm && option.tokenName
      ? { extra: { name: option.tokenName, version: '2' as const } }
      : {}),
    maxTimeoutSeconds: cfg.maxTimeoutSeconds,
    network: option.network,
    payTo: option.payTo,
    scheme: 'exact',
  };
}

function acceptsForScope(
  cfg: X402Config,
  scope: X402PaymentScope,
  amountAtomic: string,
  supportedNetworks?: ReadonlySet<string>
): DiscoveryAcceptance[] {
  const scoped = x402ConfigForPaymentScope(cfg, scope);
  return scoped
    ? getX402PaymentOptions(scoped, amountAtomic)
        .filter((option) => !supportedNetworks || supportedNetworks.has(option.network))
        .map((option) => toAcceptance(option, scoped))
    : [];
}

function isRequestBoundResource(path: string): boolean {
  return path === X402_MULTICHAIN_EVM_LENDING_GUARD_ROUTE;
}

function amountForPath(cfg: X402Config, path: string): string {
  if (path === X402_MCP_ROUTE) {
    return priceAtomicForTool(MCP_INDEXER_QUOTE_TOOL, { op: 'check_safety' });
  }
  return paidRestRouteAmountOverride(path) ?? cfg.amountAtomic;
}

const MULTICHAIN_SCOPES: ReadonlyArray<readonly [string, X402PaymentScope]> = [
  ['56', X402_PAYMENT_SCOPE.bnb],
  ['137', X402_PAYMENT_SCOPE.polygon],
  ['8453', X402_PAYMENT_SCOPE.base],
  ['42161', X402_PAYMENT_SCOPE.arbitrum],
];

/**
 * Produce the public discovery document from the same route scope resolver
 * used by the live payment guards. This prevents a generic merchant rail from
 * being published for a fixed-chain or request-derived endpoint.
 *
 * HyperCore requirements deliberately remain outside `accepts`: the merchant
 * facilitator issues a short-lived, request-bound `quoteId`, so a discovery
 * document cannot honestly provide a reusable payment requirement. Consumers
 * must retrieve that option from the live unpaid 402 response.
 */
export function buildX402DiscoveryManifest(
  cfg: X402Config,
  supportedNetworks?: ReadonlySet<string>
): X402DiscoveryManifest {
  const resources: DiscoveryResource[] = [];
  const requestBoundResources: X402DiscoveryManifest['requestBoundResources'] = [];
  const dynamicPaymentOptions: X402DiscoveryManifest['dynamicPaymentOptions'] = [];

  for (const resource of manifestTemplate.resources) {
    const path = pathFromUrl(resource.url);
    const amountAtomic = amountForPath(cfg, path);

    if (isRequestBoundResource(path)) {
      const acceptsByChainId = Object.fromEntries(
        MULTICHAIN_SCOPES.map(([chainId, scope]) => [
          chainId,
          acceptsForScope(cfg, scope, amountAtomic, supportedNetworks),
        ]).filter(([, accepts]) => accepts.length > 0)
      );
      if (Object.keys(acceptsByChainId).length > 0) {
        requestBoundResources.push({
          acceptsByChainId,
          description: resource.description,
          method: resource.method,
          paymentScope: 'validated-request-chain',
          url: resource.url,
        });
      }
      continue;
    }

    const scope = staticScopeForPath(path);
    const scoped = x402ConfigForPaymentScope(cfg, scope);
    if (!scoped) continue;
    const accepts = getX402PaymentOptions(scoped, amountAtomic)
      .filter((option) => !supportedNetworks || supportedNetworks.has(option.network))
      .map((option) => toAcceptance(option, scoped));
    if (accepts.length === 0) continue;
    resources.push({
      ...resource,
      ...(path === X402_MCP_ROUTE ? { description: X402_MCP_RESOURCE_DESCRIPTION } : {}),
      accepts,
    });

    const hypercore = path === X402_MCP_ROUTE ? cfg.hypercore : scoped.hypercore;
    if (hypercore) {
      dynamicPaymentOptions.push({
        asset: 'USDC',
        method: resource.method,
        network: hypercore.network,
        payTo: hypercore.payTo,
        quoteRequired: true,
        resourceUrl: resource.url,
        scheme: 'exact',
      });
    }
  }

  return {
    ...manifestTemplate,
    description: X402_PRODUCT_DESCRIPTION,
    dynamicPaymentOptions,
    requestBoundResources,
    resources,
    updated: X402_MANIFEST_UPDATED,
  };
}
