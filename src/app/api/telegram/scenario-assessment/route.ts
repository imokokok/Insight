import { NextResponse } from 'next/server';

import { getWalletBalance } from '@/lib/billing/creditWallet';
import { CREDIT_COST } from '@/lib/billing/metering';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  createTelegramScenarioAssessment,
  TelegramScenarioInputSchema,
} from '@/lib/telegram/scenario-assessment';
import {
  isTelegramServiceRequest,
  readTelegramJson,
  sha256Hex,
  telegramAssessmentMeteringKey,
  telegramUserIdSchema,
} from '@/lib/telegram/serviceAuth';

export const runtime = 'nodejs';
// Guarded lending/perp scenarios run two parallel preTradeSafetyCheck calls;
// /api/v1/safety/pre-trade documents ~45s worst-case degraded upstream latency
// and reserves 60s for the same reason. Keep this route on the same budget so
// transient provider retries do not turn a verifiable assessment into a 504.
export const maxDuration = 60;
const COST = CREDIT_COST.C3;
const SAFE_DIAGNOSTIC_TEXT_LIMIT = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function safeDiagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;

  const redacted = value
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /["']?\b(authorization|api[-_ ]?key|access[-_ ]?token|token|secret|password)\b["']?\s*[:=]\s*["']?[^"'\s,;}\]]+/gi,
      '$1=[redacted]'
    )
    .replace(/\b0x[a-f\d]{40,64}\b/gi, '[address]')
    .replace(/\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+\b/gi, '[token]')
    .replace(/\s+/g, ' ')
    .trim();

  return redacted.length > 0 ? redacted.slice(0, SAFE_DIAGNOSTIC_TEXT_LIMIT) : undefined;
}

function assessmentFailureCode(error: unknown): string {
  if (error instanceof Error && /^SCENARIO_[A-Z_]+$/.test(error.message)) return error.message;

  const details =
    error instanceof Error && isRecord((error as Error & { details?: unknown }).details)
      ? (error as Error & { details: Record<string, unknown> }).details
      : null;
  if (
    details?.component === 'consensus-price-service' ||
    details?.operation === 'getConsensusPrice'
  ) {
    return 'SCENARIO_SOURCE_UNAVAILABLE';
  }

  // Keep unknown programming/configuration failures distinct from proven
  // source outages; the user-facing copy for this code does not blame data.
  return 'SCENARIO_ASSESSMENT_FAILED';
}

function assessmentFailureStage(error: unknown): string {
  if (error instanceof Error && /ATTEST|SIGNATURE|TRUST/.test(error.message)) {
    return 'attestation';
  }

  const details =
    error instanceof Error && isRecord((error as Error & { details?: unknown }).details)
      ? (error as Error & { details: Record<string, unknown> }).details
      : null;
  if (
    details?.component === 'consensus-price-service' ||
    details?.operation === 'getConsensusPrice'
  ) {
    return 'oracle_consensus';
  }

  return 'scenario_evaluation';
}

function assessmentFailureDiagnostics(error: unknown): Record<string, string> {
  if (!(error instanceof Error)) return { errorType: typeof error };

  const record = error as Error & {
    code?: unknown;
    details?: unknown;
    cause?: unknown;
  };
  const details = isRecord(record.details) ? record.details : {};
  const cause = isRecord(record.cause) ? record.cause : null;
  const fields: Record<string, string> = {};
  const name = safeDiagnosticText(record.name);
  const code = safeDiagnosticText(record.code);
  const component = safeDiagnosticText(details.component);
  const operation = safeDiagnosticText(details.operation);
  const causeSummary =
    details.component === 'consensus-price-service'
      ? (safeDiagnosticText(details.originalError) ??
        (cause ? safeDiagnosticText(cause.message) : undefined))
      : undefined;
  const causeName = cause ? safeDiagnosticText(cause.name) : undefined;

  if (name) fields.errorName = name;
  if (code) fields.errorCode = code;
  if (component) fields.component = component;
  if (operation) fields.operation = operation;
  if (causeName) fields.causeName = causeName;
  if (causeSummary) fields.causeSummary = causeSummary;
  return fields;
}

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
  ) {
    return NextResponse.json({ success: false, code: 'INVALID_REQUEST' }, { status: 400 });
  }
  const parsed = TelegramScenarioInputSchema.safeParse(body.request);
  if (!parsed.success)
    return NextResponse.json({ success: false, code: 'INVALID_SCENARIO_INPUT' }, { status: 400 });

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
  ) {
    return NextResponse.json({ success: false, code: 'BILLING_UNAVAILABLE' }, { status: 503 });
  }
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

  let decision: Awaited<ReturnType<typeof createTelegramScenarioAssessment>>;
  const startedAt = Date.now();
  try {
    try {
      decision = await createTelegramScenarioAssessment(parsed.data);
    } catch (firstError) {
      const firstCode = assessmentFailureCode(firstError);
      // A single same-request retry covers transient provider/pre-trade
      // outages without charging: credits are consumed only after an
      // assessment succeeds. Never retry input, policy, or attestation errors.
      if (firstCode !== 'SCENARIO_SOURCE_UNAVAILABLE' || Date.now() - startedAt > 20_000)
        throw firstError;
      console.warn(
        JSON.stringify({
          event: 'telegram_scenario_assessment_retry',
          code: firstCode,
          stage: assessmentFailureStage(firstError),
          scenario: parsed.data.scenario,
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      decision = await createTelegramScenarioAssessment(parsed.data);
    }
  } catch (error) {
    const code = assessmentFailureCode(error);
    console.error(
      JSON.stringify({
        event: 'telegram_scenario_assessment_failed',
        code,
        stage: assessmentFailureStage(error),
        scenario: parsed.data.scenario,
        ...assessmentFailureDiagnostics(error),
      })
    );
    return NextResponse.json(
      {
        success: false,
        code,
        message: 'A trusted assessment could not be produced. No credits were charged.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const requestId = `tg-${(await sha256Hex(String(body.updateId))).slice(0, 20)}`;
  const meteringKey = await telegramAssessmentMeteringKey(body.telegramUserId, body.updateId);
  const { data: charge, error: chargeError } = await client.rpc('consume_telegram_credits', {
    p_telegram_user_id: body.telegramUserId,
    p_cost: COST,
    p_metering_key: meteringKey,
    p_request_id: requestId,
    p_meta: {
      channel: 'telegram',
      product: parsed.data.scenario,
      verdict: decision.assessment.verdict,
      requestHash: await sha256Hex(JSON.stringify(parsed.data)),
    },
  });
  if (chargeError || !charge || typeof charge !== 'object' || typeof charge.ok !== 'boolean')
    return NextResponse.json({ success: false, code: 'BILLING_UNAVAILABLE' }, { status: 503 });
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
      },
      { status: 402 }
    );

  return NextResponse.json(
    {
      success: true,
      data: decision,
      billing: {
        chargedCredits: COST,
        balanceAfter: typeof charge.balance === 'number' ? charge.balance : wallet.balance - COST,
        chargeConfirmed: true,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
