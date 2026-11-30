import { NextResponse } from 'next/server';

import { topUpCredits } from '@/lib/billing/creditWallet';
import { getEndpointCreditCost } from '@/lib/billing/productPricing';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  telegramAssessmentMeteringKey,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
const ASSESSMENT_COST = getEndpointCreditCost('/api/v1/safety/prediction-guard/attestation');
const SOURCE_EVIDENCE_COST = getEndpointCreditCost('/api/v1/polymarket/evidence');

/** Compensate an idempotently charged assessment when Telegram could not deliver its result. */
export async function POST(request: Request) {
  if (!(await isTelegramServiceRequest(request))) {
    return NextResponse.json({ success: false, message: 'Unauthorized' }, { status: 401 });
  }
  const body = await readTelegramJson(request);
  if (
    !body ||
    !telegramUserIdSchema(body.telegramUserId) ||
    typeof body.updateId !== 'number' ||
    !Number.isSafeInteger(body.updateId) ||
    body.updateId < 0 ||
    (body.product !== undefined &&
      body.product !== 'assessment' &&
      body.product !== 'source_evidence')
  ) {
    return NextResponse.json(
      { success: false, message: 'Invalid refund request' },
      { status: 400 }
    );
  }

  const meteringKey = await telegramAssessmentMeteringKey(body.telegramUserId, body.updateId);
  const isEvidence = body.product === 'source_evidence';
  const expectedCost = isEvidence ? SOURCE_EVIDENCE_COST : ASSESSMENT_COST;
  const client = createServiceRoleClient();
  const { data: charge, error } = await client
    .from('credit_ledger')
    .select('user_id, delta, kind, reason')
    .eq('metering_key', meteringKey)
    .maybeSingle();
  if (error)
    return NextResponse.json(
      { success: false, message: 'Charge lookup unavailable' },
      { status: 503 }
    );
  if (!charge) return NextResponse.json({ success: true, refunded: false, reason: 'NOT_CHARGED' });
  const allowedReasons = [
    'telegram_polymarket_assessment',
    'telegram_polymarket_assessment_assessment',
    'telegram_kalshi_assessment',
    'telegram_base_lending_assessment',
    'telegram_hyperliquid_perps_assessment',
    'telegram_dex_swap_assessment',
    'telegram_polymarket_source_evidence',
  ];
  if (
    charge.kind !== 'usage' ||
    Number(charge.delta) !== -expectedCost ||
    !allowedReasons.includes(charge.reason) ||
    isEvidence !== (charge.reason === 'telegram_polymarket_source_evidence')
  ) {
    return NextResponse.json(
      { success: false, message: 'Assessment charge did not match refund policy' },
      { status: 409 }
    );
  }

  const balance = await topUpCredits({
    userId: charge.user_id,
    amount: expectedCost,
    meteringKey: `refund:${meteringKey}`,
    kind: 'refund',
    ref: meteringKey,
    source: 'wallet',
    reason: 'telegram_delivery_failed',
    requestId: `tg-refund-${body.updateId}`,
    meta: {
      channel: 'telegram',
      product: charge.reason
        .replace(/^telegram_/, '')
        .replace(/_assessment$/, '')
        .replace(/_source_evidence$/, ''),
      reason: 'delivery_failed',
    },
  });
  if (balance === null) {
    return NextResponse.json(
      { success: false, message: 'Refund could not be confirmed' },
      { status: 503 }
    );
  }
  return NextResponse.json(
    { success: true, refunded: true, balance },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
