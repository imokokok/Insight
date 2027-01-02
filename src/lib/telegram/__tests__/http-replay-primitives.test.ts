import { readBoundedJson } from '@/lib/telegram/http-replay-primitives';

function streamResponse(payload: unknown, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader() {
        let sent = false;
        return {
          read: async () =>
            sent
              ? { done: true, value: undefined }
              : ((sent = true), { done: false, value: bytes }),
          cancel: async () => undefined,
        };
      },
    },
  } as unknown as Response;
}

describe('readBoundedJson transient failure handling', () => {
  it('retries exactly once after a 429 and parses the retried payload', async () => {
    const calls: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls.push(calls.length + 1);
      if (calls.length === 1) return streamResponse({ error: 'rate limited' }, 429);
      return streamResponse({ ok: true, attempt: calls.length });
    };
    const result = await readBoundedJson('https://example.test/data', fetchImpl, 1_000);
    expect(result.data).toMatchObject({ ok: true, attempt: 2 });
    expect(calls).toHaveLength(2);
  });

  it('throws ReplayHttpUnavailableError with the status when the retry also 429s', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return streamResponse({ error: 'rate limited' }, 429);
    };
    await expect(
      readBoundedJson('https://example.test/data', fetchImpl, 1_000)
    ).rejects.toMatchObject({ name: 'ReplayHttpUnavailableError', status: 429 });
    expect(calls).toBe(2);
  });

  it('does not retry non-429 failures', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return streamResponse({ error: 'not found' }, 404);
    };
    await expect(
      readBoundedJson('https://example.test/data', fetchImpl, 1_000)
    ).rejects.toMatchObject({ name: 'ReplayHttpUnavailableError', status: 404 });
    expect(calls).toBe(1);
  });

  it('retries exactly once after a transient 5xx', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return streamResponse({ error: 'bad gateway' }, 502);
      return streamResponse({ ok: true, attempt: calls });
    };
    const result = await readBoundedJson('https://example.test/data', fetchImpl, 1_000);
    expect(result.data).toMatchObject({ ok: true, attempt: 2 });
    expect(calls).toBe(2);
  });

  it('retries exactly once after an aborted fetch', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) throw new Error('AbortError');
      return streamResponse({ ok: true, attempt: calls });
    };
    const result = await readBoundedJson('https://example.test/data', fetchImpl, 1_000);
    expect(result.data).toMatchObject({ ok: true, attempt: 2 });
    expect(calls).toBe(2);
  });
});
