'use client';

import { useState, useEffect } from 'react';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';

import { Mail, LogIn, AlertCircle, MailWarning, Github } from 'lucide-react';

import { AuthPageLayout, AuthPageSuspense } from '@/app/auth/shared/AuthComponents';
import { getSafeRedirectPath } from '@/app/auth/shared/isValidRedirectPath';
import { Button } from '@/components/ui';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { announceNavigationStart } from '@/lib/navigation/progress';
import { useUser, useAuthError, useAuthActions, useSession } from '@/stores/authStore';

interface ErrorInfo {
  message: string;
  type: 'default' | 'email_not_confirmed' | 'invalid_credentials';
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawRedirect = searchParams.get('redirect') || '/';
  const redirectPath = getSafeRedirectPath(rawRedirect);
  const user = useUser();
  const session = useSession();
  const error = useAuthError();
  const { signIn, signInWithOAuth, clearError } = useAuthActions();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isOAuthLoading, setIsOAuthLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<ErrorInfo | null>(null);

  useEffect(() => {
    clearError();
  }, [clearError]);

  useEffect(() => {
    if (user && session) {
      clearError();
      announceNavigationStart();
      router.replace(redirectPath);
    }
  }, [user, session, router, redirectPath, clearError]);

  const parseError = (errorMessage: string): ErrorInfo => {
    const lowerError = errorMessage.toLowerCase();

    if (
      lowerError.includes('over_email_send_rate_limit') ||
      lowerError.includes('email rate limit exceeded')
    ) {
      return {
        message:
          'Email sending is temporarily rate limited. Please wait a few minutes before requesting another email.',
        type: 'default',
      };
    }

    if (lowerError.includes('email not confirmed') || lowerError.includes('email_not_confirmed')) {
      return {
        message: 'Please verify your email address before logging in.',
        type: 'email_not_confirmed',
      };
    }

    if (
      lowerError.includes('invalid login credentials') ||
      lowerError.includes('invalid credentials')
    ) {
      return {
        message: 'Invalid email or password. Please try again.',
        type: 'invalid_credentials',
      };
    }

    return {
      message: 'An error occurred during login. Please try again.',
      type: 'default',
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorInfo(null);
    clearError();

    const { error: signInError } = await signIn(email, password);

    if (signInError) {
      setErrorInfo(parseError(signInError.message));
    }
    setIsLoading(false);
  };

  const handleGitHubSignIn = async () => {
    setIsOAuthLoading(true);
    setErrorInfo(null);
    clearError();

    try {
      const { error: oauthError } = await signInWithOAuth('github');
      if (oauthError) {
        setErrorInfo(parseError(oauthError.message));
      }
    } catch {
      setErrorInfo(parseError('OAuth sign-in failed'));
    } finally {
      setIsOAuthLoading(false);
    }
  };

  const displayError = errorInfo?.message || error?.message;

  return (
    <AuthPageLayout journey="login">
      <div className="auth-record-heading mb-8">
        <span className="auth-form-kicker">01 / Account access</span>
        <h1>Welcome back.</h1>
        <p>Sign in to return to your Insight workspace.</p>
      </div>

      {displayError && (
        <div id="login-error" className="mb-6 border-l-2 border-danger-500 bg-danger-50 p-4">
          <div className="flex items-start gap-3">
            {errorInfo?.type === 'email_not_confirmed' ? (
              <MailWarning className="w-5 h-5 text-danger-600 flex-shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-5 h-5 text-danger-600 flex-shrink-0 mt-0.5" />
            )}
            <div className="flex-1">
              <p className="text-sm text-danger-600">{displayError}</p>
              {errorInfo?.type === 'email_not_confirmed' && (
                <Link
                  href={`/auth/resend-verification?email=${encodeURIComponent(email)}`}
                  className="mt-2 inline-block text-sm text-blue-600 hover:text-blue-700 font-medium underline"
                >
                  Resend Verification Email
                </Link>
              )}
            </div>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="auth-form-ledger space-y-5">
        <div>
          <label htmlFor="email" className="block text-sm font-medium text-slate-700 mb-2">
            Email Address
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <Mail className="h-5 w-5 text-slate-400" />
            </div>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              placeholder="Enter your email"
              aria-invalid={!!displayError}
              aria-describedby={displayError ? 'login-error' : undefined}
              className="w-full border border-slate-300 py-3 pl-12 pr-4 text-slate-900 placeholder-slate-400 transition-colors focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
            />
          </div>
        </div>

        <div>
          <label htmlFor="password" className="block text-sm font-medium text-slate-700 mb-2">
            Password
          </label>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            placeholder="Enter your password"
            aria-invalid={!!displayError}
            aria-describedby={displayError ? 'login-error' : undefined}
          />
        </div>

        <div className="flex items-center justify-between">
          <Link
            href={`/auth/forgot-password?redirect=${encodeURIComponent(redirectPath)}`}
            className="text-sm font-medium text-blue-600 hover:text-blue-700 transition-colors"
          >
            Forgot password?
          </Link>
        </div>

        <Button
          type="submit"
          variant="primary"
          isLoading={isLoading}
          leftIcon={<LogIn className="w-5 h-5" />}
          className="w-full"
        >
          {isLoading ? 'Signing in...' : 'Sign in'}
        </Button>
      </form>

      <div className="my-6 flex items-center gap-3 text-xs font-medium uppercase tracking-wider text-slate-400">
        <span className="h-px flex-1 bg-slate-200" />
        <span>Or continue with</span>
        <span className="h-px flex-1 bg-slate-200" />
      </div>

      <Button
        type="button"
        variant="secondary"
        isLoading={isOAuthLoading}
        disabled={isLoading || isOAuthLoading}
        leftIcon={<Github className="h-5 w-5" aria-hidden="true" />}
        className="w-full"
        onClick={handleGitHubSignIn}
      >
        Continue with GitHub
      </Button>

      <p className="mt-6 text-center text-sm text-slate-500">
        New to Insight?{' '}
        <Link
          href={`/register?redirect=${encodeURIComponent(redirectPath)}`}
          className="font-semibold text-blue-600 hover:text-blue-700 transition-colors"
        >
          Create an account
        </Link>
      </p>
    </AuthPageLayout>
  );
}

export default function LoginContent() {
  return (
    <AuthPageSuspense>
      <LoginForm />
    </AuthPageSuspense>
  );
}
