import { NextResponse } from 'next/server';

import { x402ConfigForPaymentScope, X402_PAYMENT_SCOPE } from '@/lib/api/x402/capabilityPayment';
import { getX402Config, X402_MCP_ROUTE } from '@/lib/api/x402/config';
import { buildX402DiscoveryManifest } from '@/lib/api/x402/discoveryManifest';
import { priceAtomicForTool } from '@/lib/api/x402/mcpBridge';
import {
  getMcpX402HttpServer,
  MCP_INDEXER_QUOTE_TOOL,
  X402PaymentRailUnavailableError,
} from '@/lib/api/x402/resourceServer';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** Public x402 discovery generated from the live route-payment configuration. */
export async function GET() {
  const cfg = getX402Config();
  const paymentConfig = x402ConfigForPaymentScope(cfg, X402_PAYMENT_SCOPE.multichain);
  if (!paymentConfig) {
    return NextResponse.json(buildX402DiscoveryManifest(cfg, new Set()), {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const shelfAmount = priceAtomicForTool(MCP_INDEXER_QUOTE_TOOL, { op: 'check_safety' });
  try {
    const server = await getMcpX402HttpServer(paymentConfig, shelfAmount, MCP_INDEXER_QUOTE_TOOL);
    const supportedNetworks = new Set(
      (server.routes[X402_MCP_ROUTE]?.accepts ?? []).map((option) => option.network)
    );
    return NextResponse.json(buildX402DiscoveryManifest(cfg, supportedNetworks), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (!(error instanceof X402PaymentRailUnavailableError)) throw error;
    return NextResponse.json(
      { error: 'X402_PAYMENT_RAIL_UNAVAILABLE', message: 'No x402 payment rail is available.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
