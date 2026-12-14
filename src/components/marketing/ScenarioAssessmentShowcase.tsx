import type { ScenarioAssessmentShowcaseContent } from './content';

const verdictTone = {
  ALLOW: 'border-emerald-300 bg-emerald-50 text-emerald-900',
  CAUTION: 'border-amber-300 bg-amber-50 text-amber-950',
  BLOCK: 'border-rose-300 bg-rose-50 text-rose-950',
} as const;

const checkTone = {
  PASS: 'text-emerald-800',
  CAUTION: 'text-amber-800',
  BLOCK: 'text-rose-800',
  REVIEWED: 'text-slate-600',
} as const;

export function ScenarioAssessmentShowcase({
  content,
}: {
  content: ScenarioAssessmentShowcaseContent;
}) {
  return (
    <section
      id={content.id}
      aria-labelledby={`${content.id}-title`}
      className="home-chapter scroll-mt-24 border-b border-slate-900/15 py-8 sm:py-10 lg:py-12"
    >
      <div className="overflow-hidden border border-slate-900/15 bg-white/75">
        <header className="flex flex-col gap-5 border-b border-slate-900/15 px-5 py-6 sm:px-7 sm:py-8 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-blue-700">
              {content.eyebrow}
            </p>
            <h2
              id={`${content.id}-title`}
              className="mt-3 font-display text-2xl font-semibold leading-tight tracking-[-0.04em] text-slate-950 sm:text-3xl"
            >
              {content.title}
            </h2>
            <p className="mt-3 max-w-3xl text-sm leading-relaxed text-slate-600 sm:text-base">
              {content.description}
            </p>
          </div>
          <span className="inline-flex w-fit shrink-0 items-center border border-amber-300 bg-amber-50 px-3 py-2 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-amber-950">
            {content.exampleName}
          </span>
        </header>

        <div className="grid gap-px bg-slate-900/15 lg:grid-cols-[0.8fr_1.2fr]">
          <article className="bg-[#f6f4ee] p-5 sm:p-7">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
              01 / Request context
            </p>
            <dl className="mt-5 divide-y divide-slate-900/10">
              {content.request.map((row) => (
                <div key={row.label} className="py-3 first:pt-0 last:pb-0">
                  <dt className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                    <span>{row.label}</span>
                    <span className="font-mono text-[9px] uppercase tracking-[0.1em]">
                      {row.source}
                    </span>
                  </dt>
                  <dd className="mt-1 text-sm font-semibold text-slate-900">{row.value}</dd>
                </div>
              ))}
            </dl>
          </article>

          <div className="grid gap-px bg-slate-900/15 sm:grid-cols-2">
            <article className="bg-white p-5 sm:p-7">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                02 / Evidence returned
              </p>
              <dl className="mt-5 space-y-4">
                {content.evidence.map((row) => (
                  <div key={row.label}>
                    <dt className="text-xs text-slate-500">{row.label}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-slate-950">{row.value}</dd>
                    <p className="mt-0.5 text-xs leading-relaxed text-slate-600">{row.detail}</p>
                  </div>
                ))}
              </dl>
            </article>

            <article className="bg-white p-5 sm:p-7">
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
                03 / Checks and scope
              </p>
              <ul className="mt-5 space-y-4">
                {content.checks.map((check) => (
                  <li key={check.label} className="border-l-2 border-slate-900/15 pl-3">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-xs font-semibold text-slate-800">{check.label}</p>
                      <span
                        className={`shrink-0 font-mono text-[10px] font-bold tracking-[0.08em] ${checkTone[check.status]}`}
                      >
                        {check.status}
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600">{check.detail}</p>
                  </li>
                ))}
              </ul>
            </article>
          </div>
        </div>

        <div className="grid gap-4 border-t border-slate-900/15 bg-slate-950 px-5 py-6 text-white sm:px-7 sm:py-7 md:grid-cols-[auto_1fr] md:items-start">
          <span
            className={`inline-flex w-fit items-center border px-3 py-1.5 font-mono text-xs font-bold tracking-[0.1em] ${verdictTone[content.result.verdict]}`}
          >
            {content.result.verdict}
          </span>
          <div>
            <h3 className="text-base font-semibold tracking-tight">{content.result.summary}</h3>
            <p className="mt-2 max-w-4xl text-sm leading-relaxed text-slate-300">
              {content.result.reason}
            </p>
            <p className="mt-4 border-t border-white/15 pt-3 text-xs leading-relaxed text-slate-400">
              {content.notice}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
