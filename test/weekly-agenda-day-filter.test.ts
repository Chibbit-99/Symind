import assert from 'node:assert/strict';
import test from 'node:test';
import { agendaDayIsEmpty } from '../apps/web/src/weekly-agenda.ts';

const date = '2027-03-10';

test('shown manual deadlines or study blocks keep a day even without a saved-file scope', () => {
  for (const scope of ['hidden', 'reading', 'none', 'unavailable'] as const) {
    assert.equal(agendaDayIsEmpty(date, true, scope), false);
    assert.equal(agendaDayIsEmpty(date, false, scope), true);
  }
});

test('a positive saved-file count keeps only its own day, even without manual items', () => {
  const scope = new Map([[date, 0], ['2027-03-11', 2]]);
  assert.equal(agendaDayIsEmpty(date, false, scope), true);
  assert.equal(agendaDayIsEmpty('2027-03-11', false, scope), false);
  assert.equal(agendaDayIsEmpty('2027-03-12', false, scope), true);
  assert.equal(agendaDayIsEmpty(date, true, scope), false);
  assert.deepEqual([...scope], [[date, 0], ['2027-03-11', 2]]);
});
