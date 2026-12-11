import { createPublicClient, http, type Hash } from 'viem';
import { base } from 'viem/chains';

import {
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PAY_TO,
  S6_USDC_ASSET,
  type S6BaseReceiptEvidence,
} from './s6-base-capped-runner.mts';

const S6_BASE_CHAIN_ID = 8453;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const HASH_PATTERN = /^0x[0-9a-f]{64}$/i;
const ADDRESS_PATTERN = /^0x[0-9a-f]{40}$/i;
const TOPIC_PATTERN = /^0x[0-9a-f]{64}$/i;
const DATA_PATTERN = /^0x(?:[0-9a-f]{2})*$/i;
const RECIPIENT_TOPIC = `0x${S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0')}`;

export type S6BaseReceiptVerifierErrorCode =
  | 'base_rpc_url_invalid'
  | 'base_transaction_hash_invalid'
  | 'base_chain_id_unavailable'
  | 'base_chain_id_mismatch'
  | 'base_receipt_unavailable'
  | 'base_receipt_invalid'
  | 'base_receipt_transaction_hash_mismatch'
  | 'base_receipt_not_successful'
  | 'base_transfer_missing'
  | 'base_transfer_contract_mismatch'
  | 'base_transfer_ambiguous'
  | 'base_transfer_amount_mismatch';

/** Error messages intentionally omit the RPC URL, provider response, and credentials. */
export class S6BaseReceiptVerifierError extends Error {
  readonly code: S6BaseReceiptVerifierErrorCode;

  constructor(code: S6BaseReceiptVerifierErrorCode) {
    super(`Base receipt verification failed: ${code}`);
    this.name = 'S6BaseReceiptVerifierError';
    this.code = code;
  }
}

export interface S6BaseReceiptClient {
  getChainId(): Promise<number>;
  getTransactionReceipt(args: { readonly hash: Hash }): Promise<unknown>;
}

export type S6BaseReceiptClientFactory = (
  rpcUrl: string,
  signal: AbortSignal
) => S6BaseReceiptClient;

export interface S6VerifiedBaseReceiptEvidence extends S6BaseReceiptEvidence {
  readonly verifiedTransfer: {
    readonly tokenAddress: typeof S6_USDC_ASSET;
    readonly recipient: typeof S6_PAY_TO;
    readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
  };
}

export type S6VerifiedBaseReceiptLookup = (
  transactionHash: string,
  signal: AbortSignal
) => Promise<S6VerifiedBaseReceiptEvidence>;

export interface CreateS6BaseReceiptLookupOptions {
  /** Inject a dedicated Base RPC endpoint; never included in returned evidence or errors. */
  readonly rpcUrl: string;
  /** Test seam. Production callers should use the default viem HTTP client. */
  readonly clientFactory?: S6BaseReceiptClientFactory;
}

/**
 * Creates the independent, read-only Base receipt lookup expected by the S6 runner.
 * Each lookup performs one eth_chainId request followed by one receipt request, with
 * transport retries disabled and the runner's AbortSignal passed to the HTTP transport.
 */
export function createS6BaseReceiptLookup(
  options: CreateS6BaseReceiptLookupOptions
): S6VerifiedBaseReceiptLookup {
  assertRpcUrl(options.rpcUrl);
  const clientFactory = options.clientFactory ?? createViemBaseClient;

  return async (transactionHash, signal): Promise<S6VerifiedBaseReceiptEvidence> => {
    if (!isHash(transactionHash)) {
      throw new S6BaseReceiptVerifierError('base_transaction_hash_invalid');
    }
    if (signal.aborted) throw new S6BaseReceiptVerifierError('base_receipt_unavailable');

    let client: S6BaseReceiptClient;
    try {
      client = clientFactory(options.rpcUrl, signal);
    } catch {
      throw new S6BaseReceiptVerifierError('base_receipt_unavailable');
    }

    let chainId: unknown;
    try {
      chainId = await client.getChainId();
    } catch {
      throw new S6BaseReceiptVerifierError(
        signal.aborted ? 'base_receipt_unavailable' : 'base_chain_id_unavailable'
      );
    }
    if (signal.aborted) throw new S6BaseReceiptVerifierError('base_receipt_unavailable');
    if (!Number.isSafeInteger(chainId) || chainId !== S6_BASE_CHAIN_ID) {
      throw new S6BaseReceiptVerifierError('base_chain_id_mismatch');
    }

    let receipt: unknown;
    try {
      receipt = await client.getTransactionReceipt({ hash: transactionHash as Hash });
    } catch {
      throw new S6BaseReceiptVerifierError('base_receipt_unavailable');
    }
    if (signal.aborted) throw new S6BaseReceiptVerifierError('base_receipt_unavailable');

    return verifyReceipt(receipt, transactionHash);
  };
}

function createViemBaseClient(rpcUrl: string, signal: AbortSignal): S6BaseReceiptClient {
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl, {
      fetchOptions: { signal },
      maxResponseBodySize: 1_048_576,
      retryCount: 0,
      timeout: 7_000,
    }),
  });
}

function verifyReceipt(receipt: unknown, requestedHash: string): S6VerifiedBaseReceiptEvidence {
  if (!isRecord(receipt)) throw new S6BaseReceiptVerifierError('base_receipt_invalid');
  if (typeof receipt.transactionHash !== 'string' || !isHash(receipt.transactionHash)) {
    throw new S6BaseReceiptVerifierError('base_receipt_invalid');
  }
  if (receipt.transactionHash.toLowerCase() !== requestedHash.toLowerCase()) {
    throw new S6BaseReceiptVerifierError('base_receipt_transaction_hash_mismatch');
  }
  if (receipt.status !== 'success' && receipt.status !== '0x1') {
    throw new S6BaseReceiptVerifierError('base_receipt_not_successful');
  }
  if (!Array.isArray(receipt.logs)) {
    throw new S6BaseReceiptVerifierError('base_receipt_invalid');
  }

  const transferLogs: Array<{ address: string; topics: string[]; data: string }> = [];
  for (const rawLog of receipt.logs) {
    if (
      !isRecord(rawLog) ||
      typeof rawLog.address !== 'string' ||
      !ADDRESS_PATTERN.test(rawLog.address)
    ) {
      throw new S6BaseReceiptVerifierError('base_receipt_invalid');
    }
    if (
      !Array.isArray(rawLog.topics) ||
      rawLog.topics.some((topic) => typeof topic !== 'string' || !TOPIC_PATTERN.test(topic)) ||
      typeof rawLog.data !== 'string' ||
      !DATA_PATTERN.test(rawLog.data)
    ) {
      throw new S6BaseReceiptVerifierError('base_receipt_invalid');
    }
    if (rawLog.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (
      rawLog.topics.length !== 3 ||
      !isPaddedAddressTopic(rawLog.topics[1]) ||
      !isPaddedAddressTopic(rawLog.topics[2]) ||
      !/^0x[0-9a-f]{64}$/i.test(rawLog.data)
    ) {
      throw new S6BaseReceiptVerifierError('base_receipt_invalid');
    }
    transferLogs.push({
      address: rawLog.address,
      topics: rawLog.topics,
      data: rawLog.data,
    });
  }

  const transfersToRecipient = transferLogs.filter(
    (log) => log.topics[2].toLowerCase() === RECIPIENT_TOPIC
  );
  const expectedTokenTransfers = transfersToRecipient.filter(
    (log) => log.address.toLowerCase() === S6_USDC_ASSET.toLowerCase()
  );

  if (expectedTokenTransfers.length === 0) {
    throw new S6BaseReceiptVerifierError(
      transfersToRecipient.length > 0 ? 'base_transfer_contract_mismatch' : 'base_transfer_missing'
    );
  }
  if (expectedTokenTransfers.length !== 1) {
    throw new S6BaseReceiptVerifierError('base_transfer_ambiguous');
  }

  const transfer = expectedTokenTransfers[0];
  let amount: bigint;
  try {
    amount = BigInt(transfer.data);
  } catch {
    throw new S6BaseReceiptVerifierError('base_receipt_invalid');
  }
  if (amount !== BigInt(S6_ITEM_CAP_ATOMIC_USDC)) {
    throw new S6BaseReceiptVerifierError('base_transfer_amount_mismatch');
  }

  const verifiedLog = {
    address: S6_USDC_ASSET,
    topics: transfer.topics.map((topic) => topic.toLowerCase()),
    data: transfer.data.toLowerCase(),
  };
  return {
    chainId: S6_BASE_CHAIN_ID,
    transactionHash: receipt.transactionHash,
    status: '0x1',
    logs: [verifiedLog],
    verifiedTransfer: {
      tokenAddress: S6_USDC_ASSET,
      recipient: S6_PAY_TO,
      amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    },
  };
}

function assertRpcUrl(value: string): void {
  try {
    const parsed = new URL(value);
    const localHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]');
    if ((parsed.protocol !== 'https:' && !localHttp) || !parsed.hostname) {
      throw new Error('invalid');
    }
  } catch {
    throw new S6BaseReceiptVerifierError('base_rpc_url_invalid');
  }
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

function isPaddedAddressTopic(value: string): boolean {
  return /^0x0{24}[0-9a-f]{40}$/i.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
