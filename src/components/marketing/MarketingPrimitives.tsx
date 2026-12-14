import type { ReactNode } from 'react';

import Link from 'next/link';

import { ArrowRight, ArrowUpRight } from 'lucide-react';

export interface MarketingAction {
  href: string;
  label: string;
}

export interface MarketingCardItem {
  eyebrow?: string;
  title: string;
  description: string;
  href?: string;
  label?: string;
  badge?: string;
  download?: boolean;
}

export interface MarketingStepItem {
  title: string;
  description: string;
}

export function MarketingActionLink({
  action,
  variant = 'primary',
}: {
  action: MarketingAction;
  variant?: 'primary' | 'secondary' | 'text';
}) {
  const classes = {
    primary:
      'inline-flex min-h-11 items-center justify-center gap-2 border border-blue-700 bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:border-slate-950 hover:bg-slate-950',
    secondary:
      'inline-flex min-h-11 items-center justify-center gap-2 border border-slate-900/20 bg-white/60 px-5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-blue-600 hover:bg-white hover:text-blue-700',
    text: 'inline-flex items-center gap-2 text-sm font-semibold text-blue-700 transition-colors hover:text-blue-900',
  };

  const content = (
    <>
      {action.label}
      {variant === 'text' ? (
        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
      ) : (
        <ArrowRight className="h-4 w-4" aria-hidden="true" />
      )}
    </>
  );

  return action.href.startsWith('https://') ? (
    <a href={action.href} target="_blank" rel="noopener noreferrer" className={classes[variant]}>
      {content}
    </a>
  ) : (
    <Link href={action.href} className={classes[variant]}>
      {content}
    </Link>
  );
}

export function MarketingPageHeader({
  index,
  eyebrow,
  title,
  description,
  actions,
}: {
  index: string;
  eyebrow: string;
  title: string;
  description: string;
  actions?: readonly MarketingAction[];
}) {
  return (
    <header className="marketing-page-header border-b border-slate-900/15 py-12 sm:py-16 lg:py-20">
      <div className="grid gap-6 lg:grid-cols-[0.7fr_1.3fr] lg:gap-12">
        <div>
          <p className="home-kicker">Insight / {eyebrow}</p>
          <div className="mt-6 hidden items-center gap-3 font-mono text-[10px] uppercase tracking-[0.16em] text-slate-400 lg:flex">
            <span>{index}</span>
            <i className="h-px w-12 bg-blue-600/50" />
            <span>Evidence system</span>
          </div>
        </div>
        <div>
          <h1 className="font-display max-w-4xl text-4xl font-semibold leading-[0.98] tracking-[-0.06em] text-slate-950 sm:text-5xl lg:text-6xl">
            {title}
          </h1>
          <p className="mt-5 max-w-3xl text-base leading-relaxed text-slate-600 sm:text-lg">
            {description}
          </p>
          {actions && actions.length > 0 ? (
            <div className="mt-7 flex flex-wrap gap-3">
              {actions.map((action, actionIndex) => (
                <MarketingActionLink
                  key={action.href}
                  action={action}
                  variant={actionIndex === 0 ? 'primary' : 'secondary'}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}

export function MarketingSectionHeading({
  index,
  eyebrow,
  title,
  description,
  titleId,
}: {
  index: string;
  eyebrow: string;
  title: string;
  description?: string;
  titleId?: string;
}) {
  return (
    <div className="mb-8 grid gap-4 lg:grid-cols-[0.7fr_1.3fr] lg:items-end lg:gap-12">
      <p className="home-kicker">
        {index} / {eyebrow}
      </p>
      <div>
        <h2 id={titleId} className="home-section-title">
          {title}
        </h2>
        {description ? (
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">{description}</p>
        ) : null}
      </div>
    </div>
  );
}

export function MarketingCardGrid({
  items,
  columns = 3,
}: {
  items: readonly MarketingCardItem[];
  columns?: 2 | 3 | 4;
}) {
  const columnClass = {
    2: 'lg:grid-cols-2',
    3: 'lg:grid-cols-3',
    4: 'sm:grid-cols-2 xl:grid-cols-4',
  }[columns];

  return (
    <div
      className={`marketing-card-grid grid gap-px border border-slate-900/15 bg-slate-900/15 ${columnClass}`}
    >
      {items.map((item, itemIndex) => {
        const content = (
          <>
            <div className="flex items-start justify-between gap-3">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-blue-700">
                {item.eyebrow ?? String(itemIndex + 1).padStart(2, '0')}
              </span>
              {item.badge ? (
                <span className="border-l-2 border-amber-500 bg-amber-50 px-2 py-1 font-mono text-[9px] font-semibold uppercase tracking-[0.12em] text-amber-800">
                  {item.badge}
                </span>
              ) : null}
            </div>
            <h3 className="mt-8 font-display text-xl font-semibold tracking-[-0.045em] text-slate-950 sm:text-2xl">
              {item.title}
            </h3>
            <p className="mt-3 flex-1 text-sm leading-relaxed text-slate-600">{item.description}</p>
            {item.href && item.label ? (
              <span className="mt-6 inline-flex items-center gap-2 text-sm font-semibold text-blue-700">
                {item.label}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </span>
            ) : null}
          </>
        );

        if (item.href && item.download) {
          return (
            <a
              key={item.title}
              href={item.href}
              download
              className="marketing-card group flex min-h-56 flex-col bg-[#f8f7f4] p-5 transition-colors hover:bg-white sm:p-7"
            >
              {content}
            </a>
          );
        }

        return item.href ? (
          <Link
            key={item.title}
            href={item.href}
            className="marketing-card group flex min-h-56 flex-col bg-[#f8f7f4] p-5 transition-colors hover:bg-white sm:p-7"
          >
            {content}
          </Link>
        ) : (
          <article
            key={item.title}
            className="marketing-card flex min-h-56 flex-col bg-[#f8f7f4] p-5 sm:p-7"
          >
            {content}
          </article>
        );
      })}
    </div>
  );
}

export function MarketingFlow({
  label,
  steps,
}: {
  label: string;
  steps: readonly MarketingStepItem[];
}) {
  return (
    <div className="marketing-flow border-y border-slate-900/15">
      <div className="flex items-center justify-between border-b border-slate-900/10 py-3 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-blue-700">
        <span>{label}</span>
        <span>{String(steps.length).padStart(2, '0')} steps</span>
      </div>
      <ol className="grid divide-y divide-slate-900/10 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4">
        {steps.map((step, stepIndex) => (
          <li
            key={step.title}
            className="relative border-slate-900/10 py-5 sm:border-b sm:px-5 sm:first:pl-0 lg:border-b-0 lg:border-l lg:py-7 lg:first:border-l-0"
          >
            <span className="font-mono text-xs text-blue-700">
              {String(stepIndex + 1).padStart(2, '0')}
            </span>
            <h3 className="mt-3 font-display text-lg font-semibold tracking-[-0.04em] text-slate-950">
              {step.title}
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">{step.description}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function MarketingCallout({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow: string;
  title: string;
  description: string;
  action?: MarketingAction;
}) {
  return (
    <aside className="marketing-callout grid gap-5 border border-blue-900/15 bg-blue-50/55 p-5 sm:p-7 lg:grid-cols-[0.32fr_1fr_auto] lg:items-center">
      <p className="home-kicker">{eyebrow}</p>
      <div>
        <h3 className="font-display text-xl font-semibold tracking-[-0.045em] text-slate-950 sm:text-2xl">
          {title}
        </h3>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-slate-600">{description}</p>
      </div>
      {action ? <MarketingActionLink action={action} variant="text" /> : null}
    </aside>
  );
}

export function MarketingCTA({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description: string;
  actions: readonly MarketingAction[];
}) {
  return (
    <section className="marketing-cta relative overflow-hidden border-t border-slate-900/15 py-14 sm:py-20">
      <div className="absolute inset-y-0 right-0 w-2/3 bg-[radial-gradient(circle_at_center,rgba(37,99,235,0.13),transparent_65%)]" />
      <div className="relative grid gap-7 lg:grid-cols-[0.7fr_1.3fr] lg:items-end">
        <p className="home-kicker">{eyebrow}</p>
        <div>
          <h2 className="home-section-title max-w-4xl">{title}</h2>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-600">{description}</p>
          <div className="mt-7 flex flex-wrap gap-3">
            {actions.map((action, index) => (
              <MarketingActionLink
                key={action.href}
                action={action}
                variant={index === 0 ? 'primary' : 'secondary'}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

export function MarketingPageFrame({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`home-canvas min-h-screen ${className}`}>
      <div className="mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">{children}</div>
    </div>
  );
}
