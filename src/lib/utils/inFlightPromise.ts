/**
 * Cloudflare Workers rejects awaiting a promise that was created by a request
 * that has since ended ("handle_cross_request_promise_resolution"). Module-
 * level in-flight maps can therefore strand a promise when the request that
 * created it returns before the work settles (timeout, early rejection,
 * client disconnect). Every later request that hits the same key then fails
 * with that runtime error instead of re-reading the source.
 *
 * These helpers keep the within-request dedupe but self-heal: when a cached
 * promise rejects with the cross-request error, the entry is dropped and the
 * caller starts fresh work in the current request.
 */

const CROSS_REQUEST_PROMISE_ERROR = /promise was created by a request that has since ended/i;

export function isCrossRequestPromiseError(error: unknown): boolean {
  return error instanceof Error && CROSS_REQUEST_PROMISE_ERROR.test(error.message);
}

/**
 * Run `start()` deduplicated against any in-flight promise for `key`.
 * A promise stranded by an earlier request is evicted and replaced; any other
 * rejection is propagated to the caller unchanged.
 */
export async function runInFlight<T>(
  map: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>
): Promise<T> {
  const existing = map.get(key);
  if (existing) {
    try {
      return await existing;
    } catch (error) {
      if (!isCrossRequestPromiseError(error)) throw error;
      if (map.get(key) === existing) map.delete(key);
    }
  }
  const pending = start();
  const tracked = pending.finally(() => {
    if (map.get(key) === tracked) map.delete(key);
  });
  map.set(key, tracked);
  return tracked;
}
