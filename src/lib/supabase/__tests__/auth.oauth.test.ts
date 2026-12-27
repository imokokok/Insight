import { signInWithOAuth } from '../auth';
import { supabase } from '../client';

jest.mock('../client', () => ({
  supabase: {
    auth: {
      signInWithOAuth: jest.fn(),
    },
  },
}));

describe('signInWithOAuth', () => {
  const originalFetch = global.fetch;
  const originalRelativeUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const oauthSignIn = supabase.auth.signInWithOAuth as jest.Mock;

  afterEach(() => {
    global.fetch = originalFetch;
    window.history.replaceState({}, '', originalRelativeUrl);
    jest.clearAllMocks();
  });

  it('keeps the requested destination separate from server-managed OAuth state', async () => {
    window.history.replaceState({}, '', '/login?redirect=%2Fsettings%3Ftab%3Dbilling');
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ state: 'server-generated-state' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    oauthSignIn.mockResolvedValue({ error: null });

    const result = await signInWithOAuth('google');
    const callbackUrl = new URL('/api/auth/callback', 'https://www.oracleinsight.xyz');
    callbackUrl.searchParams.set('state', 'server-generated-state');
    callbackUrl.searchParams.set('redirect', '/settings?tab=billing');

    expect(global.fetch).toHaveBeenCalledWith('/api/auth/oauth-state', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    expect(oauthSignIn).toHaveBeenCalledWith({
      provider: 'google',
      options: {
        redirectTo: callbackUrl.toString(),
      },
    });
    expect(result.error).toBeNull();
  });

  it('falls back to the home path for an external requested destination', async () => {
    window.history.replaceState({}, '', '/login?redirect=https%3A%2F%2Fevil.example');
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ state: 'server-generated-state' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    oauthSignIn.mockResolvedValue({ error: null });

    await signInWithOAuth('google');

    const redirectTo = new URL(oauthSignIn.mock.calls[0][0].options.redirectTo);
    expect(redirectTo.searchParams.get('state')).toBe('server-generated-state');
    expect(redirectTo.searchParams.get('redirect')).toBe('/');
  });

  it('does not start OAuth when state initialization fails', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const result = await signInWithOAuth('github');

    expect(oauthSignIn).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('oauth_state_init_failed');
    expect(result.error?.status).toBe(503);
  });
});
