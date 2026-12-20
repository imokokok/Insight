import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const URL = 'https://rpc.mainnet.chain.robinhood.com';

async function one(id: number): Promise<number | string> {
  try {
    const r = await fetch(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'eth_blockNumber', params: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    return r.status;
  } catch (e) {
    return `ERR:${(e as Error).name}`;
  }
}

export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth) return auth;
  const single = await one(1);
  const burst = await Promise.all(Array.from({ length: 18 }, (_, i) => one(i + 2)));
  return NextResponse.json({ single, burst }, { headers: { 'Cache-Control': 'no-store' } });
}
