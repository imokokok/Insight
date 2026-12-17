import { webcrypto } from 'node:crypto';

import { fetchKalshiRealtimeQuoteSnapshots } from '../kalshiRealtime';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');

function snapshotFrame(ticker: string, sequence: number) {
  return JSON.stringify({
    type: 'orderbook_snapshot',
    sending_ts_ms: NOW,
    sid: 7,
    seq: sequence,
    msg: {
      market_ticker: ticker,
      clock: 100 + sequence,
      yes_dollars_fp: [['0.48', '10.00']],
      no_dollars_fp: [['0.47', '12.00']],
    },
  });
}

describe('fetchKalshiRealtimeQuoteSnapshots', () => {
  it('collects a ticker-bound group from one authenticated WebSocket subscription', async () => {
    const cryptoProvider = webcrypto as unknown as Crypto;
    const pair = (await cryptoProvider.subtle.generateKey('Ed25519', true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const der = new Uint8Array(await cryptoProvider.subtle.exportKey('pkcs8', pair.privateKey));
    const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
    const tickers = ['KXTEST-26NOV18-T12', 'KXTEST-26NOV18-T13'];

    class FakeSocket extends EventTarget {
      readyState = 1;
      accepted = false;
      closed = false;
      sent: string | null = null;

      accept() {
        this.accepted = true;
      }

      send(value: string) {
        this.sent = value;
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', { data: snapshotFrame(tickers[0]!, 2) }));
          this.dispatchEvent(new MessageEvent('message', { data: snapshotFrame(tickers[1]!, 3) }));
        });
      }

      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    const socket = new FakeSocket();
    const fetcher = jest.fn(async () => ({ webSocket: socket }) as unknown as Response);
    const snapshots = await fetchKalshiRealtimeQuoteSnapshots(tickers, {
      apiKeyId: 'unit-test-key',
      privateKeyPem,
      now: () => NOW,
      fetcher: fetcher as unknown as typeof fetch,
      cryptoProvider,
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.sent ?? '{}')).toEqual({
      id: 1,
      cmd: 'subscribe',
      params: { channels: ['orderbook_delta'], market_tickers: tickers },
    });
    expect(socket.accepted).toBe(true);
    expect(socket.closed).toBe(true);
    expect([...snapshots.keys()]).toEqual(tickers);
    expect(snapshots.get(tickers[0]!)?.marketTicker).toBe(tickers[0]);
    expect(snapshots.get(tickers[1]!)?.sequence).toBe(3);
  });

  it('rejects duplicate or oversized groups before opening a connection', async () => {
    const fetcher = jest.fn();
    const options = { fetcher: fetcher as unknown as typeof fetch };

    await expect(
      fetchKalshiRealtimeQuoteSnapshots(['KXTEST-ONE', 'KXTEST-ONE'], options)
    ).rejects.toThrow('invalid or duplicated');
    await expect(
      fetchKalshiRealtimeQuoteSnapshots(
        Array.from({ length: 102 }, (_, index) => `KXTEST-${index}`),
        options
      )
    ).rejects.toThrow('assessment bound');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns unavailable evidence without connecting when the private key is absent', async () => {
    const fetcher = jest.fn();
    const snapshots = await fetchKalshiRealtimeQuoteSnapshots(['KXTEST-ONE'], {
      apiKeyId: 'unit-test-key',
      privateKeyPem: '',
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(snapshots.size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
