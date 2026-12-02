const RPC_TIMEOUT_MS = 8_000;
const FALLBACK_RPC_PATH = '/rest/v1/rpc/dispatch_turso_fallbacks_if_unprojected';

export interface SnapshotClockEnvironment {
  SUPABASE_API_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

function resolveFallbackRpcUrl(rawBaseUrl: string): URL {
  let baseUrl: URL;
  try {
    baseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error('Supabase API URL is missing or invalid');
  }

  if (
    baseUrl.protocol !== 'https:' ||
    !baseUrl.hostname.endsWith('.supabase.co') ||
    baseUrl.username !== '' ||
    baseUrl.password !== '' ||
    baseUrl.port !== ''
  ) {
    throw new Error('Supabase API URL must be an HTTPS project URL');
  }

  return new URL(FALLBACK_RPC_PATH, baseUrl.origin);
}

/**
 * Ask the existing Supabase dispatcher to recover the current 15-minute slot.
 * The RPC keeps the GitHub dispatch token in Supabase Vault and owns the
 * dispatch ledger; Cloudflare never receives a GitHub credential.
 */
export async function dispatchTursoFallbacks(env: SnapshotClockEnvironment): Promise<boolean> {
  if (!env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY.length < 20) {
    throw new Error('Supabase service role credential is unavailable');
  }

  const response = await fetch(resolveFallbackRpcUrl(env.SUPABASE_API_URL), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
    },
    body: '{}',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Supabase fallback RPC returned HTTP ${response.status}`);
  }

  const result: unknown = await response.json();
  if (typeof result !== 'boolean') {
    throw new Error('Supabase fallback RPC returned an invalid response');
  }

  return result;
}
