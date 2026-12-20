'use client';

import { useEffect, useState } from 'react';

import Link from 'next/link';

import { insightTelegramStartUrl } from '@/lib/telegram/botLink';
import { useSession } from '@/stores/authStore';

const COPY = {
  en: {
    brand: 'INSIGHT · TELEGRAM',
    title: 'Link your Telegram account',
    linked:
      'Your Telegram account is linked to Insight. Return to your private bot chat to continue.',
    incomplete: 'This link is incomplete. Return to the bot and start linking again.',
    signIn:
      'Sign in or create an Insight account first. You can review and confirm the link here afterward.',
    signInButton: 'Sign in to Insight',
    expires:
      'This one-time link expires in 15 minutes. Linking does not authorize or submit transactions.',
    confirmPrompt:
      'You’re signed in. Confirm that you want to link this Telegram chat to your Insight account.',
    confirmButton: 'Confirm account link',
    returnToBot: 'Return to Insight Bot',
    linking: 'Linking…',
    scope:
      'This lets the bot check your Insight credits and usage. It does not connect a wallet or authorize transactions.',
    expired:
      'This link has expired, has already been used, or this Telegram chat is already linked. Start again from the bot or check /account.',
    invalid: 'This link is invalid. Start again from the bot.',
    failed: 'We couldn’t link your Telegram account. Please try again later.',
  },
  zh: {
    brand: 'INSIGHT · TELEGRAM',
    title: '绑定 Telegram 账户',
    linked: 'Telegram 账户已绑定到 Insight。请返回 Bot 私聊继续使用。',
    incomplete: '绑定链接不完整。请返回 Bot 重新发起绑定。',
    signIn: '请先登录或创建 Insight 账户。登录后，你可以在此查看并确认绑定。',
    signInButton: '登录 Insight',
    expires: '此一次性链接将在 15 分钟后过期。绑定不会授权或提交交易。',
    confirmPrompt: '你已登录。请确认是否将此 Telegram 聊天绑定到你的 Insight 账户。',
    confirmButton: '确认绑定账户',
    returnToBot: '返回 Insight Bot',
    linking: '正在绑定…',
    scope: '绑定后，Bot 可读取你的 Insight 积分和用量；不会连接钱包或获得交易授权。',
    expired:
      '此链接已过期、已使用，或该 Telegram 聊天已绑定账户。请返回 Bot 重新发起绑定，或发送 /account 查看。',
    invalid: '此绑定链接无效。请返回 Bot 重新发起绑定。',
    failed: '暂时无法绑定 Telegram 账户，请稍后重试。',
  },
} as const;

export default function TelegramLinkContent({ challenge }: { challenge: string }) {
  const session = useSession();
  const [locale, setLocale] = useState<'en' | 'zh'>('en');
  const [busy, setBusy] = useState(false);
  const [linked, setLinked] = useState(false);
  const [error, setError] = useState('');
  const copy = COPY[locale];
  const botLink = insightTelegramStartUrl('account_linked');
  const loginUrl = `/login?redirect=${encodeURIComponent(`/telegram-link?challenge=${challenge}`)}`;

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const telegramLocale = window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code;
      const browserLocale = navigator.language;
      setLocale((telegramLocale ?? browserLocale).toLowerCase().startsWith('zh') ? 'zh' : 'en');
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  async function linkAccount() {
    if (!session?.access_token || !challenge) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/telegram/link/claim', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.access_token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ challenge }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(
          response.status === 409
            ? copy.expired
            : response.status === 400
              ? copy.invalid
              : copy.failed
        );
      }
      setLinked(true);
      window.history.replaceState({}, '', '/telegram-link?linked=1');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : copy.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-[70vh] w-full max-w-2xl items-center px-5 py-12">
      <section className="w-full rounded-2xl border border-slate-200 bg-white p-7 shadow-sm sm:p-10">
        <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-sky-700">
          {copy.brand}
        </p>
        <h1 className="mb-4 text-3xl font-semibold text-slate-950">{copy.title}</h1>
        {linked ? (
          <div role="status" className="space-y-4 rounded-xl bg-emerald-50 p-4 text-emerald-900">
            <p>{copy.linked}</p>
            <a
              href={botLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex rounded-lg bg-slate-950 px-5 py-3 font-medium text-white transition-colors hover:bg-blue-700"
            >
              {copy.returnToBot}
            </a>
          </div>
        ) : !challenge ? (
          <div role="alert" className="rounded-xl bg-amber-50 p-4 text-amber-900">
            {copy.incomplete}
          </div>
        ) : !session ? (
          <div className="space-y-5">
            <p className="text-slate-700">{copy.signIn}</p>
            <Link
              className="inline-flex rounded-lg bg-slate-950 px-5 py-3 font-medium text-white"
              href={loginUrl}
            >
              {copy.signInButton}
            </Link>
            <p className="text-sm text-slate-600">{copy.expires}</p>
          </div>
        ) : (
          <div className="space-y-5">
            <p className="text-slate-700">{copy.confirmPrompt}</p>
            {error && (
              <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
                {error}
              </p>
            )}
            <button
              className="rounded-lg bg-slate-950 px-5 py-3 font-medium text-white disabled:opacity-60"
              disabled={busy}
              onClick={() => void linkAccount()}
            >
              {busy ? copy.linking : copy.confirmButton}
            </button>
            <p className="text-sm text-slate-600">{copy.scope}</p>
          </div>
        )}
      </section>
    </main>
  );
}
