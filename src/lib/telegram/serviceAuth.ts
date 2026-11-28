import { createHash, createPublicKey, verify } from 'node:crypto';

const TELEGRAM_SERVICE_KEY_ID = 'telegram-ed25519-v1';
const TELEGRAM_SERVICE_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAc08qTmoYuYALW/iJtLKbdycf+3oMI91LNJcI5vvDaYs=',
  '-----END PUBLIC KEY-----',
].join('\n');
const MAX_SIGNED_BODY_BYTES = 8_192;
const MAX_CLOCK_SKEW_SECONDS = 300;

export function telegramServiceSigningMessage(
  timestamp: string,
  method: string,
  pathname: string,
  body: Uint8Array
): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return `${timestamp}\n${method.toUpperCase()}\n${pathname}\n${bodyHash}`;
}

export async function isTelegramServiceRequest(
  request: Request,
  trustedPublicKey = TELEGRAM_SERVICE_PUBLIC_KEY,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const keyId = request.headers.get('x-telegram-key-id');
  const timestamp = request.headers.get('x-telegram-timestamp');
  const signature = request.headers.get('x-telegram-signature');
  if (keyId !== TELEGRAM_SERVICE_KEY_ID || !timestamp || !/^[0-9]{10}$/.test(timestamp))
    return false;
  const timestampSeconds = Number(timestamp);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > MAX_CLOCK_SKEW_SECONDS
  )
    return false;
  if (!signature || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_SIGNED_BODY_BYTES) return false;
  let body: Uint8Array;
  try {
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    if (bytes.byteLength > MAX_SIGNED_BODY_BYTES) return false;
    body = bytes;
  } catch {
    return false;
  }
  try {
    const message = telegramServiceSigningMessage(
      timestamp,
      request.method,
      new URL(request.url).pathname,
      body
    );
    return verify(
      null,
      Buffer.from(message, 'utf8'),
      createPublicKey(trustedPublicKey),
      Buffer.from(signature, 'base64')
    );
  } catch {
    return false;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function telegramAssessmentMeteringKey(
  telegramUserId: string,
  updateId: number
): Promise<string> {
  const [userHash, updateHash] = await Promise.all([
    sha256Hex(telegramUserId),
    sha256Hex(String(updateId)),
  ]);
  return `telegram:${userHash.slice(0, 32)}:${updateHash}`;
}

export function telegramUserIdSchema(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{1,24}$/.test(value);
}

export async function readTelegramJson(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > 8_192) return null;
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > 8_192) return null;
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
