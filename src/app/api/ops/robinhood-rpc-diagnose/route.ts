import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
const POOL = '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca';

async function call(id: number) {
  try {
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'eth_call',
        params: [{ to: POOL, data: '0x0dfe1681' }, 'latest'],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const headers: Record<string, string> = {};
    r.headers.forEach((value, key) => {
      if (/rate|retry|limit|quota|remaining/i.test(key)) headers[key] = value;
    });
    const body = (await r.text()).slice(0, 400);
    return { status: r.status, headers, body };
  } catch (e) {
    return { status: `ERR:${(e as Error).name}`, headers: {}, body: '' };
  }
}

export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth) return auth;
  const first = await call(1);
  const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => call(i + 2)));
  const throttled = burst.find((item) => item.status === 429);
  return NextResponse.json(
    { first, burstStatuses: burst.map((item) => item.status), throttled },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
