import Link from 'next/link';

import { VerifyReceiptWidget } from '@/components/verifiability/VerifyReceiptWidget';

import { SCENARIO_PAGES } from './content';
import {
  MarketingCTA,
  MarketingPageFrame,
  MarketingPageHeader,
  MarketingSectionHeading,
} from './MarketingPrimitives';
import { ScenarioAssessmentShowcase } from './ScenarioAssessmentShowcase';

const EVIDENCE_STAGES = [
  {
    label: 'Registered',
    text: 'A provider feed is listed for an asset and evidence chain. This establishes registry membership, not a fresh observation.',
  },
  {
    label: 'Observed',
    text: 'A source response carries its own value, timestamp, and provenance. The assessment can apply freshness and source policy to that observation.',
  },
  {
    label: 'Assessed',
    text: 'A scenario policy evaluates available observations alongside declared inputs, market parameters, and supported action context.',
  },
  {
    label: 'Verified',
    text: 'A verifier checks the receipt signature and signer status against the published key registry and validity rules.',
  },
] as const;

const EVIDENCE_LIMITS = [
  {
    label: 'A status is scoped',
    text: 'PASS, CAUTION, and BLOCK describe the checks and policy included in that assessment. They do not make claims outside its stated scope.',
  },
  {
    label: 'Inputs keep their source',
    text: 'Caller-declared position or action values remain distinguishable from values observed from providers or protocols.',
  },
  {
    label: 'A signature protects integrity',
    text: 'A valid signature binds the signed fields to a signer key. It does not independently prove that a source observation is economically correct.',
  },
  {
    label: 'Missing evidence stays visible',
    text: 'Unsupported checks, stale observations, and unavailable inputs should remain explicit instead of being implied as successful.',
  },
] as const;

const PAGE_SECTIONS = [
  { href: '#assessment-example', label: 'Assessment example' },
  { href: '#receipt-verification', label: 'Verify a receipt' },
  { href: '#evidence-lifecycle', label: 'Evidence lifecycle' },
] as const;

export function EvidencePage() {
  const lendingExample = SCENARIO_PAGES.lending.showcase;

  return (
    <MarketingPageFrame className="evidence-page">
      <MarketingPageHeader
        index="07"
        eyebrow="Evidence"
        title="Inspect the reasoning and verify the receipt behind an assessment."
        description="Follow a representative assessment from declared inputs to its result, then verify a signed receipt and read what each evidence stage establishes."
        actions={[
          { href: '#assessment-example', label: 'Inspect an assessment' },
          { href: '#receipt-verification', label: 'Verify a receipt' },
        ]}
      />

      <div className="flex flex-wrap items-center gap-2 border-b border-slate-900/15 py-4">
        {PAGE_SECTIONS.map((item, index) => (
          <Link
            key={item.href}
            href={item.href}
            className="inline-flex min-h-10 items-center gap-2 border border-slate-900/15 bg-white/60 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-blue-700 hover:text-blue-800 sm:px-4 sm:text-sm"
          >
            <span className="font-mono text-[10px] text-blue-700">0{index + 1}</span>
            {item.label}
          </Link>
        ))}
        <Link
          href="/coverage"
          className="ml-auto inline-flex min-h-10 items-center gap-2 px-3 py-2 text-xs font-semibold text-blue-700 transition-colors hover:text-blue-950 sm:text-sm"
        >
          Review supported scope <span aria-hidden="true">→</span>
        </Link>
      </div>

      <section
        id="assessment-example"
        aria-labelledby="assessment-example-title"
        className="scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="01"
          eyebrow="Assessment evidence"
          title="Follow one lending proposal from inputs to a reasoned result."
          description="This fixed validation example keeps caller-provided position values, oracle evidence, market limits, and the final caution distinct. It demonstrates the assessment response shape; it is not a live account check."
          titleId="assessment-example-title"
        />
        {lendingExample ? (
          <ScenarioAssessmentShowcase
            content={{ ...lendingExample, id: 'evidence-lending-assessment' }}
          />
        ) : null}
        <div className="mt-5 grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-3">
          {[
            {
              label: 'Request context',
              title: 'Inputs keep their provenance',
              text: 'Caller-declared position values are shown separately from oracle and market observations.',
            },
            {
              label: 'Policy result',
              title: 'The reason stays inspectable',
              text: 'The CAUTION result identifies the loan-oracle leg that needs attention instead of hiding it in a score.',
            },
            {
              label: 'Assessment boundary',
              title: 'Limits stay beside the result',
              text: 'The selected market’s LTV and liquidation parameters remain visible; the example does not represent a live user position.',
            },
          ].map((item) => (
            <article key={item.label} className="bg-white/75 p-5 sm:p-6">
              <p className="font-mono text-[9px] font-semibold uppercase tracking-[0.14em] text-blue-700">
                {item.label}
              </p>
              <h3 className="mt-3 text-base font-semibold text-slate-950">{item.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.text}</p>
            </article>
          ))}
        </div>
        <div className="mt-5 flex flex-wrap gap-3">
          <Link
            href="/solutions/lending#assessment-example"
            className="inline-flex min-h-10 items-center border border-slate-900/20 bg-white/60 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-700 hover:text-blue-800"
          >
            Explore the lending scenario
          </Link>
          <Link
            href="/coverage#scenario-coverage"
            className="inline-flex min-h-10 items-center border border-slate-900/20 bg-white/60 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-700 hover:text-blue-800"
          >
            Review scenario coverage
          </Link>
        </div>
      </section>

      <section
        id="receipt-verification"
        aria-labelledby="receipt-verification-title"
        className="home-chapter scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="02"
          eyebrow="Signed receipt"
          title="Run a receipt through the public verifier."
          description="Load Insight’s public sample or paste a receipt to see the signature, signer, schema, validity window, and verification reason returned by the existing endpoint."
          titleId="receipt-verification-title"
        />
        <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1.25fr)_minmax(280px,0.75fr)] xl:gap-12">
          <div>
            <VerifyReceiptWidget />
            <p className="mt-3 border-l-2 border-amber-500 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950">
              Pasted receipt JSON is sent to Insight’s public verification endpoint. The public
              sample is fetched from Insight when you select “Load a real sample receipt.”
            </p>
          </div>
          <aside className="border-y border-slate-900/15 bg-white/60 p-5 sm:p-6">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-blue-700">
              Independent browser verifier
            </p>
            <h3 className="mt-3 font-display text-xl font-semibold tracking-[-0.04em] text-slate-950">
              Inspect a receipt against the published key registry
            </h3>
            <ol className="mt-5 space-y-4">
              {[
                'Load a public sample or paste a receipt.',
                'Recover the signer from the typed-data signature.',
                'Compare signer trust and validity with the published key registry.',
                'Inspect the result and raw signed payload in your browser.',
              ].map((step, index) => (
                <li key={step} className="flex gap-3 text-sm leading-relaxed text-slate-700">
                  <span className="font-mono text-[10px] font-semibold text-blue-700">
                    0{index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
            <p className="mt-5 border-t border-slate-900/10 pt-4 text-xs leading-relaxed text-slate-600">
              A valid signature establishes that the signed fields match the signer’s key. It does
              not prove that an underlying source observation or economic claim is correct.
            </p>
            <Link
              href="/verify"
              className="mt-5 inline-flex min-h-10 items-center gap-2 text-sm font-semibold text-blue-700 hover:text-blue-950"
            >
              Open the browser verifier <span aria-hidden="true">→</span>
            </Link>
          </aside>
        </div>
      </section>

      <section
        id="evidence-lifecycle"
        aria-labelledby="evidence-lifecycle-title"
        className="scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="03"
          eyebrow="Evidence lifecycle"
          title="Each stage proves a different thing."
          description="Read registry membership, provider observations, policy conclusions, and signature verification as separate facts with separate trust boundaries."
          titleId="evidence-lifecycle-title"
        />
        <ol className="grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-2 xl:grid-cols-4">
          {EVIDENCE_STAGES.map((item, index) => (
            <li key={item.label} className="bg-white/75 p-5 sm:p-6">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                0{index + 1} / Evidence stage
              </p>
              <h3 className="mt-4 text-lg font-semibold text-slate-950">{item.label}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section
        aria-labelledby="evidence-limits-title"
        className="scroll-mt-24 py-12 sm:py-16 lg:py-20"
      >
        <MarketingSectionHeading
          index="04"
          eyebrow="Interpretation and limits"
          title="A useful receipt makes its limits visible."
          description="Evidence helps a person or system review a decision. It does not replace authorization, execution controls, or independent judgment."
          titleId="evidence-limits-title"
        />
        <div className="grid gap-px border border-slate-900/15 bg-slate-900/15 sm:grid-cols-2">
          {EVIDENCE_LIMITS.map((item) => (
            <article key={item.label} className="bg-white/75 p-5 sm:p-6">
              <h3 className="text-base font-semibold text-slate-950">{item.label}</h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">{item.text}</p>
            </article>
          ))}
        </div>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href="/trust"
            className="inline-flex min-h-10 items-center border border-slate-900/20 bg-white/60 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-700 hover:text-blue-800"
          >
            Read the trust model
          </Link>
          <Link
            href="/api"
            className="inline-flex min-h-10 items-center border border-slate-900/20 bg-white/60 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-700 hover:text-blue-800"
          >
            Review API request and response contracts
          </Link>
        </div>
      </section>

      <MarketingCTA
        eyebrow="Evidence · Insight"
        title="Make assessment evidence part of the review path."
        description="Start with a supported scenario, inspect the evidence it returns, and verify the signed receipt when your workflow needs it."
        actions={[
          { href: '/coverage#scenario-coverage', label: 'Explore supported scenarios' },
          { href: '/developers', label: 'Explore developer integrations' },
        ]}
      />
    </MarketingPageFrame>
  );
}
