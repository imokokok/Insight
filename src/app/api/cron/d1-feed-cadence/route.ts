import { verifyCronSecret } from '@/lib/api/cronAuth';
import { refreshFeedCadencePage } from '@/lib/d1/feedCadence';
import { resolveFeedRegistryWorkerBinding } from '@/lib/d1/feedRegistry';
import type { ForwardOnlyD1Database } from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

export const maxDuration = 60;

export async function POST(request: Request): Promise<Response> {
  const denied = verifyCronSecret(request);
  if (denied) return denied;

  const params = new URL(request.url).searchParams;
  const allowed = new Set(['after', 'version', 'now']);
  if ([...params.keys()].some((key) => !allowed.has(key) || params.getAll(key).length !== 1)) {
    return Response.json({ error: 'Invalid pagination' }, { status: 400 });
  }
  const after = params.get('after');
  const version = params.get('version');
  const clock = params.get('now');
  if (
    params.size > 0 &&
    (!after ||
      !/^[0-9]{1,4}$/.test(after) ||
      !version ||
      !/^v1-[0-9]+-[a-f0-9]{64}$/.test(version) ||
      !clock ||
      !/^[0-9]{1,15}$/.test(clock) ||
      Math.abs(Date.now() - Number(clock)) > 60 * 60 * 1000)
  ) {
    return Response.json({ error: 'Invalid pagination' }, { status: 400 });
  }

  const nowMs = clock ? Number(clock) : Date.now();
  try {
    const binding = await resolveFeedRegistryWorkerBinding();
    if (
      !binding ||
      typeof binding !== 'object' ||
      typeof (binding as Partial<ForwardOnlyD1Database>).prepare !== 'function' ||
      typeof (binding as Partial<ForwardOnlyD1Database>).batch !== 'function' ||
      typeof (binding as Partial<ForwardOnlyD1Database>).withSession !== 'function'
    ) {
      return Response.json({ error: 'D1 unavailable' }, { status: 503 });
    }
    const page = await refreshFeedCadencePage(binding as ForwardOnlyD1Database, {
      nowMs,
      afterOrdinal: after === null ? undefined : Number(after),
      registryVersion: version ?? undefined,
    });
    return Response.json({ ...page, nowMs });
  } catch (error) {
    console.error(
      'D1 feed cadence refresh failed',
      error instanceof Error ? error.message : 'unknown'
    );
    return Response.json({ error: 'Cadence refresh failed' }, { status: 503 });
  }
}
