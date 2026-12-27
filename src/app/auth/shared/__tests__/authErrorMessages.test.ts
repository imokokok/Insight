import { getAuthErrorMessage } from '../authErrorMessages';

describe('getAuthErrorMessage', () => {
  it('turns rate limit errors into actionable guidance', () => {
    expect(getAuthErrorMessage('over_email_send_rate_limit')).toContain('temporarily rate limited');
    expect(getAuthErrorMessage('email rate limit exceeded')).toContain('wait a few minutes');
  });

  it('explains duplicate signups instead of showing a raw GoTrue code', () => {
    expect(getAuthErrorMessage('user_already_exists')).toContain('already exists');
  });

  it('passes through unrecognized messages', () => {
    expect(getAuthErrorMessage('invalid login credentials')).toBe('invalid login credentials');
    expect(getAuthErrorMessage(null)).toBeNull();
  });
});
