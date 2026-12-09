import { NextResponse } from 'next/server';

import { ApiResponseBuilder, createApiHandler } from '@/lib/api/handler';
import { createServiceRoleClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

const authOptions = {
  middlewares: {
    logging: true,
    auth: { required: true, allowApiKey: false },
    rateLimit: { preset: 'strict' },
    cors: true,
  },
} as const;

export const GET = createApiHandler(async (_request, context) => {
  const userId = context.auth?.userId;
  if (!userId) return ApiResponseBuilder.unauthorized();

  const { data, error } = await createServiceRoleClient()
    .from('telegram_account_links')
    .select('telegram_user_id, linked_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      ApiResponseBuilder.error('INTERNAL_ERROR', 'Could not read Telegram link status'),
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return NextResponse.json(
    ApiResponseBuilder.success({
      linked: Boolean(data),
      linkedAt: data?.linked_at ?? null,
      telegramUserIdSuffix: data?.telegram_user_id.slice(-4) ?? null,
    }),
    { headers: { 'Cache-Control': 'no-store' } }
  );
}, authOptions);

export const DELETE = createApiHandler(async (_request, context) => {
  const userId = context.auth?.userId;
  if (!userId) return ApiResponseBuilder.unauthorized();

  const client = createServiceRoleClient();
  const { data: link, error: readError } = await client
    .from('telegram_account_links')
    .select('telegram_user_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (readError) {
    return NextResponse.json(
      ApiResponseBuilder.error('INTERNAL_ERROR', 'Could not read Telegram link status'),
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (!link) {
    return NextResponse.json(ApiResponseBuilder.success({ linked: false }), {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  // Revoke outstanding one-time challenges before removing the unique link.
  // If invalidation fails, leave the account link intact so the user is not
  // shown a successful disconnect while a stale challenge can still be used.
  const { error: challengeError } = await client
    .from('telegram_link_challenges')
    .delete()
    .eq('telegram_user_id', link.telegram_user_id);
  if (challengeError) {
    return NextResponse.json(
      ApiResponseBuilder.error('INTERNAL_ERROR', 'Could not invalidate pending Telegram links'),
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const { error: unlinkError } = await client
    .from('telegram_account_links')
    .delete()
    .eq('user_id', userId);
  if (unlinkError) {
    return NextResponse.json(
      ApiResponseBuilder.error('INTERNAL_ERROR', 'Could not disconnect Telegram account'),
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return NextResponse.json(ApiResponseBuilder.success({ linked: false, unlinked: true }), {
    headers: { 'Cache-Control': 'no-store' },
  });
}, authOptions);
