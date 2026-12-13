const WORKSPACE_PREFIXES = [
  '/price-insight',
  '/price-query',
  '/decision-integrity',
  '/risk-intelligence',
  '/safety-check',
  '/peg-risk',
  '/stablecoin-depeg',
  '/wrapped-assets',
  '/polymarket',
  '/reports',
  '/reputation',
  '/verify',
  '/settlement-evidence',
] as const;

export function isWorkspacePath(pathname: string): boolean {
  return WORKSPACE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}
