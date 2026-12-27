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
const ALLOWED_AUTH_ORIGINS = new Set([
  'https://oracleinsight.xyz',
  'https://www.oracleinsight.xyz',
]);

/**
 * Origin used for Supabase email confirmation / recovery callbacks.
 *
 * Unlike getAppUrl(), only origins present in the production Supabase
 * uri_allow_list may be emitted into an email. Localhost and Vercel preview
 * origins are both rejected by GoTrue's redirect allowlist, so they fall back
 * to the configured production origin instead of producing a dead link.
 */
export function getAuthRedirectOrigin(): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL ?? '').trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined') {
    let origin = '';
    try {
      origin = new URL(window.location.origin).origin;
    } catch {
      origin = '';
    }
    if (ALLOWED_AUTH_ORIGINS.has(origin)) return origin;
  }
  return configured || AUTH_PRODUCTION_ORIGIN;
}
