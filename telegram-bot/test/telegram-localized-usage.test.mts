import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessmentExplanationInline,
  assessmentExplanationPresentation,
} from '../src/assessment-explanation-presentation.ts';
import {
  lendingBasisSummary,
  scenarioFormInvalid,
  scenarioFormPrompt,
} from '../src/result-presentation.ts';

for (const locale of ['en', 'zh'] as const) {
  test(`assessment explanations and form guidance remain available in ${locale}`, () => {
    const reasons = [
      'Oracle checks passed and declared post-action LTV remains below the conservative guard band.',
      'This reads venue and oracle evidence, but not your wallet or open positions. Size and margin are your estimates; it does not predict the venue liquidation engine.',
      'Quote-only mode reads the selected pool and its TWAP; it does not construct, authorize, sign, submit, or settle a transaction.',
    ];
    const result = assessmentExplanationPresentation(reasons, ['Additional context.'], locale, 3);
    assert.equal(result.reasons.length, 3);
    assert.ok(result.fullText);
    assert.match(
      assessmentExplanationInline(result.fullText!, locale)!,
      locale === 'zh' ? /完整评估说明/ : /Full assessment explanation/
    );
    assert.ok(scenarioFormInvalid(locale));
    assert.ok(scenarioFormPrompt(locale));
    assert.ok(lendingBasisSummary('not_read', locale));
  });
}
