import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addQuickReviewHints, advanceQuickRecall, beginQuickReview, createQuickRatingUndo, deferQuickReview, encodeMissedQuickReviewFile, encodeQuickReviewFile, encodeQuickReviewQuestions, parseQuickReview, parseQuickReviewFile,
  parseQuickReviewCsvFile, parseQuickReviewTextFile, parseStructuredQuickReview, quickReviewView, retryQuickReview, revealQuickReview, revealQuickReviewHint, scoreQuickReview,
  combineQuickReviewFiles, missedQuickReviewEntries, previousQuickRecall, quickReviewLineRange, retryOnlyMissedQuickReview,
  revisitLastQuickRecall, startQuickFeedback, validateEditedQuickReview,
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

test('finds only the reported physical line with DOM-compatible offsets', () => {
  const first = '🌱 | Valid answer';
  const middle = '  星 missing separator  ';
  const source = first + '\r\n\r\n' + middle + '\r\n';
  const selectionStart = first.length + 4;
  assert.deepEqual(parseQuickReview(source), { ok: false, code: 'bad-line', line: 3 });
  assert.deepEqual(quickReviewLineRange(source, 1), { start: 0, end: first.length });
  assert.deepEqual(quickReviewLineRange(source, 2), { start: first.length + 2, end: first.length + 2 });
  assert.deepEqual(quickReviewLineRange(source, 3), { start: selectionStart, end: selectionStart + middle.length });
  assert.deepEqual(quickReviewLineRange(source, 4), { start: source.length, end: source.length });
  assert.deepEqual(quickReviewLineRange('a\nb', 2), { start: 2, end: 3 });
  for (const line of [0, -1, 1.5, NaN, Infinity, 5]) assert.equal(quickReviewLineRange(source, line), null);
  assert.equal(quickReviewLineRange('x'.repeat(5001), 1), null);
});

test('local review text accepts only bounded UTF-8 cards under the existing paste grammar', () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  assert.deepEqual(parseQuickReviewTextFile(encode('\ufeffCafé | Literal <em>answer</em>\r\n\n星\tSynthetic answer ✨')), [
    { prompt: 'Café', answer: 'Literal <em>answer</em>' },
    { prompt: '星', answer: 'Synthetic answer ✨' },
  ]);
  assert.deepEqual(parseQuickReviewTextFile(encode('A | B'.padEnd(5000))), [{ prompt: 'A', answer: 'B' }]);
  assert.equal(parseQuickReviewTextFile(encode(Array(10).fill('A | B').join('\n')))?.length, 10);
  for (const input of [
    encode(''), encode('A | B'.padEnd(5001)), encode(Array(11).fill('A | B').join('\n')),
    encode('A | B | C'), encode('A\tB\tC'), encode('A | B\tC'), encode('Missing prompt separator'),
    encode('A | ' + '星'.repeat(241)), encode('A | B\u0000C'), encode('A | B'.padEnd(15_001)),
    Uint8Array.of(0xff, 0xfe, 0x41, 0), Uint8Array.of(65, 9, 0xe2, 0x82),
    encode(encodeQuickReviewFile([{ prompt: 'Some JSON prompt', answer: 'Some JSON answer' }])),
  ]) assert.equal(parseQuickReviewTextFile(input), null);
});


test('reads bounded UTF-8 review CSV with literal commas, quotes, hints and duplicate prompts', () => {
  const bytes = (input: string) => new TextEncoder().encode(input);
  const cards = [
    { prompt: 'Same, "quoted" prompt', answer: ' =literal <em>答え</em> ', hint: 'A, hint' },
    { prompt: 'Same, "quoted" prompt', answer: 'another' },
  ];
  const original = '\ufeff"prompt",answer,hint\r\n"Same, ""quoted"" prompt"," =literal <em>答え</em> ","A, hint"\r\n' +
    '"Same, ""quoted"" prompt",another,\r\n';
  assert.deepEqual(parseQuickReviewCsvFile(bytes(original)), cards);
  assert.deepEqual(parseQuickReviewCsvFile(bytes('prompt,answer\none,two')), [{ prompt: 'one', answer: 'two' }]);
  assert.deepEqual(parseQuickReviewFile(bytes(encodeQuickReviewFile(cards))), cards);
  assert.equal(parseQuickReviewCsvFile(bytes('prompt,answer\n' + Array(10).fill('A,B').join('\n')))?.length, 10);
  for (const bad of [
    'answer,prompt\nA,B', 'prompt,answer,tags\nA,B,C', 'prompt,answer,hint,\nA,B,C,',
    'prompt,answer\nA,B,', 'prompt,answer,hint\nA,B', 'prompt,answer\nA, ', 'prompt,answer\nA,' + 'x'.repeat(241),
    'prompt,answer\nA,"B\nC"', 'prompt,answer\nA,"Unclosed', 'prompt,answer\nA,"B"surplus',
    'prompt,answer\nA,B"bad', 'prompt,answer\nA,B\n\nC,D', 'prompt,answer,hint\nA,B, ',
    'prompt,answer\nA,\u0000B', 'prompt,answer\n', 'prompt,answer\n' + Array(11).fill('A,B').join('\n'),
  ]) assert.equal(parseQuickReviewCsvFile(bytes(bad)), null, JSON.stringify(bad));
  assert.equal(parseQuickReviewCsvFile(Uint8Array.from([0xff, 0xfe])), null);
  assert.equal(parseQuickReviewCsvFile(new Uint8Array(32 * 1024 + 1)), null);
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

test('structured entry accepts two or three literal pairs with optional per-row hints', () => {
  const first = { prompt: ' Question | one ', answer: 'Choice\tA | B', hint: '<plain hint>\twith | text' };
  const second = { prompt: 'Any second subject', answer: 'Answer | two', hint: '' };
  const third = { prompt: 'Third prompt', answer: 'Third answer', hint: 'Third hint' };
  const blank = { prompt: ' ', answer: '', hint: '' };
  const expected = { ...first, prompt: first.prompt.trim() };
  assert.deepEqual(parseStructuredQuickReview([first, second, blank]), {
    ok: true, cards: [expected, { prompt: second.prompt, answer: second.answer }],
  });
  assert.deepEqual(parseStructuredQuickReview([first, second, third]), {
    ok: true, cards: [expected, { prompt: second.prompt, answer: second.answer }, third],
  });
  assert.deepEqual(parseStructuredQuickReview([first]), { ok: false, code: 'wrong-count' });
  assert.deepEqual(parseStructuredQuickReview([first, second, third, third]), { ok: false, code: 'wrong-count' });
  for (const [rows, row, field] of [
    [[first, blank, third], 2, 'prompt'],
    [[first, second, { ...blank, hint: 'Only a hint' }], 3, 'prompt'],
    [[first, second, { ...blank, prompt: 'Only a prompt' }], 3, 'answer'],
    [[first, { ...second, answer: 'Forbidden\nline' }], 2, 'answer'],
    [[first, { ...second, hint: 'Forbidden\u0000control' }], 2, 'hint'],
    [[{ ...first, prompt: 'A'.repeat(241) }, second], 1, 'prompt'],
  ] as const) {
    assert.deepEqual(parseStructuredQuickReview(rows), { ok: false, code: 'bad-field', row, field });
  }
  assert.equal(parseQuickReview('Question | one | answer').ok, false, 'Paste syntax is unchanged.');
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
  assert.equal(retryQuickReview(done), done);
  assert.doesNotMatch(JSON.stringify(done), /First answer|Second answer/);
});

test('defers each unseen card at most once in a round without scoring or losing any cards', () => {
  const cards = Object.freeze([
    { prompt: 'A', answer: 'First answer', hint: 'First hint' },
    { prompt: 'B', answer: 'Second answer' },
    { prompt: 'C', answer: 'Last answer' },
  ]);
  const first = beginQuickReview(cards, true);
  const afterA = deferQuickReview(first);
  const afterB = deferQuickReview(afterA);
  const afterC = deferQuickReview(afterB);
  assert.deepEqual([afterA, afterB, afterC].map(state => quickReviewView(state)), [
    { kind: 'card', number: 1, total: 3, prompt: 'B' },
    { kind: 'card', number: 1, total: 3, prompt: 'C' },
    { kind: 'card', number: 1, total: 3, prompt: 'A', hasHint: true },
  ]);
  assert.deepEqual(quickReviewView(first), quickReviewView(afterC));
  assert.equal(deferQuickReview(afterC), afterC);
  assert.equal(deferQuickReview(null), null);
  const recall = beginQuickReview(cards, true, true);
  assert.equal(deferQuickReview(recall), recall);
  const single = beginQuickReview(cards.slice(0, 1));
  assert.equal(deferQuickReview(single), single);
  const hinted = revealQuickReviewHint(first);
  const revealed = revealQuickReview(first);
  assert.equal(deferQuickReview(hinted), hinted);
  assert.equal(deferQuickReview(revealed), revealed);

  const backToA = scoreQuickReview(revealQuickReview(afterA), 'needs-practice');
  assert.equal(quickReviewView(backToA)?.kind, 'card');
  const last = scoreQuickReview(revealQuickReview(backToA), 'got');
  assert.equal(deferQuickReview(last), last);
  const done = scoreQuickReview(revealQuickReview(last), 'needs-practice');
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 3, got: 1, needsPractice: 2, canRetry: true });
  assert.equal(deferQuickReview(done), done);
  const retry = retryQuickReview(done);
  assert.deepEqual(quickReviewView(retry), { kind: 'card', number: 1, total: 2, prompt: 'A', hasHint: true });
  assert.deepEqual(quickReviewView(deferQuickReview(retry)), { kind: 'card', number: 1, total: 2, prompt: 'B' });
  const lastMiss = scoreQuickReview(revealQuickReview(retry), 'needs-practice');
  const finished = scoreQuickReview(revealQuickReview(lastMiss), 'needs-practice');
  assert.equal(retryQuickReview(finished), finished);
});

test('an empty or reset session cannot reveal, score or expose material', () => {
  assert.equal(beginQuickReview([]), null);
  assert.equal(quickReviewView(null), null);
  assert.equal(revealQuickReview(null), null);
  assert.equal(scoreQuickReview(null, 'got'), null);
});

test('opt-in retry carries only missed pairs in their original order and cannot repeat again', () => {
  const parsed = parseQuickReview('One | Answer one\nTwo | Answer two\nThree | Answer three');
  assert(parsed.ok);
  const first = beginQuickReview(parsed.cards, true);
  assert.equal(retryQuickReview(first), first);
  const second = scoreQuickReview(revealQuickReview(first), 'needs-practice');
  assert.doesNotMatch(JSON.stringify(quickReviewView(second)), /Answer one|Answer two|Answer three/);
  const third = scoreQuickReview(revealQuickReview(second), 'got');
  assert.doesNotMatch(JSON.stringify(third), /Answer two/);
  const done = scoreQuickReview(revealQuickReview(third), 'needs-practice');
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 3, got: 1, needsPractice: 2, canRetry: true });
  assert.doesNotMatch(JSON.stringify(quickReviewView(done)), /Answer one|Answer two|Answer three/);

  const again = retryQuickReview(done);
  assert.deepEqual(quickReviewView(again), { kind: 'card', number: 1, total: 2, prompt: 'One' });
  assert.equal(retryQuickReview(again), again);
  const againSecond = scoreQuickReview(revealQuickReview(again), 'needs-practice');
  assert.deepEqual(quickReviewView(againSecond), { kind: 'card', number: 2, total: 2, prompt: 'Three' });
  assert.doesNotMatch(JSON.stringify(againSecond), /Answer one|Answer two/);
  const finished = scoreQuickReview(revealQuickReview(againSecond), 'needs-practice');
  assert.deepEqual(quickReviewView(finished), { kind: 'done', total: 2, got: 0, needsPractice: 2 });
  assert.equal(retryQuickReview(finished), finished);
  assert.doesNotMatch(JSON.stringify(finished), /Answer one|Answer two|Answer three/);
});

test('only an opted-in completed round can encode a missed-card file, in authored order and without score data', () => {
  const cards = [
    { prompt: 'First source cue', answer: 'First source answer', hint: 'First hint' },
    { prompt: 'Second source cue', answer: 'Second source answer' },
    { prompt: 'Third source cue', answer: 'Third source answer', hint: 'Third hint' },
  ] as const;
  const normal = scoreQuickReview(revealQuickReview(beginQuickReview(cards.slice(0, 1))), 'needs-practice');
  assert.equal(encodeMissedQuickReviewFile(null), null);
  assert.equal(encodeMissedQuickReviewFile(normal), null);
  assert.equal(encodeMissedQuickReviewFile(beginQuickReview(cards, true)), null);
  const got = scoreQuickReview(revealQuickReview(beginQuickReview(cards.slice(0, 1), true)), 'got');
  assert.equal(encodeMissedQuickReviewFile(got), null);
  const swapped = deferQuickReview(beginQuickReview(cards, true, false, 'swapped'));
  const afterFirst = scoreQuickReview(revealQuickReview(swapped), 'got');
  const afterSecond = scoreQuickReview(revealQuickReview(afterFirst), 'needs-practice');
  assert.equal(encodeMissedQuickReviewFile(afterSecond), null);
  const done = scoreQuickReview(revealQuickReview(afterSecond), 'needs-practice');
  const file = encodeMissedQuickReviewFile(done);
  assert(file);
  assert.deepEqual(JSON.parse(file), { kind: 'symind-quick-review', version: 1, cards: [
    { prompt: 'First source answer', answer: 'First source cue' },
    { prompt: 'Third source answer', answer: 'Third source cue' },
  ] });
  const retry = retryQuickReview(done);
  const retryLast = scoreQuickReview(revealQuickReview(retry), 'needs-practice');
  assert.equal(encodeMissedQuickReviewFile(scoreQuickReview(revealQuickReview(retryLast), 'needs-practice')), null);

  const opted = scoreQuickReview(revealQuickReview(beginQuickReview(cards.slice(0, 1), true)), 'needs-practice');
  const normalFile = encodeMissedQuickReviewFile(opted);
  assert(normalFile);
  assert.deepEqual(parseQuickReviewFile(new TextEncoder().encode(normalFile)), [cards[0]]);
});

test('an opted-in round with no misses retains no cards', () => {
  const parsed = parseQuickReview('One | Private answer');
  assert(parsed.ok);
  const done = scoreQuickReview(revealQuickReview(beginQuickReview(parsed.cards, true)), 'got');
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 1, got: 1, needsPractice: 0 });
  assert.equal(retryQuickReview(done), done);
  assert.doesNotMatch(JSON.stringify(done), /Private answer/);
  assert.equal(retryQuickReview(null), null);
});

test('separate hints preserve literal pipes and blank positions in existing pairs', () => {
  const parsed = parseQuickReview('First | A|B\nSecond\tX|Y\nThird | unchanged');
  assert(parsed.ok);
  assert.deepEqual(parsed.cards.map(card => card.answer), ['A|B', 'X|Y', 'unchanged']);
  const withHints = addQuickReviewHints(parsed.cards, 'Literal <hint> | with pipe\r\n\r\nThird cue\r\n');
  assert.deepEqual(withHints, { ok: true, cards: [
    { prompt: 'First', answer: 'A|B', hint: 'Literal <hint> | with pipe' },
    { prompt: 'Second', answer: 'X|Y' },
    { prompt: 'Third', answer: 'unchanged', hint: 'Third cue' },
  ] });
  assert.deepEqual(addQuickReviewHints(parsed.cards, ' \n'), { ok: true, cards: parsed.cards });
  assert.doesNotMatch(JSON.stringify(parsed.cards), /with pipe|Third cue/);
});

test('optional hints reject oversized, out-of-range and invalid rows without echoing input', () => {
  const parsed = parseQuickReview('One | Answer');
  assert(parsed.ok);
  assert.deepEqual(addQuickReviewHints(parsed.cards, 'One cue\nSecond unwanted cue'), { ok: false, code: 'too-many' });
  assert.deepEqual(addQuickReviewHints(parsed.cards, 'x'.repeat(241)), { ok: false, code: 'bad-line', line: 1 });
  assert.deepEqual(addQuickReviewHints(parsed.cards, 'Control\tvalue'), { ok: false, code: 'bad-line', line: 1 });
  assert.deepEqual(addQuickReviewHints(parsed.cards, 'x'.repeat(2419)), { ok: false, code: 'too-long' });
  const ten = parseQuickReview(Array.from({ length: 10 }, () => 'Pair | Answer').join('\n'));
  assert(ten.ok);
  assert.equal(addQuickReviewHints(ten.cards, Array.from({ length: 10 }, () => 'x'.repeat(240)).join('\r\n')).ok, true);
});

test('hint and answer need separate actions, and the retry re-hides both', () => {
  const cards = [{ prompt: 'Question', hint: 'Private cue', answer: 'Private answer' }];
  const first = beginQuickReview(cards, true);
  assert.deepEqual(quickReviewView(first), { kind: 'card', number: 1, total: 1, prompt: 'Question', hasHint: true });
  assert.equal(scoreQuickReview(first, 'needs-practice'), first);
  const hinted = revealQuickReviewHint(first);
  assert.deepEqual(quickReviewView(hinted), {
    kind: 'card', number: 1, total: 1, prompt: 'Question', hasHint: true, hint: 'Private cue',
  });
  assert.equal(revealQuickReviewHint(hinted), hinted);
  const answer = revealQuickReview(hinted);
  assert.deepEqual(quickReviewView(answer), { kind: 'card', number: 1, total: 1, prompt: 'Question', answer: 'Private answer' });
  assert.equal(revealQuickReviewHint(answer), answer);
  assert.deepEqual(quickReviewView(revealQuickReview(first)), quickReviewView(answer)); // Can skip hint.

  const done = scoreQuickReview(answer, 'needs-practice');
  assert.doesNotMatch(JSON.stringify(quickReviewView(done)), /Private cue|Private answer/);
  const again = retryQuickReview(done);
  assert.deepEqual(quickReviewView(again), quickReviewView(first));
  assert.doesNotMatch(JSON.stringify(quickReviewView(revealQuickReviewHint(again))), /Private answer/);
  const finish = scoreQuickReview(revealQuickReview(again), 'needs-practice');
  assert.equal(retryQuickReview(finish), finish);
  assert.doesNotMatch(JSON.stringify(finish), /Private cue|Private answer/);
  const withoutHint = beginQuickReview([{ prompt: 'Plain', answer: 'Hidden' }]);
  assert.equal(revealQuickReviewHint(withoutHint), withoutHint);
});

test('recall-first shows only each prompt, then requires explicit feedback before normal reveal and scoring', () => {
  const cards = [
    { prompt: 'First prompt', hint: 'Private first hint', answer: 'Private first answer' },
    { prompt: 'Second prompt', hint: 'Private second hint', answer: 'Private second answer' },
  ];
  const first = beginQuickReview(cards, true, true);
  assert.deepEqual(quickReviewView(first), { kind: 'recall', prompt: 'First prompt', number: 1, total: 2 });
  assert.equal(startQuickFeedback(first), first);
  assert.equal(revealQuickReviewHint(first), first);
  assert.equal(revealQuickReview(first), first);
  assert.equal(scoreQuickReview(first, 'needs-practice'), first);
  assert.equal(retryQuickReview(first), first);
  const second = advanceQuickRecall(first);
  assert.deepEqual(quickReviewView(second), { kind: 'recall', prompt: 'Second prompt', number: 2, total: 2 });
  assert.equal(startQuickFeedback(second), second);
  assert.equal(revealQuickReview(second), second);
  const gate = advanceQuickRecall(second);
  assert.deepEqual(quickReviewView(gate), { kind: 'feedback-ready' });
  assert.equal(advanceQuickRecall(gate), gate);
  assert.equal(revealQuickReviewHint(gate), gate);
  assert.equal(revealQuickReview(gate), gate);
  assert.equal(scoreQuickReview(gate, 'got'), gate);
  assert.equal(retryQuickReview(gate), gate);

  const feedback = startQuickFeedback(gate);
  assert.deepEqual(quickReviewView(feedback), { kind: 'card', prompt: 'First prompt', number: 1, total: 2, hasHint: true });
  assert.equal(advanceQuickRecall(feedback), feedback);
  assert.equal(startQuickFeedback(feedback), feedback);
  assert.deepEqual(quickReviewView(revealQuickReviewHint(feedback)),
    { kind: 'card', prompt: 'First prompt', number: 1, total: 2, hasHint: true, hint: 'Private first hint' });
  assert.deepEqual(quickReviewView(revealQuickReview(feedback)),
    { kind: 'card', prompt: 'First prompt', number: 1, total: 2, answer: 'Private first answer' });
  const next = scoreQuickReview(revealQuickReview(feedback), 'needs-practice');
  assert.deepEqual(quickReviewView(next), { kind: 'card', prompt: 'Second prompt', number: 2, total: 2, hasHint: true });
  const complete = scoreQuickReview(revealQuickReview(next), 'got');
  assert.deepEqual(quickReviewView(complete), { kind: 'done', total: 2, got: 1, needsPractice: 1, canRetry: true });
  assert.deepEqual(quickReviewView(retryQuickReview(complete)),
    { kind: 'card', prompt: 'First prompt', number: 1, total: 1, hasHint: true });
});

test('swap direction stays consistent through recall, deferral and retry without exposing original hints', () => {
  const cards = Object.freeze([
    Object.freeze({ prompt: '<First original prompt>', answer: 'First original answer', hint: 'Old hint' }),
    Object.freeze({ prompt: 'Second original prompt', answer: 'Second original answer', hint: 'Another old hint' }),
  ]);
  assert.deepEqual(quickReviewView(beginQuickReview(cards)), {
    kind: 'card', number: 1, total: 2, prompt: '<First original prompt>', hasHint: true,
  });
  const start = beginQuickReview(cards, true, true, 'swapped');
  assert.deepEqual(quickReviewView(start), { kind: 'recall', number: 1, total: 2, prompt: 'First original answer' });
  const second = advanceQuickRecall(start);
  assert.deepEqual(quickReviewView(second), { kind: 'recall', number: 2, total: 2, prompt: 'Second original answer' });
  const feedback = startQuickFeedback(advanceQuickRecall(second));
  assert.deepEqual(quickReviewView(feedback), { kind: 'card', number: 1, total: 2, prompt: 'First original answer' });
  assert.equal(revealQuickReviewHint(feedback), feedback);
  assert.doesNotMatch(JSON.stringify(feedback), /Old hint|Another old hint/);
  const skipped = deferQuickReview(feedback);
  assert.deepEqual(quickReviewView(skipped), { kind: 'card', number: 1, total: 2, prompt: 'Second original answer' });
  const revisited = scoreQuickReview(revealQuickReview(skipped), 'got');
  assert.deepEqual(quickReviewView(revealQuickReview(revisited)), {
    kind: 'card', number: 2, total: 2, prompt: 'First original answer', answer: '<First original prompt>',
  });
  const retry = retryQuickReview(scoreQuickReview(revealQuickReview(revisited), 'needs-practice'));
  assert.deepEqual(quickReviewView(retry), { kind: 'card', number: 1, total: 1, prompt: 'First original answer' });
  assert.equal(revealQuickReviewHint(retry), retry);
  assert.deepEqual(JSON.parse(encodeQuickReviewFile(cards)).cards, cards);
});

test('recall mode is bounded and optional; a default session never has a feedback gate', () => {
  const card = { prompt: 'A prompt', answer: 'An answer' };
  assert.equal(beginQuickReview([], false, true), null);
  assert.equal(beginQuickReview(Array(11).fill(card), false, true), null);
  assert.equal(advanceQuickRecall(null), null);
  assert.equal(startQuickFeedback(null), null);
  let recall = beginQuickReview(Array(10).fill(card), false, true);
  for (let i = 1; i <= 10; i++) {
    assert.deepEqual(quickReviewView(recall), { kind: 'recall', prompt: card.prompt, number: i, total: 10 });
    recall = advanceQuickRecall(recall);
  }
  assert.deepEqual(quickReviewView(recall), { kind: 'feedback-ready' });
  const normal = beginQuickReview([card]);
  assert.deepEqual(quickReviewView(normal), { kind: 'card', prompt: card.prompt, number: 1, total: 1 });
  assert.equal(startQuickFeedback(normal), normal);
  const one = advanceQuickRecall(beginQuickReview([card], false, true));
  const done = scoreQuickReview(revealQuickReview(startQuickFeedback(one)), 'needs-practice');
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 1, got: 0, needsPractice: 1 });
});

test('portable review round-trips only authored text, including literal delimiters and Unicode', () => {
  const cards = [
    { prompt: 'What | changes?\t物理', answer: '<b>Momentum</b> | 運動量', hint: 'Try \t a vector', score: 44 },
    { prompt: 'Local second question', answer: 'Synthetic y' },
  ];
  const json = encodeQuickReviewFile(cards);
  const bytes = new TextEncoder().encode(json);
  assert.deepEqual(JSON.parse(json), {
    kind: 'symind-quick-review', version: 1, cards: [
      { prompt: cards[0]?.prompt, answer: cards[0]?.answer, hint: cards[0]?.hint },
      { prompt: 'Local second question', answer: 'Synthetic y' },
    ],
  });
  const parsed = parseQuickReviewFile(bytes);
  assert(parsed);
  const review = beginQuickReview(parsed);
  assert.deepEqual(quickReviewView(review), { kind: 'card', number: 1, total: 2, prompt: cards[0]?.prompt, hasHint: true });
  assert.deepEqual(quickReviewView(revealQuickReviewHint(review)), {
    kind: 'card', number: 1, total: 2, prompt: cards[0]?.prompt, hasHint: true, hint: cards[0]?.hint,
  });
  const padded = json + ' '.repeat(32 * 1024 - bytes.byteLength);
  assert.equal(parseQuickReviewFile(new TextEncoder().encode(padded))?.length, 2);
  assert.equal(parseQuickReviewFile(new TextEncoder().encode(padded + ' ')), null);
});

test('portable review refuses unsupported fields, versions, malformed encoding and excessive cards', () => {
  const row = { prompt: 'A', answer: 'B' };
  const pack = { kind: 'symind-quick-review', version: 1, cards: [row] };
  const encode = new TextEncoder();
  const read = (value: unknown) => parseQuickReviewFile(encode.encode(JSON.stringify(value)));
  assert.deepEqual(read(pack), [row]);
  assert.equal(read({ ...pack, cards: Array.from({ length: 10 }, () => row) })?.length, 10);
  for (const invalid of [
    null, [pack], { ...pack, version: '1' }, { ...pack, version: 2 }, { ...pack, kind: 'unrelated' },
    { ...pack, history: [] }, { ...pack, cards: [] }, { ...pack, cards: Array.from({ length: 11 }, () => row) },
    ...[null, [], {}, { prompt: 'A', answer: 7 }, { ...row, hint: null }, { ...row, id: 'not-a-card-field' },
      { ...row, answer: '  ' }, { ...row, hint: '' }, { ...row, hint: 'Too\u0000late' },
      { ...row, answer: '字'.repeat(241) }].map(card => ({ ...pack, cards: [card] })),
  ]) assert.equal(read(invalid), null);
  assert.equal(parseQuickReviewFile(new Uint8Array([0x7b, 0xc3, 0x28, 0x7d])), null);
  assert.equal(parseQuickReviewFile(encode.encode('{')), null);
});

test('editing a file copy preserves literal v1 text, rejects invalid fields, and leaves the source unchanged', () => {
  const original = { prompt: '  Δ | α\tβ  ', answer: '<b>Literal answer</b> | 運動量', hint: 'Original hint\tX' };
  const before = encodeQuickReviewFile([original]);
  assert.deepEqual(validateEditedQuickReview([original]), { ok: true, cards: [original] });
  const edited = { ...original, answer: 'Corrected | value\t値', hint: '' };
  const full = [...Array(9).fill(original), edited];
  const result = validateEditedQuickReview(full);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(parseQuickReviewFile(new TextEncoder().encode(encodeQuickReviewFile(result.cards))), [
    ...Array(9).fill(original), { prompt: edited.prompt, answer: edited.answer },
  ]);
  assert.equal(encodeQuickReviewFile([original]), before);
  assert.deepEqual(validateEditedQuickReview([]), { ok: false, code: 'wrong-count' });
  assert.deepEqual(validateEditedQuickReview([...full, edited]), { ok: false, code: 'wrong-count' });
  for (const [field, invalid] of [
    ['prompt', '   '], ['answer', 'x'.repeat(241)], ['answer', 'Line\nBreak'], ['hint', '\u007f'],
  ] as const) {
    assert.deepEqual(validateEditedQuickReview([original, { ...edited, [field]: invalid }]),
      { ok: false, code: 'bad-field', row: 2, field });
  }
});

test('revisit a prior prompt only during recall without moving the feedback or retry order', () => {
  const cards = [
    { prompt: 'One?', answer: 'A', hint: 'First hint' },
    { prompt: 'Two?', answer: 'B', hint: 'Second hint' },
    { prompt: 'Three?', answer: 'C', hint: 'Third hint' },
  ];
  const start = beginQuickReview(cards, true, true);
  assert.equal(previousQuickRecall(null), null);
  assert.equal(previousQuickRecall(start), start);
  const second = advanceQuickRecall(start);
  const third = advanceQuickRecall(second);
  assert.deepEqual(quickReviewView(previousQuickRecall(third)),
    { kind: 'recall', prompt: 'Two?', number: 2, total: 3 });
  assert.deepEqual(previousQuickRecall(second), start);
  assert.deepEqual(advanceQuickRecall(previousQuickRecall(third)), third);
  const ready = advanceQuickRecall(third);
  assert.equal(previousQuickRecall(ready), ready);
  const scoring = startQuickFeedback(ready);
  assert.equal(previousQuickRecall(scoring), scoring);
  assert.equal(quickReviewView(scoring)?.kind, 'card');
  assert.equal(quickReviewView(revealQuickReview(scoring))?.kind, 'card');
  const scoreFirst = scoreQuickReview(revealQuickReview(scoring), 'needs-practice');
  assert.equal(previousQuickRecall(scoreFirst), scoreFirst);
  const scoreSecond = scoreQuickReview(revealQuickReview(scoreFirst), 'got');
  const done = scoreQuickReview(revealQuickReview(scoreSecond), 'got');
  const retry = retryQuickReview(done);
  assert.equal(previousQuickRecall(retry), retry);
  assert.deepEqual(cards.map(card => card.prompt), ['One?', 'Two?', 'Three?']);
});

test('revisit the last prompt only before feedback, preserving order, direction and retry choice', () => {
  const cards = [
    { prompt: 'First?', answer: 'A', hint: 'First hint' },
    { prompt: 'Last?', answer: 'B', hint: 'Last hint' },
  ];
  const start = beginQuickReview(cards, true, true);
  const last = advanceQuickRecall(start);
  const ready = advanceQuickRecall(last);
  const again = revisitLastQuickRecall(ready);
  assert.equal(revisitLastQuickRecall(null), null);
  assert.equal(revisitLastQuickRecall(start), start);
  assert.equal(revisitLastQuickRecall(last), last);
  assert.equal(previousQuickRecall(ready), ready);
  assert.deepEqual(again, last);
  assert.equal(again?.kind === 'recall' && again.cards, cards);
  assert.deepEqual(quickReviewView(again), { kind: 'recall', prompt: 'Last?', number: 2, total: 2 });
  assert.deepEqual(advanceQuickRecall(again), ready);
  const feedback = startQuickFeedback(advanceQuickRecall(again));
  assert.equal(revisitLastQuickRecall(feedback), feedback);
  assert.equal(feedback?.kind === 'card' && feedback.remaining[0].card, cards[0]);
  assert.deepEqual(feedback?.kind === 'card' && feedback.retryQueue, []);

  const swapped = beginQuickReview([cards[0]], false, true, 'swapped');
  const swappedLast = revisitLastQuickRecall(advanceQuickRecall(swapped));
  assert.deepEqual(swappedLast, swapped);
  assert.equal(previousQuickRecall(swappedLast), swappedLast);
  assert.deepEqual(quickReviewView(swappedLast), { kind: 'recall', prompt: 'A', number: 1, total: 1 });
  const swappedFeedback = startQuickFeedback(advanceQuickRecall(swappedLast));
  const revealed = revealQuickReview(swappedFeedback);
  assert.deepEqual(quickReviewView(revealed), { kind: 'card', prompt: 'A', number: 1, total: 1, answer: 'First?' });
  assert.equal(revisitLastQuickRecall(revealed), revealed);
});

test('shuffles once without losing duplicate identities, authored order, or the recall sequence', () => {
  const cards = Object.freeze([
    Object.freeze({ prompt: 'Same cue', answer: 'First answer', hint: 'First hint' }),
    Object.freeze({ prompt: 'Same cue', answer: 'Second answer', hint: 'Second hint' }),
    Object.freeze({ prompt: 'Other cue', answer: 'Third answer' }),
  ]);
  const authoredFile = encodeQuickReviewFile(cards);
  let draws = 0;
  const random = () => { draws++; return 0; };
  assert.equal(beginQuickReview([], false, false, 'as-written', random), null);
  assert.equal(beginQuickReview(Array(11).fill(cards[0]), false, false, 'as-written', random), null);
  assert.equal(beginQuickReview(cards.slice(0, 1), false, false, 'as-written', random)?.kind, 'card');
  assert.equal(draws, 0);
  assert.deepEqual(quickReviewView(beginQuickReview(cards)),
    { kind: 'card', number: 1, total: 3, prompt: 'Same cue', hasHint: true });
  const first = beginQuickReview(cards, true, true, 'as-written', random);
  const second = advanceQuickRecall(first);
  const last = advanceQuickRecall(second);
  assert.equal(draws, 2);
  const secondView = quickReviewView(second);
  assert.equal(secondView?.kind === 'recall' && secondView.prompt, 'Other cue');
  assert.deepEqual(previousQuickRecall(second), first);
  const ready = advanceQuickRecall(last);
  assert.deepEqual(revisitLastQuickRecall(ready), last);
  let review = startQuickFeedback(ready);
  for (const index of [1, 2, 0]) {
    const revealed = revealQuickReview(review);
    const face = quickReviewView(revealed);
    assert.equal(face?.kind === 'card' && face.answer, cards[index].answer);
    review = scoreQuickReview(revealed, index === 2 ? 'got' : 'needs-practice');
  }
  assert.equal(encodeMissedQuickReviewFile(review), encodeQuickReviewFile(cards.slice(0, 2)));
  const retry = quickReviewView(revealQuickReview(retryQuickReview(review)));
  assert.equal(retry?.kind === 'card' && retry.answer, cards[0].answer);
  assert.equal(draws, 2, 'Recall, feedback, scoring, exporting, and retry never shuffle again.');
  assert.equal(encodeQuickReviewFile(cards), authoredFile);
});

test('combines two validated local decks in authored order without collapsing duplicates or changing either', () => {
  const encode = new TextEncoder();
  const first = parseQuickReviewFile(encode.encode(encodeQuickReviewFile([
    { prompt: 'Same prompt', answer: 'One', hint: 'Optional hint' }, { prompt: '次', answer: 'Two' },
  ])));
  const second = parseQuickReviewTextFile(encode.encode('Same prompt\tThree\nOther prompt\tFour'));
  assert.ok(first && second);
  const snapshot = JSON.stringify([first, second]);
  const combined = combineQuickReviewFiles(first, second);
  assert.ok(combined);
  assert.deepEqual(combined, [...first, ...second]);
  assert.equal(quickReviewView(beginQuickReview(combined))?.kind, 'card');
  assert.equal(JSON.stringify([first, second]), snapshot);
  assert.equal(combineQuickReviewFiles(first, [...second, ...second, ...second, ...second])?.length, 10);
  assert.equal(combineQuickReviewFiles([...first, ...first], [...second, ...second, ...second, ...second]), null);
  assert.equal(combineQuickReviewFiles(first, []), null);
  assert.equal(combineQuickReviewFiles([], second), null);
});

test('optional authored hint gate survives recall, grading and one missed-card round without changing default or swapped cards', () => {
  const cards = [{ prompt: 'Prompt A', answer: 'Answer A', hint: 'Hint A' }, { prompt: 'Prompt B', answer: 'Answer B' }];
  const plain = beginQuickReview(cards);
  assert.equal(quickReviewView(revealQuickReview(plain))?.kind, 'card');
  assert.deepEqual(quickReviewView(revealQuickReview(plain)), {
    kind: 'card', number: 1, total: 2, prompt: 'Prompt A', answer: 'Answer A',
  });
  const swapped = beginQuickReview(cards, false, false, 'swapped', undefined, true);
  assert.deepEqual(quickReviewView(revealQuickReview(swapped)), {
    kind: 'card', number: 1, total: 2, prompt: 'Answer A', answer: 'Prompt A',
  });

  const recall = beginQuickReview(cards, true, true, 'as-written', undefined, true);
  assert.deepEqual(quickReviewView(recall), { kind: 'recall', prompt: 'Prompt A', number: 1, total: 2 });
  const ready = advanceQuickRecall(advanceQuickRecall(recall));
  const guided = startQuickFeedback(ready);
  assert.deepEqual(quickReviewView(guided), {
    kind: 'card', number: 1, total: 2, prompt: 'Prompt A', requiresHint: true, hasHint: true,
  });
  assert.equal(revealQuickReview(guided), guided);
  assert.equal(scoreQuickReview(guided, 'got'), guided);
  const hinted = revealQuickReviewHint(guided);
  assert.deepEqual(quickReviewView(hinted), {
    kind: 'card', number: 1, total: 2, prompt: 'Prompt A', hasHint: true, hint: 'Hint A',
  });
  const direct = scoreQuickReview(revealQuickReview(hinted), 'needs-practice');
  assert.deepEqual(quickReviewView(revealQuickReview(direct)), {
    kind: 'card', number: 2, total: 2, prompt: 'Prompt B', answer: 'Answer B',
  });
  const done = scoreQuickReview(revealQuickReview(direct), 'got');
  const retry = retryQuickReview(done);
  assert.equal(revealQuickReview(retry), retry);
  const retryDone = scoreQuickReview(revealQuickReview(revealQuickReviewHint(retry)), 'needs-practice');
  assert.equal(retryQuickReview(retryDone), retryDone);
  assert.deepEqual(JSON.parse(encodeMissedQuickReviewFile(done) ?? '').cards, [cards[0]]);
});

test('explicit one-step rating correction restores the exact card and prior counts without keeping a history', () => {
  const cards = [{ prompt: 'Same prompt', answer: 'First answer' }, { prompt: 'Same prompt', answer: 'Second answer' }];
  const undo = createQuickRatingUndo();
  const first = revealQuickReview(beginQuickReview(cards, true));
  const defaultRating = undo.record(first, 'got', false);
  assert.equal(undo.appliesTo(defaultRating), false);
  assert.equal(undo.undo(defaultRating), defaultRating);

  const mistake = undo.record(first, 'needs-practice', true);
  assert.equal(undo.appliesTo(mistake), true);
  assert.ok(mistake && mistake.kind === 'card');
  const lookalike = { ...mistake };
  assert.equal(undo.undo(lookalike), lookalike);
  assert.equal(undo.appliesTo(mistake), true);
  assert.equal(undo.undo(mistake), first);
  assert.equal(undo.appliesTo(mistake), false);
  assert.equal(undo.undo(mistake), mistake);

  const next = undo.record(first, 'got', true);
  const second = revealQuickReview(next);
  assert.equal(undo.appliesTo(second), false);
  undo.discard();
  assert.equal(undo.appliesTo(next), false);
  const done = undo.record(second, 'needs-practice', true);
  assert.deepEqual(quickReviewView(done), { kind: 'done', total: 2, got: 1, needsPractice: 1, canRetry: true });
  assert.deepEqual(parseQuickReviewFile(new TextEncoder().encode(encodeMissedQuickReviewFile(done) ?? '')), [cards[1]]);
  assert.equal(undo.undo(done), second);
  const corrected = undo.record(second, 'got', true);
  assert.deepEqual(quickReviewView(corrected), { kind: 'done', total: 2, got: 2, needsPractice: 0 });
  assert.equal(retryQuickReview(corrected), corrected);
  assert.equal(encodeMissedQuickReviewFile(corrected), null);
  undo.discard();
  assert.equal(undo.undo(corrected), corrected);
});

test('questions-only text keeps selected prompt order and literal text without answers, hints or other metadata', () => {
  const a = { prompt: 'Question A?', answer: 'Private first answer', hint: 'Private first hint' };
  const b = { prompt: '<img alt="literal"> Japanese スタディ?', answer: 'Private second answer' };
  assert.equal(encodeQuickReviewQuestions([b, a, b]), '1. <img alt="literal"> Japanese スタディ?\n2. Question A?\n3. <img alt="literal"> Japanese スタディ?\n');
  assert.equal(encodeQuickReviewQuestions([]), null);
  assert.equal(encodeQuickReviewQuestions(Array(11).fill(a)), null);
  for (const prompt of ['', ' ', 'Embedded\nline', 'Embedded\u0000control', 'q'.repeat(241)]) {
    assert.equal(encodeQuickReviewQuestions([{ ...a, prompt }]), null);
  }
});

test('missed inspection uses authored positions and exact duplicate cards, only after an opted-in round', () => {
  const cards = [
    { prompt: 'Same prompt', answer: 'First literal answer', hint: 'Never show without a hint action' },
    { prompt: 'Correct prompt', answer: 'Correct answer' },
    { prompt: 'Same prompt', answer: 'Third literal answer' },
  ];
  const complete = (keep: boolean) => {
    let review = beginQuickReview(cards, keep, false, 'as-written', () => 0);
    assert.deepEqual(missedQuickReviewEntries(review), []);
    const rated: string[] = [];
    for (let index = 0; index < cards.length; index++) {
      review = revealQuickReview(review);
      const view = quickReviewView(review);
      if (view?.kind !== 'card' || !view.answer) assert.fail('Expected the revealed round card');
      rated.push(view.answer);
      review = scoreQuickReview(review, view.answer === cards[1]?.answer ? 'got' : 'needs-practice');
    }
    assert.deepEqual(rated, [cards[1]?.answer, cards[2]?.answer, cards[0]?.answer], 'Score order differs from authored order.');
    return review;
  };
  const done = complete(true);
  const entries = missedQuickReviewEntries(done);
  assert.deepEqual(entries.map(({ position }) => position), [0, 2]);
  assert.equal(entries[0]?.card, cards[0]);
  assert.equal(entries[1]?.card, cards[2]);
  assert.deepEqual(missedQuickReviewEntries(complete(false)), []);
  let retry = retryQuickReview(done);
  for (let index = 0; index < entries.length; index++) retry = scoreQuickReview(revealQuickReview(retry), 'needs-practice');
  assert.deepEqual(missedQuickReviewEntries(retry), [], 'The one retry keeps nothing for a second debrief.');
  assert.deepEqual(missedQuickReviewEntries(null), []);
});

test('one exact missed entry can consume the optional retry without selecting duplicate prompts or changing the original', () => {
  const cards = [
    { prompt: 'Same literal prompt', answer: 'First synthetic answer', hint: 'First synthetic hint' },
    { prompt: 'Same literal prompt', answer: 'Second synthetic answer', hint: 'Second synthetic hint' },
  ];
  const begin = beginQuickReview(cards, true, false, 'as-written', () => 0, true);
  const markMiss = (review: ReturnType<typeof beginQuickReview>) =>
    scoreQuickReview(revealQuickReview(revealQuickReviewHint(review)), 'needs-practice');
  const finished = markMiss(markMiss(begin));
  const [first, second] = missedQuickReviewEntries(finished);
  assert.ok(first && second);
  assert.deepEqual([first.position, second.position], [0, 1]);
  assert.equal(retryOnlyMissedQuickReview(finished, { ...second }), finished);
  assert.equal(retryOnlyMissedQuickReview(begin, second), begin);
  const selected = retryOnlyMissedQuickReview(finished, second);
  assert.deepEqual(quickReviewView(selected), { kind: 'card', number: 1, total: 1,
    prompt: 'Same literal prompt', hasHint: true, requiresHint: true });
  assert.equal(revealQuickReview(selected), selected);
  assert.equal(quickReviewView(revealQuickReviewHint(selected))?.kind, 'card');
  const answer = quickReviewView(revealQuickReview(revealQuickReviewHint(selected)));
  assert.deepEqual(answer, { kind: 'card', number: 1, total: 1, prompt: 'Same literal prompt',
    answer: 'Second synthetic answer' });
  const retried = markMiss(selected);
  assert.deepEqual(quickReviewView(retried), { kind: 'done', total: 1, got: 0, needsPractice: 1 });
  assert.deepEqual(missedQuickReviewEntries(retried), []);
  assert.equal(retryOnlyMissedQuickReview(retried, second), retried);
  assert.deepEqual(missedQuickReviewEntries(finished), [first, second]);
  assert.equal(quickReviewView(retryQuickReview(finished))?.kind, 'card');
});
