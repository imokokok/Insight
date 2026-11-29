const ALLOWED_REDIRECT_PATHS = [
  '/',
  '/settings',
  '/ops',
  '/price-insight',
  '/safety-check',
  '/peg-risk',
  '/stablecoin-depeg',
  '/wrapped-assets',
  '/reputation',
  '/reports',
  '/api',
  '/pricing',
  '/mcp',
  '/ai',
  '/sdk',
  '/verify',
  '/telegram-link',
  '/docs',
  '/contact',
  '/privacy',
  '/terms',
  '/refund',
];

/**
 * Validate a post-auth redirect path.
 *
 * Only allows same-origin relative paths that are known app routes. Query
 * strings and hash fragments are ignored when checking the path root, so
 * `/settings?tab=billing` and `/pricing` are accepted because `/settings`
 * and `/pricing` are in the allowlist.
 */
export function isValidRedirectPath(path: string | null | undefined): boolean {
  if (!path || typeof path !== 'string') {
    return false;
  }

  if (path.startsWith('//') || path.startsWith('http://') || path.startsWith('https://')) {
    return false;
  }

  const pathWithoutQuery = path.split('?')[0].split('#')[0];
  return ALLOWED_REDIRECT_PATHS.some(
    (allowed) => pathWithoutQuery === allowed || pathWithoutQuery.startsWith(allowed + '/')
  );
}

export function getSafeRedirectPath(path: string | null | undefined, fallback = '/'): string {
  return isValidRedirectPath(path) ? path! : fallback;
}
