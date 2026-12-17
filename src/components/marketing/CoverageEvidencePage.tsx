import Link from 'next/link';

import { CoverageRegistryExplorer } from './CoverageRegistryExplorer';
import {
  MarketingCTA,
  MarketingPageFrame,
  MarketingPageHeader,
  MarketingSectionHeading,
} from './MarketingPrimitives';

const SCENARIO_COVERAGE = [
  {
    index: '01',
    title: 'Lending',
    status: 'Reviewed profiles',
    scope: 'Base · Aave V3, Morpho Blue, Compound V3, and Moonwell',
    checks:
      'Separate collateral and debt price legs, selected market risk parameters, and caller-declared post-action position values.',
    boundary:
      'Position values remain caller inputs. Exact-call checks apply only to reviewed direct calls.',
    href: '/solutions/lending',
  },
  {
    index: '02',
    title: 'Perpetuals',
    status: 'Reviewed profiles',
    scope: 'Synthetix Exchange · Ethereum Mainnet; Hyperliquid and other reviewed venue profiles',
    checks:
      'Underlying and margin prices, declared leverage against the selected cap, and venue-specific order-book context where supported.',
    boundary: 'The guard does not reproduce a venue’s liquidation engine or submit orders.',
    href: '/solutions/perpetuals',
  },
  {
    index: '03',
    title: 'DEX swaps',
    status: 'Reviewed routes',
    scope: 'Base · Aerodrome Slipstream and PancakeSwap V3; BNB Smart Chain · PancakeSwap V3',
    checks:
      'Fresh route quote, both asset-price legs, slippage and impact limits, exact calldata, and post-settlement reconciliation.',
    boundary:
      'Coverage is limited to reviewed direct routes. Arbitrary aggregators and smart-account calls are outside the profile.',
    href: '/solutions/dex-swaps',
  },
  {
    index: '04',
    title: 'Prediction markets',
    status: 'Limited Beta',
    scope: 'Polymarket, Kalshi · read-only, and Hyperliquid HIP-4 profiles',
    checks:
      'Supported market identity and rules, lifecycle, venue quotes, available order-book context, and timing.',
    boundary: 'A venue quote is not an event forecast. Insight does not decide final settlement.',
    href: '/solutions/prediction-markets',
  },
] as const;

const PAGE_SECTIONS = [
  { href: '#feed-coverage', label: 'Feed registry' },
  { href: '#scenario-coverage', label: 'Scenario support' },
] as const;

export function CoverageEvidencePage() {
  return (
    <MarketingPageFrame className="coverage-page">
      <MarketingPageHeader
        index="06"
        eyebrow="Coverage"
        title="Know which scenarios Insight can assess—and where support ends."
        description="Search the public feed registry, then compare the reviewed protocol and market profiles behind Insight’s four assessment scenarios. Every listing comes with a defined scope and an explicit boundary."
        actions={[
          { href: '#feed-coverage', label: 'Search feed coverage' },
          { href: '#scenario-coverage', label: 'Compare scenario support' },
        ]}
      />

      <div className="flex flex-wrap items-center gap-2 border-b border-slate-900/15 py-4">
        {PAGE_SECTIONS.map((item, index) => (
          <Link
            key={item.href}
            href={item.href}
            aria-current={index === 0 ? 'location' : undefined}
            className="inline-flex min-h-10 items-center gap-2 border border-slate-900/15 bg-white/60 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-blue-700 hover:text-blue-800 sm:px-4 sm:text-sm"
          >
            <span className="font-mono text-[10px] text-blue-700">0{index + 1}</span>
            {item.label}
          </Link>
        ))}
        <Link
          href="/evidence"
          className="ml-auto inline-flex min-h-10 items-center gap-2 px-3 py-2 text-xs font-semibold text-blue-700 transition-colors hover:text-blue-950 sm:text-sm"
        >
          See assessment evidence <span aria-hidden="true">→</span>
        </Link>
      </div>

      <section
        id="feed-coverage"
        aria-labelledby="feed-coverage-title"
        className="home-chapter scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="01"
          eyebrow="Public feed registry"
          title="Check an asset and evidence chain."
          description="The explorer queries Insight’s public registry and reports matching feed providers. A match confirms registry membership only; it does not query a provider, check the latest price, or run a scenario assessment."
          titleId="feed-coverage-title"
        />
        <CoverageRegistryExplorer />
        <div className="mt-5 grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-3">
          {[
            {
              label: 'Registered',
              value: 'Listed for this asset and evidence chain',
              detail: 'The public registry lookup can confirm this membership.',
            },
            {
              label: 'Observed',
              value: 'Requires a provider response',
              detail: 'The public registry page does not send provider requests.',
            },
            {
              label: 'Assessed',
              value: 'Evaluated by a scenario policy',
              detail: 'Freshness and limits depend on the selected assessment.',
            },
          ].map((item) => (
            <article key={item.label} className="bg-white/75 p-4 sm:p-5">
              <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.14em] text-blue-700">
                {item.label}
              </p>
              <h3 className="mt-2 text-sm font-semibold leading-snug text-slate-900 sm:text-base">
                {item.value}
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-slate-600">{item.detail}</p>
            </article>
          ))}
        </div>
      </section>

      <section
        id="scenario-coverage"
        aria-labelledby="scenario-coverage-title"
        className="home-chapter scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="02"
          eyebrow="Reviewed scenario scope"
          title="A feed is one input. Scenario profiles define the assessment."
          description="Compare the current reviewed profiles, the checks each profile applies, and its boundaries. Follow a scenario page for the full workflow and a representative request context."
          titleId="scenario-coverage-title"
        />
        <div className="grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-2">
          {SCENARIO_COVERAGE.map((scenario) => (
            <article key={scenario.href} className="flex flex-col bg-white/80 p-5 sm:p-7">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-blue-700">
                  {scenario.index} / {scenario.status}
                </p>
                {scenario.status === 'Limited Beta' ? (
                  <span className="border-l-2 border-amber-500 bg-amber-50 px-2 py-1 font-mono text-[9px] font-semibold uppercase tracking-[0.1em] text-amber-900">
                    Limited Beta
                  </span>
                ) : null}
              </div>
              <h3 className="mt-5 font-display text-2xl font-semibold tracking-[-0.04em] text-slate-950">
                {scenario.title}
              </h3>
              <dl className="mt-5 space-y-4">
                <div>
                  <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                    Reviewed profiles
                  </dt>
                  <dd className="mt-1 text-sm leading-relaxed text-slate-800">{scenario.scope}</dd>
                </div>
                <div>
                  <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                    Checks represented
                  </dt>
                  <dd className="mt-1 text-sm leading-relaxed text-slate-700">{scenario.checks}</dd>
                </div>
                <div className="border-t border-slate-900/10 pt-3">
                  <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                    Boundary
                  </dt>
                  <dd className="mt-1 text-xs leading-relaxed text-slate-600">
                    {scenario.boundary}
                  </dd>
                </div>
              </dl>
              <Link
                href={scenario.href}
                className="mt-6 inline-flex min-h-10 items-center gap-2 border-t border-slate-900/10 pt-4 text-sm font-semibold text-blue-700 transition-colors hover:text-blue-950"
              >
                Explore the {scenario.title.toLowerCase()} assessment{' '}
                <span aria-hidden="true">→</span>
              </Link>
            </article>
          ))}
        </div>
        <div className="mt-6 flex flex-col gap-4 border border-slate-900/15 bg-[#f6f4ee] p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div>
            <h3 className="text-base font-semibold text-slate-950">
              Want to inspect the evidence itself?
            </h3>
            <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-600">
              See how declared inputs, source observations, policy checks, and a signed receipt are
              presented and verified.
            </p>
          </div>
          <Link
            href="/evidence#assessment-example"
            className="inline-flex min-h-10 shrink-0 items-center justify-center border border-slate-900/20 bg-white px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-700 hover:text-blue-800"
          >
            Inspect an evidence example{' '}
            <span className="ml-2" aria-hidden="true">
              →
            </span>
          </Link>
        </div>
      </section>

      <MarketingCTA
        eyebrow="Coverage · Insight"
        title="See whether your decision path fits a reviewed profile."
        description="Use the registry and scenario scope above to understand the current boundary, then explore the evidence returned by an assessment."
        actions={[
          { href: '/evidence', label: 'Explore assessment evidence' },
          { href: '/developers', label: 'Explore developer integrations' },
        ]}
      />
    </MarketingPageFrame>
  );
}
