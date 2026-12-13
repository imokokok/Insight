import Link from 'next/link';

import { ArrowUpRight } from 'lucide-react';

import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import { SOLUTIONS_PAGE } from './content';
import { HomeHero } from './HomeHero';
import {
  MarketingActionLink,
  MarketingCallout,
  MarketingCardGrid,
  MarketingCTA,
  MarketingFlow,
  MarketingSectionHeading,
} from './MarketingPrimitives';

const PLATFORM_CARDS = [
  {
    eyebrow: '01 / Observe',
    title: 'Oracle Evidence',
    description:
      'Inspect source coverage, freshness, agreement, and the observations behind a price.',
    href: '/platform/oracle-evidence',
    label: 'View overview',
  },
  {
    eyebrow: '02 / Assess',
    title: 'Decision Integrity',
    description:
      'Connect a proposed action to the oracle evidence and scenario checks relevant to it.',
    href: '/platform/decision-integrity',
    label: 'View overview',
  },
  {
    eyebrow: '03 / Investigate',
    title: 'Risk Intelligence',
    description:
      'Choose a focused analysis for a source, position, peg, or provider-risk question.',
    href: '/platform/risk-intelligence',
    label: 'View overview',
  },
];

const SCENARIO_CARDS = SOLUTIONS_PAGE.sections[0]?.cards ?? [];

const FLOW = [
  { title: 'Observe', description: 'Collect the source observations relevant to a price.' },
  { title: 'Compare', description: 'Review coverage, freshness, agreement, and divergence.' },
  { title: 'Assess', description: 'Apply checks for a reviewed decision scenario.' },
  { title: 'Verify', description: 'Inspect supported signed fields independently.' },
];

export function HomePageContent() {
  return (
    <div className="home-canvas min-h-screen">
      <HomeHero />

      <div className="mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">
        <section
          id="insight-platform"
          className="home-chapter scroll-mt-20 py-14 sm:py-20 lg:py-24"
        >
          <MarketingSectionHeading
            index="01"
            eyebrow="The question beneath"
            title="A price is the start of the review."
            description="Teams need context around a value: where it came from, when it was observed, how sources compare, and how it relates to the decision in front of them."
          />
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              ['Where did it come from?', 'Inspect sources and coverage.'],
              ['Does it agree elsewhere?', 'Compare observations and freshness.'],
              ['Does it fit this action?', 'Assess decision inputs and scope.'],
            ].map(([question, answer], index) => (
              <article key={question} className="home-question-card min-h-44">
                <span className="home-question-number">0{index + 1}</span>
                <div>
                  <h3 className="home-question-label max-w-none">{question}</h3>
                  <p className="mt-3 text-sm leading-relaxed text-slate-600">{answer}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="home-chapter border-t border-slate-900/10 py-14 sm:py-20 lg:py-24">
          <MarketingSectionHeading
            index="02"
            eyebrow="Insight capabilities"
            title="Make evidence, risk, and decision context visible together."
            description="Insight combines source transparency, focused risk analysis, and scenario-specific assessments so a result can be reviewed in context."
          />
          <MarketingCardGrid items={PLATFORM_CARDS} columns={3} />
        </section>

        <section className="home-chapter border-t border-slate-900/10 py-14 sm:py-20 lg:py-24">
          <MarketingSectionHeading
            index="03"
            eyebrow="Evidence to decision"
            title="Move from observation to a reviewable assessment."
            description="Insight explains which evidence and checks shaped a result. The person, agent, or application using it remains responsible for the decision and any action."
          />
          <MarketingFlow label="Shared assessment method" steps={FLOW} />
          <div className="mt-6">
            <MarketingCallout
              eyebrow="Decision boundary"
              title="Insight assesses inputs; it does not authorize or execute an action."
              description="Optional signed evidence can preserve supported assessment fields when signing is available. A PASS does not guarantee price correctness, economic safety, or profitability."
              action={{ href: '/trust', label: 'Understand the trust model' }}
            />
          </div>
        </section>

        <section className="home-chapter border-t border-slate-900/10 py-14 sm:py-20 lg:py-24">
          <MarketingSectionHeading
            index="04"
            eyebrow="Solutions"
            title="The same method, applied to different decisions."
            description="Scenario-specific checks share an evidence foundation while retaining their own reviewed inputs, policies, and support boundaries."
          />
          <MarketingCardGrid items={SCENARIO_CARDS} columns={2} />
          <div className="mt-5 flex justify-end">
            <MarketingActionLink
              action={{ href: '/solutions', label: 'Explore all solutions' }}
              variant="text"
            />
          </div>
        </section>

        <section className="home-chapter border-t border-slate-900/10 py-14 sm:py-20 lg:py-24">
          <MarketingSectionHeading
            index="05"
            eyebrow="Access Insight"
            title="Use Insight through the channel that fits your team."
            description="Start with a guided Telegram Bot check, or connect documented evidence and assessments to your software with developer interfaces."
          />
          <div className="grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-2 xl:grid-cols-4">
            {[
              {
                title: 'Telegram Bot',
                detail: 'Run a guided check and review its cost before confirming.',
                href: INSIGHT_TELEGRAM_BOT_URL,
              },
              {
                title: 'REST API',
                detail: 'Request evidence and assessments from your service.',
                href: '/api',
              },
              {
                title: 'AI / MCP',
                detail: 'Give compatible agents access to documented tools.',
                href: '/ai',
              },
              {
                title: 'Guard SDK',
                detail: 'Add reviewed pre-trade checks to TypeScript flows.',
                href: '/sdk',
              },
            ].map((item, index) => {
              const card = (
                <>
                  <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-blue-700">
                    {item.title === 'Telegram Bot' ? 'Guided access' : `Integration / 0${index}`}
                  </span>
                  <h3 className="mt-7 font-display text-2xl font-semibold tracking-[-0.045em] text-slate-950">
                    {item.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.detail}</p>
                  <span className="mt-5 inline-flex items-center gap-2 text-sm font-semibold text-blue-700">
                    {item.title === 'Telegram Bot' ? 'Open the Bot' : 'Explore integration'}
                    <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                  </span>
                </>
              );
              const className = 'group bg-[#f8f7f4] p-5 transition-colors hover:bg-white sm:p-7';

              return item.href.startsWith('https://') ? (
                <a
                  key={item.title}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={className}
                >
                  {card}
                </a>
              ) : (
                <Link key={item.title} href={item.href} className={className}>
                  {card}
                </Link>
              );
            })}
          </div>
        </section>

        <MarketingCTA
          eyebrow="Start with Insight"
          title="Bring better context to the next decision."
          description="Start with the Telegram Bot or connect Insight to your application through the developer interface that fits your workflow."
          actions={[
            { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Try Insight on Telegram' },
            { href: '/developers', label: 'Explore developer integrations' },
          ]}
        />
        <div className="pb-10 text-right">
          <p className="text-xs text-slate-500">
            Want to review plans first?{' '}
            <Link href="/pricing" className="font-semibold text-blue-700 hover:text-blue-900">
              View Insight pricing
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
