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
  id?: string;
  description?: string;
  cards?: readonly MarketingCardItem[];
  cardColumns?: 2 | 3 | 4;
  flow?: {
    label: string;
    steps: readonly MarketingStepItem[];
  };
  callout?: MarketingCalloutContent;
}

export interface ScenarioAssessmentShowcaseContent {
  id: string;
  eyebrow: string;
  title: string;
  description: string;
  exampleName: string;
  request: readonly {
    label: string;
    value: string;
    source: 'Caller input' | 'Reviewed profile';
  }[];
  evidence: readonly {
    label: string;
    value: string;
    detail: string;
  }[];
  checks: readonly {
    label: string;
    status: 'PASS' | 'CAUTION' | 'BLOCK' | 'REVIEWED';
    detail: string;
  }[];
  result: {
    verdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
    summary: string;
    reason: string;
  };
  notice: string;
}

export interface MarketingPageContent {
  index: string;
  eyebrow: string;
  title: string;
  description: string;
  actions: readonly MarketingAction[];
  showcase?: ScenarioAssessmentShowcaseContent;
  sections: readonly MarketingSectionContent[];
  closing: {
    eyebrow: string;
    title: string;
    description: string;
    actions: readonly MarketingAction[];
  };
}

export const SOLUTIONS_PAGE: MarketingPageContent = {
  index: '01',
  eyebrow: 'Solutions',
  title: 'See the evidence behind four kinds of DeFi decisions.',
  description:
    'Insight connects oracle observations, protocol and market context, and proposed-action details to scoped assessments for lending, perpetuals, DEX swaps, and prediction markets. Results show which inputs were available and where each check stops.',
  actions: [
    { href: '/solutions', label: 'Explore the four scenarios' },
    { href: '/developers', label: 'Explore developer integrations' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Decision scenarios',
      title: 'Start with the decision you need to review.',
      cardColumns: 2,
      cards: [
        {
          title: 'Lending',
          description:
            'Review collateral and debt price inputs, supported protocol parameters, and a projected position after a proposed action.',
          href: '/solutions/lending',
          label: 'Explore lending',
        },
        {
          title: 'Perpetuals',
          description:
            'Assess supported underlying and margin inputs, caller-declared leverage, and venue-specific order details.',
          href: '/solutions/perpetuals',
          label: 'Explore perpetuals',
        },
        {
          title: 'DEX swaps',
          description:
            'Review source and destination price evidence, venue quote quality, caller thresholds, and supported route details.',
          href: '/solutions/dex-swaps',
          label: 'Explore DEX swaps',
        },
        {
          title: 'Prediction markets',
          description:
            'Inspect venue-specific market rules, lifecycle, and quote context within a limited beta scope.',
          href: '/solutions/prediction-markets',
          label: 'Explore prediction markets',
          badge: 'Limited Beta',
        },
      ],
    },
    {
      index: '02',
      eyebrow: 'How Insight fits',
      title: 'Follow a consistent review path with scenario-specific checks.',
      flow: {
        label: 'Evidence to assessment',
        steps: [
          {
            title: 'Define context',
            description: 'Select a supported market, venue, protocol, and proposed action.',
          },
          {
            title: 'Inspect evidence',
            description: 'Review available sources, observations, and relevant market inputs.',
          },
          {
            title: 'Run scoped checks',
            description: 'Evaluate only the checks supported by the selected profile.',
          },
          {
            title: 'Review and decide',
            description:
              'Read status, reasons, evidence, and scope; your system owns the next step.',
          },
        ],
      },
      callout: {
        eyebrow: 'Support boundary',
        title: 'Coverage follows the supported profile.',
        description:
          'Available assets, venues, chains, routes, and protocol profiles vary. Insight provides an assessment, not transaction authorization or execution; a PASS does not guarantee price correctness, economic safety, or profit.',
      },
    },
  ],
  closing: {
    eyebrow: 'Use Insight in your workflow',
    title: 'Bring reviewable evidence into your decision flow.',
    description:
      'Choose a supported scenario, then connect its evidence and assessment through REST, MCP, or the Guard SDK.',
    actions: [
      { href: '/developers', label: 'Explore developer integrations' },
      { href: '/docs/api', label: 'Read the API reference' },
    ],
  },
};

export const SCENARIO_PAGES: Record<string, MarketingPageContent> = {
  lending: {
    index: '01.1',
    eyebrow: 'Solutions / Lending',
    title: 'See what a proposed borrow does to the risk picture.',
    description:
      'Insight assesses collateral and loan oracle legs separately, reads supported market risk parameters, and checks the post-action values your application declares. The page shows which parts are evidence and which are assumptions.',
    actions: [
      { href: '#assessment-example', label: 'See a lending assessment' },
      { href: '/docs/api', label: 'View developer documentation' },
    ],
    showcase: {
      id: 'assessment-example',
      eyebrow: 'Lending assessment walkthrough',
      title: 'One borrow proposal, split into evidence and assumptions.',
      description:
        'A fixed Aave V3 example shows how a WETH-collateral / USDC-loan check keeps caller-declared position values separate from oracle and market evidence.',
      exampleName: 'Fixed validation example · not live',
      request: [
        { label: 'Market', value: 'Aave V3 · Base', source: 'Reviewed profile' },
        { label: 'Action', value: 'Borrow USDC against WETH', source: 'Caller input' },
        { label: 'Collateral value', value: '$10,000', source: 'Caller input' },
        { label: 'Post-action debt value', value: '$7,400', source: 'Caller input' },
      ],
      evidence: [
        { label: 'Collateral oracle', value: 'PASS', detail: 'WETH price leg' },
        { label: 'Loan oracle', value: 'CAUTION', detail: 'USDC price leg needs review' },
        { label: 'Market parameters', value: '80% / 83%', detail: 'Maximum LTV / liquidation LTV' },
        {
          label: 'Projected position',
          value: '74% LTV',
          detail: '10.8% liquidation buffer in this fixture',
        },
      ],
      checks: [
        {
          label: 'Declared post-action LTV',
          status: 'PASS',
          detail: '74% against the selected market’s 80% maximum',
        },
        {
          label: 'Oracle integrity',
          status: 'CAUTION',
          detail: 'The loan-asset price leg requires review',
        },
        {
          label: 'Transaction authority',
          status: 'REVIEWED',
          detail: 'No signing, submission, or authorization',
        },
      ],
      result: {
        verdict: 'CAUTION',
        summary: 'The price evidence needs review before your policy proceeds.',
        reason:
          'The result names the cautious loan-oracle leg; the declared debt value is not presented as an observed account fact.',
      },
      notice:
        'Fixed validation fixture, not live account or price data. Values illustrate the response shape; production requests are evaluated against their own evidence.',
    },
    sections: [
      {
        index: '01',
        eyebrow: 'What the lending guard checks',
        title: 'The result separates asset evidence from position math.',
        cardColumns: 2,
        cards: [
          {
            title: 'Two independent oracle legs',
            description:
              'Collateral and loan assets are assessed separately. One healthy price cannot hide a problem in the other leg; each verdict and its evidence remain visible.',
          },
          {
            title: 'Parameters from the selected market',
            description:
              'For supported profiles, Insight reads the market risk parameters and identifies their source. If a required live parameter cannot be established, the check fails closed rather than treating a default as live.',
          },
          {
            title: 'Caller-declared post-action values',
            description:
              'The application supplies proposed collateral and debt values. Insight calculates LTV and buffer from those values; it labels them as caller inputs, not observed wallet state.',
          },
          {
            title: 'Exact-call evidence on reviewed Base profiles',
            description:
              'A separate path can bind an assessment to one unsigned direct supply or borrow call and produce a verifiable decision when signing is configured. It still does not authorize or send the call.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'From proposal to review',
        title: 'A lending check ends with a reasoned handoff to your policy.',
        flow: {
          label: 'Lending guard',
          steps: [
            {
              title: 'Bind the market',
              description:
                'Select the supported chain, protocol, market, collateral, and loan assets.',
            },
            {
              title: 'Declare the proposed position',
              description:
                'Supply the action and post-action USD values your application wants checked.',
            },
            {
              title: 'Read both price legs and market limits',
              description:
                'Inspect separate oracle results and the selected market’s parameter source.',
            },
            {
              title: 'Apply your lending policy',
              description: 'Use the verdict and reasons; your application owns the next action.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Representative reviewed profiles',
        title: 'A market ID matters when protocol risk is market-specific.',
        description:
          'These examples show why the page names the profile being checked. They are representative entries, not a claim that every market or asset is supported.',
        cardColumns: 2,
        cards: [
          {
            eyebrow: 'Base · Aave V3',
            title: 'Separate WETH and USDC price checks',
            description:
              'The guard reads the selected Aave market parameters and checks caller-declared borrow values. An exact-call option can bind a reviewed direct supply or borrow call.',
          },
          {
            eyebrow: 'Base · Morpho Blue',
            title: 'Require the exact market ID',
            description:
              'The market ID binds collateral, loan token, oracle, and LLTV. Insight rejects symbols that do not match the resolved market instead of guessing its risk parameters.',
          },
          {
            eyebrow: 'Base · Compound V3',
            title: 'Use the selected Comet market factors',
            description:
              'The assessment uses the resolved market factors and oracle identity for the selected Compound V3 market.',
          },
          {
            eyebrow: 'Base · Moonwell',
            title: 'Resolve the reviewed market factor',
            description:
              'The profile binds the collateral asset and market oracle; unavailable or unsupported parameters remain out of scope.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'Treat a position check as one input to account risk.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'A guard result is not a complete account-risk model.',
          description:
            'Coverage depends on the selected protocol and market. Caller-declared what-if values are not chain-observed facts; an address read may not capture every position or risk factor. Insight reports evidence and checks, but does not authorize or execute a lending action.',
          action: { href: '/coverage', label: 'Review coverage and evidence' },
        },
      },
    ],
    closing: {
      eyebrow: 'Lending',
      title: 'Make lending decisions easier to explain and audit.',
      description:
        'Connect the lending guard, price evidence, market parameters, and reason codes to the policy your application owns.',
      actions: [
        { href: '/docs/api', label: 'See API request and response contracts' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  perpetuals: {
    index: '01.2',
    eyebrow: 'Solutions / Perpetuals',
    title: 'Check the price legs and leverage behind a perpetual order.',
    description:
      'Insight assesses underlying and margin prices separately, compares caller-declared size and margin with the selected market’s reviewed leverage cap, and returns the checks and reasons your order policy needs.',
    actions: [
      { href: '#assessment-example', label: 'See a perpetual assessment' },
      { href: '/docs/api', label: 'View developer documentation' },
    ],
    showcase: {
      id: 'assessment-example',
      eyebrow: 'Perpetual assessment walkthrough',
      title: 'An ETH long proposal with explicit leverage math.',
      description:
        'This fixed Base Synthetix example shows how declared size and margin become effective leverage, while underlying and margin oracle legs remain separate.',
      exampleName: 'Fixed validation example · not live',
      request: [
        { label: 'Market profile', value: 'Synthetix Perps V3 · Base', source: 'Reviewed profile' },
        { label: 'Action', value: 'Open ETH long', source: 'Caller input' },
        { label: 'Declared position size', value: '$25,000', source: 'Caller input' },
        { label: 'Declared margin value', value: '$5,000 USDC', source: 'Caller input' },
      ],
      evidence: [
        { label: 'Underlying oracle', value: 'PASS', detail: 'ETH price leg' },
        { label: 'Margin oracle', value: 'PASS', detail: 'USDC price leg' },
        {
          label: 'Effective leverage',
          value: '5×',
          detail: 'Calculated from declared size and margin',
        },
        { label: 'Reviewed market cap', value: '25×', detail: 'Selected ETH market profile' },
      ],
      checks: [
        {
          label: 'Leverage against profile cap',
          status: 'PASS',
          detail: '5× effective leverage against a 25× reviewed cap',
        },
        {
          label: 'Oracle integrity',
          status: 'PASS',
          detail: 'Both price legs pass in this fixed example',
        },
        {
          label: 'Order submission',
          status: 'REVIEWED',
          detail: 'Not performed by Insight',
        },
      ],
      result: {
        verdict: 'ALLOW',
        summary: 'The reviewed checks pass for this declared proposal.',
        reason:
          'ALLOW describes this fixed assessment scope. Your order policy and user authorization still control what happens next.',
      },
      notice:
        'Fixed validation fixture, not live prices, an account position, or an order recommendation.',
    },
    sections: [
      {
        index: '01',
        eyebrow: 'What the perp guard checks',
        title: 'Keep observed prices separate from declared order intent.',
        cardColumns: 2,
        cards: [
          {
            title: 'Underlying and margin oracle legs',
            description:
              'The response reports the underlying and margin checks separately, so a clean underlying price cannot mask an unsafe margin-asset input.',
          },
          {
            title: 'Declared size, margin, and leverage',
            description:
              'Insight derives effective leverage from caller-supplied USD size and margin values, then compares it with the selected market profile.',
          },
          {
            title: 'Market-specific caps',
            description:
              'Reviewed profiles can reject a proposal at the market cap or raise a caution near it. The cap belongs to the selected profile, not a universal leverage rule.',
          },
          {
            title: 'Optional liquidity context',
            description:
              'Where supported and requested, the Base ETH profile can attach spot/TWAP and declared-size impact evidence. It is disclosed context, not oracle consensus.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'From intent to review',
        title: 'Check the proposal before your own order policy runs.',
        flow: {
          label: 'Perpetual guard',
          steps: [
            {
              title: 'Select a reviewed market',
              description: 'Bind the venue, instrument, margin asset, and market profile.',
            },
            {
              title: 'Declare size and margin',
              description: 'Supply post-action USD values and supported order details.',
            },
            {
              title: 'Inspect both price legs and the cap',
              description: 'Read each oracle result, the leverage calculation, and the reasons.',
            },
            {
              title: 'Apply your policy',
              description:
                'Your system decides whether to continue or request a different proposal.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Representative reviewed profiles',
        title: 'The available order checks depend on the venue profile.',
        cardColumns: 2,
        cards: [
          {
            eyebrow: 'Base · Synthetix Perps V3',
            title: 'Reviewed markets with USDC margin',
            description:
              'The reviewed set includes BTC, ETH, SOL, XRP, DOGE, and PEPE. The guard evaluates declared size and margin against the selected market cap.',
          },
          {
            eyebrow: 'Hyperliquid',
            title: 'IOC preflight for BTC, ETH, or HYPE',
            description:
              'The preflight checks live asset metadata, lot and tick rules, caller notional caps, mark-oracle deviation, and displayed L2 fill/impact bounds. It returns a short-expiry unsigned envelope only when every gate passes.',
          },
          {
            eyebrow: 'After a Hyperliquid order',
            title: 'Compare the venue order and fills with expected intent',
            description:
              'A separate read-only observation compares public order and bounded fill records with the expected client-order intent. It is not an Insight signature or submission receipt.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'Keep the venue’s execution model under its own authority.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'A market guard does not reproduce every venue’s liquidation engine.',
          description:
            'Venue, asset, and order support is profile-specific. The Base risk check does not model the venue’s mark-price or liquidation engine; Hyperliquid preflight has its own documented bounds. Insight never receives keys, signs, or submits an order.',
          action: { href: '/coverage', label: 'Review coverage and evidence' },
        },
      },
    ],
    closing: {
      eyebrow: 'Perpetuals',
      title: 'Make order policy easier to explain and audit.',
      description:
        'Connect venue-specific price checks, reasons, and optional execution observation to your own order workflow.',
      actions: [
        { href: '/docs/api', label: 'See API request and response contracts' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  'dex-swaps': {
    index: '01.3',
    eyebrow: 'Solutions / DEX swaps',
    title: 'See exactly what stands between a quote and a user signature.',
    description:
      'For reviewed direct routes, Insight pins a fresh quote, checks both asset-price inputs and caller limits, decodes the exact router call, and returns unsigned calls only when the configured checks allow it.',
    actions: [
      { href: '#assessment-example', label: 'See a guarded swap example' },
      { href: '/docs/api', label: 'View developer documentation' },
    ],
    showcase: {
      id: 'assessment-example',
      eyebrow: 'DEX swap walkthrough',
      title: 'A reviewed WETH → USDC route, down to its minimum output.',
      description:
        'This fixed Base Aerodrome example shows how a pinned quote, both asset-price checks, caller limits, and the exact router call are reviewed before a user signs.',
      exampleName: 'Fixed validation example · not live',
      request: [
        {
          label: 'Route profile',
          value: 'Base · Aerodrome Slipstream · WETH/USDC CL100',
          source: 'Reviewed profile',
        },
        { label: 'Input amount', value: '1.25 WETH', source: 'Caller input' },
        { label: 'Maximum slippage', value: '50 bps', source: 'Caller input' },
        { label: 'Quote age limit', value: '60 seconds', source: 'Caller input' },
      ],
      evidence: [
        { label: 'Pinned route quote', value: '2,500 USDC', detail: 'Example quote for 1.25 WETH' },
        {
          label: 'Quote freshness',
          value: '2 seconds',
          detail: 'At assessment time in the fixture',
        },
        { label: 'Price impact', value: '6 bps', detail: 'Against a 25 bps caller limit' },
        { label: 'TWAP deviation', value: '5 bps', detail: 'Against a 25 bps caller limit' },
      ],
      checks: [
        {
          label: 'Source and destination prices',
          status: 'PASS',
          detail: 'WETH and USDC are checked as separate price legs',
        },
        {
          label: 'Minimum output',
          status: 'PASS',
          detail: '2,487.5 USDC after the configured slippage bound',
        },
        {
          label: 'Call shape and route',
          status: 'PASS',
          detail: 'Reviewed direct-router profile; exact calldata is decoded',
        },
      ],
      result: {
        verdict: 'ALLOW',
        summary: 'The fixed example returns the exact unsigned approval and swap calls for review.',
        reason:
          'ALLOW is a scoped pre-signing result. The wallet still shows the calls and requests user confirmation; Insight does not sign or broadcast them.',
      },
      notice:
        'Fixed validation fixture, not a live quote. Production requests fetch a fresh quote and are reassessed; these sample calls must never be reused.',
    },
    sections: [
      {
        index: '01',
        eyebrow: 'What the swap guard checks',
        title: 'The route is checked as a specific call, not an abstract trade.',
        cardColumns: 2,
        cards: [
          {
            title: 'Both sides of the quote',
            description:
              'The guard checks the asset being sold and the asset being received against supported price evidence. An agent-provided output price does not replace the independent destination reference.',
          },
          {
            title: 'Fresh pinned quote and route identity',
            description:
              'The quote is fetched for a reviewed venue profile. Router, pool, and contract identity are rechecked before the exact call is decoded.',
          },
          {
            title: 'Caller-owned limits',
            description:
              'Maximum slippage, price impact, TWAP deviation, reference deviation, quote age, recipient, and deadline are checked against the request and profile.',
          },
          {
            title: 'No calls on CAUTION or BLOCK',
            description:
              'Only ALLOW includes exact unsigned approval and swap calls. CAUTION and BLOCK suppress the calls, so a client cannot mistake a warning for permission to sign.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'Before and after the wallet action',
        title: 'Prepare the exact call, then reconcile what actually settled.',
        flow: {
          label: 'Agent Swap Guard',
          steps: [
            {
              title: 'Select a reviewed direct route',
              description: 'Choose one supported Base or BNB profile and direction.',
            },
            {
              title: 'Fetch and bind a fresh quote',
              description: 'Bind route, amount, recipient, deadline, quote, and both price inputs.',
            },
            {
              title: 'Review exact unsigned calls',
              description:
                'Inspect approval and swap calldata; your wallet requests confirmation and signs.',
            },
            {
              title: 'Close with settlement evidence',
              description:
                'After execution, compare the transaction with the decision and reconcile the fill against the guarded quote.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Reviewed route profiles',
        title: 'Coverage is intentionally narrow and exact.',
        cardColumns: 2,
        cards: [
          {
            eyebrow: 'Base · Aerodrome Slipstream',
            title: 'WETH/USDC CL100 and USDC/USDT CL1',
            description:
              'Reviewed single-hop lanes bind a specific pool and contract set. Both listed pairs support their reviewed directions.',
          },
          {
            eyebrow: 'Base · PancakeSwap V3',
            title: 'USDC/USDT · 0.01% fee tier',
            description:
              'The fee tier and direct-router call shape are decoded and checked against the reviewed deployment.',
          },
          {
            eyebrow: 'BNB Smart Chain · PancakeSwap V3',
            title: 'USDT/USDC and USDT/WBNB · 0.01%',
            description:
              'The BNB profile binds its chain and deployment. A Base call or arbitrary aggregator route is not interchangeable.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'Scope and responsibility',
        title: 'Insight prepares and verifies evidence; your wallet executes.',
        callout: {
          eyebrow: 'Support boundary',
          title: 'Insight does not route, sign, or broadcast the swap.',
          description:
            'Guarded swaps admit reviewed exact-call profiles, not arbitrary aggregator routes or smart-account UserOperations. Insight returns unsigned preparation data and can verify settlement evidence after execution; your wallet signs and submits. The evidence is not transaction authority or a guarantee of execution quality.',
          action: { href: '/coverage', label: 'Review coverage and evidence' },
        },
      },
    ],
    closing: {
      eyebrow: 'DEX swaps',
      title: 'Make a swap decision auditable from quote to fill.',
      description:
        'Use a reviewed pre-signing guard and preserve the post-settlement comparison in your own workflow.',
      actions: [
        { href: '/docs/api', label: 'See API request and response contracts' },
        { href: '/developers', label: 'Explore developer integrations' },
      ],
    },
  },
  'prediction-markets': {
    index: '01.4',
    eyebrow: 'Solutions / Prediction markets · Limited Beta',
    title: 'Inspect the market record without mistaking a quote for a forecast.',
    description:
      'In limited beta, Insight binds a supported venue and market, reads published rules and lifecycle fields, and checks available outcome quotes and timing. The result describes venue data; it does not predict the event.',
    actions: [
      { href: '#assessment-example', label: 'See a market assessment' },
      { href: '/trust', label: 'View the assessment boundaries' },
    ],
    showcase: {
      id: 'assessment-example',
      eyebrow: 'Prediction market walkthrough · Limited Beta',
      title: 'A Polymarket check shows rules, order book, and timing separately.',
      description:
        'This fixed example distinguishes a venue-reported outcome price from an executable order-book ask, while keeping the market’s resolution source and time window visible.',
      exampleName: 'Fixed validation example · not live',
      request: [
        { label: 'Venue', value: 'Polymarket · mainnet', source: 'Reviewed profile' },
        { label: 'Market', value: 'Bitcoin Up or Down · 5-minute window', source: 'Caller input' },
        { label: 'Selected outcome', value: 'Up', source: 'Caller input' },
        { label: 'Market action', value: 'Buy Up', source: 'Caller input' },
      ],
      evidence: [
        {
          label: 'Venue-reported outcome price',
          value: '0.52',
          detail: 'Market metadata; not an Insight forecast',
        },
        {
          label: 'Executable best ask',
          value: '0.53 · size 8',
          detail: 'Selected outcome order book',
        },
        {
          label: 'Resolution context',
          value: 'Chainlink stream',
          detail: 'Venue-declared source · 240 seconds remaining in this fixture',
        },
      ],
      checks: [
        {
          label: 'Market lifecycle',
          status: 'PASS',
          detail: 'Open market and supported resolution window in this example',
        },
        {
          label: 'Executable quote',
          status: 'PASS',
          detail: 'Selected outcome has a fresh ask and displayed size',
        },
        {
          label: 'Event outcome',
          status: 'REVIEWED',
          detail: 'Not predicted or independently determined by Insight',
        },
      ],
      result: {
        verdict: 'ALLOW',
        summary: 'The supported market and quote checks pass in this fixed example.',
        reason:
          'The result is scoped to venue structure, the selected outcome quote, and timing. It is not a probability recommendation or settlement decision.',
      },
      notice:
        'Fixed validation fixture, not a current market or live probability. Actual quotes and time to resolution change continuously.',
    },
    sections: [
      {
        index: '01',
        eyebrow: 'What the market check evaluates',
        title: 'Separate market facts, executable quotes, and unknowns.',
        cardColumns: 2,
        cards: [
          {
            title: 'Identity, rules, and resolution source',
            description:
              'The check binds venue and market identifiers, reads available market rules and resolution metadata, and flags lifecycle or source information it cannot verify.',
          },
          {
            title: 'Selected outcome and order-book quote',
            description:
              'Where a venue exposes a book, the selected outcome’s venue price remains distinct from executable bid/ask and displayed size.',
          },
          {
            title: 'Timing and lifecycle',
            description:
              'Available checks include open/closed state, quote freshness, time to close or resolution, and whether the market window matches its identifier.',
          },
          {
            title: 'Venue quote, not forecast',
            description:
              'A quoted outcome price is a venue market observation. Insight does not turn it into an independent event probability or recommendation.',
          },
        ],
      },
      {
        index: '02',
        eyebrow: 'From market ID to evidence',
        title: 'Follow the venue data that supports the result.',
        flow: {
          label: 'Limited-beta market check',
          steps: [
            {
              title: 'Select the supported venue and market',
              description: 'Bind venue identifier, market identifier, and supported market type.',
            },
            {
              title: 'Read the rules and lifecycle',
              description:
                'Inspect the venue-published resolution source, status, and timing fields.',
            },
            {
              title: 'Inspect outcome quotes',
              description:
                'Compare the venue-reported price with available executable book context.',
            },
            {
              title: 'Read the scope and unknowns',
              description:
                'Use the result only for the market profile and fields the venue exposed.',
            },
          ],
        },
      },
      {
        index: '03',
        eyebrow: 'Limited-beta venue coverage',
        title: 'The same result label can cover different venue data.',
        cardColumns: 2,
        cards: [
          {
            eyebrow: 'Polymarket',
            title: 'Market metadata plus executable outcome book',
            description:
              'Supported checks can compare the stated resolution source and lifecycle with the selected outcome’s venue price, book quote, size, and remaining window.',
          },
          {
            eyebrow: 'Kalshi · read-only',
            title: 'Published rules, lifecycle, and quote context',
            description:
              'Insight reads supported Kalshi market data; this integration does not submit orders or perform write actions.',
          },
          {
            eyebrow: 'Hyperliquid HIP-4',
            title: 'Supported outcome-market structure',
            description:
              'The limited-beta profile identifies a supported outcome market and its available quote and lifecycle evidence; settlement truth remains outside the check.',
          },
        ],
      },
      {
        index: '04',
        eyebrow: 'What it does not claim',
        title: 'A market check is not an event forecast or settlement verdict.',
        callout: {
          eyebrow: 'Assessment boundary',
          title: 'Insight does not predict the event or decide its final outcome.',
          description:
            'This limited beta is venue-specific. Insight does not establish event truth, produce an independent event probability, create oracle consensus, or determine final settlement. Kalshi support is read-only; use the venue’s published rules and final record.',
          action: { href: '/coverage', label: 'Review coverage and evidence' },
        },
      },
    ],
    closing: {
      eyebrow: 'Prediction markets / Limited Beta',
      title: 'Integrate market evidence without overstating what it proves.',
      description:
        'Use venue rules, lifecycle, quote, and timing as scoped inputs to the policy your application owns.',
      actions: [
        { href: '/docs/api', label: 'See API request and response contracts' },
        { href: '/trust', label: 'Read the trust model' },
      ],
    },
  },
};

export const DEVELOPERS_PAGE: MarketingPageContent = {
  index: '02',
  eyebrow: 'Developers',
  title: 'Connect Insight to the way your team builds.',
  description:
    'Use the REST API, MCP, Guard SDK, or Agent Skills to work with oracle evidence and supported assessments. Keep policy, authorization, and execution in the system you control.',
  actions: [
    { href: '/docs', label: 'Read the documentation' },
    { href: '/docs/api', label: 'Open API reference' },
  ],
  sections: [
    {
      index: '01',
      eyebrow: 'Integration paths',
      title: 'Choose an integration surface.',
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
            'Give compatible agents task-specific guidance for supported lending, perps, swap, and safety checks.',
          href: '/developers#agent-skills',
          label: 'Explore Agent Skills',
        },
      ],
    },
    {
      index: '02',
      id: 'agent-skills',
      eyebrow: 'Agent Skills',
      title: 'Give agents a clearer path through supported checks.',
      description:
        'Downloadable skill packages include workflow guidance and an MCP connection configuration. They help an agent use Insight; they do not grant decision or transaction authority.',
      cardColumns: 2,
      cards: [
        {
          title: 'Pre-trade safety',
          description:
            'A general guide for supported checks, with a no-cost connection discovery example.',
          href: '/downloads/insight-pre-trade-safety-skill-v0.2.0.zip',
          label: 'Download skill package',
          download: true,
        },
        {
          title: 'Lending guard',
          description: 'A lending-focused guide for supported protocol and position workflows.',
          href: '/downloads/insight-lending-guard-skill-v0.1.0.zip',
          label: 'Download skill package',
          download: true,
        },
        {
          title: 'Perpetual guard',
          description:
            'Profile-specific packages cover supported Base, Hyperliquid, and Solana workflows.',
          href: '/downloads/insight-hyperliquid-perp-guard-skill-v0.1.0.zip',
          label: 'Download example package',
          download: true,
        },
        {
          title: 'Swap guard',
          description:
            'Profile-specific packages cover supported Base, BNB Chain, and Solana swap workflows.',
          href: '/downloads/insight-agent-swap-guard-skill-v0.1.0.zip',
          label: 'Download example package',
          download: true,
        },
      ],
      callout: {
        eyebrow: 'Package library',
        title: 'Explore all scenario-specific skill packages.',
        description:
          'Additional packages are available for the listed chain, venue, and protocol profiles. Read each package before enabling it in an agent.',
        action: {
          href: 'https://github.com/imokokok/Insight/tree/main/skills',
          label: 'Browse skills on GitHub',
        },
      },
    },
    {
      index: '03',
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
    title: 'Start with the interface that fits your workflow.',
    description: 'Pick the workflow and interface that fit your application or agent.',
    actions: [
      { href: '/docs', label: 'Open developer docs' },
      { href: '/pricing', label: 'View Insight pricing' },
    ],
  },
};

export const TRUST_PAGE: MarketingPageContent = {
  index: '03',
  eyebrow: 'Trust',
  title: 'Know what an Insight assessment proves—and what it leaves to you.',
  description:
    'Review how evidence is assessed, how supported signed records can be checked, and which parts of the decision remain outside Insight’s claim.',
  actions: [
    { href: '/verify', label: 'Verify supported evidence' },
    { href: '/docs#methodology', label: 'Read the methodology' },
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
        },
        {
          title: 'Assessment scope',
          description: 'Read the status, reasons, profile, and rules included in the result.',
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
