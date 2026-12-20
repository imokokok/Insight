import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
const POOL = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca';

async function batch(size: number, startId: number) {
  const payload = Array.from({ length: size }, (_, i) => ({
    jsonrpc: '2.0',
    id: startId + i,
    method: 'eth_call',
    params: [{ to: POOL, data: '0x0dfe1681' }, 'latest'],
  }));
  try {
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await r.text()).slice(0, 300);
    let results = 0;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Array.isArray(parsed)) results = parsed.filter((x) => x && 'result' in x).length;
    } catch {
      // keep results at 0
    }
    return { status: r.status, results, body };
  } catch (e) {
    return { status: `ERR:${(e as Error).name}`, results: 0, body: '' };
  }
}

export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth) return auth;
  const first = await batch(1, 1);
  const batch15 = await batch(15, 100);
  return NextResponse.json({ first, batch15 }, { headers: { 'Cache-Control': 'no-store' } });
}
