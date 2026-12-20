import { act, fireEvent, render, screen } from '@testing-library/react';

import { useAuthActions } from '@/stores/authStore';

import LoginContent from '../LoginContent';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/stores/authStore', () => ({
  useUser: () => null,
  useSession: () => null,
  useAuthError: () => null,
  useAuthActions: jest.fn(),
}));

const mockedUseAuthActions = jest.mocked(useAuthActions);
const signInWithOAuth = jest.fn();

describe('LoginContent GitHub OAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedUseAuthActions.mockReturnValue({
      signIn: jest.fn(),
      signInWithOAuth,
      clearError: jest.fn(),
    } as unknown as ReturnType<typeof useAuthActions>);
  });

  it('shows a retryable error and clears loading when the OAuth SDK rejects', async () => {
    let rejectOAuth!: (reason?: unknown) => void;
    signInWithOAuth.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectOAuth = reject;
      })
    );
    const unhandledRejection = jest.fn();
    process.on('unhandledRejection', unhandledRejection);

    try {
      render(<LoginContent />);
      const button = screen.getByRole('button', { name: 'Continue with GitHub' });
      fireEvent.click(button);

      expect(button).toBeDisabled();
      await act(async () => {
        rejectOAuth(new Error('network unavailable'));
      });

      expect(
        await screen.findByText('An error occurred during login. Please try again.')
      ).toBeInTheDocument();
      expect(button).toBeEnabled();
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(unhandledRejection).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandledRejection);
    }
  });
});
