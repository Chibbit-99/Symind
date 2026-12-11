import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { nextStudyAction, remainingBlockFocusMinutes } from '../apps/web/src/next-study-action.ts';
import type { DraftTask, StudyBlock } from '../apps/web/src/planner-store.ts';

const day = '2027-03-14';
const at = (date: string, time = '00:00') => new Date(`${date}T${time}:00`);
const deadline = (id: string, dueDate: string, state: Partial<DraftTask> = {}): DraftTask =>
  ({ id, title: id, dueDate, subject: '', completed: false, snoozedUntil: null, ...state });
const block = (id: string, start: string, end: string, date = day): StudyBlock =>
  ({ id, title: id, day: date, start, end });

test('only a single current half-open block outranks overdue or due manual deadlines', () => {
  const overdue = deadline('overdue', '2027-03-13');
  const first = block('first', '09:00', '10:00');
  const adjacent = block('adjacent', '10:00', '11:00');
  const overlap = block('overlap', '09:30', '09:45');
  const tasks = [overdue, deadline('today', day)];
  assert.deepEqual(nextStudyAction(tasks, [adjacent, first], at(day, '09:00')),
    { kind: 'block', timing: 'active', block: first });
  assert.deepEqual(nextStudyAction(tasks, [adjacent, first, overlap], at(day, '09:30')), { kind: 'overlap' });
  assert.deepEqual(nextStudyAction(tasks, [adjacent, first, overlap], at(day, '09:45')),
    { kind: 'block', timing: 'active', block: first });
  assert.deepEqual(nextStudyAction(tasks, [adjacent, first], at(day, '10:00')),
    { kind: 'block', timing: 'active', block: adjacent });
  assert.deepEqual(nextStudyAction(tasks, [adjacent, first], at(day, '11:00')),
    { kind: 'deadline', timing: 'overdue', task: overdue });
});

test('completed and currently snoozed drafts stay excluded; midnight naturally unsnoozes', () => {
  const snoozed = deadline('snoozed', '2027-01-01', { snoozedUntil: '2027-03-15' });
  const completed = deadline('completed', '2027-01-02', { completed: true });
  const current = deadline('current due', day);
  const older = deadline('older', '2027-03-13');
  const sameDate = deadline('same date but later alphabetically', '2027-03-13');
  const future = block('upcoming today', '15:00', '16:00');
  assert.deepEqual(nextStudyAction([current, sameDate, older, snoozed, completed], [future], at(day)),
    { kind: 'deadline', timing: 'overdue', task: older });
  assert.deepEqual(nextStudyAction([current, snoozed, completed], [future], at(day, '23:59')),
    { kind: 'deadline', timing: 'today', task: current });
  assert.deepEqual(nextStudyAction([current, snoozed, completed], [future], at('2027-03-15')),
    { kind: 'deadline', timing: 'overdue', task: snoozed });
});

test('only the next seven local dates count, with timed plans preferred over same-day future deadlines', () => {
  const cutoff = deadline('on last day', '2027-03-20');
  const beyond = deadline('outside window', '2027-03-21');
  const expired = block('ended', '08:00', '09:00');
  const early = block('earlier', '13:00', '14:00', '2027-03-20');
  const late = block('later', '14:00', '15:00', '2027-03-20');
  const outside = block('next date', '13:00', '14:00', '2027-03-21');
  const tonight = block('later today', '20:00', '21:00');
  const now = at(day, '09:00');
  assert.deepEqual(nextStudyAction([beyond], [expired, outside], now), { kind: 'empty' });
  assert.deepEqual(nextStudyAction([beyond, cutoff], [expired, outside], now),
    { kind: 'deadline', timing: 'upcoming', task: cutoff });
  assert.deepEqual(nextStudyAction([beyond, cutoff], [late, outside, early], now),
    { kind: 'block', timing: 'upcoming', block: early });
  assert.deepEqual(nextStudyAction([cutoff], [early, tonight], now),
    { kind: 'block', timing: 'upcoming', block: tonight });

  const first = deadline('earlier date', '2027-03-19');
  assert.deepEqual(nextStudyAction([cutoff, first], [early], now),
    { kind: 'deadline', timing: 'upcoming', task: first });
  assert.deepEqual(nextStudyAction([beyond], [expired, outside], at('2027-03-15')),
    { kind: 'block', timing: 'upcoming', block: outside });
});

test('remaining Focus duration floors actual unelapsed time and respects the timer limits', () => {
  const date = '2027-03-15';
  const reviewed = block('synthetic', '09:00', '13:00', date);
  assert.equal(remainingBlockFocusMinutes(reviewed, at(date, '08:59')), null);
  assert.equal(remainingBlockFocusMinutes(reviewed, at(date, '10:59')), null);
  assert.equal(remainingBlockFocusMinutes(reviewed, at(date, '11:00')), 120);
  assert.equal(remainingBlockFocusMinutes(reviewed, new Date(date + 'T12:37:01')), 22);
  assert.equal(remainingBlockFocusMinutes(reviewed, at(date, '12:59')), 1);
  assert.equal(remainingBlockFocusMinutes(reviewed, new Date(date + 'T12:59:00.001')), null);
  assert.equal(remainingBlockFocusMinutes(reviewed, at(date, '13:00')), null);
  assert.equal(remainingBlockFocusMinutes(reviewed, new Date(NaN)), null);
});

test('focus handoff refuses repeated or missing hours rather than presenting a misleading duration', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { remainingBlockFocusMinutes } from './apps/web/src/next-study-action.ts';
    const read = (day, start, end, at) => remainingBlockFocusMinutes(
      { id: 'synthetic', title: 'Clock test', day, start, end }, new Date(at));
    assert.equal(read('2027-03-14', '01:30', '03:10', '2027-03-14T09:40:00Z'), null);
    assert.equal(read('2027-11-07', '00:30', '02:30', '2027-11-07T09:30:00Z'), null);
    assert.equal(read('2027-11-07', '01:15', '01:45', '2027-11-07T09:30:00Z'), null);
    assert.equal(read('2027-03-14', '03:10', '04:00', '2027-03-14T10:20:00Z'), 40);
  `], { env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000 });
});
