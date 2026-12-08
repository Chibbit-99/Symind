import assert from 'node:assert/strict';
import test from 'node:test';
import { changePracticeTargetCount, parsePracticeTarget, stepPracticeTarget } from '../apps/web/src/practice-target.ts';

test('manual practice targets are bounded and retain literal activity text', () => {
  assert.deepEqual(parsePracticeTarget('  <Algebra> 📘  ', '30'), {
    title: '<Algebra> 📘', target: 30, completed: 0,
  });
  for (const count of ['', '0', '31', '10.5', 'Infinity', '1e1', ' 2', '01']) {
    assert.equal(parsePracticeTarget('Practice', count), null);
  }
  for (const title of ['', ' ', 'Too\nlong line', 'Raw\u0000control', 'x'.repeat(121)]) {
    assert.equal(parsePracticeTarget(title, '1'), null);
  }
  assert.equal(parsePracticeTarget('x'.repeat(120), '1')?.title.length, 120);
});

test('progress is reversible, bounded and does not change earlier state', () => {
  const first = parsePracticeTarget('Essay examples', '2');
  assert(first);
  assert.equal(stepPracticeTarget(first, -1), first);
  const one = stepPracticeTarget(first, 1);
  const two = stepPracticeTarget(one, 1);
  assert.equal(first.completed, 0);
  assert.equal(one.completed, 1);
  assert.equal(two.completed, 2);
  assert.equal(stepPracticeTarget(two, 1), two);
  assert.deepEqual(stepPracticeTarget(two, -1), one);
  assert.deepEqual(stepPracticeTarget(stepPracticeTarget(two, -1), -1), first);
});

test('adjusting a target does not edit or add repetitions, even when equality completes it', () => {
  const current = { title: 'Literal <practice> 📘', target: 5, completed: 2 };
  for (const count of ['', '0', '1', '31', '02', '3.2', ' 2', '2e0']) {
    assert.equal(changePracticeTargetCount(current, count), null);
  }
  assert.equal(changePracticeTargetCount(current, '5'), current);
  const equal = changePracticeTargetCount(current, '2');
  assert.deepEqual(equal, { ...current, target: 2 });
  assert(equal);
  assert.equal(stepPracticeTarget(equal, 1), equal);
  const increased = changePracticeTargetCount(equal, '8');
  assert.deepEqual(increased, { ...current, target: 8 });
  assert.deepEqual(current, { title: 'Literal <practice> 📘', target: 5, completed: 2 });
});
