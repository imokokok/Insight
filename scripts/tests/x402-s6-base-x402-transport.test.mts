import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { privateKeyToAccount } from 'viem/accounts';

import {
  S6_ASSET_REQUESTS,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PAY_TO,
  S6_PAYMENT_NETWORK,
  S6_USDC_ASSET,
  type S6AssetRequest,
} from '../../src/lib/turso/s6/plan.ts';
import {
  createS6BaseX402Transport,
  S6BaseX402TransportError,
} from '../x402/s6-base-x402-transport.mts';

import type {
  S6PaymentRequest,
  S6Quote,
  S6QuoteRequest,
} from '../x402/s6-base-capped-runner.internal.mts';

const TEST_SIGNER = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const TEST_TRANSACTION = `0x${'a'.repeat(64)}`;

function resourceUrl(request: S6AssetRequest): string {
  const url = new URL('https://www.oracleinsight.xyz/api/v1/safety/pre-trade');
  url.searchParams.set('asset', request.asset);
  url.searchParams.set('chainId', String(request.requestChainId));
  url.searchParams.set('action', request.action);
  url.searchParams.set('tradeAmountUsd', String(request.tradeAmountUsd));
  return url.toString();
}

function quoteRequest(request: S6AssetRequest): S6QuoteRequest {
  return { ...request, paymentNetwork: S6_PAYMENT_NETWORK };
}

function challenge(request: S6AssetRequest, patch: Record<string, unknown> = {}) {
  return {
    x402Version: 2,
    resource: { url: resourceUrl(request) },
    accepts: [
      {
        scheme: 'exact',
        network: S6_PAYMENT_NETWORK,
        asset: S6_USDC_ASSET,
        amount: S6_ITEM_CAP_ATOMIC_USDC,
        payTo: S6_PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
        ...patch,
      },
    ],
  };
}

function paymentRequest(request: S6AssetRequest, quote: S6Quote): S6PaymentRequest {
  return {
    asset: request.asset,
    requestChainId: request.requestChainId,
    action: request.action,
    tradeAmountUsd: request.tradeAmountUsd,
    paymentNetwork: S6_PAYMENT_NETWORK,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    expectedPayerAddress: TEST_SIGNER.address,
    quote,
    expectedParticipants: request.expectedParticipants,
  };
}

function bodyFor(request: S6AssetRequest): string {
  const providerPrices = Object.fromEntries(
    request.expectedParticipants.map((provider) => [
      provider,
      {
        status: 'success',
        countsTowardOracleQuorum: true,
        isOutlier: false,
      },
    ])
  );
  return JSON.stringify({
    success: true,
    data: {
      verdict: 'PASS',
      participantCount: request.expectedParticipants.length,
      providerPrices,
    },
  });
}

function paymentResponseHeader(overrides: Record<string, unknown> = {}): string {
  return encodePaymentResponseHeader({
    success: true,
    network: S6_PAYMENT_NETWORK,
    payer: TEST_SIGNER.address,
    transaction: TEST_TRANSACTION,
    amount: S6_ITEM_CAP_ATOMIC_USDC,
    ...overrides,
  } as Parameters<typeof encodePaymentResponseHeader>[0]);
}

function transportWithResponses(
  request: S6AssetRequest,
  paidBody = bodyFor(request),
  paidHeaders = paymentResponseHeader()
) {
  const requests: { url: string; init: RequestInit }[] = [];
  let call = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    requests.push({ url: String(input), init });
    call += 1;
    if (call === 1) {
      return new Response(null, {
        status: 402,
        headers: { 'payment-required': encodePaymentRequiredHeader(challenge(request)) },
      });
    }
    return new Response(paidBody, {
      status: 200,
      headers: { 'payment-response': paidHeaders, 'content-type': 'application/json' },
    });
  };
  const transport = createS6BaseX402Transport({ signer: TEST_SIGNER, fetchImpl });
  return { transport, requests };
}

test('uses a keyless quote and a PAYMENT-SIGNATURE-only paid retry', async () => {
  const request = S6_ASSET_REQUESTS[0];
  assert.ok(request);
  const { transport, requests } = transportWithResponses(request);
  const signal = new AbortController().signal;
  const quoteReply = await transport.requestQuote(quoteRequest(request), signal);
  assert.equal(quoteReply.httpStatus, 402);
  assert.ok(quoteReply.quote);

  const quote = quoteReply.quote as { paymentRequired: unknown };
  const payment = await transport.submitSinglePaymentAttempt(
    paymentRequest(request, {
      paymentRequired: quote.paymentRequired,
      network: S6_PAYMENT_NETWORK,
      scheme: 'exact',
      asset: S6_USDC_ASSET,
      amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
      payTo: S6_PAY_TO,
    }),
    signal
  );

  assert.equal(payment.httpStatus, 200);
  assert.equal(payment.settlementStatus, 'confirmed');
  assert.equal(payment.payer.toLowerCase(), TEST_SIGNER.address.toLowerCase());
  assert.equal(payment.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
  assert.deepEqual(payment.participantsAfter, request.expectedParticipants);
  assert.equal(requests.length, 2);
  for (const { url, init } of requests) {
    assert.equal(url, resourceUrl(request));
    const headers = new Headers(init.headers);
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.get('accept'), 'application/json');
  }
  const paidHeaders = new Headers(requests[1]?.init.headers);
  const paymentSignature = paidHeaders.get('payment-signature');
  assert.ok(paymentSignature);
  const decoded = decodePaymentSignatureHeader(paymentSignature);
  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.accepted.network, S6_PAYMENT_NETWORK);
  assert.equal(decoded.accepted.asset.toLowerCase(), S6_USDC_ASSET.toLowerCase());
  assert.equal(decoded.accepted.payTo.toLowerCase(), S6_PAY_TO.toLowerCase());
  assert.equal(decoded.accepted.amount, S6_ITEM_CAP_ATOMIC_USDC);
});

test('rejects duplicate JSON object keys in the payment challenge before signing', async () => {
  const request = S6_ASSET_REQUESTS[0];
  assert.ok(request);
  let calls = 0;
  const duplicate = Buffer.from(
    `{"x402Version":2,"x402Version":2,"resource":{"url":"${resourceUrl(request)}"},"accepts":[]}`
  ).toString('base64');
  const transport = createS6BaseX402Transport({
    signer: TEST_SIGNER,
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, { status: 402, headers: { 'payment-required': duplicate } });
    },
  });
  await assert.rejects(
    transport.requestQuote(quoteRequest(request), new AbortController().signal),
    (error: unknown) => error instanceof S6BaseX402TransportError
  );
  assert.equal(calls, 1);
});

test('rejects malformed provider evidence after settlement and never sends Authorization', async () => {
  const request = S6_ASSET_REQUESTS[0];
  assert.ok(request);
  const malformedBody = JSON.stringify({
    success: true,
    data: {
      verdict: 'PASS',
      participantCount: 1,
      providerPrices: {
        api3: { status: 'success', countsTowardOracleQuorum: true },
      },
    },
  });
  const { transport, requests } = transportWithResponses(request, malformedBody);
  const signal = new AbortController().signal;
  const reply = await transport.requestQuote(quoteRequest(request), signal);
  assert.ok(reply.quote);
  const quoted = reply.quote as { paymentRequired: unknown };
  await assert.rejects(
    transport.submitSinglePaymentAttempt(
      paymentRequest(request, {
        paymentRequired: quoted.paymentRequired,
        network: S6_PAYMENT_NETWORK,
        scheme: 'exact',
        asset: S6_USDC_ASSET,
        amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
        payTo: S6_PAY_TO,
      }),
      signal
    ),
    (error: unknown) =>
      error instanceof S6BaseX402TransportError && error.code === 'provider_price_schema_invalid'
  );
  assert.equal(requests.length, 2);
  assert.equal(new Headers(requests[1]?.init.headers).has('authorization'), false);
});

test('rejects a malformed paid response body with duplicate provider keys', async () => {
  const request = S6_ASSET_REQUESTS[0];
  assert.ok(request);
  const body =
    '{"success":true,"data":{"verdict":"PASS","participantCount":1,' +
    '"providerPrices":{"api3":{"status":"success","countsTowardOracleQuorum":true,' +
    '"isOutlier":false},"api3":{"status":"success","countsTowardOracleQuorum":true,' +
    '"isOutlier":false}}}}';
  const { transport } = transportWithResponses(request, body);
  const signal = new AbortController().signal;
  const reply = await transport.requestQuote(quoteRequest(request), signal);
  assert.ok(reply.quote);
  const quoted = reply.quote as { paymentRequired: unknown };
  await assert.rejects(
    transport.submitSinglePaymentAttempt(
      paymentRequest(request, {
        paymentRequired: quoted.paymentRequired,
        network: S6_PAYMENT_NETWORK,
        scheme: 'exact',
        asset: S6_USDC_ASSET,
        amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
        payTo: S6_PAY_TO,
      }),
      signal
    ),
    (error: unknown) =>
      error instanceof S6BaseX402TransportError && error.code === 'pretrade_response_invalid'
  );
});

test('rejects quote terms for another chain, token, recipient or amount', async (t) => {
  const request = S6_ASSET_REQUESTS[0];
  assert.ok(request);
  const cases: [string, Record<string, unknown>][] = [
    ['network', { network: 'eip155:1' }],
    ['token', { asset: '0x0000000000000000000000000000000000000001' }],
    ['payee', { payTo: '0x0000000000000000000000000000000000000001' }],
    ['amount', { amount: '20001' }],
  ];
  for (const [label, patch] of cases) {
    await t.test(label, async () => {
      let callCount = 0;
      const transport = createS6BaseX402Transport({
        signer: TEST_SIGNER,
        fetchImpl: async () => {
          callCount += 1;
          return new Response(null, {
            status: 402,
            headers: {
              'payment-required': encodePaymentRequiredHeader(challenge(request, patch)),
            },
          });
        },
      });
      await assert.rejects(
        transport.requestQuote(quoteRequest(request), new AbortController().signal),
        (error: unknown) => error instanceof S6BaseX402TransportError
      );
      assert.equal(callCount, 1);
    });
  }
});
