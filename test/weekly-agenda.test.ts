import assert from 'node:assert/strict';
import test from 'node:test';
import type { DraftTask, StudyBlock } from '../apps/web/src/planner-store.ts';
import { agendaDeadlinesForSubject, agendaSubjectChoices, manualAgendaForWeek, unallocatedPreferredMinutes } from '../apps/web/src/weekly-agenda.ts';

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

test('unallocated time subtracts the clipped union, not the sum of overlapping blocks', () => {
  const day = '2027-03-11';
  const timed = (id: string, start: string, end: string, date = day): StudyBlock =>
    ({ id, day: date, title: id, start, end });
  const items = [
    timed('after', '12:30', '14:00'), timed('adjacent', '09:30', '10:00'),
    timed('partial before', '08:30', '09:15'), timed('overlap', '09:10', '09:30'),
    timed('partial after', '11:40', '12:15'), timed('other day', '09:00', '12:00', '2027-03-10'),
    timed('touch start', '07:30', '09:00'), timed('touch end', '12:00', '12:30'),
  ];
  const original = structuredClone(items);
  const now = new Date(2027, 2, 10, 23, 59);
  const hours = { start: '09:00', end: '12:00' };
  assert.equal(unallocatedPreferredMinutes(day, items, hours, now), 100);
  assert.deepEqual(items, original);
});

test('today excludes elapsed and partially elapsed minutes without carrying time across dates', () => {
  const date = '2027-03-11';
  const hours = { start: '09:00', end: '10:00' };
  const block = { id: 'short', title: 'short', day: date, start: '09:20', end: '09:30' };
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 11, 8, 59)), 50);
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 11, 9, 15)), 35);
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 11, 9, 15, 1)), 34);
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 11, 9, 25)), 30);
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 11, 10, 0)), 0);
  assert.equal(unallocatedPreferredMinutes(date, [block], hours, new Date(2027, 2, 12, 0, 1)), 0);
  assert.equal(unallocatedPreferredMinutes('2027-03-12', [block], hours, new Date(2027, 2, 11, 23, 59)), 60);
  assert.equal(unallocatedPreferredMinutes(date, [block], null, new Date(2027, 2, 11, 9, 0)), null);
});

test('preferred time deliberately uses wall-clock minutes on a spring transition', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const start = new Date(2027, 2, 14, 1);
    const end = new Date(2027, 2, 14, 3);
    assert.equal((end.getTime() - start.getTime()) / 60_000, 60);
    assert.equal(unallocatedPreferredMinutes('2027-03-14', [], { start: '01:00', end: '03:00' },
      new Date(2027, 2, 13, 23, 59)), 120);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('weekly subjects filter only available manual deadlines without mixing literal names and unassigned', () => {
  const day = '2027-03-10';
  const drafts = [
    deadline('blank', day),
    deadline('similar', day, { subject: 'Unassigned deadlines' }),
    deadline('literal-key', day, { subject: 'all' }),
    deadline('snoozed', day, { subject: 'Hidden', snoozedUntil: '2027-03-11' }),
    deadline('outside', '2027-03-17', { subject: 'Outside range' }),
  ];
  const days = manualAgendaForWeek(drafts, [block('study', day, '16:00')], new Date(2027, 2, 10, 9));
  const [first] = days;
  assert(first);
  assert.deepEqual(agendaSubjectChoices(days), [
    { key: 'all', label: 'All subjects' },
    { key: 'unassigned', label: 'Unassigned deadlines' },
    { key: 'subject:all', label: 'Subject: all' },
    { key: 'subject:Unassigned deadlines', label: 'Subject: Unassigned deadlines' },
  ]);
  assert.deepEqual(agendaDeadlinesForSubject(first, 'unassigned').map(task => task.id), ['blank']);
  assert.deepEqual(agendaDeadlinesForSubject(first, 'subject:Unassigned deadlines').map(task => task.id), ['similar']);
  assert.deepEqual(agendaDeadlinesForSubject(first, 'subject:all').map(task => task.id), ['literal-key']);
  assert.equal(agendaDeadlinesForSubject(first, 'all').length, 3);
  assert.deepEqual(first.blocks.map(row => row.id), ['study']);
});
