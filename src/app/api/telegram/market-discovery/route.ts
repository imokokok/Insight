import { NextResponse } from 'next/server';

import {
  MultiOutcomeDiscoveryInputSchema,
  discoverMultiOutcomeMarketGroups,
} from '@/lib/prediction/multiOutcomeAssessment';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
export const maxDuration = 20;

/** Bounded, read-only discovery endpoint for Telegram's multi-outcome market flow. */
export async function POST(request: Request) {
  if (!(await isTelegramServiceRequest(request))) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
  }
  const body = await readTelegramJson(request);
  if (!body || !telegramUserIdSchema(body.telegramUserId)) {
    return NextResponse.json(
      { success: false, message: 'Invalid Telegram account' },
      { status: 400 }
    );
  }
  const input = MultiOutcomeDiscoveryInputSchema.safeParse({
    venue: body.venue,
    query: body.query,
    limit: body.limit,
    ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
    ...(body.network !== undefined ? { network: body.network } : {}),
    ...(body.includeRelated !== undefined ? { includeRelated: body.includeRelated } : {}),
  });
  if (!input.success) {
    return NextResponse.json(
      { success: false, message: 'Invalid multi-outcome discovery request' },
      { status: 400 }
    );
  }
  try {
    const data = await discoverMultiOutcomeMarketGroups(input.data);
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      {
        success: false,
        code: 'MARKET_DISCOVERY_UNAVAILABLE',
        message: 'Market discovery is temporarily unavailable.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
