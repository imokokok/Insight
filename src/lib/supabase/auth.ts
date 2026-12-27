import {
  AuthError,
  type User,
  type Session,
  type Provider,
  type AuthChangeEvent,
} from '@supabase/supabase-js';

import { getSafeRedirectPath } from '@/app/auth/shared/isValidRedirectPath';
import { sanitizeString, sanitizeUuid } from '@/lib/security/inputSanitizer';
import { validatePassword } from '@/lib/security/passwordValidation';
import { getAuthRedirectOrigin } from '@/lib/utils/appUrl';
import { type UserProfile } from '@/types/analytics';

import { supabase } from './client';

const AVATAR_BUCKET = 'avatars';
const MAX_AVATAR_SIZE = 2 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

interface AuthResponse {
  user: User | null;
  session: Session | null;
  error: AuthError | null;
}

type SignUpResponse = AuthResponse;

export type { UserProfile };

export async function signUp(
  email: string,
  password: string,
  displayName?: string,
  redirectTo?: string
): Promise<SignUpResponse> {
  const sanitizedDisplayName = displayName
    ? sanitizeString(displayName, { maxLength: 100 })
    : undefined;

  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: {
        display_name: sanitizedDisplayName,
      },
      ...(redirectTo ? { emailRedirectTo: redirectTo } : {}),
    },
  });

  return {
    user: data.user,
    session: data.session,
    error,
  };
}

export async function signIn(email: string, password: string): Promise<AuthResponse> {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  return {
    user: data.user,
    session: data.session,
    error,
  };
}

export async function signInWithOAuth(provider: Provider): Promise<{ error: AuthError | null }> {
  let state: string;
  try {
    const stateResponse = await fetch('/api/auth/oauth-state', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    const payload = (await stateResponse.json().catch(() => null)) as { state?: unknown } | null;
    if (!stateResponse.ok || typeof payload?.state !== 'string') {
      return {
        error: new AuthError(
          'Unable to initialize the OAuth security check.',
          stateResponse.status,
          'oauth_state_init_failed'
        ),
      };
    }
    state = payload.state;
  } catch {
    return {
      error: new AuthError(
        'Unable to initialize the OAuth security check.',
        0,
        'oauth_state_init_failed'
      ),
    };
  }

  const callbackUrl = new URL('/api/auth/callback', getAuthRedirectOrigin());
  callbackUrl.searchParams.set('state', state);
  const requestedRedirect = new URL(window.location.href).searchParams.get('redirect');
  if (requestedRedirect !== null) {
    callbackUrl.searchParams.set('redirect', getSafeRedirectPath(requestedRedirect));
  }

  const { error } = await supabase.auth.signInWithOAuth({
    provider,
    options: {
      redirectTo: callbackUrl.toString(),
    },
  });

  return { error };
}

export async function signOut(): Promise<{ error: AuthError | null }> {
  const { error } = await supabase.auth.signOut();
  return { error };
}

export async function resetPassword(
  email: string,
  redirectTo?: string
): Promise<{ error: AuthError | null }> {
  const baseRedirect = `${getAuthRedirectOrigin()}/auth/reset-password`;
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: redirectTo
      ? `${baseRedirect}?redirect=${encodeURIComponent(redirectTo)}`
      : baseRedirect,
  });

  return { error };
}

export async function updatePassword(newPassword: string): Promise<AuthResponse> {
  const validationError = validatePassword(newPassword);
  if (validationError) {
    return { user: null, session: null, error: { message: validationError } as AuthError };
  }

  const { data, error } = await supabase.auth.updateUser({
    password: newPassword,
  });

  return {
    user: data.user,
    session: null,
    error,
  };
}

export async function resendVerification(
  email: string,
  redirectTo?: string
): Promise<{ error: AuthError | null }> {
  const { error } = await supabase.auth.resend({
    type: 'signup',
    email: email.trim(),
    options: {
      emailRedirectTo: redirectTo ?? `${getAuthRedirectOrigin()}/auth/verify-email`,
    },
  });

  return { error };
}

/**
 * Exchange a PKCE authorization code delivered by a Supabase confirmation email.
 * The previous verify-email page only waited 500ms and showed a success card
 * without ever creating a session.
 */
export async function exchangeAuthCode(code: string): Promise<AuthResponse> {
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  return {
    user: data.user,
    session: data.session,
    error,
  };
}

export async function getSession(): Promise<{ session: Session | null; error: AuthError | null }> {
  const { data, error } = await supabase.auth.getSession();
  return {
    session: data.session,
    error,
  };
}

export function onAuthStateChange(
  callback: (event: AuthChangeEvent, session: Session | null) => void
) {
  const { data } = supabase.auth.onAuthStateChange((event, session) => {
    callback(event, session);
  });

  return data.subscription;
}

export async function createUserProfile(
  userId: string,
  data: { display_name?: string | null }
): Promise<{ profile: UserProfile | null; error: Error | null }> {
  const { data: profile, error } = await supabase
    .from('user_profiles')
    .insert({
      id: userId,
      display_name: data.display_name || null,
    })
    .select()
    .single();

  return {
    profile: profile as UserProfile | null,
    error: error as Error | null,
  };
}

interface AvatarUploadResult {
  url: string | null;
  error: Error | null;
}

export async function uploadAvatar(userId: string, file: File): Promise<AvatarUploadResult> {
  try {
    if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
      return {
        url: null,
        error: new Error(`Invalid file type. Allowed types: ${ALLOWED_AVATAR_TYPES.join(', ')}`),
      };
    }

    if (file.size > MAX_AVATAR_SIZE) {
      return {
        url: null,
        error: new Error(
          `File size exceeds maximum allowed size of ${MAX_AVATAR_SIZE / 1024 / 1024}MB`
        ),
      };
    }

    const sanitizedUserId = sanitizeUuid(userId);
    if (!sanitizedUserId) {
      return {
        url: null,
        error: new Error('Invalid user ID'),
      };
    }

    const fileExt = file.name.split('.').pop()?.toLowerCase() || 'png';
    const fileName = `${sanitizedUserId}/avatar.${fileExt}`;

    const { error: uploadError } = await supabase.storage
      .from(AVATAR_BUCKET)
      .upload(fileName, file, {
        upsert: true,
        contentType: file.type,
      });

    if (uploadError) {
      return {
        url: null,
        error: new Error(`Failed to upload avatar: ${uploadError.message}`),
      };
    }

    const { data: urlData } = supabase.storage.from(AVATAR_BUCKET).getPublicUrl(fileName);

    const avatarUrl = `${urlData.publicUrl}?t=${Date.now()}`;

    const { error: updateError } = await supabase
      .from('user_profiles')
      .update({
        avatar_url: avatarUrl,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId);

    if (updateError) {
      return {
        url: null,
        error: new Error(`Failed to update profile with avatar: ${updateError.message}`),
      };
    }

    return {
      url: avatarUrl,
      error: null,
    };
  } catch (error) {
    return {
      url: null,
      error: error instanceof Error ? error : new Error('Unknown error during avatar upload'),
    };
  }
}

export async function deleteAvatar(userId: string): Promise<{ error: Error | null }> {
  try {
    const sanitizedUserId = sanitizeUuid(userId);
    if (!sanitizedUserId) {
      return { error: new Error('Invalid user ID') };
    }

    const { data: files, error: listError } = await supabase.storage
      .from(AVATAR_BUCKET)
      .list(sanitizedUserId);

    if (listError) {
      return { error: new Error(`Failed to list avatar files: ${listError.message}`) };
    }

    if (files && files.length > 0) {
      const filesToDelete = files.map((file) => `${sanitizedUserId}/${file.name}`);
      const { error: deleteError } = await supabase.storage
        .from(AVATAR_BUCKET)
        .remove(filesToDelete);

      if (deleteError) {
        return { error: new Error(`Failed to delete avatar files: ${deleteError.message}`) };
      }
    }

    const { error: updateError } = await supabase
      .from('user_profiles')
      .update({
        avatar_url: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', sanitizedUserId);

    if (updateError) {
      return { error: new Error(`Failed to update profile: ${updateError.message}`) };
    }

    return { error: null };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error('Unknown error during avatar deletion'),
    };
  }
}
