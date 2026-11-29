/**
 * Audit recent Cloudflare Worker versions for missing or off-main release tags.
 *
 * GitHub Actions stamps every production version with the full commit SHA and
 * the workflow run URL. This audit checks those annotations and files one
 * deduplicated issue for each version that cannot be tied to a main commit.
 * The Worker Versions API does not attest which client uploaded a version, so
 * this is a provenance signal and review queue, not a cryptographic deploy lock.
 *
 * External API timeouts and transient failures are infrastructure conditions,
 * not provenance violations. They produce an Actions warning and skip only the
 * affected decision, so a flaky API never files a false issue or turns the
 * scheduled run red.
 *
 * Usage:
 *   node --import tsx scripts/audit-production-provenance.mts
 *   node --import tsx scripts/audit-production-provenance.mts --dry-run --since 2026-10-27T00:00:00Z
 */
import { pathToFileURL } from 'node:url';

type WorkerVersion = {
  id?: string;
  created_on?: string;
  annotations?: Record<string, unknown>;
  urls?: unknown;
};

type Violation = {
  id: string;
  createdAt: string;
  url: string;
  commitSha: string | null;
  reasons: string[];
  highRisk: boolean;
};

type Reachability = { onMain: boolean | null; detail: string };

type AuditContext = {
  repository: string;
  githubToken: string;
  dryRun: boolean;
};

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const ISSUE_LABEL = 'deploy-provenance';
const MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 20_000;

export class ExternalApiError extends Error {
  readonly infrastructure: boolean;
  readonly status: number | null;

  constructor(
    label: string,
    detail: string,
    options: { infrastructure: boolean; status?: number | null }
  ) {
    super(`${label}: ${detail}`);
    this.name = 'ExternalApiError';
    this.infrastructure = options.infrastructure;
    this.status = options.status ?? null;
  }
}

function option(name: string) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isRetryableStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function isInfrastructureError(error: unknown): error is ExternalApiError {
  return error instanceof ExternalApiError && error.infrastructure;
}

function warning(message: string) {
  console.log(`::warning::${message}`);
}

/**
 * Fetch with bounded retries for timeouts, network failures and retryable
 * status codes. A non-retryable status is returned to the caller so it can
 * decide whether the response is a configuration problem or an audit signal.
 */
export async function fetchWithRetry(
  url: string | URL,
  init: RequestInit,
  label: string,
  options: { fetchImpl?: typeof fetch; attempts?: number; baseDelayMs?: number } = {}
): Promise<Response> {
  const { fetchImpl = fetch, attempts = MAX_ATTEMPTS, baseDelayMs = RETRY_BASE_DELAY_MS } = options;
  let lastError: ExternalApiError | null = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!isRetryableStatus(response.status)) return response;
      lastError = new ExternalApiError(label, `HTTP ${response.status}`, {
        infrastructure: true,
        status: response.status,
      });
    } catch (error) {
      lastError = new ExternalApiError(
        label,
        error instanceof Error ? `${error.name}: ${error.message}` : 'network failure',
        { infrastructure: true }
      );
    }
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** attempt));
    }
  }
  throw lastError ?? new ExternalApiError(label, 'request failed', { infrastructure: true });
}

async function cloudflareVersions(
  page: number,
  context: { token: string; accountId: string; workerName: string }
): Promise<WorkerVersion[]> {
  const url = new URL(
    `${CLOUDFLARE_API}/accounts/${context.accountId}/workers/workers/${encodeURIComponent(context.workerName)}/versions`
  );
  url.searchParams.set('page', String(page));
  url.searchParams.set('per_page', '100');
  const response = await fetchWithRetry(
    url,
    {
      headers: { Authorization: `Bearer ${context.token}`, Accept: 'application/json' },
    },
    'Cloudflare Worker Versions API'
  );
  const payload = object(await response.json().catch(() => null));
  if (!response.ok || payload?.success !== true || !Array.isArray(payload.result)) {
    // Retryable statuses were already exhausted inside fetchWithRetry. What is
    // left is a persistent 4xx, which is a configuration/contract failure and
    // must stay red rather than being hidden as infrastructure noise.
    throw new ExternalApiError('Cloudflare Worker Versions API', `HTTP ${response.status}`, {
      infrastructure: false,
      status: response.status,
    });
  }
  return payload.result.filter((entry): entry is WorkerVersion => object(entry) !== null);
}

async function githubApi(url: string, init: RequestInit | undefined, token: string) {
  if (!token) {
    throw new ExternalApiError('GitHub API', 'GITHUB_TOKEN is missing', { infrastructure: false });
  }
  const response = await fetchWithRetry(
    url,
    {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init?.headers ?? {}),
      },
    },
    'GitHub API'
  );
  return { status: response.status, body: object(await response.json().catch(() => null)) ?? {} };
}

async function commitReachableFromMain(
  commitSha: string,
  repository: string,
  token: string
): Promise<Reachability> {
  let result: { status: number; body: Record<string, unknown> };
  try {
    result = await githubApi(
      `https://api.github.com/repos/${repository}/compare/main...${commitSha}`,
      undefined,
      token
    );
  } catch (error) {
    if (isInfrastructureError(error)) {
      return { onMain: null, detail: 'GitHub compare unavailable' };
    }
    throw error;
  }
  const { status, body } = result;
  if (status === 404) return { onMain: false, detail: 'commit not found' };
  // Any other non-200 response means the comparison did not complete. Filing an
  // issue from it would report an off-main deploy that was never established.
  if (status !== 200) return { onMain: null, detail: `GitHub compare unavailable: HTTP ${status}` };
  const state = String(body.status ?? 'unknown');
  return { onMain: state === 'behind' || state === 'identical', detail: `compare status ${state}` };
}

type IssueState = 'exists' | 'missing' | 'unknown';

async function issueState(versionId: string, context: AuditContext): Promise<IssueState> {
  if (context.dryRun) return 'missing';
  const query = [`repo:${context.repository}`, 'is:issue', 'in:title', `"${versionId}"`].join(' ');
  let result: { status: number; body: Record<string, unknown> };
  try {
    result = await githubApi(
      `https://api.github.com/search/issues?q=${encodeURIComponent(query)}`,
      undefined,
      context.githubToken
    );
  } catch (error) {
    if (isInfrastructureError(error)) return 'unknown';
    throw error;
  }
  if (result.status !== 200) return 'unknown';
  return Number(result.body.total_count ?? 0) > 0 ? 'exists' : 'missing';
}

async function ensureLabel(context: AuditContext): Promise<boolean> {
  try {
    const { status } = await githubApi(
      `https://api.github.com/repos/${context.repository}/labels/${encodeURIComponent(ISSUE_LABEL)}`,
      undefined,
      context.githubToken
    );
    if (status === 200) return true;
    if (status !== 404) return false;
    const created = await githubApi(
      `https://api.github.com/repos/${context.repository}/labels`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: ISSUE_LABEL,
          color: 'b60205',
          description: 'Production Worker version needs release provenance review',
        }),
      },
      context.githubToken
    );
    return created.status === 201;
  } catch (error) {
    if (isInfrastructureError(error)) return false;
    throw error;
  }
}

type FileOutcome = 'filed' | 'exists' | 'deferred';

async function fileIssue(violation: Violation, context: AuditContext): Promise<FileOutcome> {
  const state = await issueState(violation.id, context);
  if (state === 'exists') return 'exists';
  if (state === 'unknown') {
    warning(
      `Skipped issue filing for Worker version ${violation.id}: GitHub issue search unavailable`
    );
    return 'deferred';
  }
  const title = `[${ISSUE_LABEL}] Worker version ${violation.id} needs review`;
  const body = [
    `Cloudflare Worker version \`${violation.id}\` could not be tied to a reviewed mainline release.`,
    '',
    `- Created: ${violation.createdAt}`,
    `- URL: ${violation.url}`,
    `- Commit tag: ${violation.commitSha ?? 'missing or invalid'}`,
    `- Reasons: ${violation.reasons.join('; ')}`,
    `- Risk: ${violation.highRisk ? 'high' : 'review'}`,
    '',
    'Required follow-up: verify the GitHub Actions run and deployed Worker version, record the incident reason, and confirm the next gated release supersedes it. The Cloudflare version tag is an audit signal, not a cryptographic attestation of the uploader.',
    '',
    '_Filed automatically by production-provenance-audit._',
  ].join('\n');
  try {
    const { status } = await githubApi(
      `https://api.github.com/repos/${context.repository}/issues`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          body,
          labels: (await ensureLabel(context)) ? [ISSUE_LABEL] : [],
        }),
      },
      context.githubToken
    );
    if (status !== 201) throw new Error(`GitHub issue creation failed: HTTP ${status}`);
    return 'filed';
  } catch (error) {
    if (isInfrastructureError(error)) {
      warning(
        `Could not record provenance issue for Worker version ${violation.id}: ${error.message}`
      );
      return 'deferred';
    }
    throw error;
  }
}

async function loadVersions(
  context: { token: string; accountId: string; workerName: string },
  since: Date
): Promise<WorkerVersion[]> {
  const versions: WorkerVersion[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await cloudflareVersions(page, context);
    if (batch.length === 0) break;
    versions.push(...batch);
    const oldest = Math.min(...batch.map((version) => Date.parse(version.created_on ?? '')));
    if (Number.isFinite(oldest) && oldest <= since.getTime()) break;
  }
  return versions;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const lookbackHours = Number(option('--lookback-hours') ?? '2');
  const sinceOption = option('--since');
  const untilOption = option('--until');
  if (!Number.isFinite(lookbackHours) || lookbackHours <= 0) {
    throw new Error('--lookback-hours must be a positive number');
  }

  const since = sinceOption
    ? new Date(sinceOption)
    : new Date(Date.now() - lookbackHours * 60 * 60 * 1000);
  const until = untilOption ? new Date(untilOption) : new Date();
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) {
    throw new Error('--since and --until must be ISO timestamps');
  }

  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const workerName = process.env.CLOUDFLARE_WORKER_NAME ?? 'insight-web';
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN is required');
  if (!accountId || !/^[0-9a-f]{32}$/i.test(accountId)) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID must be a 32-character hex identifier');
  }
  if (!/^[a-z0-9-]{1,63}$/i.test(workerName)) throw new Error('Invalid CLOUDFLARE_WORKER_NAME');

  const githubToken = process.env.GITHUB_TOKEN ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? 'imokokok/Insight';
  const context: AuditContext = { repository, githubToken, dryRun };

  let versions: WorkerVersion[];
  try {
    versions = await loadVersions({ token, accountId, workerName }, since);
  } catch (error) {
    if (isInfrastructureError(error)) {
      warning(`Production provenance audit skipped this run: ${error.message}`);
      console.log(
        `scanned=0 violations=0 issues_filed=0 issues_deferred=0 infrastructure_warnings=1 dry_run=${dryRun}`
      );
      return;
    }
    throw error;
  }

  const violations: Violation[] = [];
  let scanned = 0;
  let infrastructureWarnings = 0;
  for (const version of versions) {
    const createdAtMs = Date.parse(version.created_on ?? '');
    if (
      !Number.isFinite(createdAtMs) ||
      createdAtMs < since.getTime() ||
      createdAtMs > until.getTime()
    ) {
      continue;
    }
    scanned += 1;
    const annotations = object(version.annotations) ?? {};
    const tag = typeof annotations['workers/tag'] === 'string' ? annotations['workers/tag'] : '';
    const commitSha = /^[0-9a-f]{40}$/i.test(tag) ? tag : null;
    const versionId = typeof version.id === 'string' && version.id ? version.id : 'unknown';
    const reasons: string[] = [];
    if (!commitSha) reasons.push('missing full commit SHA tag');

    let onMain = false;
    if (commitSha) {
      const reachable = await commitReachableFromMain(commitSha, repository, githubToken);
      if (reachable.onMain === null) {
        // An incomplete comparison is not evidence of an off-main deployment.
        // Skip the decision and surface infrastructure instead of filing an issue.
        infrastructureWarnings += 1;
        warning(`Skipped provenance decision for Worker version ${versionId}: ${reachable.detail}`);
        continue;
      }
      onMain = reachable.onMain;
      if (!onMain) reasons.push(`commit not on main (${reachable.detail})`);
    }
    if (reasons.length === 0) continue;

    const urls = Array.isArray(version.urls) ? version.urls : [];
    const url =
      urls.find((value): value is string => typeof value === 'string') ?? '(no routable URL)';
    violations.push({
      id: versionId,
      createdAt: new Date(createdAtMs).toISOString(),
      url,
      commitSha,
      reasons,
      highRisk: !commitSha || !onMain,
    });
  }

  let filed = 0;
  let deferred = 0;
  for (const violation of violations) {
    if (dryRun) {
      console.log(JSON.stringify(violation));
      continue;
    }
    const outcome = await fileIssue(violation, context);
    if (outcome === 'filed') filed += 1;
    if (outcome === 'deferred') deferred += 1;
    const label =
      outcome === 'filed' ? 'filed' : outcome === 'exists' ? 'already filed' : 'deferred';
    console.log(`${label} ${violation.id} (${violation.reasons.join('; ')})`);
  }

  console.log(
    `scanned=${scanned} violations=${violations.length} issues_filed=${filed} ` +
      `issues_deferred=${deferred} infrastructure_warnings=${infrastructureWarnings} dry_run=${dryRun}`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
