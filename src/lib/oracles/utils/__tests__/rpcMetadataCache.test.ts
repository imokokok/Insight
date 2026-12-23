/** @jest-environment node */
import {
  clearRpcMetadataCache,
  getRpcMetadata,
  rememberRpcMetadata,
  RPC_METADATA_TTL_MS,
} from '../rpcMetadataCache';

const address = '0x' + 'ab'.repeat(20);
const metadata = { decimals: 8, description: 'ETH / USD', version: '4', phase: 0 };
const now = Date.parse('2026-09-27T12:00:00Z');

beforeEach(() => {
  clearRpcMetadataCache();
  jest.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => jest.restoreAllMocks());

test('remembered metadata is reused within the same process, keyed case-insensitively', () => {
  rememberRpcMetadata('chainlink', 1, address, metadata);
  // Mixed-case lookup must hit the same entry (addresses are normalised).
  expect(getRpcMetadata('chainlink', 1, address.toUpperCase())).toEqual(metadata);
  clearRpcMetadataCache();
  expect(getRpcMetadata('chainlink', 1, address)).toBeNull();
});

test('malformed or out-of-scope metadata never enters the cache', () => {
  rememberRpcMetadata('chainlink', 1, address, { decimals: 8 });
  rememberRpcMetadata('chainlink', 1, address, { ...metadata, decimals: 256 });
  rememberRpcMetadata('chainlink', 1, address, { ...metadata, version: 'not-a-version' });
  expect(getRpcMetadata('chainlink', 1, address)).toBeNull();
  // Scope (provider + chain + address) is part of the key.
  rememberRpcMetadata('chainlink', 1, address, metadata);
  expect(getRpcMetadata('api3', 1, address)).toBeNull();
  expect(getRpcMetadata('chainlink', 8453, address)).toBeNull();
  expect(getRpcMetadata('chainlink', 1, '0x' + 'cd'.repeat(20))).toBeNull();
});

test('future-dated or expired metadata is not served', () => {
  rememberRpcMetadata('chainlink', 1, address, metadata, now + 1);
  expect(getRpcMetadata('chainlink', 1, address)).toBeNull();
  rememberRpcMetadata('chainlink', 1, address, metadata, now - RPC_METADATA_TTL_MS);
  expect(getRpcMetadata('chainlink', 1, address)).toBeNull();
});

test('keeps verified static metadata for nearly one day, then expires it', () => {
  rememberRpcMetadata('chainlink', 1, address, metadata);
  jest.spyOn(Date, 'now').mockReturnValue(now + 23 * 60 * 60 * 1000 + 59 * 60 * 1000);
  expect(getRpcMetadata('chainlink', 1, address)).toEqual(metadata);
  jest.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000);
  expect(getRpcMetadata('chainlink', 1, address)).toBeNull();
});

test('a same-or-newer refresh overwrites the cached observation', () => {
  rememberRpcMetadata('chainlink', 1, address, { ...metadata, decimals: 8 }, now);
  rememberRpcMetadata('chainlink', 1, address, { ...metadata, decimals: 18 }, now);
  expect(getRpcMetadata('chainlink', 1, address)).toMatchObject({ decimals: 18 });
});
