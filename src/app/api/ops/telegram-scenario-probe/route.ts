import { type NextRequest, NextResponse } from 'next/server';

import { GET as getOracleKeys } from '@/app/.well-known/oracle-keys.json/route';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import {
  assessmentEvidenceBinding,
  assessmentFailureCode,
  assessmentFailureDiagnostics,
  assessmentFailureStage,
  assessmentSourceDiagnostics,
  safeDiagnosticText,
} from '@/lib/telegram/assessment-failure';
import { verifyInsightTelegramScenarioAssessment } from '@/lib/telegram/bot-verification';
import { dispatchTelegramEvidenceReplay } from '@/lib/telegram/evidence-replay-adapters';
import { createTelegramScenarioAssessment } from '@/lib/telegram/scenario-assessment';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Five paced cases (5s spacing) plus full assessment fanout stays well under
// two minutes even when upstream sources are slow and retried.
export const maxDuration = 120;

interface ProbeCase {
  caseId: string;
  request: Record<string, unknown>;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
// Public on-chain Aave V3 Base supplier observed in a recent Supply event.
// Used only in this read-only, unauthenticated-to-user ops probe.
const REAL_POSITION_ADDRESS = '0xfb606edcbad9c10cf931e54f03e85b4370e8c726';

/**
 * Fixed, read-only reproductions of the Telegram acceptance scenarios.
 * Billing and Telegram delivery are bypassed; the response carries only
 * bounded status/reason codes so on-call engineers can locate the failing
 * stage without exposing user data, addresses, or raw error text.
 */
const PROBE_CASES: readonly ProbeCase[] = [
  {
    caseId: 'lending_base_aave_weth_usdc',
    request: {
      scenario: 'base_lending',
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
      },
    },
  },
  {
    caseId: 'lending_base_aave_weth_usdc_zero_address',
    request: {
      scenario: 'base_lending',
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
        accountAddress: ZERO_ADDRESS,
      },
    },
  },
  {
    caseId: 'lending_base_aave_weth_usdc_real_position',
    request: {
      scenario: 'base_lending',
      input: {
        chainId: 8453,
        protocolId: 'aave-v3-base',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
        accountAddress: REAL_POSITION_ADDRESS,
      },
    },
  },
  {
    caseId: 'perp_hyperliquid_btc_open_long',
    request: {
      scenario: 'hyperliquid_perps',
      input: {
        protocolId: 'hyperliquid-perps-mainnet',
        action: 'open_long',
        assetSymbol: 'BTC',
        marginAssetSymbol: 'USDC',
        sizeUsd: 600,
        marginValueUsd: 300,
      },
    },
  },
  {
    caseId: 'dex_base_aerodrome_0_01_weth_usdc',
    request: {
      scenario: 'dex_swap',
      input: {
        profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
        direction: 'token0-to-token1',
        amountIn: '0.01',
        deadlineUnixSeconds: 0,
      },
    },
  },
  {
    caseId: 'lending_ethereum_aave_supply_weth_usdc',
    request: {
      scenario: 'base_lending',
      input: {
        chainId: 1,
        protocolId: 'aave-v3-ethereum',
        action: 'supply',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 0,
      },
    },
  },
  {
    caseId: 'lending_bnb_venus_borrow_weth_usdc',
    request: {
      scenario: 'base_lending',
      input: {
        chainId: 56,
        protocolId: 'venus-core-bnb',
        action: 'borrow',
        collateralSymbol: 'WETH',
        loanSymbol: 'USDC',
        collateralValueUsd: 10_000,
        debtValueUsd: 2_500,
      },
    },
  },
  {
    caseId: 'perp_hyperliquid_sol_open_long',
    request: {
      scenario: 'hyperliquid_perps',
      input: {
        protocolId: 'hyperliquid-perps-mainnet',
        action: 'open_long',
        assetSymbol: 'SOL',
        marginAssetSymbol: 'USDC',
        sizeUsd: 1_000,
        marginValueUsd: 500,
      },
    },
  },
  {
    caseId: 'dex_ethereum_uniswap_usdc_weth',
    request: {
      scenario: 'dex_swap',
      input: {
        profileId: 'ethereum-uniswap-v3-usdc-weth-3000',
        direction: 'token0-to-token1',
        amountIn: '0.01',
        deadlineUnixSeconds: 0,
      },
    },
  },
];

function safeCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z0-9_]{1,64}$/.test(error.message)) return error.message;
  return 'SCENARIO_ASSESSMENT_FAILED';
}

function safeStage(error: unknown): string | undefined {
  const details = (error as { details?: unknown } | null)?.details;
  if (!details || typeof details !== 'object') return undefined;
  const component = (details as { component?: unknown }).component;
  const operation = (details as { operation?: unknown }).operation;
  for (const value of [component, operation]) {
    if (typeof value === 'string' && /^[a-z0-9_-]{1,48}$/.test(value)) return value;
  }
  return undefined;
}

function safeReasonCodes(error: unknown): string[] {
  const raw = (error as { scenarioReasonCodes?: unknown } | null)?.scenarioReasonCodes;
  if (!Array.isArray(raw)) return [];
  return [
    ...new Set(
      raw.filter(
        (code): code is string => typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
      )
    ),
  ].slice(0, 8);
}

async function runCase(probe: ProbeCase): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const request =
    probe.caseId === 'dex_base_aerodrome_0_01_weth_usdc'
      ? {
          ...probe.request,
          input: {
            ...(probe.request.input as Record<string, unknown>),
            deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 600,
          },
        }
      : probe.request;
  try {
    const result = await createTelegramScenarioAssessment(request);
    const keyRegistryResponse = await getOracleKeys(
      new Request('https://www.oracleinsight.xyz/.well-known/oracle-keys.json') as NextRequest
    );
    const keyRegistry = await keyRegistryResponse.json();
    let verification = 'ok';
    try {
      await verifyInsightTelegramScenarioAssessment({
        request,
        decision: result,
        keyRegistry,
      });
    } catch (error) {
      verification = safeCode(error);
    }
    let replayFailedProviders: string[] | undefined;
    if (verification === 'SCENARIO_EVIDENCE_REPLAY_FAILED') {
      const diagnostics: string[] = [];
      const failureReasons: string[] = [];
      try {
        const contract = (result as { assessment?: { evidenceContract?: unknown } }).assessment
          ?.evidenceContract;
        await dispatchTelegramEvidenceReplay(contract, {
          replayDiagnostics: diagnostics,
          replayFailureReasons: failureReasons,
        });
      } catch {
        // Diagnostics are best-effort; the verification code above is authoritative.
      }
      replayFailedProviders = [...diagnostics, ...failureReasons].slice(0, 8);
    }
    const assessment = result.assessment as {
      verdict?: unknown;
      reasons?: unknown;
      sourceDiagnostics?: unknown;
      accountRead?: {
        status?: unknown;
        collaterals?: unknown[];
        borrows?: unknown[];
        reason?: unknown;
        errorName?: unknown;
        errorKind?: unknown;
        errorSummary?: unknown;
        errorCode?: unknown;
      };
    };
    const accountRead = assessment.accountRead;
    const accountReadStatus =
      accountRead?.status === 'observed'
        ? (accountRead.collaterals?.length ?? 0) + (accountRead.borrows?.length ?? 0) === 0
          ? 'observed_empty'
          : 'observed_with_positions'
        : accountRead?.status === 'unavailable'
          ? 'unavailable'
          : undefined;
    const accountReadReason =
      accountRead?.status === 'unavailable'
        ? [
            typeof accountRead.reason === 'string' ? accountRead.reason : null,
            typeof accountRead.errorName === 'string' ? accountRead.errorName : null,
            typeof accountRead.errorKind === 'string' ? accountRead.errorKind : null,
            typeof accountRead.errorCode === 'string' ? accountRead.errorCode : null,
          ]
            .filter(Boolean)
            .join(':')
        : undefined;
    return {
      caseId: probe.caseId,
      status: 'ok',
      verdict: typeof assessment.verdict === 'string' ? assessment.verdict : 'UNKNOWN',
      reasonCount: Array.isArray(assessment.reasons) ? assessment.reasons.length : 0,
      ...(Array.isArray(assessment.sourceDiagnostics) && assessment.sourceDiagnostics.length > 0
        ? {
            sourceDiagnostics: assessment.sourceDiagnostics.filter(
              (code): code is string => typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
            ),
          }
        : {}),
      ...(accountReadStatus ? { accountReadStatus } : {}),
      ...(accountReadReason ? { accountReadReason } : {}),
      ...(accountRead?.status === 'unavailable' && typeof accountRead.errorSummary === 'string'
        ? { accountReadSummary: accountRead.errorSummary.slice(0, 120) }
        : {}),
      verification,
      ...(replayFailedProviders ? { replayFailedProviders } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    // Mirror the user-facing route's bounded failure classification so a
    // probe can distinguish proven source outages from assessment bugs
    // exactly as a real caller would see them. Only enum-like fields are
    // exposed; free-text summaries stay server-side by design.
    const diagnostics = assessmentFailureDiagnostics(error);
    const evidenceBinding = assessmentEvidenceBinding(error);
    const sourceDiagnostics = assessmentSourceDiagnostics(error);
    return {
      caseId: probe.caseId,
      status: 'unavailable',
      code: safeCode(error),
      failureCode: assessmentFailureCode(error),
      failureStage: assessmentFailureStage(error),
      ...(evidenceBinding ? { evidenceBinding } : {}),
      ...(sourceDiagnostics !== undefined ? { sourceDiagnostics } : {}),
      ...(diagnostics.errorName ? { errorName: diagnostics.errorName } : {}),
      ...(diagnostics.errorCode ? { errorCode: diagnostics.errorCode } : {}),
      ...(diagnostics.causeName ? { causeName: diagnostics.causeName } : {}),
      ...(diagnostics.causeSummary ? { causeSummary: diagnostics.causeSummary } : {}),
      ...(safeDiagnosticText(error instanceof Error ? error.message : undefined)
        ? {
            errorSummary: safeDiagnosticText(error instanceof Error ? error.message : undefined),
          }
        : {}),
      ...(safeStage(error) ? { stage: safeStage(error) } : {}),
      ...(safeReasonCodes(error).length > 0 ? { reasonCodes: safeReasonCodes(error) } : {}),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

/** Bounded pacing between probe cases; env override exists for tests/ops. */
function readPacingDelayMs(): number {
  const raw = process.env.TELEGRAM_SCENARIO_PROBE_PACING_MS?.trim();
  if (!raw) return 5_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 5_000;
  return Math.min(parsed, 10_000);
}

/** Case ids requested via `?case=`; absent means run every fixed probe case. */
function selectProbeCases(
  request: Request
): { cases: readonly ProbeCase[] } | { unknownCaseId: string } {
  const requested = new URL(request.url).searchParams
    .getAll('case')
    .map((value) => value.trim())
    .filter(Boolean);
  if (requested.length === 0) return { cases: PROBE_CASES };
  const byId = new Map(PROBE_CASES.map((probe) => [probe.caseId, probe]));
  const cases: ProbeCase[] = [];
  for (const caseId of requested) {
    const probe = byId.get(caseId);
    if (!probe) return { unknownCaseId: caseId };
    if (!cases.includes(probe)) cases.push(probe);
  }
  return { cases };
}

export async function GET(request: Request) {
  const unauthorized = verifyCronSecret(request);
  if (unauthorized) return unauthorized;
  const selection = selectProbeCases(request);
  if ('unknownCaseId' in selection) {
    return NextResponse.json(
      {
        error: 'unknown_probe_case',
        caseId: selection.unknownCaseId,
        available: PROBE_CASES.map((probe) => probe.caseId),
      },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const results: Record<string, unknown>[] = [];
  // Cases run back-to-back inside one Worker isolate. Each scenario fans out
  // dozens of outbound requests (pilot RPC replays, consensus provider
  // sweeps), and Workers share an egress IP pool — running them with zero
  // spacing trips public-RPC rate limits mid-run and turns every case after
  // the first heavy one into a false "all endpoints failed". Space the cases
  // out so each probe measures the assessment, not the probe itself. Prefer
  // calling one `?case=` per HTTP request so each case gets a fresh Worker
  // invocation (and its own subrequest budget).
  const pacingDelayMs = readPacingDelayMs();
  for (const [index, probe] of selection.cases.entries()) {
    if (index > 0 && pacingDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pacingDelayMs));
    }
    results.push(await runCase(probe));
  }
  const status = results.every((row) => row.status === 'ok') ? 'ok' : 'degraded';
  return NextResponse.json(
    { status, checkedAt: new Date().toISOString(), results },
    {
      status: status === 'ok' ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}
