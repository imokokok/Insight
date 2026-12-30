import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessmentExplanationInline,
  assessmentExplanationPresentation,
} from '../src/assessment-explanation-presentation.ts';

test('keeps evidence gate details outside the concise Chinese card', () => {
  const gate =
    'Evidence gate: SOURCE_REPORTED critical observations cannot support ALLOW (SOURCE_REPORTED: on-chain (market), provider (quote)).';
  const result = assessmentExplanationPresentation([gate], [], 'zh', 3);
  assert.match(result.reasons[0], /SOURCE_REPORTED.*不足以支持 ALLOW/);
  assert.doesNotMatch(result.reasons[0], /provider/);
  assert.match(result.fullText!, /provider \(quote\)/);
});

test('preserves long explanations and all additional reasons in the full view', () => {
  const long = 'First sentence. ' + 'More context. '.repeat(50);
  const result = assessmentExplanationPresentation(
    [long, 'second', 'third', 'fourth'],
    ['limit'],
    'en',
    3
  );
  assert.equal(result.reasons.length, 3);
  assert.match(result.reasons[0], /More context/);
  assert.ok(result.fullText!.includes(long.trim()));
  assert.match(result.fullText!, /fourth/);
  assert.match(result.fullText!, /limit/);
});

test('unknown Chinese prose is labeled and retained only in the full view', () => {
  const result = assessmentExplanationPresentation(
    ['New service explanation <example>'],
    [],
    'zh',
    3
  );
  assert.match(result.reasons[0], /暂无中文译文/);
  assert.doesNotMatch(result.reasons[0], /example/);
  assert.match(result.fullText!, /New service explanation <example>/);
  assert.match(assessmentExplanationInline(result.fullText!, 'zh')!, /&lt;example&gt;/);
});

test('long content uses a document without discarding the explanation', () => {
  const long = 'x'.repeat(4500);
  const result = assessmentExplanationPresentation(Array(20).fill(long), [], 'en', 3);
  assert.ok(result.fullText!.includes(long));
  assert.equal(assessmentExplanationInline(result.fullText!, 'en'), null);
  assert.equal(assessmentExplanationPresentation(null, [], 'zh', 3).fullText, null);
});

test('reports omissions at the response display limit', () => {
  const result = assessmentExplanationPresentation(['x'.repeat(512 * 1024 + 1)], [], 'en', 3);
  assert.match(result.fullText!, /omitted/);
  assert.match(result.fullText!, /source shortened/);
});

test('inline explanations escape Telegram HTML', () => {
  assert.match(assessmentExplanationInline('A & B < C', 'en')!, /A &amp; B &lt; C/);
});

test('rewrites raw upstream English tokens into readable explanation', () => {
  const gate =
    'Evidence gate: SOURCE_REPORTED critical observations cannot support ALLOW (SOURCE_REPORTED: on-chain (market), provider (quote)).';
  const deviation = 'reason: price-deviation=2.5% exceeds=1%';
  const unavailable = 'reason: unavailable:gateway_key_missing';
  const result = assessmentExplanationPresentation([gate, deviation, unavailable], [], 'en', 3);
  assert.equal(result.reasons.length, 3);
  assert.match(result.reasons[0], /Evidence gate: SOURCE_REPORTED .* Details: SOURCE_REPORTED/);
  assert.doesNotMatch(result.reasons[0], /cannot support ALLOW \(/);
  assert.match(result.reasons[1], /independent price deviation 2\.5% exceeds the 1% limit/);
  assert.doesNotMatch(result.reasons[1], /price-deviation=/);
  assert.match(result.reasons[2], /RedStone gateway key is missing/);
  assert.doesNotMatch(result.reasons[2], /unavailable:/);
});
