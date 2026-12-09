import assert from 'node:assert/strict';
import test from 'node:test';

import {
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PAY_TO,
  S6_USDC_ASSET,
  type S6LookupBaseReceipt,
} from '../x402/s6-base-capped-runner.mts';
import {
  createS6BaseReceiptLookup,
  S6BaseReceiptVerifierError,
  type S6BaseReceiptClient,
} from '../x402/s6-base-receipt-verifier.mts';

const TX_HASH = `0x${'a'.repeat(64)}`;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SOURCE_TOPIC = `0x${'0'.repeat(63)}1`;
const RECIPIENT_TOPIC = `0x${S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0')}`;
const RPC_URL = 'https://base-rpc.example.test/rpc?token=do-not-return';

function transferLog(overrides: Record<string, unknown> = {}) {
  return {
    address: S6_USDC_ASSET,
    topics: [TRANSFER_TOPIC, SOURCE_TOPIC, RECIPIENT_TOPIC],
    data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
    ...overrides,
  };
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    transactionHash: TX_HASH,
    status: 'success',
    logs: [transferLog()],
    ...overrides,
  };
}

function mockLookup(
  options: {
    chainId?: number;
    receipt?: unknown;
    chainError?: Error;
    receiptError?: Error;
    afterChainId?: () => void;
  } = {}
) {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const lookup = createS6BaseReceiptLookup({
    rpcUrl: RPC_URL,
    clientFactory: (rpcUrl, signal): S6BaseReceiptClient => {
      assert.equal(rpcUrl, RPC_URL);
      signals.push(signal);
      return {
        async getChainId() {
          calls.push('eth_chainId');
          if (options.chainError) throw options.chainError;
          options.afterChainId?.();
          return options.chainId ?? 8453;
        },
        async getTransactionReceipt({ hash }) {
          calls.push(`eth_getTransactionReceipt:${hash}`);
          if (options.receiptError) throw options.receiptError;
          return options.receipt ?? receipt();
        },
      };
    },
  });
  return { lookup, calls, signals };
}

async function expectVerifierError(
  operation: Promise<unknown>,
  code: string,
  hiddenValue?: string
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof S6BaseReceiptVerifierError);
    assert.equal(error.code, code);
    if (hiddenValue) assert.ok(!error.message.includes(hiddenValue));
    assert.ok(!error.message.includes('do-not-return'));
    return true;
  });
}

test('independently checks Base chain ID and fetches the requested receipt once', async () => {
  const { lookup, calls, signals } = mockLookup();
  const controller = new AbortController();
  const evidence = await lookup(TX_HASH, controller.signal);

  assert.deepEqual(calls, ['eth_chainId', `eth_getTransactionReceipt:${TX_HASH}`]);
  assert.equal(signals.length, 1);
  assert.equal(signals[0], controller.signal);
  assert.equal(evidence.chainId, 8453);
  assert.equal(evidence.transactionHash, TX_HASH);
  assert.equal(evidence.status, '0x1');
  assert.deepEqual(evidence.verifiedTransfer, {
    tokenAddress: S6_USDC_ASSET,
    recipient: S6_PAY_TO,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
  });
  assert.equal(evidence.logs.length, 1);
});

test('lookup function satisfies the S6 runner adapter contract', () => {
  const { lookup } = mockLookup();
  const runnerLookup: S6LookupBaseReceipt = lookup;
  assert.equal(typeof runnerLookup, 'function');
});

test('rejects a non-Base RPC before requesting a receipt', async () => {
  const { lookup, calls } = mockLookup({ chainId: 1 });
  await expectVerifierError(
    lookup(TX_HASH, new AbortController().signal),
    'base_chain_id_mismatch'
  );
  assert.deepEqual(calls, ['eth_chainId']);
});

test('cancellation after chain ID lookup stops before requesting the receipt', async () => {
  const controller = new AbortController();
  const { lookup, calls } = mockLookup({ afterChainId: () => controller.abort() });

  await expectVerifierError(lookup(TX_HASH, controller.signal), 'base_receipt_unavailable');
  assert.deepEqual(calls, ['eth_chainId']);
  assert.equal(controller.signal.aborted, true);
});

test('rejects malformed transaction hashes before making RPC calls', async () => {
  const { lookup, calls } = mockLookup();
  await expectVerifierError(
    lookup('0x1234', new AbortController().signal),
    'base_transaction_hash_invalid'
  );
  assert.deepEqual(calls, []);
});

test('rejects RPC failures without returning provider URLs or error text', async () => {
  const secret = 'provider-secret-value';
  const { lookup: chainLookup } = mockLookup({ chainError: new Error(secret) });
  await expectVerifierError(
    chainLookup(TX_HASH, new AbortController().signal),
    'base_chain_id_unavailable',
    secret
  );

  const { lookup: receiptLookup } = mockLookup({ receiptError: new Error(secret) });
  await expectVerifierError(
    receiptLookup(TX_HASH, new AbortController().signal),
    'base_receipt_unavailable',
    secret
  );
});

test('rejects a receipt for another transaction hash', async () => {
  const { lookup } = mockLookup({ receipt: receipt({ transactionHash: `0x${'b'.repeat(64)}` }) });
  await expectVerifierError(
    lookup(TX_HASH, new AbortController().signal),
    'base_receipt_transaction_hash_mismatch'
  );
});

test('rejects reverted or unknown receipt status', async () => {
  const { lookup: revertedLookup } = mockLookup({ receipt: receipt({ status: 'reverted' }) });
  await expectVerifierError(
    revertedLookup(TX_HASH, new AbortController().signal),
    'base_receipt_not_successful'
  );

  const { lookup: unknownLookup } = mockLookup({ receipt: receipt({ status: 'pending' }) });
  await expectVerifierError(
    unknownLookup(TX_HASH, new AbortController().signal),
    'base_receipt_not_successful'
  );
});

test('rejects a transfer emitted by a contract other than the fixed USDC contract', async () => {
  const { lookup } = mockLookup({
    receipt: receipt({ logs: [transferLog({ address: `0x${'b'.repeat(40)}` })] }),
  });
  await expectVerifierError(
    lookup(TX_HASH, new AbortController().signal),
    'base_transfer_contract_mismatch'
  );
});

test('rejects a transfer to a different recipient', async () => {
  const otherRecipient = `0x${'0'.repeat(24)}${'c'.repeat(40)}`;
  const { lookup } = mockLookup({
    receipt: receipt({
      logs: [transferLog({ topics: [TRANSFER_TOPIC, SOURCE_TOPIC, otherRecipient] })],
    }),
  });
  await expectVerifierError(lookup(TX_HASH, new AbortController().signal), 'base_transfer_missing');
});

test('rejects a USDC transfer for any amount other than the exact cap', async () => {
  const wrongAmount = `0x${19999n.toString(16).padStart(64, '0')}`;
  const { lookup } = mockLookup({
    receipt: receipt({ logs: [transferLog({ data: wrongAmount })] }),
  });
  await expectVerifierError(
    lookup(TX_HASH, new AbortController().signal),
    'base_transfer_amount_mismatch'
  );
});

test('rejects a missing Transfer event', async () => {
  const { lookup } = mockLookup({ receipt: receipt({ logs: [] }) });
  await expectVerifierError(lookup(TX_HASH, new AbortController().signal), 'base_transfer_missing');
});

test('rejects malformed Transfer logs instead of overlooking them', async () => {
  const malformed = transferLog({ topics: [TRANSFER_TOPIC, SOURCE_TOPIC] });
  const { lookup } = mockLookup({ receipt: receipt({ logs: [malformed] }) });
  await expectVerifierError(lookup(TX_HASH, new AbortController().signal), 'base_receipt_invalid');
});

test('rejects multiple USDC transfers to the expected recipient as ambiguous', async () => {
  const { lookup } = mockLookup({ receipt: receipt({ logs: [transferLog(), transferLog()] }) });
  await expectVerifierError(
    lookup(TX_HASH, new AbortController().signal),
    'base_transfer_ambiguous'
  );
});

test('rejects malformed receipt data and non-array logs', async () => {
  const { lookup: malformedLookup } = mockLookup({ receipt: receipt({ logs: [null] }) });
  await expectVerifierError(
    malformedLookup(TX_HASH, new AbortController().signal),
    'base_receipt_invalid'
  );

  const { lookup: noLogsLookup } = mockLookup({ receipt: receipt({ logs: null }) });
  await expectVerifierError(
    noLogsLookup(TX_HASH, new AbortController().signal),
    'base_receipt_invalid'
  );
});

test('rejects non-HTTPS remote RPC URLs without echoing them', () => {
  assert.throws(
    () => createS6BaseReceiptLookup({ rpcUrl: 'http://rpc.example.test/token=secret' }),
    (error: unknown) => {
      assert.ok(error instanceof S6BaseReceiptVerifierError);
      assert.equal(error.code, 'base_rpc_url_invalid');
      assert.ok(!error.message.includes('secret'));
      return true;
    }
  );
});
