import type { KalshiOrderbook } from './kalshi';

const KALSHI_WS_URL = 'https://external-api-ws.kalshi.com/trade-api/ws/v2';
const KALSHI_WS_PATH = '/trade-api/ws/v2';
const MAX_SNAPSHOT_AGE_MS = 5_000;
const MAX_FUTURE_SKEW_MS = 1_000;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_CONTROL_MESSAGES = 8;
const MAX_BOOK_LEVELS = 100;
const MAX_BATCH_TICKERS = 101;
const MAX_TOTAL_STREAM_BYTES = 2_000_000;

export type KalshiRealtimeQuoteSnapshot = {
  marketTicker: string;
  sourceTimestampMs: number;
  receivedAtMs: number;
  clock: number;
  sequence: number;
  subscriptionId: number;
  orderbook: KalshiOrderbook;
};

export type KalshiRealtimeQuoteOptions = {
  apiKeyId?: string;
  privateKeyPem?: string;
  now?: () => number;
  fetcher?: typeof fetch;
  cryptoProvider?: Crypto;
  connectTimeoutMs?: number;
  snapshotTimeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validSequenceNumber(value: unknown, allowZero = false): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && (allowZero ? value >= 0 : value > 0)
  );
}

function normalizeLevels(raw: unknown, side: string): KalshiOrderbook['yesBids'] {
  if (!Array.isArray(raw) || raw.length > MAX_BOOK_LEVELS) {
    throw new TypeError(`Kalshi ${side} orderbook levels are invalid`);
  }
  return raw
    .map((level) => {
      if (!Array.isArray(level) || level.length !== 2) {
        throw new TypeError(`Kalshi ${side} orderbook level is invalid`);
      }
      const price = typeof level[0] === 'number' ? level[0] : Number(level[0]);
      const quantity = typeof level[1] === 'number' ? level[1] : Number(level[1]);
      if (
        !Number.isFinite(price) ||
        price < 0 ||
        price > 1 ||
        !Number.isFinite(quantity) ||
        quantity < 0
      ) {
        throw new TypeError(`Kalshi ${side} orderbook level is outside the accepted range`);
      }
      return { price, quantity };
    })
    .sort((left, right) => left.price - right.price);
}

/** Validate an untrusted Kalshi frame and bind it to the requested market ticker. */
export function parseKalshiRealtimeQuoteSnapshot(
  value: unknown,
  expectedTicker: string,
  receivedAtMs: number
): KalshiRealtimeQuoteSnapshot {
  if (!isRecord(value) || value.type !== 'orderbook_snapshot' || !isRecord(value.msg)) {
    throw new TypeError('Kalshi did not return an orderbook snapshot');
  }
  const msg = value.msg;
  if (
    value.msg.market_ticker !== expectedTicker ||
    !validSequenceNumber(value.sending_ts_ms) ||
    !validSequenceNumber(value.sid) ||
    !validSequenceNumber(value.seq) ||
    !validSequenceNumber(msg.clock, true) ||
    !validSequenceNumber(receivedAtMs, true)
  ) {
    throw new TypeError('Kalshi snapshot identity or timestamps are invalid');
  }
  return {
    marketTicker: expectedTicker,
    sourceTimestampMs: value.sending_ts_ms,
    receivedAtMs,
    clock: msg.clock,
    sequence: value.seq,
    subscriptionId: value.sid,
    orderbook: {
      yesBids: normalizeLevels(msg.yes_dollars_fp, 'Yes'),
      noBids: normalizeLevels(msg.no_dollars_fp, 'No'),
      depth: null,
    },
  };
}

/** Require a recent source timestamp and a plausible local receive time. */
export function isKalshiRealtimeQuoteFresh(
  snapshot: KalshiRealtimeQuoteSnapshot,
  expectedTicker: string,
  evaluatedAtMs: number,
  maxAgeMs = MAX_SNAPSHOT_AGE_MS
): boolean {
  const sourceAgeMs = evaluatedAtMs - snapshot.sourceTimestampMs;
  const receiveAgeMs = evaluatedAtMs - snapshot.receivedAtMs;
  return (
    snapshot.marketTicker === expectedTicker &&
    validSequenceNumber(snapshot.sourceTimestampMs) &&
    validSequenceNumber(snapshot.receivedAtMs, true) &&
    validSequenceNumber(snapshot.clock, true) &&
    validSequenceNumber(snapshot.sequence) &&
    validSequenceNumber(snapshot.subscriptionId) &&
    Number.isFinite(evaluatedAtMs) &&
    Number.isFinite(maxAgeMs) &&
    maxAgeMs > 0 &&
    sourceAgeMs >= -MAX_FUTURE_SKEW_MS &&
    sourceAgeMs <= maxAgeMs &&
    receiveAgeMs >= -MAX_FUTURE_SKEW_MS &&
    snapshot.receivedAtMs - snapshot.sourceTimestampMs <= maxAgeMs
  );
}

function decodePem(privateKeyPem: string): Uint8Array {
  if (privateKeyPem.length > 16_384) throw new TypeError('Kalshi private key is too large');
  const match = privateKeyPem
    .trim()
    .match(/^-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY)-----([\s\S]+?)-----END \1-----$/);
  if (!match) throw new TypeError('Kalshi private key PEM format is unsupported');
  const encoded = match[2].replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new TypeError('Kalshi private key PEM encoding is invalid');
  }
  const binary = atob(encoded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function derLength(length: number): Uint8Array {
  if (length < 128) return Uint8Array.of(length);
  const bytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining = Math.floor(remaining / 256)) {
    bytes.unshift(remaining & 0xff);
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derElement(tag: number, content: Uint8Array): Uint8Array {
  return Uint8Array.of(tag, ...derLength(content.length), ...content);
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function wrapRsaPkcs1AsPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithm = Uint8Array.of(
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00
  );
  const privateKey = derElement(0x04, pkcs1);
  return derElement(0x30, Uint8Array.of(...version, ...rsaAlgorithm, ...privateKey));
}

function containsEd25519Oid(der: Uint8Array): boolean {
  const oid = [0x06, 0x03, 0x2b, 0x65, 0x70];
  return der.some((_, index) => oid.every((expected, offset) => der[index + offset] === expected));
}

async function signKalshiRequest(
  privateKeyPem: string,
  message: string,
  cryptoProvider: Crypto
): Promise<string> {
  const der = decodePem(privateKeyPem);
  const pemHeader = privateKeyPem.trim().match(/^-----BEGIN ([^-]+)-----/)?.[1];
  const keyData = pemHeader === 'RSA PRIVATE KEY' ? wrapRsaPkcs1AsPkcs8(der) : der;
  const keyBuffer = asArrayBuffer(keyData);
  const messageBuffer = new TextEncoder().encode(message);
  let signature: ArrayBuffer;
  if (pemHeader !== 'RSA PRIVATE KEY' && containsEd25519Oid(keyData)) {
    const key = await cryptoProvider.subtle.importKey(
      'pkcs8',
      keyBuffer,
      { name: 'Ed25519' },
      false,
      ['sign']
    );
    signature = await cryptoProvider.subtle.sign('Ed25519', key, messageBuffer);
  } else {
    const key = await cryptoProvider.subtle.importKey(
      'pkcs8',
      keyBuffer,
      { name: 'RSA-PSS', hash: 'SHA-256' },
      false,
      ['sign']
    );
    signature = await cryptoProvider.subtle.sign(
      { name: 'RSA-PSS', saltLength: 32 },
      key,
      messageBuffer
    );
  }
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

function boundedTimeout(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(250, Math.min(5_000, Math.floor(value)))
    : fallback;
}

/** Open one authenticated Kalshi orderbook stream and collect bounded snapshots. */
export async function fetchKalshiRealtimeQuoteSnapshots(
  tickers: string[],
  options: KalshiRealtimeQuoteOptions = {}
): Promise<Map<string, KalshiRealtimeQuoteSnapshot>> {
  if (tickers.length === 0) return new Map();
  if (tickers.length > MAX_BATCH_TICKERS) {
    throw new RangeError('Kalshi real-time quote market count exceeds the assessment bound');
  }
  const requestedTickers = tickers.map((ticker) => ticker.trim());
  if (
    requestedTickers.some((ticker) => !/^[A-Za-z0-9._:-]{1,256}$/.test(ticker)) ||
    new Set(requestedTickers).size !== requestedTickers.length
  ) {
    throw new TypeError('Kalshi market tickers are invalid or duplicated');
  }
  const apiKeyId = options.apiKeyId?.trim() || process.env.KALSHI_API_KEY_ID?.trim();
  const privateKeyPem = options.privateKeyPem ?? process.env.KALSHI_PRIVATE_KEY_PEM;
  if (!apiKeyId || !privateKeyPem) return new Map();

  const now = options.now ?? Date.now;
  const timestamp = String(Math.floor(now()));
  const signature = await signKalshiRequest(
    privateKeyPem,
    `${timestamp}GET${KALSHI_WS_PATH}`,
    options.cryptoProvider ?? globalThis.crypto
  );
  const connectTimeoutMs = boundedTimeout(options.connectTimeoutMs, 3_000);
  const snapshotTimeoutMs = boundedTimeout(options.snapshotTimeoutMs, 3_000);
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), connectTimeoutMs);
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(KALSHI_WS_URL, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Upgrade: 'websocket',
        'KALSHI-ACCESS-KEY': apiKeyId,
        'KALSHI-ACCESS-TIMESTAMP': timestamp,
        'KALSHI-ACCESS-SIGNATURE': signature,
      },
      signal: controller.signal,
    });
  } catch {
    throw new Error('Kalshi real-time quote connection failed');
  } finally {
    clearTimeout(connectTimer);
  }

  const socket = (response as Response & { webSocket?: WebSocket & { accept(): void } }).webSocket;
  if (!socket) throw new Error('Kalshi real-time quote WebSocket was not accepted');
  socket.accept();

  let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expectedTickers = new Set(requestedTickers);
    const snapshots = await new Promise<Map<string, KalshiRealtimeQuoteSnapshot>>(
      (resolve, reject) => {
        let settled = false;
        let controlMessages = 0;
        let totalStreamBytes = 0;
        const collected = new Map<string, KalshiRealtimeQuoteSnapshot>();
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          if (snapshotTimer !== undefined) clearTimeout(snapshotTimer);
          callback();
        };
        snapshotTimer = setTimeout(
          () => finish(() => reject(new Error('Kalshi real-time quote snapshot timed out'))),
          snapshotTimeoutMs
        );
        socket.addEventListener('message', (event: MessageEvent) => {
          if (settled) return;
          if (typeof event.data !== 'string') {
            finish(() => reject(new Error('Kalshi real-time quote frame is invalid')));
            return;
          }
          const frameBytes = new TextEncoder().encode(event.data).byteLength;
          if (frameBytes > MAX_FRAME_BYTES) {
            finish(() => reject(new Error('Kalshi real-time quote frame is invalid')));
            return;
          }
          totalStreamBytes += frameBytes;
          if (totalStreamBytes > MAX_TOTAL_STREAM_BYTES) {
            finish(() =>
              reject(new Error('Kalshi real-time quote stream exceeded its byte bound'))
            );
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.data) as unknown;
          } catch {
            finish(() => reject(new Error('Kalshi real-time quote frame is invalid')));
            return;
          }
          if (isRecord(parsed) && parsed.type === 'orderbook_snapshot' && isRecord(parsed.msg)) {
            const ticker = parsed.msg.market_ticker;
            if (typeof ticker !== 'string' || !expectedTickers.has(ticker)) {
              finish(() =>
                reject(new Error('Kalshi returned a snapshot for an unrequested market'))
              );
              return;
            }
            if (collected.has(ticker)) {
              finish(() => reject(new Error('Kalshi returned a duplicate orderbook snapshot')));
              return;
            }
            try {
              const snapshot = parseKalshiRealtimeQuoteSnapshot(parsed, ticker, now());
              const firstSnapshot = collected.values().next().value as
                | KalshiRealtimeQuoteSnapshot
                | undefined;
              if (
                firstSnapshot !== undefined &&
                snapshot.subscriptionId !== firstSnapshot.subscriptionId
              ) {
                finish(() => reject(new Error('Kalshi snapshots do not share one subscription')));
                return;
              }
              collected.set(ticker, snapshot);
            } catch {
              finish(() => reject(new Error('Kalshi real-time quote snapshot is invalid')));
              return;
            }
            if (collected.size === expectedTickers.size) finish(() => resolve(collected));
          } else if (isRecord(parsed) && parsed.type === 'error') {
            finish(() => reject(new Error('Kalshi rejected the orderbook subscription')));
          } else if (isRecord(parsed) && parsed.type === 'orderbook_delta') {
            // We only need the initial full books; deltas are discarded before closing the stream.
          } else if (++controlMessages > MAX_CONTROL_MESSAGES) {
            finish(() => reject(new Error('Kalshi orderbook snapshots were not received')));
          }
        });
        socket.addEventListener('error', () =>
          finish(() => reject(new Error('Kalshi real-time quote stream failed')))
        );
        socket.addEventListener('close', () =>
          finish(() => reject(new Error('Kalshi real-time quote stream closed before snapshots')))
        );
        try {
          socket.send(
            JSON.stringify({
              id: 1,
              cmd: 'subscribe',
              params: {
                channels: ['orderbook_delta'],
                ...(requestedTickers.length === 1
                  ? { market_ticker: requestedTickers[0] }
                  : { market_tickers: requestedTickers }),
              },
            })
          );
        } catch {
          finish(() => reject(new Error('Kalshi orderbook subscription failed')));
        }
      }
    );
    return snapshots;
  } finally {
    if (snapshotTimer !== undefined) clearTimeout(snapshotTimer);
    try {
      if (socket.readyState === 1 || socket.readyState === 0) {
        socket.close(1000, 'snapshot received');
      }
    } catch {
      // The stream may already have closed while delivering its final frame.
    }
  }
}

/** Preserve the single-market API used by the Kalshi guard. */
export async function fetchKalshiRealtimeQuoteSnapshot(
  ticker: string,
  options: KalshiRealtimeQuoteOptions = {}
): Promise<KalshiRealtimeQuoteSnapshot | null> {
  const snapshots = await fetchKalshiRealtimeQuoteSnapshots([ticker], options);
  const snapshot = snapshots.get(ticker) ?? null;
  if (
    snapshot !== null &&
    !isKalshiRealtimeQuoteFresh(snapshot, ticker, (options.now ?? Date.now)())
  ) {
    throw new Error('Kalshi real-time quote snapshot is stale');
  }
  return snapshot;
}
