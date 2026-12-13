import type { MarketingAction, MarketingCardItem, MarketingStepItem } from './MarketingPrimitives';

export interface MarketingCalloutContent {
  eyebrow: string;
  title: string;
  description: string;
  action?: MarketingAction;
}

export interface MarketingSectionContent {
  index: string;
  eyebrow: string;
  title: string;
  description?: string;
  cards?: readonly MarketingCardItem[];
  cardColumns?: 2 | 3 | 4;
  flow?: {
    label: string;
    steps: readonly MarketingStepItem[];
  };
  callout?: MarketingCalloutContent;
}

export interface MarketingPageContent {
  index: string;
  eyebrow: string;
  title: string;
  description: string;
  actions: readonly MarketingAction[];
  sections: readonly MarketingSectionContent[];
  closing: {
    eyebrow: string;
    title: string;
    description: string;
    actions: readonly MarketingAction[];
  };
}

export const PLATFORM_PAGE: MarketingPageContent = {
  index: '01',
  eyebrow: 'Platform',
  title: 'Oracle evidence, risk assessment, and decision integrity in one system.',
  description:
    'Insight helps DeFi teams inspect the sources behind a price, assess how those inputs affect a proposed action, and preserve reviewable evidence when signing is available.',
  actions: [
    { href: '/platform/oracle-evidence', label: 'View Oracle Evidence overview' },
    { href: '/platform/decision-integrity', label: 'Understand the assessment' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Core capabilities',
      title: 'Start with the evidence. Follow it to the decision.',
      description:
        'Each capability answers a different question while sharing the same evidence and assessment foundation.',
      cardColumns: 3,
      cards: [
        {
          eyebrow: '01 / Observe',
          title: 'Oracle Evidence',
          description:
            'Inspect observed prices, source coverage, freshness, agreement, and provider context.',
          href: '/platform/oracle-evidence',
          label: 'View overview',
        },
        {
          eyebrow: '02 / Assess',
          title: 'Decision Integrity',
          description:
            'Evaluate the oracle inputs and reviewed scenario checks behind an onchain action.',
          href: '/platform/decision-integrity',
          label: 'Explore assessments',
        },
        {
          eyebrow: '03 / Investigate',
          title: 'Risk Intelligence',
          description:
            'Choose a focused analysis for source comparison, position stress, peg risk, or provider context.',
          href: '/platform/risk-intelligence',
          label: 'Explore risk analysis',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Shared method',
      title: 'A path from observation to a reviewable record.',
      flow: {
        label: 'Insight assessment path',
        steps: [
          { title: 'Collect', description: 'Gather relevant oracle or market evidence.' },
          {
            title: 'Assess',
            description: 'Check freshness, provenance, consistency, and scenario risks.',
          },
          {
            title: 'Explain',
            description: 'Return a status, reasons, scope, and evidence context.',
          },
          {
            title: 'Verify',
            description: 'Independently inspect supported signed fields when available.',
          },
        ],
      },
      callout: {
        eyebrow: 'Responsibility boundary',
        title: 'Insight assesses. Your application decides what to do.',
        description:
          'An assessment is not principal authorization or transaction execution. A PASS does not guarantee price correctness, economic safety, or profitability.',
      },
    },
  ],
  closing: {
    eyebrow: 'Start with the evidence',
    title: 'See what sits beneath the price.',
    description:
      'Explore the source record, then follow the evidence into the risk or decision workflow that fits your use case.',
    actions: [
      { href: '/platform/oracle-evidence', label: 'View Oracle Evidence overview' },
      { href: '/solutions', label: 'Browse use cases' },
    ],
  },
};

export const ORACLE_EVIDENCE_PAGE: MarketingPageContent = {
  index: '02',
  eyebrow: 'Platform / Oracle Evidence',
  title: 'Go beneath the price to inspect the sources that produced it.',
  description:
    'A price is easier to evaluate when its source coverage, freshness, agreement, and observation context are visible together.',
  actions: [
    { href: '/price-insight?stage=observe', label: 'Open Evidence Explorer' },
    { href: '/platform/risk-intelligence', label: 'See risk intelligence' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'What becomes inspectable',
      title: 'Understand the evidence behind the number.',
      cardColumns: 3,
      cards: [
        {
          title: 'Source coverage',
          description:
            'See which reviewed sources contributed observations and where coverage is missing.',
        },
        {
          title: 'Agreement and divergence',
          description:
            'Compare observations across sources and inspect the spread instead of seeing only a single result.',
        },
        {
          title: 'Freshness and context',
          description:
            'Check observation times and provider context before relying on a reported price.',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'How to use it',
      title: 'Move from a market question to source-level evidence.',
      flow: {
        label: 'Evidence review',
        steps: [
          { title: 'Choose an asset', description: 'Open a supported symbol and chain.' },
          { title: 'Inspect sources', description: 'Review provider observations and coverage.' },
          { title: 'Compare context', description: 'Examine spread, freshness, and divergence.' },
          {
            title: 'Carry evidence forward',
            description: 'Use the evidence in a risk or decision assessment.',
          },
        ],
      },
      callout: {
        eyebrow: 'Scope',
        title: 'Coverage is specific to reviewed feeds and profiles.',
        description:
          'Provider counts and feed support depend on the selected asset and network. An observation record does not by itself establish that every source is independent or correct.',
      },
    },
  ],
  closing: {
    eyebrow: 'Oracle Evidence',
    title: 'Inspect the sources before you rely on the result.',
    description:
      'Open the live evidence experience to review supported assets, providers, and observation context.',
    actions: [
      { href: '/price-insight?stage=observe', label: 'Open Evidence Explorer' },
      { href: '/developers', label: 'Build with Insight' },
    ],
  },
};

export const DECISION_INTEGRITY_PAGE: MarketingPageContent = {
  index: '03',
  eyebrow: 'Platform / Decision Integrity',
  title: 'Check the inputs behind an onchain decision before your application acts.',
  description:
    'Insight connects a proposed action with relevant oracle evidence and reviewed scenario checks, then returns an explainable assessment for the person, application, or agent that owns the decision.',
  actions: [
    { href: '/decision-integrity#pre-trade', label: 'Run a pre-trade assessment' },
    { href: '/trust', label: 'Read the trust and scope model' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Assessment view',
      title: 'Keep the evidence, checks, and caller policy distinct.',
      cardColumns: 4,
      cards: [
        {
          title: 'Action and scope',
          description: 'Show what action and reviewed profile the assessment covers.',
        },
        {
          title: 'Evidence basis',
          description: 'Inspect relevant sources, freshness, agreement, and coverage gaps.',
        },
        {
          title: 'Scenario checks',
          description: 'Apply reviewed, domain-specific checks for supported workflows.',
        },
        {
          title: 'Caller policy',
          description:
            'Keep caller-selected limits separate from observed evidence and Insight checks.',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Workflow',
      title: 'Return an assessment your system can inspect.',
      flow: {
        label: 'Before an action',
        steps: [
          { title: 'Propose', description: 'Provide an action intent and reviewed context.' },
          { title: 'Assess', description: 'Evaluate relevant evidence and scenario checks.' },
          { title: 'Review', description: 'Read the status, reasons, scope, and coverage.' },
          { title: 'Preserve', description: 'Use optional signed evidence when available.' },
        ],
      },
      callout: {
        eyebrow: 'What the result means',
        title: 'An assessment informs a decision; it does not make it.',
        description:
          'Insight does not authorize or submit the action. Signing depends on attestation availability, and a signature does not independently prove every underlying observation or risk-model rule.',
      },
    },
  ],
  closing: {
    eyebrow: 'Decision Integrity',
    title: 'Make the inputs behind an action easier to review.',
    description:
      'Try a supported assessment or connect the workflow to your own application and policy.',
    actions: [
      { href: '/decision-integrity#pre-trade', label: 'Run an assessment' },
      { href: '/developers', label: 'Choose an integration path' },
    ],
  },
};

export const RISK_INTELLIGENCE_PAGE: MarketingPageContent = {
  index: '04',
  eyebrow: 'Platform / Risk Intelligence',
  title: 'Choose the analysis that fits the risk question in front of you.',
  description:
    'Use focused tools to investigate oracle divergence, provider context, peg risk, or a supported position. Each tool states the evidence and scope it can assess.',
  actions: [
    { href: '/risk-intelligence', label: 'Open Risk Intelligence' },
    { href: '/solutions', label: 'Browse use cases' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Analysis paths',
      title: 'Start with a question, then choose a focused tool.',
      cardColumns: 3,
      cards: [
        {
          title: 'Compare source evidence',
          description: 'Inspect price differences, provider coverage, freshness, and context.',
          href: '/price-insight?stage=compare',
          label: 'Compare evidence',
        },
        {
          title: 'Stress-test a position',
          description:
            'Calculate position sensitivity and liquidation thresholds for supported lending profiles.',
          href: '/safety-check',
          label: 'Open position stress test',
        },
        {
          title: 'Investigate peg and provider risk',
          description: 'Review supported stablecoin, wrapped-asset, and provider context.',
          href: '/peg-risk',
          label: 'Explore peg risk',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Use the result responsibly',
      title: 'Every risk view needs a visible scope.',
      callout: {
        eyebrow: 'Assessment boundary',
        title: 'Context helps review; it does not silently become a verdict.',
        description:
          'Product surfaces identify which signals contribute to a result, which are informational, and what the selected profile does not cover.',
      },
    },
  ],
  closing: {
    eyebrow: 'Risk Intelligence',
    title: 'Find the tool for your risk question.',
    description:
      'Open the focused analysis that matches your asset, position, or source-review workflow.',
    actions: [
      { href: '/risk-intelligence', label: 'Explore risk tools' },
      { href: '/platform/oracle-evidence', label: 'Start with oracle evidence' },
    ],
  },
};

export const SOLUTIONS_PAGE: MarketingPageContent = {
  index: '05',
  eyebrow: 'Use cases',
  title: 'One evidence foundation for four onchain decision scenarios.',
  description:
    'Insight applies a shared assessment method to lending, perpetuals, DEX swaps, and prediction markets, with scenario-specific evidence adapters and reviewed support boundaries.',
  actions: [
    { href: '/platform/decision-integrity', label: 'See the assessment workflow' },
    { href: '/trust', label: 'Review coverage and boundaries' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Scenario modules',
      title: 'Choose the decision your team needs to review.',
      cardColumns: 2,
      cards: [
        {
          title: 'Lending',
          description:
            'Review oracle-dependent collateral and debt inputs, protocol parameters, and a projected position for supported profiles.',
          href: '/solutions/lending',
          label: 'Explore lending',
        },
        {
          title: 'Perpetuals',
          description:
            'Assess underlying and margin inputs, declared leverage, and supported venue-specific order context.',
          href: '/solutions/perpetuals',
          label: 'Explore perpetuals',
        },
        {
          title: 'DEX swaps',
          description:
            'Review source and destination prices, quote quality, execution thresholds, and supported route details.',
          href: '/solutions/dex-swaps',
          label: 'Explore DEX swaps',
        },
        {
          title: 'Prediction markets',
          description:
            'Review supported market structure and quote context within a limited, venue-specific scope.',
          href: '/solutions/prediction-markets',
          label: 'Explore prediction markets',
          badge: 'Limited Beta',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Shared foundation',
      title: 'Use the same evidence discipline across different decisions.',
      flow: {
        label: 'Scenario assessment',
        steps: [
          { title: 'Collect', description: 'Load the evidence relevant to the selected scenario.' },
          { title: 'Check', description: 'Apply reviewed, profile-specific assessment rules.' },
          { title: 'Explain', description: 'Return status, reasons, evidence, and scope.' },
          { title: 'Verify', description: 'Inspect supported signed evidence independently.' },
        ],
      },
      callout: {
        eyebrow: 'Support boundary',
        title: 'Scenario names do not imply universal coverage.',
        description:
          'Support is limited to reviewed assets, venues, routes, chains, and protocol profiles. Each scenario page explains its current scope before linking to an assessment.',
      },
    },
  ],
  closing: {
    eyebrow: 'Choose a use case',
    title: 'Start with the decision you need to inspect.',
    description: 'Review the scenario scope, then continue to its assessment or integration path.',
    actions: [
      { href: '/platform/decision-integrity', label: 'Explore Decision Integrity' },
      { href: '/developers', label: 'Build with Insight' },
    ],
  },
};

export const SCENARIO_PAGES: Record<string, MarketingPageContent> = {
  lending: {
    index: '05.1',
    eyebrow: 'Use cases / Lending',
    title: 'Review the price inputs behind a lending position.',
    description:
      'Insight assesses oracle-dependent collateral and debt inputs alongside supported protocol risk parameters and the projected position after an action.',
    actions: [
      { href: '/safety-check', label: 'Open Position Stress Test' },
      { href: '/platform/oracle-evidence', label: 'Inspect oracle evidence' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Lending assessment',
        title: 'See which inputs shape the position result.',
        cardColumns: 3,
        cards: [
          {
            title: 'Price inputs',
            description: 'Inspect supported collateral and debt price evidence.',
          },
          {
            title: 'Protocol context',
            description: 'Review available risk parameters for the selected lending profile.',
          },
          {
            title: 'Projected position',
            description:
              'Evaluate the proposed what-if values separately from observed account context.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Scope and responsibility',
        title: 'A position stress test is a scoped assessment.',
        callout: {
          eyebrow: 'Coverage',
          title: 'Results depend on the selected supported protocol profile.',
          description:
            'User-entered what-if values are distinct from an observed public position. An address read is contextual evidence and does not imply a complete account-risk analysis.',
        },
      },
    ],
    closing: {
      eyebrow: 'Lending',
      title: 'Inspect a supported lending position.',
      description:
        'Open the Position Stress Test to see its available inputs and assessment scope.',
      actions: [{ href: '/safety-check', label: 'Open Position Stress Test' }],
    },
  },
  perpetuals: {
    index: '05.2',
    eyebrow: 'Use cases / Perpetuals',
    title: 'Assess the market and margin inputs behind a perpetual order.',
    description:
      'Insight connects supported underlying-price evidence with declared leverage and venue-specific order context before an application decides whether to continue.',
    actions: [
      { href: '/decision-integrity#pre-trade', label: 'Explore pre-trade assessment' },
      { href: '/developers', label: 'Review integration paths' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Perpetual assessment',
        title: 'Keep the evidence and caller controls visible.',
        cardColumns: 3,
        cards: [
          {
            title: 'Underlying and margin inputs',
            description: 'Assess applicable price and margin evidence for reviewed profiles.',
          },
          {
            title: 'Declared leverage',
            description:
              'Carry the leverage values supplied by the application into the assessment context.',
          },
          {
            title: 'Order binding',
            description:
              'Check supported venue-specific order details without submitting an order.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Scope and responsibility',
        title: 'The assessment prepares a decision; your system owns the order.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Venue, asset, and order support is profile-specific.',
          description:
            'Caller limits remain visibly caller-owned. Insight does not sign or submit the order, and an assessment does not guarantee a safe or profitable outcome.',
        },
      },
    ],
    closing: {
      eyebrow: 'Perpetuals',
      title: 'Review a supported pre-trade path.',
      description: 'Check the current scope and connect a reviewed assessment to your own policy.',
      actions: [{ href: '/decision-integrity#pre-trade', label: 'Explore Decision Integrity' }],
    },
  },
  'dex-swaps': {
    index: '05.3',
    eyebrow: 'Use cases / DEX swaps',
    title: 'Review the evidence and route details behind a proposed swap.',
    description:
      'For reviewed swap flows, Insight can assess source and destination prices, quote quality, execution thresholds, and supported route details before an application decides what to do.',
    actions: [
      { href: '/decision-integrity#pre-trade', label: 'Explore pre-trade assessment' },
      { href: '/developers', label: 'Review integration paths' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Swap assessment',
        title: 'Understand the route and inputs being reviewed.',
        cardColumns: 3,
        cards: [
          {
            title: 'Source and destination',
            description: 'Review the price evidence relevant to both sides of the proposed swap.',
          },
          {
            title: 'Quote quality',
            description:
              'Inspect available venue quote and liquidity context for supported routes.',
          },
          {
            title: 'Execution thresholds',
            description:
              'Compare the proposal with explicit, caller-owned limits and supported call details.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Scope and responsibility',
        title: 'A reviewed route stays separate from execution.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Route, asset, and call support varies by reviewed profile.',
          description:
            'Insight returns an assessment or unsigned preparation data where supported. It does not submit the swap or guarantee execution quality.',
        },
      },
    ],
    closing: {
      eyebrow: 'DEX swaps',
      title: 'Bring a supported swap proposal into the review flow.',
      description: 'Check available route support before relying on an assessment.',
      actions: [{ href: '/decision-integrity#pre-trade', label: 'Explore Decision Integrity' }],
    },
  },
  'prediction-markets': {
    index: '05.4',
    eyebrow: 'Use cases / Prediction markets',
    title: 'Inspect supported market structure and quote context.',
    description:
      'Insight provides a limited, venue-specific market and quote check for reviewed prediction-market profiles.',
    actions: [
      { href: '/polymarket', label: 'Explore the limited beta' },
      { href: '/trust', label: 'Read assessment boundaries' },
    ],
    sections: [
      {
        index: '01',
        eyebrow: 'Limited beta',
        title: 'A narrower assessment with explicit market boundaries.',
        cardColumns: 3,
        cards: [
          {
            title: 'Market rules and lifecycle',
            description: 'Review available venue and market-resolution context.',
          },
          {
            title: 'Quotes and timing',
            description: 'Inspect available quote and resolution timing information.',
          },
          {
            title: 'Source evidence',
            description:
              'Use the domain-specific market sources available to the reviewed profile.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'What it does not claim',
        title: 'Market context is not an outcome prediction.',
        callout: {
          eyebrow: 'Assessment boundary',
          title: 'No implied oracle consensus or independent settlement verification.',
          description:
            'Insight does not determine event outcomes or probabilities. Assessments are limited to venue-declared exclusive groups and the available market-structure evidence.',
        },
      },
    ],
    closing: {
      eyebrow: 'Prediction markets / Limited Beta',
      title: 'Review the available venue-specific market context.',
      description: 'The product surface explains supported scope before an assessment begins.',
      actions: [{ href: '/polymarket', label: 'Explore prediction market tools' }],
    },
  },
};

export const DEVELOPERS_PAGE: MarketingPageContent = {
  index: '06',
  eyebrow: 'Developers',
  title: 'Bring oracle evidence and decision assessments into your workflow.',
  description:
    'Choose the interface that fits your system. REST, MCP, Guard SDK, and Agent Skills expose documented Insight capabilities without changing who owns the final decision.',
  actions: [
    { href: '/docs', label: 'Read the documentation' },
    { href: '/docs/api', label: 'Open API reference' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Integration paths',
      title: 'Start from the way your application works.',
      cardColumns: 4,
      cards: [
        {
          title: 'REST API',
          description: 'Request source prices, risk context, assessments, and supported evidence.',
          href: '/api',
          label: 'Explore REST API',
        },
        {
          title: 'AI / MCP',
          description: 'Expose documented Insight tools to MCP-compatible assistants and agents.',
          href: '/ai',
          label: 'Explore AI / MCP',
        },
        {
          title: 'Guard SDK',
          description:
            'Add reviewed pre-trade gates and receipt verification to TypeScript workflows.',
          href: '/sdk',
          label: 'Explore Guard SDK',
        },
        {
          title: 'Agent Skills',
          description:
            'Give compatible agents task-specific guidance for supported Insight workflows.',
          href: '/docs',
          label: 'Read integration docs',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Build sequence',
      title: 'Connect the evidence to your own decision owner.',
      flow: {
        label: 'Integration path',
        steps: [
          {
            title: 'Choose a workflow',
            description: 'Select the evidence or scenario assessment you need.',
          },
          {
            title: 'Review the contract',
            description: 'Read inputs, outputs, cost, and coverage constraints.',
          },
          {
            title: 'Integrate',
            description: 'Use REST, MCP, or the Guard SDK in your application.',
          },
          {
            title: 'Verify',
            description: 'Independently inspect supported evidence and signatures.',
          },
        ],
      },
      callout: {
        eyebrow: 'Integration boundary',
        title: 'Your application keeps its policy and execution authority.',
        description:
          'Insight returns assessment information and supported unsigned preparation data. Your signer, authorization policy, and transaction submission remain under your control.',
      },
    },
  ],
  closing: {
    eyebrow: 'Build with Insight',
    title: 'Start with a documented, reviewable integration.',
    description: 'Pick the workflow and interface that fit your application or agent.',
    actions: [
      { href: '/docs', label: 'Open developer docs' },
      { href: '/pricing', label: 'View Insight pricing' },
    ],
  },
};

export const TRUST_PAGE: MarketingPageContent = {
  index: '07',
  eyebrow: 'Trust',
  title: 'Know what an Insight assessment proves—and what it leaves to you.',
  description:
    'Review how evidence is assessed, how supported signed records can be checked, and which parts of the decision remain outside Insight’s claim.',
  actions: [
    { href: '/verify', label: 'Verify supported evidence' },
    { href: '/reputation', label: 'Review provider context' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Trust model',
      title: 'Separate observations, assessment, and verification.',
      cardColumns: 3,
      cards: [
        {
          title: 'Evidence and freshness',
          description: 'Inspect source observations, timestamps, coverage, and any disclosed gaps.',
          href: '/platform/oracle-evidence',
          label: 'Review Oracle Evidence',
        },
        {
          title: 'Assessment scope',
          description: 'Read the status, reasons, profile, and rules included in the result.',
          href: '/platform/decision-integrity',
          label: 'Review Decision Integrity',
        },
        {
          title: 'Independent verification',
          description: 'Check supported signed fields using independently confirmed key trust.',
          href: '/verify',
          label: 'Open verifier',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'Claim boundaries',
      title: 'A valid signature has a defined scope.',
      flow: {
        label: 'How to read evidence',
        steps: [
          {
            title: 'Identify the artifact',
            description: 'Confirm its schema and supported result family.',
          },
          { title: 'Check the signer', description: 'Establish key trust independently.' },
          {
            title: 'Verify signed fields',
            description: 'Check integrity and issuer for those fields.',
          },
          {
            title: 'Review source claims',
            description: 'Assess underlying observations and coverage separately.',
          },
        ],
      },
      callout: {
        eyebrow: 'Important boundary',
        title: 'A signature does not prove price correctness or economic safety.',
        description:
          'Signing depends on availability. An assessment signature does not reproduce every risk rule or establish independent pre-execution timestamp evidence.',
      },
    },
  ],
  closing: {
    eyebrow: 'Trust and verification',
    title: 'Inspect the artifact and its scope directly.',
    description:
      'Use the verifier for supported evidence and read the applicable verification limits.',
    actions: [
      { href: '/verify', label: 'Open evidence verifier' },
      { href: '/docs', label: 'Read technical documentation' },
    ],
  },
};
