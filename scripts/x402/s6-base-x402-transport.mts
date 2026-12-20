import { x402Client, x402HTTPClient } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  readLimitedText,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';

import {
  S6_ASSET_REQUESTS,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PAY_TO,
  S6_PAYMENT_NETWORK,
  S6_USDC_ASSET,
  type S6AssetRequest,
  type S6Provider,
} from '../../src/lib/turso/s6/plan.ts';

import type {
  S6PaymentReply,
  S6PaymentRequest,
  S6QuoteReply,
  S6QuoteRequest,
} from './s6-base-capped-runner.internal.mts';
import type { PaymentRequired } from '@x402/core/types';

const PRODUCTION_BASE_URL = 'https://www.oracleinsight.xyz';
const PRE_TRADE_PATH = '/api/v1/safety/pre-trade';
const JSON_BODY_LIMIT = 1_000_000;
const PAYMENT_HEADER_LIMIT = 65_536;
const PROVIDER_STATUSES = new Set(['success', 'unsupported', 'error']);
const VERDICTS = new Set(['PASS', 'CAUTION', 'DANGER', 'BLOCK']);

export interface S6BaseX402TransportOptions {
  readonly signer: ConstructorParameters<typeof ExactEvmScheme>[0];
  readonly fetchImpl?: typeof fetch;
}

export interface S6BaseX402Transport {
  readonly requestQuote: (request: S6QuoteRequest, signal: AbortSignal) => Promise<S6QuoteReply>;
  readonly submitSinglePaymentAttempt: (
    request: S6PaymentRequest,
    signal: AbortSignal
  ) => Promise<S6PaymentReply>;
}

/** Keyless HTTP transport: only `PAYMENT-SIGNATURE` is sent on the paid retry. */
export function createS6BaseX402Transport(
  options: S6BaseX402TransportOptions
): S6BaseX402Transport {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const client = x402Client.fromConfig({
    schemes: [
      {
        network: S6_PAYMENT_NETWORK,
        client: new ExactEvmScheme(options.signer),
        x402Version: 2,
      },
    ],
  });
  const http = new x402HTTPClient(client);

  return {
    requestQuote: async (request, signal) => {
      const url = buildRequestUrl(request);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          redirect: 'error',
          cache: 'no-store',
          signal,
        });
      } catch {
        throw new S6BaseX402TransportError('quote_request_failed');
      }
      if (response.status !== 402) return { httpStatus: response.status };

      const header = response.headers.get('payment-required');
      if (!header) throw new S6BaseX402TransportError('payment_required_header_missing');
      try {
        const decoded = decodeHeaderJson(header);
        const paymentRequired = decodePaymentRequiredHeader(header);
        if (!isPaymentRequiredForRequest(decoded, request)) {
          throw new S6BaseX402TransportError('payment_required_schema_invalid');
        }
        return {
          httpStatus: 402,
          quote: {
            paymentRequired,
            network: S6_PAYMENT_NETWORK,
            scheme: 'exact',
            asset: S6_USDC_ASSET,
            amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
            payTo: S6_PAY_TO,
          },
        };
      } catch (error) {
        if (error instanceof S6BaseX402TransportError) throw error;
        throw new S6BaseX402TransportError('payment_required_header_invalid');
      }
    },

    submitSinglePaymentAttempt: async (request, signal) => {
      const url = buildRequestUrl(request);
      if (request.expectedPayerAddress.toLowerCase() !== options.signer.address.toLowerCase()) {
        throw new S6BaseX402TransportError('payer_address_mismatch');
      }
      const paymentRequired = request.quote.paymentRequired;
      if (!isPaymentRequiredForRequest(paymentRequired, request)) {
        throw new S6BaseX402TransportError('payment_required_schema_invalid');
      }

      let paymentSignature: string;
      try {
        const payload = await http.createPaymentPayload(paymentRequired as PaymentRequired);
        paymentSignature = encodePaymentSignatureHeader(payload);
      } catch {
        throw new S6BaseX402TransportError('payment_payload_creation_failed');
      }

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'PAYMENT-SIGNATURE': paymentSignature,
          },
          redirect: 'error',
          cache: 'no-store',
          signal,
        });
      } catch {
        throw new S6BaseX402TransportError('payment_result_unknown');
      }

      const settlementHeader = response.headers.get('payment-response');
      if (!settlementHeader) throw new S6BaseX402TransportError('settlement_header_missing');

      let settlement: ReturnType<typeof decodePaymentResponseHeader>;
      try {
        decodeHeaderJson(settlementHeader);
        settlement = decodePaymentResponseHeader(settlementHeader);
      } catch {
        throw new S6BaseX402TransportError('settlement_header_invalid');
      }
      if (
        settlement.success !== true ||
        settlement.network !== S6_PAYMENT_NETWORK ||
        typeof settlement.payer !== 'string' ||
        settlement.payer.toLowerCase() !== options.signer.address.toLowerCase() ||
        !isTransactionHash(settlement.transaction) ||
        (settlement.amount !== undefined && settlement.amount !== S6_ITEM_CAP_ATOMIC_USDC)
      ) {
        throw new S6BaseX402TransportError('settlement_receipt_invalid');
      }
      if (response.status !== 200) throw new S6BaseX402TransportError('paid_http_status_invalid');

      let envelope: unknown;
      try {
        envelope = parseJsonNoDuplicateKeys(await readLimitedText(response, JSON_BODY_LIMIT));
      } catch {
        throw new S6BaseX402TransportError('pretrade_response_invalid');
      }
      const participantsAfter = deriveParticipantsAfter(envelope);
      return {
        httpStatus: response.status,
        settlementStatus: 'confirmed',
        paymentNetwork: settlement.network,
        payer: settlement.payer,
        transaction: settlement.transaction,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        participantsAfter,
      };
    },
  };
}

export class S6BaseX402TransportError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`S6 x402 transport stopped: ${code}`);
    this.name = 'S6BaseX402TransportError';
    this.code = code;
  }
}

function buildRequestUrl(request: S6QuoteRequest | S6PaymentRequest): string {
  const expected = S6_ASSET_REQUESTS.find((item) => item.asset === request.asset);
  if (!expected || !sameRequest(request, expected)) {
    throw new S6BaseX402TransportError('request_policy_mismatch');
  }
  const url = new URL(PRE_TRADE_PATH, PRODUCTION_BASE_URL);
  url.searchParams.set('asset', request.asset);
  url.searchParams.set('chainId', String(request.requestChainId));
  url.searchParams.set('action', request.action);
  url.searchParams.set('tradeAmountUsd', String(request.tradeAmountUsd));
  return url.toString();
}

function sameRequest(
  request: S6QuoteRequest | S6PaymentRequest,
  expected: S6AssetRequest
): boolean {
  return (
    request.requestChainId === expected.requestChainId &&
    request.action === expected.action &&
    request.tradeAmountUsd === expected.tradeAmountUsd &&
    request.paymentNetwork === S6_PAYMENT_NETWORK &&
    (!('amountAtomicUsdc' in request) || request.amountAtomicUsdc === S6_ITEM_CAP_ATOMIC_USDC)
  );
}

function isPaymentRequiredForRequest(
  value: unknown,
  request: S6QuoteRequest | S6PaymentRequest
): value is Record<string, unknown> {
  if (
    !isRecord(value) ||
    value.x402Version !== 2 ||
    !isRecord(value.resource) ||
    value.resource.url !== buildRequestUrl(request) ||
    !Array.isArray(value.accepts) ||
    value.accepts.length !== 1
  ) {
    return false;
  }
  const accept = value.accepts[0];
  if (
    !isRecord(accept) ||
    accept.scheme !== 'exact' ||
    accept.network !== S6_PAYMENT_NETWORK ||
    typeof accept.asset !== 'string' ||
    accept.asset.toLowerCase() !== S6_USDC_ASSET.toLowerCase() ||
    accept.amount !== S6_ITEM_CAP_ATOMIC_USDC ||
    typeof accept.payTo !== 'string' ||
    accept.payTo.toLowerCase() !== S6_PAY_TO.toLowerCase() ||
    !Number.isSafeInteger(accept.maxTimeoutSeconds) ||
    Number(accept.maxTimeoutSeconds) < 1 ||
    Number(accept.maxTimeoutSeconds) > 60 ||
    !isRecord(accept.extra) ||
    typeof accept.extra.name !== 'string' ||
    accept.extra.name.length === 0 ||
    typeof accept.extra.version !== 'string' ||
    accept.extra.version.length === 0
  ) {
    return false;
  }
  return true;
}

function deriveParticipantsAfter(envelope: unknown): readonly S6Provider[] {
  if (
    !isRecord(envelope) ||
    envelope.success !== true ||
    !isRecord(envelope.data) ||
    !VERDICTS.has(String(envelope.data.verdict)) ||
    !Number.isSafeInteger(envelope.data.participantCount) ||
    !isRecord(envelope.data.providerPrices)
  ) {
    throw new S6BaseX402TransportError('pretrade_response_schema_invalid');
  }

  const included: string[] = [];
  for (const [provider, rawDetail] of Object.entries(envelope.data.providerPrices)) {
    if (
      provider.trim().length === 0 ||
      !isRecord(rawDetail) ||
      !PROVIDER_STATUSES.has(String(rawDetail.status)) ||
      typeof rawDetail.countsTowardOracleQuorum !== 'boolean' ||
      typeof rawDetail.isOutlier !== 'boolean'
    ) {
      throw new S6BaseX402TransportError('provider_price_schema_invalid');
    }
    if (
      rawDetail.status === 'success' &&
      rawDetail.countsTowardOracleQuorum === true &&
      rawDetail.isOutlier === false
    ) {
      included.push(provider);
    }
  }
  if (included.length !== envelope.data.participantCount) {
    throw new S6BaseX402TransportError('participant_count_mismatch');
  }
  return included as S6Provider[];
}

function decodeHeaderJson(value: string): unknown {
  if (
    value.length === 0 ||
    value.length > PAYMENT_HEADER_LIMIT ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new S6BaseX402TransportError('payment_header_encoding_invalid');
  }
  const bytes = Buffer.from(value, 'base64');
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return parseJsonNoDuplicateKeys(json);
}

function parseJsonNoDuplicateKeys(json: string): unknown {
  let index = 0;
  const whitespace = () => {
    while (index < json.length && /[\u0009\u000a\u000d\u0020]/.test(json[index] ?? '')) index += 1;
  };
  const parseString = (): string => {
    const start = index;
    if (json[index] !== '"') throw new Error('json_string_expected');
    index += 1;
    while (index < json.length) {
      const character = json[index];
      if (character === '\\') {
        index += 2;
        continue;
      }
      index += 1;
      if (character === '"') return JSON.parse(json.slice(start, index)) as string;
      if (character !== undefined && character.charCodeAt(0) < 0x20) {
        throw new Error('json_control_character');
      }
    }
    throw new Error('json_unterminated_string');
  };
  const parseValue = (depth: number): void => {
    if (depth > 64) throw new Error('json_nesting_too_deep');
    whitespace();
    const next = json[index];
    if (next === '"') {
      parseString();
      return;
    }
    if (next === '{') {
      index += 1;
      whitespace();
      const keys = new Set<string>();
      if (json[index] === '}') {
        index += 1;
        return;
      }
      while (index < json.length) {
        whitespace();
        const key = parseString();
        if (keys.has(key)) throw new Error('json_duplicate_key');
        keys.add(key);
        whitespace();
        if (json[index] !== ':') throw new Error('json_colon_expected');
        index += 1;
        parseValue(depth + 1);
        whitespace();
        if (json[index] === '}') {
          index += 1;
          return;
        }
        if (json[index] !== ',') throw new Error('json_object_delimiter_expected');
        index += 1;
      }
      throw new Error('json_unterminated_object');
    }
    if (next === '[') {
      index += 1;
      whitespace();
      if (json[index] === ']') {
        index += 1;
        return;
      }
      while (index < json.length) {
        parseValue(depth + 1);
        whitespace();
        if (json[index] === ']') {
          index += 1;
          return;
        }
        if (json[index] !== ',') throw new Error('json_array_delimiter_expected');
        index += 1;
      }
      throw new Error('json_unterminated_array');
    }
    const start = index;
    while (index < json.length && !/[\s,\]}]/.test(json[index] ?? '')) index += 1;
    if (start === index) throw new Error('json_value_expected');
  };

  parseValue(0);
  whitespace();
  if (index !== json.length) throw new Error('json_trailing_content');
  return JSON.parse(json) as unknown;
}

function isTransactionHash(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
