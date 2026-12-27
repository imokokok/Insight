export function getAppUrl(): string {
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }
  // Both branches must return a trailing-slash-free origin. Callers concatenate
  // `getAppUrl() + '/path'`, so an env value with a trailing slash (e.g.
  // "https://www.oracleinsight.xyz/") would otherwise yield a double slash
  // ("https://www.oracleinsight.xyz//path"), breaking URLs such as billing redirect
  // callbacks. Trim first so a stray space in the env value can't slip through.
  const configured = (process.env.NEXT_PUBLIC_APP_URL ?? '').trim();
  return configured.replace(/\/+$/, '') || 'https://www.oracleinsight.xyz';
}

const AUTH_PRODUCTION_ORIGIN = 'https://www.oracleinsight.xyz';
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

/**
 * Origin used for Supabase email confirmation / recovery callbacks.
 *
 * Unlike getAppUrl(), a local dev origin must never be emitted into an email
 * sent by the production Supabase project: GoTrue's redirect allowlist rejects
 * localhost, and a link pointing at a developer's machine is unusable for the
 * recipient. When running on localhost we therefore send the recipient to the
 * configured production origin instead.
 */
export function getAuthRedirectOrigin(): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL ?? '').trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    let hostname = '';
    try {
      hostname = new URL(window.location.origin).hostname.toLowerCase();
    } catch {
      hostname = '';
    }
    if (!LOCAL_HOSTNAMES.has(hostname)) return window.location.origin;
  }
  return configured || AUTH_PRODUCTION_ORIGIN;
}
