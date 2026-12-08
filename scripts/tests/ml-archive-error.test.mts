import assert from 'node:assert/strict';
import test from 'node:test';

import { formatSupabaseRestFailure } from '../lib/ml-archive-error.mts';

test('reports the structured PostgREST code, message, and request ID', async () => {
  const response = new Response(
    JSON.stringify({
      code: 'PGRSTX00',
      message: 'Archive quota exhausted',
      details: 'private detail',
    }),
    {
      status: 402,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'sb-request-id': 'archive-request-123',
      },
    }
  );

  assert.equal(
    await formatSupabaseRestFailure(response),
    'HTTP 402; request_id=archive-request-123; code=PGRSTX00; message="Archive quota exhausted"'
  );
});

test('supports nested Supabase client error envelopes and redacts credential-like text', async () => {
  const response = new Response(
    JSON.stringify({
      error: {
        code: '402',
        message: 'Payment required; Bearer topsecret api_key=abc123 token: token-value',
      },
      message: 'outer message is ignored',
    }),
    { status: 402, headers: { 'content-type': 'application/json' } }
  );

  const summary = await formatSupabaseRestFailure(response);
  assert.equal(
    summary,
    'HTTP 402; code=402; message="Payment required; Bearer [redacted] api_key=[redacted] token=[redacted]"'
  );
  assert.doesNotMatch(summary, /topsecret|abc123|token-value/);
});

test('does not include details, hints, non-JSON bodies, or oversized response bodies', async () => {
  const structured = new Response(
    JSON.stringify({
      code: 'PGRST000',
      message: 'Archive read denied',
      details: 'sensitive row payload',
      hint: 'internal diagnostic',
    }),
    { status: 402, headers: { 'content-type': 'application/json' } }
  );
  const structuredSummary = await formatSupabaseRestFailure(structured);
  assert.equal(structuredSummary, 'HTTP 402; code=PGRST000; message="Archive read denied"');
  assert.doesNotMatch(structuredSummary, /sensitive row payload|internal diagnostic/);

  const textResponse = new Response('private plain-text body', {
    status: 402,
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(await formatSupabaseRestFailure(textResponse), 'HTTP 402');

  const oversizedResponse = new Response(
    JSON.stringify({ code: 'PGRST000', message: 'x'.repeat(5 * 1024) }),
    { status: 402, headers: { 'content-type': 'application/json' } }
  );
  assert.equal(await formatSupabaseRestFailure(oversizedResponse), 'HTTP 402');
});
