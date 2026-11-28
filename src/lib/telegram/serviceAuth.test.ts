/** @jest-environment node */

import { generateKeyPairSync, sign } from 'node:crypto';

import { isTelegramServiceRequest, telegramServiceSigningMessage } from './serviceAuth';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function makeSignedRequest({
  timestamp = 1_800_000_000,
  method = 'POST',
  pathname = '/api/telegram/scenario-assessment',
  body = '{"telegramUserId":"123","updateId":1}',
}: {
  timestamp?: number;
  method?: string;
  pathname?: string;
  body?: string;
} = {}): Request {
  const timestampText = String(timestamp);
  const bytes = Buffer.from(body, 'utf8');
  const message = telegramServiceSigningMessage(timestampText, method, pathname, bytes);
  const signature = sign(null, Buffer.from(message), privateKey).toString('base64');
  return new Request(`https://example.test${pathname}`, {
    method,
    body: method === 'GET' ? undefined : body,
    headers: {
      'x-telegram-key-id': 'telegram-ed25519-v1',
      'x-telegram-timestamp': timestampText,
      'x-telegram-signature': signature,
    },
  });
}

describe('Telegram service request authentication', () => {
  it('accepts a valid signature bound to method, path, and body', async () => {
    const request = makeSignedRequest();
    await expect(isTelegramServiceRequest(request, publicKeyPem, 1_800_000_000)).resolves.toBe(
      true
    );
  });

  it('rejects a request with a stale timestamp', async () => {
    const request = makeSignedRequest({ timestamp: 1_800_000_000 });
    await expect(isTelegramServiceRequest(request, publicKeyPem, 1_800_000_301)).resolves.toBe(
      false
    );
  });

  it('rejects a signature replayed against a different path or body', async () => {
    const request = makeSignedRequest();
    const tampered = new Request('https://example.test/api/telegram/usage', {
      method: 'POST',
      body: '{"telegramUserId":"456","updateId":2}',
      headers: Object.fromEntries(request.headers.entries()),
    });
    await expect(isTelegramServiceRequest(tampered, publicKeyPem, 1_800_000_000)).resolves.toBe(
      false
    );
  });

  it('rejects missing signatures and unknown key ids', async () => {
    const unsigned = new Request('https://example.test/api/telegram/account', {
      method: 'POST',
      body: '{}',
    });
    await expect(isTelegramServiceRequest(unsigned, publicKeyPem, 1_800_000_000)).resolves.toBe(
      false
    );
    const wrongKey = makeSignedRequest();
    wrongKey.headers.set('x-telegram-key-id', 'unknown');
    await expect(isTelegramServiceRequest(wrongKey, publicKeyPem, 1_800_000_000)).resolves.toBe(
      false
    );
  });
});
