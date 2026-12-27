/**
 * Turn Supabase Auth error strings into actionable user-facing messages.
 * Supabase's built-in mailer exposes raw codes such as
 * `over_email_send_rate_limit`; showing the raw message leaves users guessing
 * why no confirmation email arrived.
 */
export function getAuthErrorMessage(message: string | null | undefined): string | null {
  if (!message) return null;
  const lower = message.toLowerCase();

  if (
    lower.includes('over_email_send_rate_limit') ||
    lower.includes('email rate limit exceeded') ||
    lower.includes('rate limit')
  ) {
    return 'Email sending is temporarily rate limited. Please wait a few minutes before requesting another email.';
  }

  if (lower.includes('user_already_exists') || lower.includes('already registered')) {
    return 'An account with this email already exists. Please sign in or reset your password.';
  }

  return message;
}
