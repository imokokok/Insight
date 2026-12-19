export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ success: false, code: 'MARKET_FEED_RETIRED' }, { status: 410 });
}
