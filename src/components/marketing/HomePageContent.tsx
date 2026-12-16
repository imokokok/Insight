import Link from 'next/link';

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

const CAPABILITY_CARDS = [
  {
    eyebrow: '01 / Sources',
    title: 'Coverage and freshness',
    description:
      'See which supported sources contributed, when they were observed, and where coverage stops.',
  },
  {
    eyebrow: '02 / Context',
    title: 'Agreement and divergence',
    description:
      'Compare available observations and inspect the differences that matter to a decision.',
  },
  {
    eyebrow: '03 / Scenarios',
    title: 'Action-specific assessment',
    description:
      'Apply reviewed checks to supported lending, perpetual, swap, and prediction-market inputs.',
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
          id="insight-overview"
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
          <MarketingCardGrid items={CAPABILITY_CARDS} columns={3} />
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
            eyebrow="Developer integrations"
            title="Connect evidence to your own review flow."
            description="Use the interface that fits your system: request evidence over REST, expose documented tools through MCP, or add reviewed checks with the Guard SDK."
          />
          <MarketingCardGrid
            columns={3}
            items={[
              {
                eyebrow: '01 / REST',
                title: 'REST API',
                description: 'Request source data, risk context, and scenario assessments.',
                href: '/api',
                label: 'Explore the API',
              },
              {
                eyebrow: '02 / MCP',
                title: 'AI / MCP',
                description: 'Expose documented Insight tools to compatible agents.',
                href: '/ai',
                label: 'Explore MCP',
              },
              {
                eyebrow: '03 / SDK',
                title: 'Guard SDK',
                description: 'Add reviewed checks and caller-owned gates to TypeScript flows.',
                href: '/sdk',
                label: 'Explore the SDK',
              },
            ]}
          />
        </section>

        <MarketingCTA
          eyebrow="Start with Insight"
          title="Bring better context to the next decision."
          description="Choose a supported scenario, then connect its evidence and assessment to the application or agent that owns your policy."
          actions={[
            { href: '/solutions', label: 'Explore the four scenarios' },
            { href: '/developers', label: 'View developer integrations' },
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
