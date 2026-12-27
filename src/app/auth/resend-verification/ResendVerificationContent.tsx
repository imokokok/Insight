'use client';

import { useState } from 'react';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { ArrowLeft, CheckCircle, Loader2, Mail, Send } from 'lucide-react';

import {
  AuthPageLayout,
  AuthResultCard,
  AuthErrorAlert,
  AuthPageSuspense,
  GoToLoginButton,
} from '@/app/auth/shared/AuthComponents';
import { getAuthErrorMessage } from '@/app/auth/shared/authErrorMessages';
import { getSafeRedirectPath } from '@/app/auth/shared/isValidRedirectPath';
import { useAuthFormSubmit } from '@/app/auth/shared/useAuthFormSubmit';
import { getAuthRedirectOrigin } from '@/lib/utils/appUrl';
import { useAuthActions } from '@/stores/authStore';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function ResendVerificationForm() {
  const searchParams = useSearchParams();
  const defaultEmail = searchParams.get('email') || '';
  const rawRedirect = searchParams.get('redirect') || '/';
  const redirectPath = getSafeRedirectPath(rawRedirect);
  const { resendVerification } = useAuthActions();

  const [email, setEmail] = useState(defaultEmail);
  const { isLoading, isSuccess, error, submit, reset, setError } = useAuthFormSubmit();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) return;

    if (!EMAIL_REGEX.test(email.trim())) {
      setError('Please enter a valid email address');
      return;
    }

    await submit(() =>
      resendVerification(
        email.trim(),
        `${getAuthRedirectOrigin()}/auth/verify-email?redirect=${encodeURIComponent(redirectPath)}`
      )
    );
  };

  if (isSuccess) {
    return (
      <AuthPageLayout journey="resend" cardClassName="text-center">
        <AuthResultCard
          icon={CheckCircle}
          iconBgClass="bg-emerald-100"
          iconTextClass="text-emerald-600"
          eyebrow="Identity / link sent"
          title="Verification Email Sent"
          description={`Verification email has been sent to ${email}. Please check your inbox.`}
        >
          <div className="space-y-3">
            <GoToLoginButton redirect={redirectPath} />
            <button onClick={reset} className="auth-secondary-link">
              Send Again
            </button>
          </div>
        </AuthResultCard>
      </AuthPageLayout>
    );
  }

  return (
    <AuthPageLayout journey="resend">
      <div className="auth-record-heading mb-8">
        <span className="auth-form-kicker">
          <Send className="h-4 w-4" aria-hidden="true" /> 06 / Email verification
        </span>
        <h1>Get a fresh link.</h1>
        <p>
          Enter the address you used to create your account. We’ll send a new verification email.
        </p>
      </div>

      {error && <AuthErrorAlert message={getAuthErrorMessage(error) ?? error} />}

      <form onSubmit={handleSubmit} className="space-y-5">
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
              aria-invalid={!!error}
              placeholder="Enter your email"
              className="w-full border border-slate-300 py-3 pl-12 pr-4 text-slate-900 placeholder-slate-400 transition-colors focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={isLoading || !email}
          className="flex w-full items-center justify-center gap-2 bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Mail className="w-5 h-5" />}
          <span>{isLoading ? 'Sending...' : 'Send new link'}</span>
        </button>
      </form>

      <p className="auth-inline-note">
        Check your inbox and spam folder. Only the newest link may work.
      </p>

      <div className="mt-6 text-center">
        <Link href="/login" className="auth-back-link">
          <ArrowLeft className="w-4 h-4" />
          Back to Login
        </Link>
      </div>
    </AuthPageLayout>
  );
}

export default function ResendVerificationContent() {
  return (
    <AuthPageSuspense>
      <ResendVerificationForm />
    </AuthPageSuspense>
  );
}
