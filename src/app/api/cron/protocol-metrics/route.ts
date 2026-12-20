// Manual authenticated fallback only; the scheduled run executes on GitHub
// Actions. Cap the Vercel default (300s on Hobby) so a slow upstream fan-out
// cannot hold a 2 GB Fluid instance for five minutes.
import { GET as runProtocolMetrics } from './runner';

export const maxDuration = 60;

export function GET(request: Request) {
  const mode = new URL(request.url).searchParams.get('mode') || 'all';
  if (mode !== 'risk-params') {
    return Response.json(
      { error: 'Only risk-params collection remains available' },
      { status: 410 }
    );
  }
  return runProtocolMetrics(request);
}
