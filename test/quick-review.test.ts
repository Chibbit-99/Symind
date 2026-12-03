import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  beginQuickReview, parseQuickReview, quickReviewView, revealQuickReview, scoreQuickReview,
} from '../apps/web/src/quick-review.ts';

test('accepts bounded manual pipes or pasted tab-separated pairs, preserving literal text', () => {
  const parsed = parseQuickReview('\n |x|? | <b>absolute value</b>\r\n日本語?\tStudy any subject\n');
  assert.deepEqual(parsed, { ok: true, cards: [
    { prompt: '|x|?', answer: '<b>absolute value</b>' },
    { prompt: '日本語?', answer: 'Study any subject' },
  ] });
  assert.equal(parseQuickReview(Array(10).fill('A | B').join('\n')).ok, true);
  assert.equal(parseQuickReview('x'.repeat(240) + ' | ' + 'y'.repeat(240)).ok, true);
});

test('rejects excessive, empty, malformed and overlong inputs without echoing private text', () => {
  assert.deepEqual(parseQuickReview(' \n\t '), { ok: false, code: 'empty' });
  assert.deepEqual(parseQuickReview('x'.repeat(5001)), { ok: false, code: 'too-long' });
  assert.deepEqual(parseQuickReview(Array(11).fill('A | B').join('\n')), { ok: false, code: 'too-many' });
  for (const bad of ['Synthetic missing', 'Synthetic | ', 'A | B | C', 'A | B\tC', 'A\t | B', 'A\tB\tC',
    'A | ' + 'x'.repeat(241), 'A | B\u0000', ' | B']) {
    assert.deepEqual(parseQuickReview('One | Good\n\n' + bad), { ok: false, code: 'bad-line', line: 3 });
  }
});

test('reveals only the current answer and scores each revealed card exactly once', () => {
  const parsed = parseQuickReview('First prompt | First answer\nSecond prompt | Second answer');
  assert(parsed.ok);
  const first = beginQuickReview(parsed.cards);
  assert.deepEqual(quickReviewView(first), { kind: 'card', number: 1, total: 2, prompt: 'First prompt' });
  assert.equal(scoreQuickReview(first, 'got'), first);
  const revealed = revealQuickReview(first);
  assert.deepEqual(quickReviewView(revealed),
    { kind: 'card', number: 1, total: 2, prompt: 'First prompt', answer: 'First answer' });
  assert.equal(revealQuickReview(revealed), revealed);
  const second = scoreQuickReview(revealed, 'got');
  assert.deepEqual(quickReviewView(second), { kind: 'card', number: 2, total: 2, prompt: 'Second prompt' });
  assert.equal(scoreQuickReview(second, 'got'), second);
  assert.doesNotMatch(JSON.stringify(second), /First answer/);
  const done = scoreQuickReview(revealQuickReview(second), 'needs-practice');
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 2, got: 1, needsPractice: 1 });
  assert.equal(scoreQuickReview(done, 'needs-practice'), done);
  assert.equal(revealQuickReview(done), done);
});

test('an empty or reset session cannot reveal, score or expose material', () => {
  assert.equal(beginQuickReview([]), null);
  assert.equal(quickReviewView(null), null);
  assert.equal(revealQuickReview(null), null);
  assert.equal(scoreQuickReview(null, 'got'), null);
});
