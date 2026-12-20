# Insight product positioning

## Core

**Oracle transparency and risk intelligence for DeFi.**

Insight makes oracle observations, source reliability, and the risks of relying on a price inspectable. It connects cross-source comparison, deviation, freshness, source independence, and protocol exposure to explainable assessments and portable signed evidence when signing is available.

Its product path is **oracle observations → transparency → risk assessment → decision-input integrity → verifiable evidence**. Protocol teams, operators, developers, and AI agents can use these capabilities independently of PriorSeal. Pre-trade checks and agent workflows apply the same assessment method to the decision inputs of onchain actions; oracle observations remain the primary evidence base behind them.

中文：**预言机透明度与风险情报，让价格背后的来源和使用风险可见、可判断，并保留可验证的评估证据。**

**Capability layer.** The method — **multi-source assessment → signed evidence → independent re-verification** — does not depend on the oracle domain. In agent contexts the same method is offered as **decision-input integrity**: before an agent acts on a price, Insight evaluates whether that price can be trusted and returns a signed verdict that a third party can re-verify offline. Oracle feeds are the first and deepest assessment domain, not the boundary of the capability.

中文：**能力层。** 评估方法——多源评估 → 签名证据 → 独立复核——不依赖预言机数据域。在 agent 语境中，同一方法以"决策输入完整性"形态提供：在 agent 依据某个价格行动之前，评估该价格是否可信，并返回可离线独立复核的签名 verdict。预言机是第一个也是目前最深的评估域，不是能力的边界。

## Product structure: shared core, four scenario modules

Insight is one oracle-risk-intelligence product organized around four current scenario modules: lending, perpetuals, DEX swaps, and prediction markets. The modules share one assessment and evidence foundation while applying their own reviewed data adapters, policies, and claim boundaries.

The product hierarchy is:

1. **Shared foundation:** collect and normalize oracle or market evidence; assess applicable provenance, freshness, source independence, cross-source consistency, and scenario risks; produce explainable results and optional signed evidence.
2. **Scenario modules:** apply reviewed, domain-specific rules for lending, perpetuals, swaps, and prediction markets, as detailed below.
3. **Cross-scenario capabilities:** Independent evidence verification supports review of supported assessments and execution evidence.
4. **Delivery channels:** the website, REST API, MCP, Guard SDK, and Agent Skills expose documented capabilities. They are access and integration surfaces, not additional scenario products.

| Scenario           | Assessment focus                                                                                                   | Relationship to the core                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Lending            | Oracle-dependent collateral and debt inputs, protocol risk parameters, and the projected position after an action. | Direct use of oracle integrity and decision-input assessment.                                                                    |
| Perpetuals         | Underlying and margin inputs, declared leverage, and supported order bindings.                                     | Direct use of oracle integrity, with venue-specific policy and evidence.                                                         |
| DEX swaps          | Source and destination prices, venue quote quality, execution thresholds, and supported exact-call details.        | Direct use of oracle integrity extended to a concrete swap proposal.                                                             |
| Prediction markets | Market rules and lifecycle, quotes, resolution timing, and available source evidence.                              | Extends the assessment-and-evidence method beyond oracle consensus; it does not determine event outcomes or their probabilities. |

The shared capability path is **evidence collection and normalization → freshness, provenance, and consistency checks → scenario-specific policy → explainable assessment → optional signed evidence and independent verification**. Oracle assessment remains the deepest shared data capability. Prediction-market evidence uses domain-specific market and resolution sources rather than treating every market as an oracle-consensus problem. Coverage and exact-action support remain limited to reviewed profiles.

### Telegram bot product contract

The Telegram bot is a fast, read-only entry point into Insight's four scenario modules. It must carry the assessment to the user's actual choice: identify the proposed position, order, swap, market/outcome/side, or venue-declared exclusive group; collect only critical missing inputs; show the decision status, reasons, evidence time, input basis, and scope; then return the signed report when available. It does not authorize or execute the action.

- Give lending, perpetuals, DEX swaps, and prediction markets equal priority on the home screen. Mark prediction markets as **Limited Beta** while keeping the entry visible; each scenario explains its supported scope and data boundaries before the user starts, and an unavailable form must say that no assessment began.
- Keep chat interaction to no more than one or two critical follow-ups. Send structured numeric inputs and optional public-account reads to the Mini App. Required values remain blank until the user enters them; missing critical fields return **unable to assess** and never receive silent defaults.
- Show the credit cost and confirmation before fetching assessment data. Retain a charge only after the signed result passes trust and request-binding verification and the report is delivered; reconcile or reverse a charge when trusted delivery fails.
- Lending results distinguish user-entered what-if values from an observed public position. Observing an address is contextual evidence and does not imply a complete account-risk analysis.
- Perpetual and swap checks stay within reviewed venue, asset, and route profiles. Caller limits remain visibly user-owned and separate from Insight's checks. The bot never submits an order or swap.
- Prediction markets remain a shallower, venue-specific **market structure and quote check**. Assess only venue-declared exclusive groups as groups; do not imply oracle consensus, outcome probability, or independent settlement verification.
- Attach the signed report privately. A share card carries only a fixed-schema signed receipt and links to its public verifier plus a deep link back to the matching bot scenario. The public verifier uses a schema-pinned EIP-712 verifier for each result family and states that it cannot inspect the private report or make the market claims listed above. Referral measurement records only the first private-chat entry source category, not the sharer or original message.
- Provide private-chat assessment history with only the scenario, verdict, and signed receipt link, retained for at most 30 days and 100 records per user. Offer one-time reminders only after the user opts in, at one or seven days; cap them at five pending reminders per user, retain their scenario and send time for up to 30 days, and never fetch data, run an assessment, or charge credits automatically.

Treat launch readiness as per-scenario and per-profile acceptance, not one undifferentiated “TG bot ready” flag. Before widening access, confirm the live web and bot release SHAs, then walk the private-chat flow through missing/invalid fields, source failures and stale quotes, insufficient credits, expired confirmations, delivery/refund behavior, signature/key trust, and shared receipt verification. After release, validate that intended users understand the scope and return to the workflow; implementation alone does not prove adoption or buyer demand.

## Pre-Trade Decision Intelligence

**Pre-Trade Decision Intelligence** is the action-facing workflow built on Insight's shared evidence and assessment core. It connects a proposed onchain action with the evidence and scenario checks relevant to that action, then returns an explainable assessment for the application, agent, or person making the decision.

中文：**在链上行动前，呈现决策所依赖的证据、场景风险与评估理由，并在支持时提供可验证记录或未签名操作准备信息。**

The workflow is:

```text
Proposed action intent
+ relevant oracle, market, and protocol evidence
+ reviewed scenario checks and explicit caller policy
        ↓
Insight decision-input assessment
        ↓
Status + reasons + evidence coverage and freshness
+ optional signed assessment
+ unsigned action preparation where supported
        ↓
The application, agent, or person decides whether to act
```

Keep the assessment inputs distinct and explain their roles:

| Input                    | Product meaning                                                                                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Oracle evidence          | Observations, source agreement, freshness, independence, and coverage that inform the relevant check.                                                                 |
| Market or venue evidence | Quote, liquidity, or execution context only for reviewed scenarios that support it; this evidence is not itself another oracle source.                                |
| Scenario checks          | Reviewed action- and protocol-specific logic, such as the position or call constraints exposed by a supported lending, perpetual, swap, or prediction-market profile. |
| Caller policy            | Limits selected by an application or user. Identify the policy owner and preserve its values separately from observed evidence and Insight's own checks.              |

Some risk context is informational and does not feed a verdict or signed assessment. Product surfaces should state that distinction rather than imply that every displayed signal affected the result.

A decision view should show the assessed action and scope, the returned status and reasons, evidence sources and freshness, coverage gaps, scenario checks and caller policy, and whether a signed assessment is available. Show an exact unsigned call, order, or route artifact only for a reviewed flow that supports it. Attestation availability is conditional; do not imply every assessment is signed.

Insight capabilities use more than one status vocabulary. A product-level presentation may group statuses for readability only when it preserves the original status and its documented meaning. This is a display convention; existing API contracts, tool names, and returned values remain unchanged.

| Stage            | Insight role                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before an action | Assess decision inputs and, in supported profiles, prepare unsigned action data.                                                                                    |
| After an action  | Verify supported signed assessments, execution evidence, or evidence packs. PriorSeal can provide separate principal authorization and observed-execution evidence. |

Insight can be used on its own for oracle transparency, risk assessment, or the pre-trade workflow. PriorSeal remains independently selectable for authorization and execution accountability; the combined offer links relevant evidence while preserving each product's role and verification scope.

## Development and user validation

Keep the four scenarios as the current product boundary while improving the shared assessment and evidence capabilities that make them useful. Develop and seek users in parallel; user discovery is part of the product work, not a phase that begins after every integration is polished.

Treat each scenario's demand as a hypothesis until real users demonstrate a concrete workflow and integration need. Allocate development effort according to evidence from conversations, pilot integrations, repeat usage, and willingness to pay. The four scenarios do not need equal feature depth or equal investment; their priority should follow observed user demand and the quality of the available evidence.

Use the following signals to review progress:

- users can name the specific decision or ongoing position for which they need Insight;
- a real application or agent integrates the relevant API, MCP tool, SDK, or evidence verifier;
- the workflow is used repeatedly in the relevant user flow and its outputs are reviewed or verified;
- users can explain how the assessment changes their review or operational process; and
- a buyer is willing to pay for the standalone Insight offer or the workflow that fits their need.

These signals validate product use and buyer fit; they do not expand Insight's technical coverage or make an assessment an execution guarantee. Keep Insight, PriorSeal, and the combined assessment-to-execution workflow independently selectable so each buyer can choose the scope that fits.

## Public copy

- Homepage headline: **Go beneath the price.**
- Short description: **Insight reveals the oracle sources, their agreement, and their freshness, then turns that evidence into an explainable assessment before a person or agent acts.**
- Agent description: **Before your agent signs, verify what it is about to trust.** Decision-input integrity for onchain agents: a signed, independently re-verifiable answer to "can this price be trusted".
- SDK description: **Oracle risk assessments and signed price/fill evidence, with assessment-only APIs and optional gated execution.**

## Public information architecture

The public website should make the evidence-to-decision path explicit without implying that Insight authorizes or executes an action:

| Entry              | Public role                                                                                           | Canonical route                |
| ------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------ |
| Oracle Evidence    | Inspect source coverage, freshness, agreement, and observed prices.                                   | `/price-insight?stage=observe` |
| Decision Integrity | Check the integrity of the oracle inputs behind a decision and inspect optional attestations.         | `/decision-integrity`          |
| Risk Intelligence  | Choose a focused tool for source comparison, position stress, peg risk, provider context, or reports. | `/risk-intelligence`           |
| Build              | Select REST API, AI / MCP, Guard SDK, or documentation for an integration.                            | `/build`                       |
| Verify             | Independently inspect supported signed evidence and its limits.                                       | `/verify`                      |

`Position Stress Test` is the public name for the existing `/safety-check` tool. Its URL and query parameters remain stable because it is a focused lending-position calculation, not a general top-level product category. `Compare & Assess` is the Risk Intelligence label for `/price-insight?stage=compare`; `Oracle Evidence` remains the separate Observe-stage entry.

## Three independently selectable offers

| Offer               | Buyer need                                               | Evidence scope                                                                                                 |
| ------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Insight             | Oracle transparency and risk assessment                  | Oracle observations and assessments; supported execution-price/fill evidence                                   |
| PriorSeal           | Explicit authorization and execution accountability      | Principal-signed permission, ordering evidence, observed EVM execution, and supported authorization compliance |
| Insight + PriorSeal | Connect assessment, authorization, execution, and review | Linked original artifacts with separate keys, trust checks, and verification scopes                            |

Combined description: **Oracle risk intelligence, explicit authorization, and verifiable execution evidence for onchain agents.**

中文：**提供预言机风险评估、明确授权与可独立复核的执行证据，连接链上行动的依据、权限和结果。**

## Claim boundaries

- An assessment is not principal authorization. A PASS verdict does not guarantee price correctness, economic safety, or profitability.
- A valid signature establishes the issuer and integrity of signed fields under independently confirmed key trust. It does not independently prove every underlying observation or reproduce the entire risk model.
- At OracleSafetyCheck v3, signed counts and thresholds allow local recomputation of the quorum and independence gates. Do not extend that claim to every assessment rule or earlier schema.
- Signing depends on attestation availability. Do not promise that every check is signed.
- Execution receipts cover their supported price/fill semantics; they do not replace PriorSeal's authorization evidence.
- Registry provenance, anchoring, and timestamp evidence require their own verification. An assessment signature alone does not establish an independent pre-execution timestamp.

Keep current README, homepage, SEO, API/MCP descriptions, SDK introductions, and repository About copy consistent with this scope. Preserve protocol identifiers, signed fields, frozen examples, and historical records when updating wording.
