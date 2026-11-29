'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { ArrowUpRight, ExternalLink, LoaderCircle, Search, ShieldCheck } from 'lucide-react';

import {
  verifyPolymarketAssessmentAttestation,
  type AssessmentSignatureStatus,
} from '@/lib/polymarket/assessment-attestation';
import {
  PolymarketAssessmentPageSchema,
  PolymarketEventsPageSchema,
  type PolymarketAssessmentPage,
  type PolymarketEvent,
} from '@/lib/polymarket/event-schema';
import { useSession } from '@/stores/authStore';

type EventInput = { query?: string; slug?: string; offset?: number };
type AssessmentEnvelope = { assessment: PolymarketAssessmentPage; attestation: unknown };
type VerifiedAssessment = {
  assessment: PolymarketAssessmentPage;
  signature: AssessmentSignatureStatus;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatNumber(value: number | null, currency = false): string {
  if (value === null) return '—';
  return value.toLocaleString(
    'en-US',
    currency
      ? { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }
      : { maximumFractionDigits: 1 }
  );
}

function formatPercent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function formatUtcDate(value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not reported';
  return `${new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
}

function slugFromInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      !['polymarket.com', 'www.polymarket.com'].includes(url.hostname.toLowerCase())
    )
      return null;
    const parts = url.pathname.split('/').filter(Boolean);
    return parts[0] === 'event' && /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(parts[1] ?? '')
      ? parts[1]!
      : null;
  } catch {
    return /^[a-z0-9][a-z0-9_-]{1,199}$/i.test(trimmed) ? trimmed : null;
  }
}

function unwrapData(value: unknown): unknown {
  return isRecord(value) && value.success === true ? value.data : value;
}

function verdictClasses(verdict: PolymarketAssessmentPage['verdict']): string {
  if (verdict === 'ALLOW') return 'border-emerald-300 bg-emerald-50 text-emerald-800';
  if (verdict === 'BLOCK') return 'border-rose-300 bg-rose-50 text-rose-800';
  return 'border-amber-300 bg-amber-50 text-amber-900';
}

function verdictLabel(verdict: PolymarketAssessmentPage['verdict']): string {
  return verdict === 'ALLOW' ? 'Checks passed' : verdict;
}

export function PolymarketEventExplorer() {
  const session = useSession();
  const router = useRouter();
  const [input, setInput] = useState('');
  const [events, setEvents] = useState<PolymarketEvent[]>([]);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [assessments, setAssessments] = useState<Record<string, VerifiedAssessment>>({});
  const [assessing, setAssessing] = useState<string | null>(null);
  const initialLoadStarted = useRef(false);

  const loadEvents = useCallback(async (request: EventInput, append = false) => {
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ limit: '8' });
    if (request.query) params.set('query', request.query);
    if (request.slug) params.set('slug', request.slug);
    if (request.offset) params.set('offset', String(request.offset));
    try {
      const response = await fetch(`/api/polymarket/events?${params.toString()}`, {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      const page = PolymarketEventsPageSchema.safeParse(unwrapData(await response.json()));
      if (!response.ok || !page.success)
        throw new Error('Polymarket events could not be loaded. Try another search.');
      setEvents((current) => (append ? [...current, ...page.data.events] : page.data.events));
      setFetchedAt(page.data.fetchedAt);
      setHasMore(page.data.hasMore);
      setNextOffset((request.offset ?? 0) + 8);
      setAssessments({});
    } catch (loadError) {
      setError(
        loadError instanceof Error ? loadError.message : 'Polymarket events could not be loaded.'
      );
      if (!append) setEvents([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialLoadStarted.current) return;
    initialLoadStarted.current = true;
    void loadEvents({});
  }, [loadEvents]);

  function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = input.trim();
    const slug = slugFromInput(value);
    if (value && (slug || value.startsWith('https://'))) {
      if (!slug) {
        setError('Use an event link such as polymarket.com/event/<slug>, or search by topic.');
        return;
      }
      void loadEvents({ slug });
    } else if (value) {
      void loadEvents({ query: value });
    } else {
      void loadEvents({});
    }
  }

  async function assess(eventMarket: PolymarketEvent['markets'][number], outcome: string) {
    const key = `${eventMarket.id}:${outcome}`;
    if (!session?.access_token) {
      router.push('/login?redirect=/polymarket/markets');
      return;
    }
    setAssessing(key);
    setError('');
    try {
      const response = await fetch('/api/demo/polymarket-assessment', {
        method: 'POST',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ marketId: eventMarket.id, outcome }),
      });
      const payload = unwrapData(await response.json());
      if (!response.ok || !isRecord(payload)) {
        const message =
          isRecord(payload) && typeof payload.message === 'string'
            ? payload.message
            : 'Assessment could not be completed.';
        throw new Error(message);
      }
      const envelope = payload as unknown as AssessmentEnvelope;
      const parsed = PolymarketAssessmentPageSchema.safeParse(envelope.assessment);
      if (!parsed.success || !isRecord(envelope.attestation))
        throw new Error('The signed assessment response was incomplete.');
      const signature = await verifyPolymarketAssessmentAttestation(
        parsed.data,
        envelope.attestation
      );
      setAssessments((current) => ({ ...current, [key]: { assessment: parsed.data, signature } }));
    } catch (assessmentError) {
      setError(
        assessmentError instanceof Error
          ? assessmentError.message
          : 'Assessment could not be completed.'
      );
    } finally {
      setAssessing(null);
    }
  }

  const riskLabel = (event: PolymarketEvent) =>
    event.negativeRisk === true
      ? 'Negative Risk structure'
      : event.negativeRisk === false
        ? 'Standard structure'
        : 'Structure not reported';

  return (
    <main className="min-h-screen bg-[#f8fafc] text-slate-950">
      <section className="border-b border-slate-900/10 bg-white">
        <div className="mx-auto max-w-6xl px-5 py-12 sm:px-8 sm:py-16">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-blue-700">
            Insight · Read-only market context
          </p>
          <div className="mt-4 grid gap-8 lg:grid-cols-[1.15fr_0.85fr] lg:items-end">
            <div>
              <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl">
                Polymarket event explorer
              </h1>
              <p className="mt-4 max-w-3xl text-base leading-7 text-slate-600 sm:text-lg">
                Explore an event and inspect each binary market separately. The structural label
                describes the event format; it is not a risk grade, forecast, or combined
                probability.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link
                href="/polymarket"
                className="inline-flex min-h-11 items-center gap-2 border border-slate-300 px-4 text-sm font-semibold hover:border-blue-700 hover:text-blue-800"
              >
                Open positions <ArrowUpRight className="h-4 w-4" />
              </Link>
              <div className="flex items-start gap-2 border-l-2 border-blue-600 pl-3 text-sm leading-5 text-slate-600">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
                <span>Read-only. No wallet connection or order submission.</span>
              </div>
            </div>
          </div>
          <form onSubmit={handleSearch} className="mt-9 flex flex-col gap-3 sm:flex-row">
            <label className="sr-only" htmlFor="polymarket-event-query">
              Search events or paste an event link
            </label>
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                id="polymarket-event-query"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder="Search events or paste a Polymarket event link"
                className="w-full border border-slate-300 bg-white py-3 pl-10 pr-3 text-sm outline-none focus:border-blue-700 focus:ring-2 focus:ring-blue-700/15"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex min-h-12 items-center justify-center gap-2 bg-slate-950 px-5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
            >
              {loading && <LoaderCircle className="h-4 w-4 animate-spin" />}
              {loading ? 'Loading' : 'Explore events'}
            </button>
          </form>
          <p className="mt-2 text-xs text-slate-500">
            Market data comes from Polymarket. The shown time is when Insight retrieved this
            snapshot.
          </p>
        </div>
      </section>

      <section className="mx-auto max-w-6xl space-y-6 px-5 py-9 sm:px-8 sm:py-12">
        {error && (
          <div
            role="alert"
            className="border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800"
          >
            {error}
          </div>
        )}
        {!events.length && !loading && !error && (
          <div className="border border-slate-900/10 bg-white p-7">
            <h2 className="text-xl font-semibold">Active events</h2>
            <p className="mt-2 text-sm text-slate-600">
              Search by topic or paste an event link. Leave the field empty to browse current
              events.
            </p>
            <button
              type="button"
              onClick={() => void loadEvents({})}
              className="mt-5 bg-slate-950 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800"
            >
              Browse current events
            </button>
          </div>
        )}
        {events.map((event) => (
          <article key={event.slug} className="border border-slate-900/10 bg-white shadow-sm">
            <header className="border-b border-slate-900/10 p-5 sm:p-7">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {event.category && <span>{event.category}</span>}
                    <span className="border border-slate-200 px-2 py-1">{riskLabel(event)}</span>
                  </div>
                  <h2 className="mt-3 text-2xl font-semibold tracking-tight">{event.title}</h2>
                  <p className="mt-2 text-sm text-slate-600">
                    {event.markets.length} open child markets · each outcome is assessed on its own
                  </p>
                </div>
                <a
                  href={`https://polymarket.com/event/${encodeURIComponent(event.slug)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex shrink-0 items-center gap-2 text-sm font-semibold text-blue-800 hover:underline"
                >
                  Open event <ExternalLink className="h-4 w-4" />
                </a>
              </div>
            </header>
            <div className="divide-y divide-slate-900/10">
              {event.markets.map((market) => {
                const marketTitle = market.groupItemTitle || market.question;
                const binary =
                  market.outcomes.length === 2 &&
                  market.outcomes.every((outcome) => outcome.assetId !== null);
                return (
                  <section
                    key={market.id}
                    className="grid gap-5 p-5 sm:p-7 lg:grid-cols-[minmax(0,1fr)_minmax(17rem,0.85fr)]"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span>Market {market.id}</span>
                        {market.negativeRisk === true && (
                          <span className="border border-indigo-200 bg-indigo-50 px-2 py-1 text-indigo-800">
                            Negative Risk group
                          </span>
                        )}
                      </div>
                      <h3 className="mt-2 text-lg font-semibold leading-6">{marketTitle}</h3>
                      {market.groupItemTitle && market.groupItemTitle !== market.question && (
                        <p className="mt-1 text-sm leading-6 text-slate-600">{market.question}</p>
                      )}
                      <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
                        <div>
                          <dt className="text-xs text-slate-500">24h volume</dt>
                          <dd className="mt-1 font-medium">
                            {formatNumber(market.volume24hr, true)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-slate-500">Total volume</dt>
                          <dd className="mt-1 font-medium">{formatNumber(market.volume, true)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-slate-500">Reported liquidity</dt>
                          <dd className="mt-1 font-medium">
                            {formatNumber(market.liquidity, true)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-slate-500">Market closes</dt>
                          <dd className="mt-1 font-medium">{formatUtcDate(market.endDate)}</dd>
                        </div>
                      </dl>
                      <a
                        href={`https://polymarket.com/event/${encodeURIComponent(event.slug)}/${encodeURIComponent(market.slug)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-blue-800 hover:underline"
                      >
                        Market rules and source <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                    <div className="space-y-3">
                      <div className="grid grid-cols-2 gap-2">
                        {market.outcomes.map((outcome) => {
                          const key = `${market.id}:${outcome.name}`;
                          const result = assessments[key]?.assessment;
                          return (
                            <div key={outcome.name} className="border border-slate-200 p-3">
                              <p className="text-xs text-slate-500">{outcome.name}</p>
                              <p className="mt-1 text-lg font-semibold">
                                {formatPercent(outcome.probability)}
                              </p>
                              {binary && (
                                <button
                                  type="button"
                                  disabled={assessing !== null}
                                  onClick={() => void assess(market, outcome.name)}
                                  className="mt-2 w-full border border-slate-300 px-2 py-2 text-xs font-semibold hover:border-blue-700 hover:text-blue-800 disabled:opacity-50"
                                >
                                  {assessing === key
                                    ? 'Assessing…'
                                    : session?.access_token
                                      ? `Assess ${outcome.name}`
                                      : `Sign in to assess ${outcome.name}`}
                                </button>
                              )}
                              {result && (
                                <p
                                  className={`mt-2 border px-2 py-1 text-center text-[11px] font-bold ${verdictClasses(result.verdict)}`}
                                >
                                  {verdictLabel(result.verdict)}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      {!binary && (
                        <p className="border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
                          This market does not expose exactly two assessable outcomes. Insight is
                          showing the event structure without applying a binary-market score.
                        </p>
                      )}
                      {market.outcomes.length === 2 &&
                        market.outcomes[0]?.probability !== null &&
                        market.outcomes[1]?.probability !== null && (
                          <p className="text-xs leading-5 text-slate-500">
                            Venue-reported outcome prices are shown separately. Event probabilities
                            are not added together.
                          </p>
                        )}
                      {market.outcomes.map((outcome) => {
                        const verifiedResult = assessments[`${market.id}:${outcome.name}`];
                        const result = verifiedResult?.assessment;
                        return result ? (
                          <div
                            key={`${market.id}:${outcome.name}:details`}
                            className="border border-slate-200 bg-slate-50 p-3 text-xs leading-5 text-slate-700"
                          >
                            <p className="font-semibold">
                              {outcome.name} · snapshot{' '}
                              {new Date(result.evaluatedAt).toLocaleString('en-US', {
                                timeZone: 'UTC',
                              })}{' '}
                              UTC
                            </p>
                            <p className="mt-1">
                              Bid {formatPercent(result.quotes?.bestBid ?? null)} · ask{' '}
                              {formatPercent(result.quotes?.bestAsk ?? null)} · spread{' '}
                              {formatPercent(result.quotes?.spread ?? null)}
                            </p>
                            <p className="mt-1">
                              {result.checks.filter((check) => check.status === 'pass').length}{' '}
                              passed ·{' '}
                              {result.checks.filter((check) => check.status === 'caution').length}{' '}
                              cautions ·{' '}
                              {result.checks.filter((check) => check.status === 'block').length}{' '}
                              blocked checks
                            </p>
                            <p className="mt-1 text-slate-500">{result.disclosure}</p>
                            {result.verdict === 'ALLOW' && (
                              <p className="mt-1 font-medium text-slate-700">
                                This read-only result is not trading permission.
                              </p>
                            )}
                            <p className="mt-2 border-t border-slate-200 pt-2 text-slate-600">
                              Insight signature verified · signer{' '}
                              {verifiedResult.signature.signer.slice(0, 8)}…
                              {verifiedResult.signature.signer.slice(-6)} · valid until{' '}
                              {new Date(verifiedResult.signature.validUntil).toLocaleString(
                                'en-US',
                                { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' }
                              )}{' '}
                              UTC
                            </p>
                          </div>
                        ) : null;
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          </article>
        ))}
        {hasMore && !input.trim() && (
          <div className="text-center">
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadEvents({ offset: nextOffset }, true)}
              className="border border-slate-300 bg-white px-5 py-3 text-sm font-semibold hover:border-blue-700 disabled:opacity-50"
            >
              {loading ? 'Loading' : 'Load more events'}
            </button>
          </div>
        )}
        {fetchedAt && (
          <p className="text-center text-xs text-slate-500">
            Event data retrieved {new Date(fetchedAt).toLocaleString('en-US', { timeZone: 'UTC' })}{' '}
            UTC · prices and liquidity are venue-reported snapshots.
          </p>
        )}
      </section>
    </main>
  );
}
