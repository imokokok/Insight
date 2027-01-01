/**
 * Shared failure classification for Telegram scenario assessments.
 *
 * Both the user-facing `/api/telegram/scenario-assessment` route and the
 * authenticated ops probes (`/api/ops/telegram-scenario-probe`) must report
 * the SAME bounded failure codes and stages: the probes exist to verify
 * production parity, so their diagnostics must mirror what a real caller
 * would see. Nothing here widens the disclosure beyond what the user-facing
 * route already returns — codes, a stage, and redacted diagnostic fields.
 */

const SAFE_DIAGNOSTIC_TEXT_LIMIT = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function safeDiagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;

  const redacted = value
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /["']?\b(authorization|api[-_ ]?key|access[-_ ]?token|token|secret|password)\b["']?\s*[:=]\s*["']?[^"'\s,;}\]]+/gi,
      '$1=[redacted]'
    )
    // Bare "secret <value>" / "token <value>" prose without a separator.
    .replace(/\b(secret|token|password)\b\s+[^\s,;}\]]+/gi, '$1=[redacted]')
    .replace(/\b0x[a-f\d]{40,64}\b/gi, '[address]')
    .replace(/\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+\b/gi, '[token]')
    .replace(/\s+/g, ' ')
    .trim();

  return redacted.length > 0 ? redacted.slice(0, SAFE_DIAGNOSTIC_TEXT_LIMIT) : undefined;
}

export function assessmentFailureCode(error: unknown): string {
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

export function assessmentFailureStage(error: unknown): string {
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

export function assessmentFailureDiagnostics(error: unknown): Record<string, string> {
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
  // The redacted cause text is the only signal that separates "the upstream
  // rejected us" (rate limit, subrequest budget, schema error) from "the
  // assessment logic failed". safeDiagnosticText strips URLs, tokens and
  // addresses before the text leaves the server.
  const causeSummary =
    (details.component === 'consensus-price-service'
      ? safeDiagnosticText(details.originalError)
      : undefined) ?? (cause ? safeDiagnosticText(cause.message) : undefined);
  const causeName = cause ? safeDiagnosticText(cause.name) : undefined;

  if (name) fields.errorName = name;
  if (code) fields.errorCode = code;
  if (component) fields.component = component;
  if (operation) fields.operation = operation;
  if (causeName) fields.causeName = causeName;
  if (causeSummary) fields.causeSummary = causeSummary;
  return fields;
}

/** Bounded descriptors attached to evidence-binding failures (probe/ops surface). */
export function assessmentEvidenceBinding(error: unknown): unknown {
  if (!(error instanceof Error)) return undefined;
  const binding = (error as Error & { evidenceBinding?: unknown }).evidenceBinding;
  return binding && typeof binding === 'object' ? binding : undefined;
}

/** Bounded pilot/replay diagnostics attached to evidence-binding failures (probe/ops surface). */
export function assessmentSourceDiagnostics(error: unknown): string[] | undefined {
  if (!(error instanceof Error)) return undefined;
  const binding = (error as Error & { evidenceBinding?: unknown }).evidenceBinding;
  if (!isRecord(binding) || !Array.isArray(binding.sourceDiagnostics)) return undefined;
  return binding.sourceDiagnostics.filter(
    (code): code is string => typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
  );
}
