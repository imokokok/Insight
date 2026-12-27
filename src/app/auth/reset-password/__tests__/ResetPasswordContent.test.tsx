import { render, screen, waitFor } from '@testing-library/react';

import ResetPasswordContent from '../ResetPasswordContent';

const exchangeAuthCode = jest.fn();
const getSession = jest.fn();
const updatePassword = jest.fn();

let searchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => searchParams,
}));

jest.mock('@/lib/supabase/auth', () => ({
  exchangeAuthCode: (...args: unknown[]) => exchangeAuthCode(...args),
  getSession: (...args: unknown[]) => getSession(...args),
}));

jest.mock('@/stores/authStore', () => ({
  useAuthActions: () => ({ updatePassword }),
}));

describe('ResetPasswordContent PKCE recovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    searchParams = new URLSearchParams();
    exchangeAuthCode.mockResolvedValue({ user: null, session: {}, error: null });
    getSession.mockResolvedValue({ session: null, error: null });
    updatePassword.mockResolvedValue({ error: null });
  });

  it('exchanges the email recovery code before showing the password form', async () => {
    searchParams = new URLSearchParams('code=pkce-recovery-code');

    render(<ResetPasswordContent />);

    await waitFor(() => {
      expect(exchangeAuthCode).toHaveBeenCalledWith('pkce-recovery-code');
    });
    expect(getSession).not.toHaveBeenCalled();
    expect(await screen.findByText('Choose your new password.')).toBeTruthy();
  });

  it('shows an expired link message when the PKCE exchange fails', async () => {
    searchParams = new URLSearchParams('code=bad-code');
    exchangeAuthCode.mockResolvedValue({
      user: null,
      session: null,
      error: { message: 'invalid grant' },
    });

    render(<ResetPasswordContent />);

    expect(await screen.findByText('Invalid or Expired Link')).toBeTruthy();
  });

  it('falls back to the existing session check when no code is present', async () => {
    getSession.mockResolvedValue({ session: { access_token: 'existing' }, error: null });

    render(<ResetPasswordContent />);

    await waitFor(() => {
      expect(getSession).toHaveBeenCalled();
    });
    expect(exchangeAuthCode).not.toHaveBeenCalled();
    expect(await screen.findByText('Choose your new password.')).toBeTruthy();
  });
});
