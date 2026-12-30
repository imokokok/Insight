import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  createTelegramDexAssessment,
  TelegramDexAssessmentInputSchema,
} from '@/lib/dex/telegramDexAssessment';
import type { TelegramDexProfileId } from '@/lib/telegram/scenario-profiles';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

interface ProbeCase {
  profileId: TelegramDexProfileId;
  amountIn: string;
  maxSlippageBps?: number;
}

/**
 * The three routes that failed in Telegram acceptance: Ethereum Uniswap
 * (two pools), Arbitrum Uniswap, and Solana Jupiter. Amounts are fixed so the
 * probe is deterministic and read-only.
 */
const PROBE_CASES: readonly ProbeCase[] = [
  { profileId: 'base-aerodrome-slipstream-weth-usdc-cl100', amountIn: '0.01' },
  { profileId: 'ethereum-uniswap-v3-usdc-weth-3000', amountIn: '1000' },
  { profileId: 'ethereum-uniswap-v3-usdc-usdt-100', amountIn: '1000' },
  { profileId: 'arbitrum-uniswap-v3-weth-usdc-500', amountIn: '0.5' },
  { profileId: 'solana-jupiter-sol-usdc', amountIn: '1', maxSlippageBps: 50 },
];

function safeCode(error: unknown): string {
  if (error instanceof Error && /^SCENARIO_[A-Z_]+$/.test(error.message)) return error.message;
  if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) return error.message;
  return 'SCENARIO_ASSESSMENT_FAILED';
}

function safeReasonCodes(error: unknown): string[] {
  const raw = (error as { scenarioReasonCodes?: unknown } | null)?.scenarioReasonCodes;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((code): code is string => typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code))
    .slice(0, 8);
}

async function runCase(probe: ProbeCase): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const deadlineUnixSeconds = Math.floor(Date.now() / 1_000) + 600;
  const parsed = TelegramDexAssessmentInputSchema.safeParse({
    profileId: probe.profileId,
    direction: 'token0-to-token1',
    amountIn: probe.amountIn,
    deadlineUnixSeconds,
    ...(probe.maxSlippageBps === undefined ? {} : { maxSlippageBps: probe.maxSlippageBps }),
  });
  if (!parsed.success) {
    return {
      profileId: probe.profileId,
      status: 'invalid',
      code: 'INVALID_SCENARIO_INPUT',
      elapsedMs: Date.now() - startedAt,
    };
  }
  try {
    const assessment = await createTelegramDexAssessment({
      input: parsed.data,
      request: {
        scenario: 'dex_swap',
        profileId: probe.profileId,
        direction: parsed.data.direction,
        amountIn: parsed.data.amountIn,
        ...(probe.maxSlippageBps === undefined ? {} : { maxSlippageBps: probe.maxSlippageBps }),
      },
    });
    return {
      profileId: probe.profileId,
      status: 'ok',
      verdict: assessment.verdict,
      reasonCount: Array.isArray(assessment.reasons) ? assessment.reasons.length : 0,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    const reasonCodes = safeReasonCodes(error);
    return {
      profileId: probe.profileId,
      status: 'unavailable',
      code: safeCode(error),
      ...(reasonCodes.length > 0 ? { reasonCodes } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

/**
 * Authenticated production probe for the Telegram DEX assessment paths.
 * Exercises the deployed Worker runtime (D1 feed registry, RPC, Jupiter) and
 * returns only bounded status/verdict/code fields. It never charges credits or
 * returns assessment payloads.
 */
export async function GET(request: Request) {
  const authResponse = verifyCronSecret(request);
  if (authResponse) return authResponse;

  const results: Record<string, unknown>[] = [];
  for (const probe of PROBE_CASES) {
    results.push(await runCase(probe));
  }
  const ok = results.every((result) => result.status === 'ok');
  return NextResponse.json(
    { status: ok ? 'ok' : 'degraded', checkedAt: new Date().toISOString(), results },
    { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
  );
}
