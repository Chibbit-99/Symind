import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeManualSubjects } from '../apps/web/src/subjects-summary.ts';
import type { DraftTask } from '../apps/web/src/planner-store.ts';

const today = '2027-03-10';
const task = (id: string, subject: string, dueDate: string, state: Partial<DraftTask> = {}): DraftTask =>
  ({ id, title: id, subject, dueDate, completed: false, snoozedUntil: null, ...state });

test('counts existing buckets and does not select snoozed or completed deadlines as earliest', () => {
  const history = task('already done', 'Maths', '2027-01-01', { completed: true, snoozedUntil: '2027-04-01' });
  const muted = task('muted', 'Maths', '2027-02-01', { snoozedUntil: '2027-03-11' });
  const later = task('later', 'Maths', '2027-03-16');
  const due = task('due', 'Maths', today);
  const overdue = task('overdue', 'Maths', '2027-03-09');
  const input = [history, due, later, muted, overdue];
  assert.deepEqual(summarizeManualSubjects(input, today), [
    { subject: 'Maths', due: 2, later: 1, snoozed: 1, completed: 1, earliest: '2027-03-09',
      earliestCount: 1, earliestTask: overdue },
  ]);
  assert.deepEqual(input, [history, due, later, muted, overdue]);
});

test('keeps a literal named subject distinct from a blank subject and preserves text', () => {
  const input = [task('untagged', '', today), task('tagged', 'No subject assigned', '2027-03-11'),
    task('markup', '<b>Design</b>', '2027-03-12', { completed: true })];
  const result = summarizeManualSubjects(input, today);
  assert.deepEqual(result, [
    { subject: '<b>Design</b>', due: 0, later: 0, snoozed: 0, completed: 1, earliest: null, earliestCount: 0, earliestTask: null },
    { subject: 'No subject assigned', due: 0, later: 1, snoozed: 0, completed: 0, earliest: '2027-03-11',
      earliestCount: 1, earliestTask: input[1] },
    { subject: null, due: 1, later: 0, snoozed: 0, completed: 0, earliest: today, earliestCount: 1, earliestTask: input[0] },
  ]);
  assert.deepEqual(summarizeManualSubjects([...input].reverse(), today), result);
});

test('reclassifies snoozes and due dates exactly at the local calendar date boundary', () => {
  const input = [task('snoozed until midnight', 'Reading', today, { snoozedUntil: '2027-03-11' }),
    task('upcoming until midnight', 'Reading', '2027-03-11')];
  assert.deepEqual(summarizeManualSubjects(input, today), [
    { subject: 'Reading', due: 0, later: 1, snoozed: 1, completed: 0, earliest: '2027-03-11',
      earliestCount: 1, earliestTask: input[1] },
  ]);
  assert.deepEqual(summarizeManualSubjects(input, '2027-03-11'), [
    { subject: 'Reading', due: 2, later: 0, snoozed: 0, completed: 0, earliest: today, earliestCount: 1, earliestTask: input[0] },
  ]);
  assert.deepEqual(summarizeManualSubjects([], today), []);
});

test('matching earliest dates never nominate an arbitrary row, even when titles match', () => {
  const first = task('same-1', 'Maths', today, { title: 'Same title' });
  const second = task('same-2', 'Maths', today, { title: first.title });
  const different = task('same-3', 'Reading', today, { title: first.title });
  const later = task('later', 'Maths', '2027-03-12');
  const input = [first, different, later, second];
  const result = summarizeManualSubjects(input, today);
  assert.deepEqual(result.map(({ subject, earliest, earliestCount, earliestTask }) =>
    [subject, earliest, earliestCount, earliestTask?.id ?? null]), [
    ['Maths', today, 2, null], ['Reading', today, 1, different.id],
  ]);
  assert.deepEqual(summarizeManualSubjects([...input].reverse(), today), result);
});
