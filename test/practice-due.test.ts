import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectDuePractice } from '../packages/shared/src/practice-due.mts';

const today = '2027-03-11';
const card = (key: string, dueOn: string | null) => ({ key, dueOn });
const invalid = { kind: 'invalid' };

test('selects only currently due cards, oldest first with a stable codepoint tie-break', () => {
  const rows = Object.freeze([
    Object.freeze(card('today-b', today)),
    Object.freeze(card('z', '2027-03-05')),
    Object.freeze(card('_', '2027-03-05')),
    Object.freeze(card('A', '2027-03-05')),
    Object.freeze(card('0', '2027-03-05')),
    Object.freeze(card('-', '2027-03-05')),
    Object.freeze(card('unscheduled', null)),
    Object.freeze(card('future', '2027-03-12')),
    Object.freeze(card('today-a', today)),
    Object.freeze(card('oldest', '2027-03-03')),
  ]);
  const original = rows.map(row => ({ ...row }));
  const expected = {
    kind: 'ready', keys: ['oldest', '-', '0', 'A', '_', 'z', 'today-a', 'today-b'], additionalDueInCandidates: 0,
  };
  assert.deepEqual(selectDuePractice(rows, today), expected);
  assert.deepEqual(selectDuePractice(rows.toReversed(), today), expected);
  assert.deepEqual(rows, original);
});

test('uses the ten-card session cap and counts additional eligible rows only within the supplied set', () => {
  const eligible = Array.from({ length: 13 }, (_, index) => card('due-' + String(index).padStart(2, '0'), today));
  const all = [...eligible, ...Array.from({ length: 237 }, (_, index) => card('future-' + index, '2027-03-12'))];
  assert.deepEqual(selectDuePractice(all, today), {
    kind: 'ready', keys: eligible.slice(0, 10).map(row => row.key), additionalDueInCandidates: 3,
  });
  assert.deepEqual(selectDuePractice([...all, card('over-bound', null)], today), invalid);
  assert.deepEqual(selectDuePractice([], today), { kind: 'ready', keys: [], additionalDueInCandidates: 0 });
  assert.deepEqual(selectDuePractice([card('new', null)], today), { kind: 'ready', keys: [], additionalDueInCandidates: 0 });
});

test('checks exact Gregorian dates without clock or timezone inference', () => {
  for (const date of ['0000-01-01', '1900-02-29', '2100-02-29', '2027-03-00', '2027-03-32', '2027-06-31',
    '2027-00-10', '2027-13-10', '2027-3-11', '2027-03-11\n', '2027-03-11T00:00:00Z', '10000-01-01']) {
    assert.deepEqual(selectDuePractice([], date), invalid);
    assert.deepEqual(selectDuePractice([card('bad-day', date)], today), invalid);
  }
  const zones = ['UTC', 'America/Los_Angeles', 'Pacific/Auckland'];
  const before = process.env.TZ;
  try {
    for (const zone of zones) {
      process.env.TZ = zone;
      assert.deepEqual(selectDuePractice([
        card('first-year', '0001-01-01'), card('century-leap', '2000-02-29'), card('last-year', '9999-12-31'),
      ], '2024-02-29'), { kind: 'ready', keys: ['first-year', 'century-leap'], additionalDueInCandidates: 0 });
      assert.deepEqual(selectDuePractice([card('after', '2027-03-15'), card('change-day', '2027-03-14')],
        '2027-03-14'), { kind: 'ready', keys: ['change-day'], additionalDueInCandidates: 0 });
    }
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test('fails closed on duplicate keys, non-plain/sparse data and unexpected properties without reading getters', () => {
  let getterRuns = 0;
  const withGetter = { get key() { getterRuns++; return 'unexpected'; }, dueOn: today };
  const withIndexGetter = [card('plain', today)];
  Object.defineProperty(withIndexGetter, '0', { enumerable: true, get() { getterRuns++; return card('unexpected', today); } });
  const withExtraArrayProperty = Object.assign([card('plain', today)], { unexpected: false });
  const withHiddenField = Object.defineProperty(card('hidden', today), 'dueOn', { enumerable: false });
  const nullPrototype = Object.assign(Object.create(null), card('null-prototype', today));
  assert.deepEqual(selectDuePractice([nullPrototype, card('x'.repeat(64), today)], today), {
    kind: 'ready', keys: ['null-prototype', 'x'.repeat(64)], additionalDueInCandidates: 0,
  });
  for (const rows of [
    null, 'not-array', { 0: card('plain', today), length: 1 }, Array(1), withExtraArrayProperty, withIndexGetter,
    [card('duplicate', today), card('duplicate', null)], [card('duplicate', null), card('duplicate', '2027-04-03')],
    [withGetter], [new Date()], [null], [withHiddenField], [{ key: 'missing-date' }], [card('', today)],
    [card('x'.repeat(65), today)], [card('bad/key', today)], [card('bad\n', today)], [card('π', today)],
    [{ ...card('extra', today), score: 7 }], [{ ...card('symbol', today), [Symbol('hidden text')]: 'opaque' }],
  ]) assert.deepEqual(selectDuePractice(rows, today), invalid);
  assert.equal(getterRuns, 0);
});
