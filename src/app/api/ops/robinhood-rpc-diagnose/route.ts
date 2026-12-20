import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';

async function one(id: number): Promise<number | string> {
  try {
    const r = await fetch(RPC_URL, {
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

async function serial(count: number): Promise<Array<number | string>> {
  const statuses: Array<number | string> = [];
  for (let i = 0; i < count; i += 1) statuses.push(await one(1000 + i));
  return statuses;
}

async function oneBatch(size: number): Promise<{ status: number | string; results: number }> {
  const payload = Array.from({ length: size }, (_, i) => ({
    jsonrpc: '2.0',
    id: 2000 + i,
    method: 'eth_blockNumber',
    params: [],
  }));
  try {
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { status: r.status, results: 0 };
    const body = (await r.json()) as unknown;
    const results = Array.isArray(body)
      ? body.filter((item) => item && typeof item === 'object' && 'result' in item).length
      : 0;
    return { status: r.status, results };
  } catch (e) {
    return { status: `ERR:${(e as Error).name}`, results: 0 };
  }
}

export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth) return auth;
  const single = await one(1);
  const burst = await Promise.all(Array.from({ length: 18 }, (_, i) => one(i + 2)));
  const serialResults = await serial(18);
  const batch18 = await oneBatch(18);
  return NextResponse.json(
    { single, burst, serial: serialResults, batch18 },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
