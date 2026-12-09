import { NextResponse } from 'next/server';

import { getHyperliquidOutcomeChoices } from '@/lib/prediction/hyperliquidOutcomeCatalog';
import {
  HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID,
  HYPERLIQUID_HIP4_PROTOCOL_ID,
  HyperliquidOutcomeGuardInputSchema,
  assessHyperliquidOutcomeGuard,
} from '@/lib/prediction/hyperliquidOutcomeGuard';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
export const maxDuration = 20;

/** Bounded HIP-4 question/outcome selection and fresh selected-side quote endpoint. */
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
  const protocolId =
    body.network === 'testnet'
      ? HYPERLIQUID_HIP4_PROTOCOL_ID
      : body.network === 'mainnet'
        ? HYPERLIQUID_HIP4_MAINNET_PROTOCOL_ID
        : null;
  if (!protocolId) {
    return NextResponse.json({ success: false, message: 'Invalid HIP-4 network' }, { status: 400 });
  }

  try {
    if (body.mode === 'reference') {
      const input = HyperliquidOutcomeGuardInputSchema.safeParse({
        protocolId,
        outcomeId: body.outcomeId,
        action: body.action,
      });
      if (!input.success)
        return NextResponse.json(
          { success: false, message: 'Invalid HIP-4 quote request' },
          { status: 400 }
        );
      const data = await assessHyperliquidOutcomeGuard(input.data);
      return NextResponse.json(
        { success: true, data },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (body.mode === 'outcome' || body.mode === 'question') {
      const id = Number(body.id);
      const kind = body.mode;
      if (
        !Number.isSafeInteger(id) ||
        id < (kind === 'question' ? 0 : 1) ||
        id > 1_000_000_000 ||
        (body.offset !== undefined && !Number.isSafeInteger(body.offset)) ||
        (body.limit !== undefined && !Number.isSafeInteger(body.limit))
      )
        return NextResponse.json(
          { success: false, message: 'Invalid HIP-4 selection request' },
          { status: 400 }
        );
      const data = await getHyperliquidOutcomeChoices({
        protocolId,
        kind,
        id,
        offset: body.offset === undefined ? 0 : Number(body.offset),
        limit: body.limit === undefined ? (kind === 'question' ? 8 : 1) : Number(body.limit),
      });
      return NextResponse.json(
        { success: true, data },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      { success: false, message: 'Invalid HIP-4 request mode' },
      { status: 400 }
    );
  } catch {
    return NextResponse.json(
      {
        success: false,
        code: 'HIP4_MARKET_UNAVAILABLE',
        message: 'HIP-4 market data are temporarily unavailable.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
