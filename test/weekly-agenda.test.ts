import assert from 'node:assert/strict';
import test from 'node:test';
import type { DraftTask, StudyBlock } from '../apps/web/src/planner-store.ts';
import { manualAgendaForWeek } from '../apps/web/src/weekly-agenda.ts';

test('weekly manual agenda has seven date-only slots across year and daylight-saving boundaries', () => {
  assert.deepEqual(
    manualAgendaForWeek([], [], new Date(2027, 11, 28, 23, 55)).map(day => day.date),
    ['2027-12-28', '2027-12-29', '2027-12-30', '2027-12-31', '2028-01-01', '2028-01-02', '2028-01-03'],
  );
  assert.deepEqual(
    manualAgendaForWeek([], [], new Date(2027, 2, 12, 23, 55)).map(day => day.date),
    ['2027-03-12', '2027-03-13', '2027-03-14', '2027-03-15', '2027-03-16', '2027-03-17', '2027-03-18'],
  );
  assert.deepEqual(
    manualAgendaForWeek([], [], new Date(2027, 3, 2, 23, 55)).map(day => day.date),
    ['2027-04-02', '2027-04-03', '2027-04-04', '2027-04-05', '2027-04-06', '2027-04-07', '2027-04-08'],
  );
});

const deadline = (id: string, date: string, overrides: Partial<DraftTask> = {}): DraftTask =>
  ({ id, title: id, subject: '', dueDate: date, completed: false, snoozedUntil: null, ...overrides });
const block = (id: string, day: string, start: string): StudyBlock =>
  ({ id, title: id, day, start, end: '22:00' });

test('agenda combines active original deadlines and timed blocks without changing inputs', () => {
  const drafts = [
    deadline('overdue', '2027-03-09'),
    deadline('today', '2027-03-10'),
    deadline('completed', '2027-03-12', { completed: true }),
    deadline('snoozed', '2027-03-11', { snoozedUntil: '2027-03-14' }),
    deadline('back-from-snooze', '2027-03-12', { snoozedUntil: '2027-03-10' }),
    deadline('last', '2027-03-16'),
    deadline('outside', '2027-03-17'),
  ];
  const blocks = [
    block('outside', '2027-03-17', '17:00'), block('later', '2027-03-12', '19:00'),
    block('earlier', '2027-03-12', '14:00'), block('past', '2027-03-09', '13:00'),
    block('last', '2027-03-16', '15:00'),
  ];
  const original = structuredClone({ drafts, blocks });
  const days = manualAgendaForWeek(drafts, blocks, new Date(2027, 2, 10, 23, 59));
  assert.deepEqual(days.map(day => day.deadlines.map(task => task.id)),
    [['today'], [], ['back-from-snooze'], [], [], [], ['last']]);
  assert.deepEqual(days.map(day => day.blocks.map(task => task.id)),
    [[], [], ['earlier', 'later'], [], [], [], ['last']]);
  assert.deepEqual({ drafts, blocks }, original);
});
