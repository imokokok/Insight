import Link from 'next/link';

import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import { CoverageRegistryExplorer } from './CoverageRegistryExplorer';
import {
  MarketingCTA,
  MarketingPageFrame,
  MarketingPageHeader,
  MarketingSectionHeading,
} from './MarketingPrimitives';

const SCENARIOS = [
  {
    title: 'Lending',
    description: 'Review oracle-dependent collateral, debt, and position inputs.',
    href: '/solutions/lending',
  },
  {
    title: 'Perpetuals',
    description: 'Assess supported price, margin, leverage, and order context.',
    href: '/solutions/perpetuals',
  },
  {
    title: 'DEX swaps',
    description: 'Review supported quote, route, price, and execution context.',
    href: '/solutions/dex-swaps',
  },
  {
    title: 'Prediction markets · Limited Beta',
    description: 'Inspect supported venue-specific market and quote context.',
    href: '/solutions/prediction-markets',
  },
] as const;

export function CoverageEvidencePage() {
  return (
    <MarketingPageFrame className="coverage-evidence-page">
      <MarketingPageHeader
        index="06"
        eyebrow="Coverage / Evidence"
        title="See what is covered. Know what the evidence can say."
        description="Check whether an oracle feed is registered for an asset and evidence chain, then understand what that lookup establishes—and where a live assessment is still required."
        actions={[
          { href: '#coverage-explorer', label: 'Explore coverage' },
          { href: '/api', label: 'Read the API overview' },
        ]}
      />

      <section
        id="coverage-explorer"
        className="home-chapter scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="01"
          eyebrow="Check a combination"
          title="Start with the asset and the evidence chain."
          description="Insight’s public feed registry shows which asset and chain combinations have registered oracle feeds. A match is useful evidence of registry coverage, not proof that a specific protocol or market is supported."
        />
        <CoverageRegistryExplorer />
      </section>

      <section className="home-chapter border-b border-slate-900/10 py-12 sm:py-16 lg:py-20">
        <MarketingSectionHeading
          index="02"
          eyebrow="Read the result"
          title="Three evidence steps answer three different questions."
          description="A trustworthy coverage page keeps feed membership, source observations, and an assessment result separate. The public explorer above performs only the first step."
        />
        <div className="grid gap-px border border-slate-900/15 bg-slate-900/15 md:grid-cols-3">
          {[
            {
              index: '01',
              title: 'Is a feed registered?',
              body: 'The registry lookup checks whether a provider feed is listed for the requested asset and evidence chain. It does not call the provider.',
              status: 'Shown in this page',
            },
            {
              index: '02',
              title: 'Did a source respond, and when?',
              body: 'A live probe is a separate, authenticated API request. Only a probe can report response status and source timestamps; freshness must be evaluated against an explicit policy.',
              status: 'Live probe required',
            },
            {
              index: '03',
              title: 'Can I rely on an assessment?',
              body: 'A signed assessment carries its own scope and verification evidence. A PASS is not a price-correctness, transaction-safety, or profit guarantee.',
              status: 'Assessment required',
            },
          ].map((step) => (
            <article key={step.index} className="bg-white/80 p-5 sm:p-7">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-blue-700">
                {step.index} / {step.status}
              </p>
              <h3 className="mt-6 text-xl font-semibold tracking-tight text-slate-950">
                {step.title}
              </h3>
              <p className="mt-3 text-sm leading-relaxed text-slate-600">{step.body}</p>
            </article>
          ))}
        </div>
        <div className="mt-6 border-l-2 border-blue-700 bg-blue-50/70 p-4 text-sm leading-relaxed text-slate-700 sm:p-5">
          The chain shown in a registry diagnostic is the evidence chain for the queried feed. It
          does not by itself establish support for a protocol’s settlement chain, authorization
          path, or execution.
        </div>
        <p className="mt-5 text-sm leading-relaxed text-slate-600">
          When a result is actually signed, use the separate{' '}
          <Link
            className="font-semibold text-blue-700 underline decoration-blue-700/30 underline-offset-4"
            href="/verify"
          >
            evidence verification page
          </Link>{' '}
          to validate that signature. The registry result above is unsigned and has no verification
          link.
        </p>
      </section>

      <section className="home-chapter border-b border-slate-900/10 py-12 sm:py-16 lg:py-20">
        <MarketingSectionHeading
          index="03"
          eyebrow="Product scope"
          title="Feed coverage and scenario support belong together—but they are not the same claim."
          description="The registry can help answer whether a price input is listed. Each solution page describes the protocol context Insight has reviewed and the limits of that scenario."
        />
        <div className="grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-2">
          {SCENARIOS.map((scenario) => (
            <Link
              key={scenario.href}
              href={scenario.href}
              className="group flex min-h-36 flex-col justify-between bg-white/80 p-5 transition-colors hover:bg-blue-50/70 sm:p-7"
            >
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-blue-700">
                Insight solution
              </span>
              <div className="mt-8">
                <h3 className="text-xl font-semibold tracking-tight text-slate-950 group-hover:text-blue-800">
                  {scenario.title}
                </h3>
                <p className="mt-2 max-w-lg text-sm leading-relaxed text-slate-600">
                  {scenario.description}
                </p>
              </div>
            </Link>
          ))}
        </div>
      </section>

      <section className="py-12 sm:py-16 lg:py-20">
        <MarketingSectionHeading
          index="04"
          eyebrow="Next step"
          title="Use the right path for your workflow."
          description="Try a supported check in Telegram, integrate with the API or SDK, or talk with the team about a protocol-specific review."
        />
        <div className="grid gap-4 md:grid-cols-3">
          {[
            {
              title: 'Try the Telegram Bot',
              body: 'Ask for an Insight check in the product’s conversational interface.',
              label: 'Open Telegram Bot',
              href: INSIGHT_TELEGRAM_BOT_URL,
              external: true,
            },
            {
              title: 'Build with Insight',
              body: 'Explore the API, SDK, and integration documentation for programmatic workflows.',
              label: 'Explore developer resources',
              href: '/developers',
              external: false,
            },
            {
              title: 'Discuss a use case',
              body: 'Share your protocol, market, and evidence requirements with the Insight team.',
              label: 'Contact the team',
              href: '/contact',
              external: false,
            },
          ].map((nextStep) => (
            <article
              key={nextStep.href}
              className="border border-slate-900/15 bg-white/70 p-5 sm:p-6"
            >
              <h3 className="text-lg font-semibold tracking-tight text-slate-950">
                {nextStep.title}
              </h3>
              <p className="mt-3 min-h-12 text-sm leading-relaxed text-slate-600">
                {nextStep.body}
              </p>
              {nextStep.external ? (
                <a
                  href={nextStep.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-blue-700 hover:text-blue-900"
                >
                  {nextStep.label} <span aria-hidden="true">↗</span>
                </a>
              ) : (
                <Link
                  href={nextStep.href}
                  className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-blue-700 hover:text-blue-900"
                >
                  {nextStep.label} <span aria-hidden="true">→</span>
                </Link>
              )}
            </article>
          ))}
        </div>
      </section>

      <MarketingCTA
        eyebrow="Coverage / Evidence · Insight"
        title="See the scope before you rely on the result."
        description="Start with what is registered, inspect what was actually observed, and verify signed evidence when an assessment provides it."
        actions={[
          { href: '/verify', label: 'How evidence verification works' },
          { href: '/pricing', label: 'View pricing' },
        ]}
      />
    </MarketingPageFrame>
  );
}
