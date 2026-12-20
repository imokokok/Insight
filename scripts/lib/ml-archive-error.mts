const MAX_ERROR_BODY_BYTES = 4 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 240;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function safeCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null;
}

function safeMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const redacted = normalized
    .replace(/\bBearer\s+[^\s,"']+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|service[_-]?role[_-]?key|access[_-]?token|refresh[_-]?token|token|authorization|password|secret)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[redacted]'
    )
    .replace(/([?&](?:api[_-]?key|token|authorization|password)=)[^&\s]+/gi, '$1[redacted]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      '[redacted JWT]'
    );
  return redacted.slice(0, MAX_ERROR_MESSAGE_CHARS) || null;
}

async function readBoundedJsonBody(response: Response): Promise<JsonRecord | null> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('json') || !response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let complete = false;
  let oversized = false;

  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        complete = true;
        break;
      }
      const remaining = MAX_ERROR_BODY_BYTES + 1 - totalBytes;
      if (remaining <= 0) {
        oversized = true;
        break;
      }
      const chunk = result.value.subarray(0, Math.min(result.value.byteLength, remaining));
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      if (chunk.byteLength < result.value.byteLength || totalBytes > MAX_ERROR_BODY_BYTES) {
        oversized = true;
        break;
      }
    }
  } catch {
    return null;
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (oversized) return null;
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return asRecord(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

function safeRequestId(response: Response): string | null {
  for (const header of ['sb-request-id', 'x-request-id', 'x-correlation-id', 'cf-ray']) {
    const value = response.headers.get(header)?.trim();
    if (value && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value;
  }
  return null;
}

/**
 * Summarize a failed Supabase REST response without logging its full body,
 * request URL, or authorization headers. The body is read only on failures,
 * only when JSON, and capped at 4 KiB.
 */
export async function formatSupabaseRestFailure(response: Response): Promise<string> {
  const parts = [`HTTP ${response.status}`];
  const requestId = safeRequestId(response);
  if (requestId) parts.push(`request_id=${requestId}`);

  const payload = await readBoundedJsonBody(response);
  const error = asRecord(payload?.error) ?? payload;
  const code = safeCode(error?.code ?? payload?.code);
  const message = safeMessage(error?.message ?? payload?.message);
  if (code) parts.push(`code=${code}`);
  if (message) parts.push(`message=${JSON.stringify(message)}`);
  return parts.join('; ');
}
