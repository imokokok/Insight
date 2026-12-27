/**
 * @jest-environment node
 *
 * getAppUrl branches on `typeof window`. Under the node test environment `window`
 * is undefined, so the server/env branch (the one this file primarily guards) is
 * exercised directly. The client branch is simulated by installing a fake `window`.
 */

import { getAppUrl, getAuthRedirectOrigin } from '../appUrl';

describe('getAppUrl', () => {
  const originalEnv = process.env.NEXT_PUBLIC_APP_URL;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = originalEnv;
    }
    delete (globalThis as { window?: unknown }).window;
  });

  it('returns window.location.origin when running in the browser', () => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://client.local' },
    };
    expect(getAppUrl()).toBe('http://client.local');
  });

  it('falls back to the hardcoded default when the env var is unset', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    expect(getAppUrl()).toBe('https://www.oracleinsight.xyz');
  });

  it('returns the env var with a single trailing slash stripped', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com/';
    expect(getAppUrl()).toBe('https://app.example.com');
  });

  it('trims surrounding whitespace and strips multiple trailing slashes', () => {
    process.env.NEXT_PUBLIC_APP_URL = '  https://app.example.com//  ';
    expect(getAppUrl()).toBe('https://app.example.com');
  });
});

describe('getAuthRedirectOrigin', () => {
  const originalEnv = process.env.NEXT_PUBLIC_APP_URL;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = originalEnv;
    }
    delete (globalThis as { window?: unknown }).window;
  });

  it('never emits a localhost origin into email callbacks', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://localhost:3000' },
    };
    expect(getAuthRedirectOrigin()).toBe('https://www.oracleinsight.xyz');
  });

  it('prefers the configured production origin on localhost', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://oracleinsight.xyz/';
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://localhost:3000' },
    };
    expect(getAuthRedirectOrigin()).toBe('https://oracleinsight.xyz');
  });

  it('keeps a non-local browser origin', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'https://www.oracleinsight.xyz' },
    };
    expect(getAuthRedirectOrigin()).toBe('https://www.oracleinsight.xyz');
  });

  it('never emits a preview deployment origin into email callbacks', () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'https://insight-git-fix-account.vercel.app' },
    };
    expect(getAuthRedirectOrigin()).toBe('https://www.oracleinsight.xyz');
  });

  it('uses the configured origin on the server', () => {
    delete (globalThis as { window?: unknown }).window;
    process.env.NEXT_PUBLIC_APP_URL = 'https://oracleinsight.xyz';
    expect(getAuthRedirectOrigin()).toBe('https://oracleinsight.xyz');
  });
});
