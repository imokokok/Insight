import { NextResponse } from 'next/server';

import { getWalletBalance } from '@/lib/billing/creditWallet';
import { getEndpointCreditCost } from '@/lib/billing/productPricing';
import { attestPolymarketSourceEvidence } from '@/lib/prediction/polymarketEvidenceAttestation';
import {
  collectPolymarketMarketEvidence,
  PolymarketEvidenceError,
  PolymarketEvidenceInputSchema,
} from '@/lib/prediction/polymarketV2/sourceEvidence';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  sha256Hex,
  telegramAssessmentMeteringKey,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
export const maxDuration = 30;
const COST = getEndpointCreditCost('/api/v1/polymarket/evidence');

/** Collect reviewed BLS-only evidence for a linked Telegram user and charge after signing. */
export async function POST(request: Request) {
  if (!(await isTelegramServiceRequest(request)))
    return NextResponse.json({ success: false, code: 'UNAUTHORIZED' }, { status: 401 });
  const body = await readTelegramJson(request);
  if (
    !body ||
    !telegramUserIdSchema(body.telegramUserId) ||
    typeof body.updateId !== 'number' ||
    !Number.isSafeInteger(body.updateId) ||
    body.updateId < 0
  )
    return NextResponse.json({ success: false, code: 'INVALID_REQUEST' }, { status: 400 });
  const parsed = PolymarketEvidenceInputSchema.safeParse({ marketId: body.marketId });
  if (!parsed.success)
    return NextResponse.json({ success: false, code: 'INVALID_MARKET_ID' }, { status: 400 });

  const client = createServiceRoleClient();
  const { data: link, error: linkError } = await client
    .from('telegram_account_links')
    .select('user_id')
    .eq('telegram_user_id', body.telegramUserId)
    .maybeSingle();
  if (linkError)
    return NextResponse.json({ success: false, code: 'ACCOUNT_UNAVAILABLE' }, { status: 503 });
  if (!link?.user_id)
    return NextResponse.json(
      { success: false, code: 'TELEGRAM_ACCOUNT_NOT_LINKED' },
      { status: 403 }
    );

  const wallet = await getWalletBalance(link.user_id);
  if (
    !wallet ||
    !Number.isSafeInteger(wallet.balance) ||
    !Number.isSafeInteger(wallet.frozen) ||
    wallet.frozen > wallet.balance
  )
    return NextResponse.json({ success: false, code: 'BILLING_UNAVAILABLE' }, { status: 503 });
  if (wallet.balance - wallet.frozen < COST)
    return NextResponse.json(
      {
        success: false,
        code: 'CREDIT_EXHAUSTED',
        costCredits: COST,
        availableCredits: wallet.balance - wallet.frozen,
      },
      { status: 402 }
    );

  let evidence: Awaited<ReturnType<typeof collectPolymarketMarketEvidence>>;
  let attestation: Awaited<ReturnType<typeof attestPolymarketSourceEvidence>>;
  try {
    evidence = await collectPolymarketMarketEvidence(parsed.data, {
      allowedProviders: new Set(['bls.series', 'bls.percent-change']),
    });
    attestation = await attestPolymarketSourceEvidence(evidence);
  } catch (error) {
    const status = error instanceof PolymarketEvidenceError ? error.status : 502;
    const code = error instanceof PolymarketEvidenceError ? error.code : 'UPSTREAM_ERROR';
    return NextResponse.json(
      {
        success: false,
        code,
        message:
          error instanceof Error
            ? error.message
            : 'Source evidence unavailable. No credits were charged.',
      },
      { status, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!attestation)
    return NextResponse.json(
      {
        success: false,
        code: 'ATTESTATION_UNAVAILABLE',
        message: 'Source evidence signing is not configured. No credits were charged.',
      },
      { status: 503 }
    );

  const requestId = `tg-${(await sha256Hex(String(body.updateId))).slice(0, 20)}`;
  const meteringKey = await telegramAssessmentMeteringKey(body.telegramUserId, body.updateId);
  const { data: charge, error: chargeError } = await client.rpc('consume_telegram_credits', {
    p_telegram_user_id: body.telegramUserId,
    p_cost: COST,
    p_metering_key: meteringKey,
    p_request_id: requestId,
    p_meta: {
      channel: 'telegram',
      product: 'polymarket_source_evidence',
      marketId: parsed.data.marketId,
      requestHash: await sha256Hex(JSON.stringify(parsed.data)),
    },
  });
  if (chargeError || !charge || typeof charge !== 'object' || typeof charge.ok !== 'boolean')
    return NextResponse.json(
      {
        success: false,
        code: 'BILLING_UNAVAILABLE',
        message: 'Evidence could not be delivered because its charge could not be confirmed.',
      },
      { status: 503 }
    );
  if (charge.ok && charge.idempotent === true)
    return NextResponse.json(
      {
        success: false,
        code: 'TELEGRAM_UPDATE_ALREADY_CHARGED',
        message: 'This Telegram update was already charged. Start a fresh confirmation.',
      },
      { status: 409, headers: { 'Cache-Control': 'no-store' } }
    );
  if (!charge.ok)
    return NextResponse.json(
      {
        success: false,
        code:
          charge.reason === 'ACCOUNT_NOT_LINKED'
            ? 'TELEGRAM_ACCOUNT_NOT_LINKED'
            : 'CREDIT_EXHAUSTED',
        message: 'The evidence was not charged because the available balance changed.',
        availableCredits: typeof charge.balance === 'number' ? charge.balance : 0,
        costCredits: COST,
      },
      { status: 402, headers: { 'Cache-Control': 'no-store' } }
    );

  return NextResponse.json(
    {
      success: true,
      data: { evidence, attestation },
      billing: {
        chargedCredits: COST,
        balanceAfter: typeof charge.balance === 'number' ? charge.balance : wallet.balance - COST,
        chargeConfirmed: true,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
