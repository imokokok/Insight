/**
 * Shared, bounded evidence capture for forward-only provider collectors.
 *
 * Every active projection must be derived from the exact upstream response
 * bytes retained here: `buildForwardOnlyFeedSnapshot` digests these bytes into
 * `sourceResponseSha256`. No collector may synthesize a price without storing
 * the response that produced it.
 */

import type { ForwardOnlyProviderEvidence } from './forwardOnlyFeedSourceContract';

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1_024;
const DEFAULT_MAX_EVIDENCE_BYTES = 32 * 1_024 * 1_024;
const MAX_429_RETRY_MS = 1_500;

export interface EvidenceArtifact {
  identity: string;
  status: number;
  bytes: Uint8Array;
}

export interface EvidenceBundleOptions {
  maxEvidenceBytes?: number;
  header?: string;
}

export class EvidenceBundle {
  private readonly artifacts: EvidenceArtifact[] = [];
  private readonly maxEvidenceBytes: number;
  private readonly header: string;
  private totalBytes = 0;

  constructor(options: EvidenceBundleOptions = {}) {
    this.maxEvidenceBytes = options.maxEvidenceBytes ?? DEFAULT_MAX_EVIDENCE_BYTES;
    this.header = options.header ?? 'insight-forward-only-evidence-v1\n';
    this.totalBytes = new TextEncoder().encode(this.header).byteLength;
  }

  add(identity: string, status: number, bytes: Uint8Array): void {
    this.totalBytes += bytes.byteLength;
    if (!Number.isSafeInteger(this.totalBytes) || this.totalBytes > this.maxEvidenceBytes) {
      throw new Error('Forward-only evidence bundle exceeds its byte limit');
    }
    this.artifacts.push({ identity, status, bytes: Uint8Array.from(bytes) });
  }

  encode(): Uint8Array {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [encoder.encode(this.header)];
    let length = chunks[0].byteLength;
    for (const artifact of this.artifacts) {
      const header = encoder.encode(
        `${artifact.identity}\t${artifact.status}\t${artifact.bytes.byteLength}\n`
      );
      const terminator = new Uint8Array([0x0a]);
      chunks.push(header, artifact.bytes, terminator);
      length += header.byteLength + artifact.bytes.byteLength + terminator.byteLength;
    }
    if (!Number.isSafeInteger(length) || length > this.maxEvidenceBytes) {
      throw new Error('Forward-only evidence bundle exceeds its byte limit');
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  }
}

export async function readBoundedBody(
  response: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Upstream returned an empty response body');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    totalBytes += part.value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error('Upstream response exceeds its byte limit');
    }
    chunks.push(part.value);
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function boundedRetryDelayMs(response: Response): number {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.ceil(retryAfter * 1000), MAX_429_RETRY_MS);
  }
  return 400;
}

export interface RpcEnvelope {
  id: string;
  result?: unknown;
  error?: unknown;
}

export function parseRpcEnvelope(parsed: unknown, expectedId: string): unknown {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Upstream returned an invalid JSON-RPC envelope');
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.jsonrpc !== '2.0' || envelope.id !== expectedId || envelope.error != null) {
    throw new Error('Upstream RPC rejected the query');
  }
  if (!Object.hasOwn(envelope, 'result')) throw new Error('Upstream RPC result is missing');
  return envelope.result;
}

export interface BoundedFetchOptions {
  identity: string;
  endpoint: string;
  body?: unknown;
  timeoutMs?: number;
  maxBytes?: number;
  retry429?: boolean;
  signal?: AbortSignal;
}

/** Fetch one HTTP response, retain its exact bytes, and return the parsed JSON. */
export async function fetchBoundedJson(
  evidence: EvidenceBundle,
  options: BoundedFetchOptions
): Promise<unknown> {
  const {
    identity,
    endpoint,
    body,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    retry429 = true,
    signal,
  } = options;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestInit: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  };
  if (body !== undefined) {
    requestInit.headers = { 'content-type': 'application/json' };
    requestInit.body = JSON.stringify(body);
  }
  let response = await fetch(endpoint, requestInit);
  if (response.status === 429 && retry429) {
    const delayMs = boundedRetryDelayMs(response);
    evidence.add(`${identity}:429`, response.status, new Uint8Array());
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    response = await fetch(endpoint, requestInit);
  }
  const bytes = await readBoundedBody(response, maxBytes);
  evidence.add(identity, response.status, bytes);
  if (!response.ok) throw new Error('Upstream returned a non-success response');
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Upstream returned invalid JSON');
  }
}

/** POST one JSON-RPC request and decode its `result` from the retained bytes. */
export async function postBoundedJsonRpc(
  evidence: EvidenceBundle,
  identity: string,
  endpoint: string,
  body: unknown,
  expectedId: string,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<unknown> {
  const parsed = await fetchBoundedJson(evidence, {
    identity,
    endpoint,
    body,
    timeoutMs,
  });
  return parseRpcEnvelope(parsed, expectedId);
}

/** Convert a positive decimal-string price to integer `priceE8` (1e8 scale). */
export function priceE8FromDecimalString(value: string): string | null {
  if (!/^\d+(\.\d{1,8})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const scaled = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, '0'));
  const text = scaled.toString();
  return scaled > 0n && /^[1-9][0-9]{0,77}$/.test(text) ? text : null;
}

/** Scale an integer price by its decimal exponent into integer `priceE8`. */
export function priceE8FromInteger(price: bigint, decimals: number): string | null {
  if (price <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const shift = decimals - 8;
  const scaled = shift >= 0 ? price / 10n ** BigInt(shift) : price * 10n ** BigInt(-shift);
  const text = scaled.toString();
  return scaled > 0n && /^[1-9][0-9]{0,77}$/.test(text) ? text : null;
}

/**
 * Merge multiple verified evidence bundles collected for the same provider
 * (for example Chainlink EVM AggregatorV3 and Chainlink Solana OCR2) into one
 * complete provider evidence record with concatenated exact response bytes.
 */
export function mergeProviderEvidence(
  parts: readonly ForwardOnlyProviderEvidence[]
): ForwardOnlyProviderEvidence {
  if (parts.length === 0) throw new Error('Cannot merge empty provider evidence');
  const providerId = parts[0]!.providerId;
  if (parts.some((part) => part.providerId !== providerId || part.state !== 'complete')) {
    throw new Error('Provider evidence merge requires matching complete states');
  }
  const totalBytes = parts.reduce((sum, part) => sum + (part.responseBytes?.byteLength ?? 0), 0);
  const responseBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    const bytes = part.responseBytes ?? new Uint8Array();
    responseBytes.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return {
    providerId,
    state: 'complete',
    sourceIdentity: parts.map((part) => part.sourceIdentity).join(':'),
    sourceRevision: parts.map((part) => part.sourceRevision).join(':'),
    observedAtUtc: parts[parts.length - 1]!.observedAtUtc,
    sourceCutoffUtc: parts[parts.length - 1]!.sourceCutoffUtc,
    candidateCount: parts.reduce((sum, part) => sum + (part.candidateCount ?? 0), 0),
    responseBytes,
  };
}
