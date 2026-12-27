'use client';

import { useState, useEffect } from 'react';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';

import { Mail, User, UserPlus, Loader2, CheckCircle, AlertCircle, Coins } from 'lucide-react';

import { AuthPageLayout, AuthResultCard, GoToLoginButton } from '@/app/auth/shared/AuthComponents';
import { getAuthErrorMessage } from '@/app/auth/shared/authErrorMessages';
import { getSafeRedirectPath } from '@/app/auth/shared/isValidRedirectPath';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { CREDIT_PACKS, PLANS } from '@/lib/billing/plans';
import { announceNavigationStart } from '@/lib/navigation/progress';
import { validatePassword, getPasswordStrength } from '@/lib/security/passwordValidation';
import { getAuthRedirectOrigin } from '@/lib/utils/appUrl';
import { useUser, useSession, useAuthActions, useAuthError } from '@/stores/authStore';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function RegisterContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawRedirect = searchParams.get('redirect') || '/';
  const redirectPath = getSafeRedirectPath(rawRedirect);

  const user = useUser();
  const session = useSession();
  const { signUp, clearError } = useAuthActions();
  const authError = useAuthError();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [isSuccess, setIsSuccess] = useState(false);
  const [agreedToTerms, setAgreedToTerms] = useState(false);

  useEffect(() => {
    if (user && session && !isSuccess) {
      announceNavigationStart();
      router.replace(redirectPath);
    }
  }, [user, session, isSuccess, router, redirectPath]);

  const validateForm = () => {
    if (!email.trim()) {
      setLocalError('Email is required');
      return false;
    }
    if (!EMAIL_REGEX.test(email.trim())) {
      setLocalError('Please enter a valid email address');
      return false;
    }
    const passwordError = validatePassword(password);
    if (passwordError) {
      setLocalError(passwordError);
      return false;
    }
    if (password !== confirmPassword) {
      setLocalError('Passwords do not match');
      return false;
    }
    if (!agreedToTerms) {
      setLocalError('You must agree to the Terms of Service and Privacy Policy');
      return false;
    }
    return true;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    clearError();

    if (!validateForm()) {
      return;
    }

    setIsLoading(true);

    const { error: signUpError } = await signUp(
      email,
      password,
      displayName || undefined,
      `${getAuthRedirectOrigin()}/auth/verify-email?redirect=${encodeURIComponent(redirectPath)}`
    );

    if (signUpError) {
      setLocalError(signUpError.message);
      setIsLoading(false);
    } else {
      setIsSuccess(true);
      setIsLoading(false);
    }
  };

  const displayError = localError || getAuthErrorMessage(authError?.message);
  const passwordStrength = getPasswordStrength(password);

  if (isSuccess) {
    return (
      <AuthPageLayout journey="register" cardClassName="text-center">
        <AuthResultCard
          icon={CheckCircle}
          iconBgClass="bg-success-100"
          iconTextClass="text-success-600"
          title="Registration Successful"
          description={`Verification email has been sent to ${email}.`}
        >
          <div className="mb-6 border-l-2 border-blue-600 bg-blue-50 p-4 text-left">
            <div className="flex items-start gap-3">
              <Mail className="w-5 h-5 text-blue-600 flex-shrink-0 mt-0.5" />
              <div className="text-sm text-blue-800">
                <p className="font-medium mb-1">Next steps:</p>
                <ol className="list-decimal list-inside space-y-1 text-blue-700">
                  <li>Check your inbox</li>
                  <li>Click the verification link</li>
                  <li>Return to Login</li>
                </ol>
              </div>
            </div>
          </div>

          <div className="mb-4 flex items-start gap-2 border-l-2 border-amber-500 bg-amber-50 p-3">
            <Coins className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-amber-800">
              {`API access is credit-metered. New users get 400 free trial credits after email verification — enough to sample the endpoints. After that, subscribe (${PLANS.developer.name} from $${PLANS.developer.priceMonthly}/mo — ${PLANS.developer.monthlyQuota.toLocaleString()} credits) or top up a prepaid pack from $${CREDIT_PACKS.starter.priceUsd} in `}
              <Link href="/settings?tab=billing" className="font-semibold underline">
                Settings → Billing
              </Link>{' '}
              to keep calling every endpoint and MCP tool.
            </p>
          </div>
          <div className="space-y-3">
            <GoToLoginButton redirect={redirectPath} />
            <button
              onClick={() => {
                setIsSuccess(false);
                setEmail('');
                setPassword('');
                setConfirmPassword('');
                setDisplayName('');
                setAgreedToTerms(false);
              }}
              className="w-full border border-slate-300 px-6 py-3 font-medium text-slate-700 transition-colors hover:border-blue-600 hover:text-blue-700"
            >
              Use Another Email
            </button>
          </div>
        </AuthResultCard>
      </AuthPageLayout>
    );
  }

  return (
    <AuthPageLayout journey="register">
      <div className="auth-record-heading mb-8">
        <span className="auth-form-kicker">02 / New account</span>
        <h1>Create your account.</h1>
        <p>Set up API access, credits, and your account preferences.</p>
      </div>

      {displayError && (
        <div id="register-error" className="mb-6 border-l-2 border-danger-500 bg-danger-50 p-4">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-danger-600 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-danger-600">{displayError}</p>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="auth-form-ledger space-y-5">
        <div>
          <label htmlFor="displayName" className="block text-sm font-medium text-slate-700 mb-2">
            Display Name <span className="text-slate-400">(optional)</span>
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <User className="h-5 w-5 text-slate-400" />
            </div>
            <input
              id="displayName"
              name="displayName"
              type="text"
              autoComplete="nickname"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Enter your display name"
              maxLength={100}
              className="w-full border border-slate-300 py-3 pl-12 pr-4 text-slate-900 placeholder-slate-400 transition-colors focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
            />
          </div>
        </div>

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
              aria-describedby={displayError ? 'register-error' : undefined}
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
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            placeholder="Create a password"
            aria-invalid={!!displayError}
            aria-describedby={displayError ? 'register-error' : undefined}
            className="w-full border border-slate-300 py-3 pl-12 pr-12 text-slate-900 placeholder-slate-400 transition-colors focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
          />
          {password && (
            <div className="mt-2">
              <div className="flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden bg-slate-200">
                  <div
                    className={`h-full transition-all duration-300 ${
                      passwordStrength.score <= 2
                        ? 'bg-danger-500 w-1/3'
                        : passwordStrength.score <= 4
                          ? 'bg-yellow-500 w-2/3'
                          : 'bg-success-500 w-full'
                    }`}
                  />
                </div>
                <span className={`text-xs font-medium ${passwordStrength.color}`}>
                  {passwordStrength.label}
                </span>
              </div>
              <ul className="mt-1.5 space-y-0.5">
                <li
                  className={`text-xs ${password.length >= 8 ? 'text-success-600' : 'text-slate-400'}`}
                >
                  {password.length >= 8 ? '✓' : '○'} At least 8 characters
                </li>
                <li
                  className={`text-xs ${/[A-Z]/.test(password) ? 'text-success-600' : 'text-slate-400'}`}
                >
                  {/[A-Z]/.test(password) ? '✓' : '○'} One uppercase letter
                </li>
                <li
                  className={`text-xs ${/[a-z]/.test(password) ? 'text-success-600' : 'text-slate-400'}`}
                >
                  {/[a-z]/.test(password) ? '✓' : '○'} One lowercase letter
                </li>
                <li
                  className={`text-xs ${/\d/.test(password) ? 'text-success-600' : 'text-slate-400'}`}
                >
                  {/\d/.test(password) ? '✓' : '○'} One number
                </li>
                <li
                  className={`text-xs ${/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password) ? 'text-success-600' : 'text-slate-400'}`}
                >
                  {/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password) ? '✓' : '○'} One special
                  character
                </li>
              </ul>
            </div>
          )}
        </div>

        <div>
          <label
            htmlFor="confirmPassword"
            className="block text-sm font-medium text-slate-700 mb-2"
          >
            Confirm Password
          </label>
          <PasswordInput
            id="confirmPassword"
            name="confirmPassword"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            required
            placeholder="Confirm your password"
            aria-invalid={!!displayError}
            aria-describedby={displayError ? 'register-error' : undefined}
            className="w-full border border-slate-300 py-3 pl-12 pr-12 text-slate-900 placeholder-slate-400 transition-colors focus:border-blue-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
          />
        </div>

        <div className="flex items-start">
          <input
            id="terms"
            type="checkbox"
            checked={agreedToTerms}
            onChange={(e) => setAgreedToTerms(e.target.checked)}
            required
            className="mt-1 h-4 w-4 border-slate-300 text-blue-600 focus:ring-blue-500"
          />
          <label htmlFor="terms" className="ml-2 text-sm text-slate-600">
            <span>I agree to the </span>
            <Link href="/terms" className="text-blue-600 hover:text-blue-700 font-medium">
              Terms of Service
            </Link>
            <span> and </span>
            <Link href="/privacy" className="text-blue-600 hover:text-blue-700 font-medium">
              Privacy Policy
            </Link>
          </label>
        </div>

        <button
          type="submit"
          disabled={isLoading || !agreedToTerms}
          className="flex w-full items-center justify-center gap-2 bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isLoading ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : (
            <UserPlus className="w-5 h-5" />
          )}
          <span>{isLoading ? 'Creating account...' : 'Create Account'}</span>
        </button>
      </form>

      <p className="mt-8 text-center text-sm text-slate-500">
        Already have an account?{' '}
        <Link
          href={`/login?redirect=${encodeURIComponent(redirectPath)}`}
          className="font-semibold text-blue-600 hover:text-blue-700 transition-colors"
        >
          Sign in
        </Link>
      </p>
    </AuthPageLayout>
  );
}
