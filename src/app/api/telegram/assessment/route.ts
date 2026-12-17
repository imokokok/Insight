import { NextResponse } from 'next/server';

import { getWalletBalance } from '@/lib/billing/creditWallet';
import { getEndpointCreditCost } from '@/lib/billing/productPricing';
import {
  HyperliquidOutcomeGuardInputSchema,
  assessHyperliquidOutcomeGuard,
} from '@/lib/prediction/hyperliquidOutcomeGuard';
import { attestHyperliquidOutcomeGuardResult } from '@/lib/prediction/hyperliquidOutcomeGuardAttestation';
import { KALSHI_GUARD_PROTOCOL_ID } from '@/lib/prediction/kalshi';
import type { KalshiGuardResult } from '@/lib/prediction/kalshiGuard';
import { attestKalshiGuardResult } from '@/lib/prediction/kalshiGuardAttestation';
import { assessKalshiMultiOutcomeRealtime } from '@/lib/prediction/kalshiMultiOutcomeRealtime';
import {
  MultiOutcomeAssessmentInputSchema,
  assessMultiOutcomeMarket,
} from '@/lib/prediction/multiOutcomeAssessment';
import { attestMultiOutcomeAssessment } from '@/lib/prediction/multiOutcomeAssessmentAttestation';
import type { PolymarketGuardResult } from '@/lib/prediction/polymarketGuard';
import { attestPolymarketGuardResult } from '@/lib/prediction/polymarketGuardAttestation';
import { attestPolymarketMarketAssessment } from '@/lib/prediction/polymarketMarketAssessmentAttestation';
import {
  PolymarketAssessmentInputSchema,
  assessPolymarketMarket,
} from '@/lib/prediction/polymarketV2/market';
import {
  PredictionGuardInputSchema,
  assessPredictionGuard,
} from '@/lib/prediction/predictionGuard';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { createTelegramAssessmentEvidenceContract } from '@/lib/telegram/evidence-contract';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  sha256Hex,
  telegramAssessmentMeteringKey,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
export const maxDuration = 30;
const ASSESSMENT_COST = getEndpointCreditCost('/api/v1/safety/prediction-guard/attestation');

type TelegramPredictionVenue = 'polymarket' | 'kalshi' | 'hyperliquid_hip4';

function telegramPredictionBillingProduct(input: {
  isHip4Outcome: boolean;
  multiOutcomeVenue?: TelegramPredictionVenue;
  protocolId?: string;
}): string {
  if (input.isHip4Outcome || input.multiOutcomeVenue === 'hyperliquid_hip4')
    return 'hyperliquid_hip4';
  if (input.multiOutcomeVenue === 'kalshi' || input.protocolId === KALSHI_GUARD_PROTOCOL_ID)
    return 'kalshi';
  return 'polymarket_assessment';
}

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
    body.updateId < 0
  ) {
    return NextResponse.json(
      { success: false, message: 'Invalid Telegram assessment request' },
      { status: 400 }
    );
  }
  const guardInput = PredictionGuardInputSchema.safeParse(body.input);
  const marketInput = PolymarketAssessmentInputSchema.safeParse(body.input);
  const multiOutcomeInput = MultiOutcomeAssessmentInputSchema.safeParse(body.input);
  const hip4OutcomeInput = HyperliquidOutcomeGuardInputSchema.safeParse(body.input);
  if (
    !guardInput.success &&
    !marketInput.success &&
    !multiOutcomeInput.success &&
    !hip4OutcomeInput.success
  ) {
    return NextResponse.json(
      { success: false, message: 'Invalid prediction-market assessment input' },
      { status: 400 }
    );
  }

  const client = createServiceRoleClient();
  const { data: link, error: linkError } = await client
    .from('telegram_account_links')
    .select('user_id')
    .eq('telegram_user_id', body.telegramUserId)
    .maybeSingle();
  if (linkError) {
    return NextResponse.json(
      { success: false, message: 'Linked account is temporarily unavailable' },
      { status: 503 }
    );
  }
  if (!link?.user_id) {
    return NextResponse.json(
      {
        success: false,
        code: 'TELEGRAM_ACCOUNT_NOT_LINKED',
        message: 'Link your Insight account to use your credits in Telegram.',
      },
      { status: 403 }
    );
  }

  const wallet = await getWalletBalance(link.user_id);
  if (!wallet) {
    return NextResponse.json(
      { success: false, message: 'Account billing is temporarily unavailable' },
      { status: 503 }
    );
  }
  if (wallet.balance - wallet.frozen < ASSESSMENT_COST) {
    return NextResponse.json(
      {
        success: false,
        code: 'CREDIT_EXHAUSTED',
        message: `This assessment needs ${ASSESSMENT_COST} Insight credits; available balance is ${Math.max(0, wallet.balance - wallet.frozen)}.`,
        costCredits: ASSESSMENT_COST,
        balance: Math.max(0, wallet.balance - wallet.frozen),
      },
      { status: 402, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let decision: unknown;
  let verdict: string | null = null;
  try {
    if (guardInput.success) {
      const guard = await assessPredictionGuard(guardInput.data);
      const scenario =
        guard.protocolId === KALSHI_GUARD_PROTOCOL_ID ? 'kalshi' : 'polymarket_binary';
      const guardWithEvidence = {
        ...guard,
        evidenceContract: createTelegramAssessmentEvidenceContract({
          scenario,
          input: guardInput.data,
          assessment: guard as unknown as Record<string, unknown>,
        }),
      };
      decision =
        guard.protocolId === KALSHI_GUARD_PROTOCOL_ID
          ? await attestKalshiGuardResult(guardWithEvidence as KalshiGuardResult)
          : await attestPolymarketGuardResult(
              guardWithEvidence as unknown as PolymarketGuardResult
            );
      verdict = guard.verdict;
    } else if (marketInput.success) {
      const rawAssessment = await assessPolymarketMarket(marketInput.data);
      const assessment = {
        ...rawAssessment,
        evidenceContract: createTelegramAssessmentEvidenceContract({
          scenario: 'polymarket_market',
          input: marketInput.data,
          assessment: rawAssessment,
        }),
      };
      const attestation = await attestPolymarketMarketAssessment(assessment);
      decision = attestation ? { assessment, attestation } : null;
      verdict = assessment.verdict;
    } else if (multiOutcomeInput.success) {
      const baselineAssessment = await assessMultiOutcomeMarket(multiOutcomeInput.data);
      const rawAssessment =
        multiOutcomeInput.data.venue === 'kalshi'
          ? await assessKalshiMultiOutcomeRealtime(baselineAssessment)
          : baselineAssessment;
      const assessment = {
        ...rawAssessment,
        evidenceContract: createTelegramAssessmentEvidenceContract({
          scenario: 'multi_outcome_market',
          input: multiOutcomeInput.data,
          assessment: rawAssessment,
        }),
      };
      const attestation = await attestMultiOutcomeAssessment(assessment);
      decision = attestation ? { assessment, attestation } : null;
      verdict = assessment.verdict;
    } else if (hip4OutcomeInput.success) {
      const rawGuard = await assessHyperliquidOutcomeGuard(hip4OutcomeInput.data);
      const guard = {
        ...rawGuard,
        evidenceContract: createTelegramAssessmentEvidenceContract({
          scenario: 'hyperliquid_outcome',
          input: hip4OutcomeInput.data,
          assessment: rawGuard as unknown as Record<string, unknown>,
        }),
      };
      decision = await attestHyperliquidOutcomeGuardResult(guard);
      verdict = guard.verdict;
    }
  } catch {
    decision = null;
  }
  if (!decision) {
    return NextResponse.json(
      {
        success: false,
        code: 'ASSESSMENT_UNAVAILABLE',
        message: 'No trusted assessment was produced. No credits were charged.',
      },
      {
        status: 503,
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  }

  const updateHash = await sha256Hex(String(body.updateId));
  const requestId = `tg-${updateHash.slice(0, 20)}`;
  const meteringKey = await telegramAssessmentMeteringKey(body.telegramUserId, body.updateId);
  const billingProduct = telegramPredictionBillingProduct({
    isHip4Outcome: hip4OutcomeInput.success,
    multiOutcomeVenue: multiOutcomeInput.success ? multiOutcomeInput.data.venue : undefined,
    protocolId: guardInput.success ? guardInput.data.protocolId : undefined,
  });
  const { data: charge, error: chargeError } = await client.rpc('consume_telegram_credits', {
    p_telegram_user_id: body.telegramUserId,
    p_cost: ASSESSMENT_COST,
    p_metering_key: meteringKey,
    p_request_id: requestId,
    p_meta: {
      channel: 'telegram',
      product: billingProduct,
      ...(multiOutcomeInput.success
        ? {
            assessmentKind: 'multi_outcome_market',
            marketVenue: multiOutcomeInput.data.venue,
            marketGroupId: multiOutcomeInput.data.groupId,
            marketNetwork: multiOutcomeInput.data.network,
          }
        : {}),
      ...(hip4OutcomeInput.success
        ? {
            assessmentKind: 'hyperliquid_hip4_outcome',
            marketVenue: 'hyperliquid_hip4',
            marketOutcomeId: hip4OutcomeInput.data.outcomeId,
            marketNetwork:
              hip4OutcomeInput.data.protocolId === 'hyperliquid-hip4-outcomes-testnet'
                ? 'testnet'
                : 'mainnet',
          }
        : {}),
      requestHash: await sha256Hex(
        JSON.stringify(
          guardInput.success
            ? guardInput.data
            : marketInput.success
              ? marketInput.data
              : multiOutcomeInput.success
                ? multiOutcomeInput.data
                : hip4OutcomeInput.success
                  ? hip4OutcomeInput.data
                  : null
        )
      ),
      ...(verdict ? { verdict } : {}),
      ...(marketInput.success
        ? { marketId: marketInput.data.marketId, outcome: marketInput.data.outcome }
        : {}),
    },
  });
  if (chargeError || !charge || typeof charge !== 'object' || typeof charge.ok !== 'boolean') {
    return NextResponse.json(
      {
        success: false,
        code: 'BILLING_UNAVAILABLE',
        message:
          'The assessment could not be delivered because the credit charge could not be confirmed.',
      },
      { status: 503 }
    );
  }
  if (charge.ok && charge.idempotent === true) {
    return NextResponse.json(
      {
        success: false,
        code: 'TELEGRAM_UPDATE_ALREADY_CHARGED',
        message: 'This Telegram update was already charged. Start a fresh confirmation.',
      },
      { status: 409, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!charge.ok) {
    return NextResponse.json(
      {
        success: false,
        code:
          charge.reason === 'ACCOUNT_NOT_LINKED'
            ? 'TELEGRAM_ACCOUNT_NOT_LINKED'
            : 'CREDIT_EXHAUSTED',
        message:
          'The assessment was not delivered because the credit balance changed. No assessment was charged.',
        balance: typeof charge.balance === 'number' ? charge.balance : 0,
      },
      { status: 402, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return NextResponse.json(
    {
      success: true,
      data: decision,
      billing: {
        chargedCredits: ASSESSMENT_COST,
        balanceAfter:
          typeof charge.balance === 'number' ? charge.balance : wallet.balance - ASSESSMENT_COST,
        chargeConfirmed: true,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
