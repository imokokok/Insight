import {
  MarketingCallout,
  MarketingCardGrid,
  MarketingCTA,
  MarketingFlow,
  MarketingPageFrame,
  MarketingPageHeader,
  MarketingSectionHeading,
} from './MarketingPrimitives';
import { ScenarioAssessmentShowcase } from './ScenarioAssessmentShowcase';

import type { MarketingPageContent } from './content';

export function MarketingContentPage({ content }: { content: MarketingPageContent }) {
  return (
    <MarketingPageFrame>
      <MarketingPageHeader
        index={content.index}
        eyebrow={content.eyebrow}
        title={content.title}
        description={content.description}
        actions={content.actions}
      />

      {content.showcase ? <ScenarioAssessmentShowcase content={content.showcase} /> : null}

      {content.sections.map((section) => (
        <section
          key={`${section.index}-${section.eyebrow}`}
          id={section.id}
          className="home-chapter scroll-mt-24 border-b border-slate-900/10 py-12 sm:py-16 lg:py-20"
        >
          <MarketingSectionHeading
            index={section.index}
            eyebrow={section.eyebrow}
            title={section.title}
            description={section.description}
          />
          {section.cards ? (
            <MarketingCardGrid items={section.cards} columns={section.cardColumns ?? 3} />
          ) : null}
          {section.flow ? (
            <MarketingFlow label={section.flow.label} steps={section.flow.steps} />
          ) : null}
          {section.callout ? (
            <div className="mt-6">
              <MarketingCallout {...section.callout} />
            </div>
          ) : null}
        </section>
      ))}

      <MarketingCTA {...content.closing} />
    </MarketingPageFrame>
  );
}
