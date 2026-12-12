import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { canvasWeekCandidates, compareStudySlots, explainManualWeekShortfalls, findStudySlot, manualWeekIsCurrent, previewCanvasDateStudySlot, previewCanvasTimedStudySlot, previewCanvasStudyWeek, previewManualStudyWeek, previewPrepSessions, temporaryAllDayDates, temporaryCalendarConflict, weeklyDeadlineMatches } from '../apps/web/src/study-slot.ts';
import { previewCalendar } from '../packages/shared/src/calendar.ts';
import type { DraftTask, StudyBlock, StudyHours } from '../apps/web/src/planner-store.ts';

const hours = { start: '09:00', end: '11:00' };
const day = '2027-03-14';
const at = (date: string, time = '00:00:00') => new Date(date + 'T' + time);
const block = (start: string, end: string, date = day): StudyBlock =>
  ({ id: date + '-' + start, title: 'Synthetic block', start, end, day: date });

test('exact weekly subject scoping never matches a similar name or title and distinguishes unassigned', () => {
  const target = { title: 'CAFÉ notes', subject: 'Café' };
  const similar = { title: target.title, subject: 'Café archive' };
  const unassigned = { title: target.title, subject: '' };
  assert.equal(weeklyDeadlineMatches(target, 'café', 'Café'), true);
  assert.equal(weeklyDeadlineMatches(similar, 'café', 'Café'), false);
  assert.equal(weeklyDeadlineMatches(target, 'café', 'café'), false);
  assert.equal(weeklyDeadlineMatches(target, 'not a match', 'Café'), false);
  assert.equal(weeklyDeadlineMatches(unassigned, '', ''), true);
  assert.equal(weeklyDeadlineMatches(target, '', ''), false);
  assert.equal(weeklyDeadlineMatches(similar, '', null), true);
  assert.equal(weeklyDeadlineMatches(target, null, null), false);
});

test('allows exact-fit gaps and touching boundaries at both ends', () => {
  const blocks = [block('10:00', '11:00'), block('08:00', '09:00')];
  assert.deepEqual(findStudySlot(hours, blocks, 60, day, at(day)),
    { kind: 'slot', day, start: '09:00', end: '10:00' });
  assert.deepEqual(findStudySlot(hours, blocks, 61, day, at(day)), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, [block('09:00', '10:00')], 60, day, at(day)),
    { kind: 'slot', day, start: '10:00', end: '11:00' });
});

test('skips nested, overlapping and adjacent saved blocks without opening a false gap', () => {
  const blocks = [block('10:10', '10:30'), block('08:30', '10:10'), block('09:10', '09:25'), block('09:30', '10:15')];
  assert.deepEqual(findStudySlot(hours, blocks, 30, day, at(day)),
    { kind: 'slot', day, start: '10:30', end: '11:00' });
  assert.deepEqual(findStudySlot(hours, blocks, 31, day, at(day)), { kind: 'no-fit' });
  assert.equal(blocks[0]?.start, '10:10');
});

test('starts at the next whole local minute when time has elapsed and never carries a block overnight', () => {
  assert.deepEqual(findStudySlot(hours, [], 30, day, at(day, '09:34:00.001')),
    { kind: 'slot', day, start: '09:35', end: '10:05' });
  assert.deepEqual(findStudySlot(hours, [], 30, day, at(day, '10:30:00')),
    { kind: 'slot', day, start: '10:30', end: '11:00' });
  assert.deepEqual(findStudySlot(hours, [], 30, day, at(day, '10:30:01')), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, [], 30, '', at(day, '23:59:59')),
    { kind: 'slot', day: '2027-03-15', start: '09:00', end: '09:30' });
});

test('uses seven inclusive local dates, including across an offset change and a year boundary', () => {
  const occupied = ['13', '14', '15', '16', '17', '18'].map(d => block('09:00', '11:00', '2027-03-' + d));
  const now = at('2027-03-13', '23:59:00');
  const last = { kind: 'slot', day: '2027-03-19', start: '09:00', end: '09:25' };
  assert.deepEqual(findStudySlot(hours, occupied, 25, '', now), last);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-19', now), last);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-18', now), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, [...occupied, block('09:00', '11:00', '2027-03-19')], 25,
    '2027-03-20', now), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, [], 25, '', at('2027-12-31', '23:59:30')),
    { kind: 'slot', day: '2028-01-01', start: '09:00', end: '09:25' });
});

test('uses From as an inclusive lower bound without moving the seven-date horizon or elapsed minute', () => {
  const now = at('2027-03-13', '09:08:10');
  const occupied = [block('09:00', '11:00', '2027-03-15'), block('09:00', '09:30', '2027-03-16')];
  const today = { kind: 'slot', day: '2027-03-13', start: '09:09', end: '09:34' };
  const later = { kind: 'slot', day: '2027-03-16', start: '09:30', end: '09:55' };
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-20', now, '', ''), today);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-12', now), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-13', now, '', '2027-03-13'), today);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-15', now, '', '2027-03-15'), { kind: 'no-fit' });
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-16', now, '', '2027-03-15'), later);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-16', now, '', '2027-03-16'), later);
  assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-20', now, '', '2027-03-19'),
    { kind: 'slot', day: '2027-03-19', start: '09:00', end: '09:25' });
  assert.deepEqual(findStudySlot(hours, [...occupied, block('09:00', '11:00', '2027-03-19')], 25,
    '2027-03-20', now, '', '2027-03-19'), { kind: 'no-fit' });
  for (const from of ['2027-03-12', '2027-03-20', '2027-02-30', '2027-3-15', '2027-03-17']) {
    assert.deepEqual(findStudySlot(hours, occupied, 25, '2027-03-16', now, '', from), { kind: 'invalid-range' });
  }
});

test('compares at most three distinct non-overlapping starts without widening the range or moving the first result', () => {
  const now = at('2027-03-13', '09:08:10');
  const occupied = [block('09:34', '10:21', '2027-03-13')];
  const slot = (date: string, start: string, end: string) => ({ kind: 'slot', day: date, start, end });
  assert.deepEqual(compareStudySlots(hours, occupied, 25, '', now), { kind: 'choices', slots: [
    findStudySlot(hours, occupied, 25, '', now),
    slot('2027-03-13', '10:21', '10:46'),
    slot('2027-03-14', '09:00', '09:25'),
  ] });
  assert.deepEqual(compareStudySlots(hours, occupied, 60, '2027-03-13', now), { kind: 'no-fit' });
  assert.deepEqual(compareStudySlots(hours, occupied, 25, '2027-03-13', now, '2027-03-13'), { kind: 'choices', slots: [
    slot('2027-03-13', '09:09', '09:34'), slot('2027-03-13', '10:21', '10:46'),
  ] });
  assert.deepEqual(compareStudySlots(hours, occupied, 120, '2027-03-15', now, '2027-03-15'), {
    kind: 'choices', slots: [slot('2027-03-15', '09:00', '11:00')],
  });
  assert.deepEqual(compareStudySlots(hours, occupied, 25, '', now, '2027-03-20'), { kind: 'invalid-range' });
  assert.equal(occupied[0]?.end, '10:21');
});

test('rejects invalid date/duration inputs without coercion or side effects', () => {
  for (const minutes of [4, 121, 8.5, Number.NaN]) {
    assert.deepEqual(findStudySlot(hours, [], minutes, day, at(day)), { kind: 'invalid-duration' });
  }
  assert.deepEqual(findStudySlot(hours, [], 25, '2027-02-29', at(day)), { kind: 'invalid-date' });
  assert.deepEqual(findStudySlot(hours, [], 25, '2027-03-13', at(day)), { kind: 'no-fit' });
});

test('skips missing, unequal-elapsed and ambiguous repeated wall times in named zones', () => {
  const moduleUrl = new URL('../apps/web/src/study-slot.ts', import.meta.url).href;
  const cases = [
    { zone: 'America/New_York', spring: '2027-03-14', autumn: '2027-11-07', repeatStart: '01:00', repeatEnd: '02:00' },
    { zone: 'Australia/Sydney', spring: '2027-10-03', autumn: '2027-04-04', repeatStart: '02:00', repeatEnd: '03:00' },
  ];
  for (const { zone, spring, autumn, repeatStart, repeatEnd } of cases) {
    const script = `
      import assert from 'node:assert/strict';
      import { compareStudySlots, explainManualWeekShortfalls, findStudySlot, previewManualStudyWeek, previewPrepSessions, temporaryCalendarConflict }
        from ${JSON.stringify(moduleUrl)};
      assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, ${JSON.stringify(zone)});
      const spring = ${JSON.stringify(spring)}, autumn = ${JSON.stringify(autumn)};
      const on = (day, start, end, duration, blocks = []) =>
        findStudySlot({ start, end }, blocks, duration, day, new Date(day + 'T00:00:00'));
      assert.deepEqual(on(spring, '02:00', '02:45', 20), { kind: 'no-fit' });
      assert.deepEqual(on(spring, '01:30', '03:30', 120), { kind: 'no-fit' });
      assert.deepEqual(on(spring, '01:45', '04:00', 30), { kind: 'slot', day: spring, start: '03:00', end: '03:30' });
      // Sydney skips 02:00; New York skips 02:00. Only the two elapsed-safe half hours after the jump fit.
      assert.deepEqual(compareStudySlots({ start: '01:45', end: '04:00' }, [], 30, spring, new Date(spring + 'T00:00:00')), {
        kind: 'choices', slots: [
          { kind: 'slot', day: spring, start: '03:00', end: '03:30' },
          { kind: 'slot', day: spring, start: '03:30', end: '04:00' },
        ],
      });
      const block = { id: 'synthetic', title: 'Synthetic', day: spring, start: '03:05', end: '03:25' };
      assert.deepEqual(on(spring, '01:45', '04:00', 30, [block]),
        { kind: 'slot', day: spring, start: '03:25', end: '03:55' });

      const following = new Date(spring + 'T12:00:00');
      following.setDate(following.getDate() + 2);
      const cutoff = [following.getFullYear(), following.getMonth() + 1, following.getDate()]
        .map(value => String(value).padStart(2, '0')).join('-');
      const prep = previewPrepSessions({ start: '01:45', end: '04:00' }, [block], cutoff, 30, 2,
        new Date(spring + 'T00:00:00'));
      assert.equal(prep.shortfall, 0);
      assert.deepEqual(prep.slots[0], { kind: 'slot', day: spring, start: '03:25', end: '03:55' });
      const tasks = ['a', 'b'].map(id => ({ id, title: id, dueDate: cutoff, subject: '', completed: false, snoozedUntil: null }));
      const week = previewManualStudyWeek(tasks, ['b', 'a'], { start: '01:45', end: '04:30' }, [block], 30,
        new Date(spring + 'T00:00:00'));
      assert.deepEqual(week.map(entry => entry.slot), [
        { kind: 'slot', day: spring, start: '03:25', end: '03:55' },
        { kind: 'slot', day: spring, start: '03:55', end: '04:25' },
      ]);

      const mixed = previewManualStudyWeek(tasks, ['b', 'a'], { start: '01:45', end: '04:30' }, [block], 30,
        new Date(spring + 'T00:00:00'), '', [{ deadlineId: 'a', minutes: 15 }, { deadlineId: 'b', minutes: 45 }]);
      assert.deepEqual(mixed.map(entry => entry.slot), [
        { kind: 'slot', day: spring, start: '03:25', end: '03:40' },
        { kind: 'slot', day: spring, start: '03:40', end: '04:25' },
      ]);

      const springDate = new Date(spring + 'T00:00:00');
      const springDue = new Date(spring + 'T12:00:00');
      springDue.setDate(springDue.getDate() + 1);
      const onlyTomorrow = { ...tasks[0], dueDate: [
        springDue.getFullYear(), springDue.getMonth() + 1, springDue.getDate(),
      ].map(value => String(value).padStart(2, '0')).join('-') };
      const gapHours = { start: '02:00', end: '02:45' };
      const gapPlan = previewManualStudyWeek([onlyTomorrow], ['a'], gapHours, [], 20, springDate);
      assert.deepEqual(explainManualWeekShortfalls(gapPlan, gapHours, [], 20, springDate),
        [{ deadlineId: 'a', reason: 'no-valid-time' }]);

      const normallyOpen = { start: '01:30', end: '04:30' };
      const shorter = [{ day: spring, start: '02:00', end: '03:30' }];
      const shifted = previewManualStudyWeek([onlyTomorrow], ['a'], normallyOpen, [block], 20, springDate, '', [], shorter);
      assert.deepEqual(shifted.map(entry => entry.slot), [null]); // The late 03:25 gap cannot fit.
      assert.deepEqual(explainManualWeekShortfalls(shifted, normallyOpen, [block], 20, springDate, '', [], shorter),
        [{ deadlineId: 'a', reason: 'saved-blocks' }]);

      const repeatStart = ${JSON.stringify(repeatStart)}, repeatEnd = ${JSON.stringify(repeatEnd)};
      const after = repeatEnd.startsWith('02') ? '02:25' : '03:25';
      assert.deepEqual(on(autumn, repeatStart, repeatEnd, 25), { kind: 'no-fit' });
      assert.deepEqual(on(autumn, repeatStart, after, 25),
        { kind: 'slot', day: autumn, start: repeatEnd, end: after });
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: zone }, timeout: 5000,
    });
  }
});

test('prep preview uses one earliest gap per allowed day and never guesses at a due-day cutoff', () => {
  const now = at('2027-03-10', '09:30:00.001');
  const occupied = [block('09:00', '11:00', '2027-03-11'), block('09:00', '09:30', '2027-03-12')];
  assert.deepEqual(previewPrepSessions(hours, occupied, '2027-03-13', 30, 3, now), {
    slots: [
      { kind: 'slot', day: '2027-03-10', start: '09:31', end: '10:01' },
      { kind: 'slot', day: '2027-03-12', start: '09:30', end: '10:00' },
    ],
    shortfall: 1,
  });
  assert.deepEqual(previewPrepSessions(hours, [], '2027-03-10', 30, 2, now), { slots: [], shortfall: 2 });
  assert.deepEqual(previewPrepSessions(hours, [], '2027-03-09', 30, 1, now), { slots: [], shortfall: 1 });
  assert.equal(previewPrepSessions(hours, [], '2027-02-29', 30, 1, now), null);
  assert.equal(previewPrepSessions(hours, [], '2027-03-13', 4, 1, now), null);
  assert.equal(previewPrepSessions(hours, [], '2027-03-13', 30, 4, now), null);
});

test('prep preview keeps its original seven-day horizon even when later dates contain better slots', () => {
  const date = '2027-03-10';
  const fullyBooked = ['10', '11', '12', '13', '14', '15'].map(d => block('09:00', '11:00', '2027-03-' + d));
  assert.deepEqual(previewPrepSessions(hours, fullyBooked, '2027-03-25', 25, 3, at(date)), {
    slots: [{ kind: 'slot', day: '2027-03-16', start: '09:00', end: '09:25' }],
    shortfall: 2,
  });
});

const deadline = (id: string, dueDate: string, completed = false, snoozedUntil: string | null = null): DraftTask =>
  ({ id, title: `Synthetic ${id}`, subject: '', dueDate, completed, snoozedUntil });

test('manual week allocates shared gaps by earliest due date and stable ties, with every shortfall visible', () => {
  const now = at('2027-03-10', '08:00:00');
  const tasks = [
    deadline('d-later', '2027-03-12'), deadline('c', '2027-03-11'),
    deadline('a', '2027-03-11'), deadline('b', '2027-03-11'),
  ];
  const saved = [block('09:25', '09:35', '2027-03-10')];
  const plan = previewManualStudyWeek(tasks, ['d-later', 'c', 'b', 'a'], hours, saved, 40, now);
  assert.deepEqual(plan?.map(item => [item.task.id, item.slot]), [
    ['a', { kind: 'slot', day: '2027-03-10', start: '09:35', end: '10:15' }],
    ['b', { kind: 'slot', day: '2027-03-10', start: '10:15', end: '10:55' }],
    ['c', null],
    ['d-later', { kind: 'slot', day: '2027-03-11', start: '09:00', end: '09:40' }],
  ]);
  assert.deepEqual(tasks.map(task => task.id), ['d-later', 'c', 'a', 'b']);
  assert.deepEqual(saved, [block('09:25', '09:35', '2027-03-10')]);
});

test('manual weekly effort applies per selected deadline without changing default or sharing a reserved gap', () => {
  const now = at('2027-03-10', '09:00:00');
  const hours = { start: '09:00', end: '10:30' };
  const tasks = [deadline('a', '2027-03-11'), deadline('b', '2027-03-11'), deadline('c', '2027-03-11')];
  const saved = [block('09:25', '09:30', '2027-03-10')];
  const ids = ['c', 'b', 'a'];
  const overrides = [{ deadlineId: 'b', minutes: 45 }, { deadlineId: 'a', minutes: 15 }];
  const plan = previewManualStudyWeek(tasks, ids, hours, saved, 30, now, '', overrides);
  assert(plan);
  assert.deepEqual(plan.map(({ task, slot }) => [task.id, slot?.start ?? null, slot?.end ?? null]), [
    ['a', '09:00', '09:15'], ['b', '09:30', '10:15'], ['c', null, null],
  ]);
  const defaultPlan = previewManualStudyWeek(tasks, ids, hours, saved, 30, now);
  assert.deepEqual(previewManualStudyWeek(tasks, ids, hours, saved, 30, now, '', []), defaultPlan);
  assert.deepEqual(defaultPlan?.map(({ slot }) => slot?.start ?? null), ['09:30', '10:00', null]);
  assert.equal(manualWeekIsCurrent(plan, hours, saved, 30, now, '', overrides), true);
  assert.equal(manualWeekIsCurrent(plan, hours, saved, 30, now, '', [{ deadlineId: 'b', minutes: 46 }, { deadlineId: 'a', minutes: 15 }]), false);
  assert.equal(manualWeekIsCurrent(plan, hours, saved, 30, now), false);
  assert.deepEqual(previewManualStudyWeek(tasks, ids, hours, saved, 30, now, '2027-03-10', overrides)
    ?.map(({ slot }) => slot), [null, null, null]);

  for (const effort of [
    [{ deadlineId: 'foreign', minutes: 30 }],
    [{ deadlineId: 'a', minutes: 15 }, { deadlineId: 'a', minutes: 30 }],
    [{ deadlineId: 'a', minutes: 4 }],
    [{ deadlineId: 'a', minutes: 121 }],
    [{ deadlineId: 'a', minutes: 15.5 }],
    [{ deadlineId: 'a', minutes: Number.NaN }],
    [...overrides, { deadlineId: 'c', minutes: 30 }, { deadlineId: 'd', minutes: 30 }],
  ]) assert.equal(previewManualStudyWeek(tasks, ids, hours, saved, 30, now, '', effort), null);
});

test('shortfall explanations remove exactly one local constraint and never return a counterfactual slot', () => {
  const now = at('2027-03-10', '09:00:00');
  const hours = { start: '09:00', end: '10:00' };
  const a = deadline('a', '2027-03-11');
  const b = deadline('b', '2027-03-11');
  const inspect = (
    tasks: DraftTask[], hours: StudyHours, saved: StudyBlock[], duration: number, skip = '',
    effort: { deadlineId: string; minutes: number }[] = [],
  ) => {
    const plan = previewManualStudyWeek(tasks, tasks.map(task => task.id), hours, saved, duration, now, skip, effort);
    assert(plan);
    return explainManualWeekShortfalls(plan, hours, saved, duration, now, skip, effort);
  };
  const busy = block('09:45', '10:00', '2027-03-10');
  assert.deepEqual(inspect([a], hours, [], 40, '2027-03-10'), [{ deadlineId: 'a', reason: 'skipped-date' }]);
  assert.deepEqual(inspect([a, b], hours, [], 40), [{ deadlineId: 'b', reason: 'earlier-suggestions' }]);
  assert.deepEqual(inspect([a], hours, [busy], 50), [{ deadlineId: 'a', reason: 'saved-blocks' }]);
  assert.deepEqual(inspect([a], hours, [], 50), []);
  assert.deepEqual(inspect([a], hours, [], 65), [{ deadlineId: 'a', reason: 'no-valid-time' }]);
  // Neither removing the 20-minute proposal nor removing the saved block alone makes room.
  assert.deepEqual(inspect([a, b], hours, [busy], 50, '', [{ deadlineId: 'a', minutes: 20 }]),
    [{ deadlineId: 'b', reason: 'no-valid-time' }]);
  // With mixed effort, the saved block is the only change needed to fit b.
  assert.deepEqual(inspect([a, b], hours, [busy], 50, '', [{ deadlineId: 'a', minutes: 10 }]),
    [{ deadlineId: 'b', reason: 'saved-blocks' }]);
});

test('manual week rejects stale/duplicate/unselected inputs without adding days or guessing due-day time', () => {
  const now = at('2027-12-31', '09:00:00.001');
  const tasks = [
    deadline('today', '2027-12-31'),
    deadline('today-before', '2027-12-30'),
    deadline('last', '2028-01-06'),
    deadline('outside', '2028-01-07'),
    deadline('done', '2028-01-01', true),
    deadline('snoozed', '2028-01-01', false, '2028-01-01'),
    deadline('active', '2028-01-01', false, '2027-12-31'),
    deadline('invalid-date', '2028-02-30'),
  ];
  for (const ids of [[], ['today'], ['today-before'], ['outside'], ['done'], ['snoozed'], ['absent'], ['invalid-date'],
    ['last', 'last'], ['last', 'today'], ['a', 'b', 'c', 'd', 'e', 'f']]) {
    assert.equal(previewManualStudyWeek(tasks, ids, hours, [], 30, now), null);
  }
  for (const minutes of [4, 121, 30.5]) assert.equal(previewManualStudyWeek(tasks, ['active'], hours, [], minutes, now), null);
  assert.equal(previewManualStudyWeek([...tasks, deadline('active', '2028-01-01')], ['active'], hours, [], 30, now), null);
  const occupied = ['2027-12-31', '2028-01-01', '2028-01-02', '2028-01-03', '2028-01-04']
    .map(date => block('09:00', '11:00', date));
  assert.deepEqual(previewManualStudyWeek(tasks, ['last', 'active'], hours, occupied, 30, now)?.map(item => item.slot),
    [null, { kind: 'slot', day: '2028-01-05', start: '09:00', end: '09:30' }]);
  assert.deepEqual(previewManualStudyWeek(tasks, ['active'], hours, [], 30, now)?.map(item => item.slot),
    [{ kind: 'slot', day: '2027-12-31', start: '09:01', end: '09:31' }]);
});

test('weekly review requires unchanged slots and rejects an elapsed session or moved local date', () => {
  const now = at('2027-03-10', '09:00:00');
  const tasks = [deadline('verify', '2027-03-11')];
  const plan = previewManualStudyWeek(tasks, ['verify'], hours, [], 30, now);
  assert(plan);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, now), true);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, at('2027-03-10', '09:00:00.001')), false);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, at('2027-03-11', '08:30:00')), false);
  assert.equal(manualWeekIsCurrent(plan, hours, [block('09:00', '09:05', '2027-03-10')], 30, now), false);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 31, now), false);
});

test('manual week can skip one exact local date without allocating on the due date or affecting the regular slot finder', () => {
  const now = at('2027-03-10', '08:00:00');
  const tasks = [deadline('today-only', '2027-03-11'), deadline('more-time', '2027-03-12')];
  const ids = tasks.map(task => task.id);
  const ordinary = previewManualStudyWeek(tasks, ids, hours, [], 30, now);
  assert.deepEqual(ordinary?.map(item => item.slot?.day), ['2027-03-10', '2027-03-10']);
  const skipped = previewManualStudyWeek(tasks, ids, hours, [], 30, now, '2027-03-10');
  assert(skipped);
  assert.deepEqual(skipped.map(item => item.slot), [
    null, { kind: 'slot', day: '2027-03-11', start: '09:00', end: '09:30' },
  ]);
  assert.equal(manualWeekIsCurrent(skipped, hours, [], 30, now, '2027-03-10'), true);
  assert.equal(manualWeekIsCurrent(skipped, hours, [], 30, now), false);
  assert.equal(manualWeekIsCurrent(skipped, hours, [], 30, at('2027-03-11', '08:00:00'), '2027-03-10'), false);
  for (const invalid of ['2027-03-09', '2027-03-17', '2027-02-30', 'skip']) {
    assert.equal(previewManualStudyWeek(tasks, ids, hours, [], 30, now, invalid), null);
  }
  assert.deepEqual(previewManualStudyWeek(tasks, ids, hours, [], 30, now, '2027-03-16'), ordinary);
  assert.deepEqual(findStudySlot(hours, [], 30, '', now), {
    kind: 'slot', day: '2027-03-10', start: '09:00', end: '09:30',
  });
});

test('weekly shorter hours preserve other dates and respect saved blocks and the reviewed outcome', () => {
  const now = at('2027-03-12', '08:00:00');
  const tasks = [deadline('a', '2027-03-13'), deadline('b', '2027-03-14')];
  const occupied = [block('10:00', '10:15', '2027-03-12')];
  const shorter = [{ day: '2027-03-12', start: '10:00', end: '10:45' }];
  const plan = previewManualStudyWeek(tasks, ['a', 'b'], hours, occupied, 30, now, '', [], shorter);
  assert.ok(plan);
  assert.deepEqual(plan.map(row => row.slot), [
    { kind: 'slot', day: '2027-03-12', start: '10:15', end: '10:45' },
    { kind: 'slot', day: '2027-03-13', start: '09:00', end: '09:30' },
  ]);
  assert.equal(manualWeekIsCurrent(plan, hours, occupied, 30, now, '', [], shorter), true);
  assert.equal(manualWeekIsCurrent(plan, hours, occupied, 30, now, '', [], []), false);
  assert.deepEqual(previewManualStudyWeek(tasks, ['a', 'b'], hours, occupied, 30, now, '', [], []),
    previewManualStudyWeek(tasks, ['a', 'b'], hours, occupied, 30, now));

  const tooShort = [{ day: shorter[0].day, start: '10:15', end: '10:30' }];
  const missed = previewManualStudyWeek(tasks, ['a'], hours, occupied, 30, now, '', [], tooShort);
  assert.ok(missed);
  assert.equal(missed[0]?.slot, null);
  assert.deepEqual(explainManualWeekShortfalls(missed, hours, occupied, 30, now, '', [], tooShort),
    [{ deadlineId: 'a', reason: 'shorter-hours' }]);
});

test('rejects same/wider hours, invalid or repeated dates, overflow and date rollover', () => {
  const now = at('2027-03-12', '08:00:00');
  const tasks = [deadline('a', '2027-03-15')];
  const valid = { day: '2027-03-12', start: '09:45', end: '10:30' };
  for (const entries of [[valid, valid], [{ ...valid, day: '2027-03-11' }], [{ ...valid, day: '2027-03-19' }],
    [{ ...valid, day: '2027-02-30' }], [{ ...valid, start: '10:30' }], [{ ...valid, start: '9:45' }],
    [{ ...valid, start: '08:45' }], [{ ...valid, end: '11:01' }], [{ ...valid, ...hours }],
    [valid, ...['13', '14', '15'].map(date => ({ ...valid, day: `2027-03-${date}` }))]]) {
    assert.equal(previewManualStudyWeek(tasks, ['a'], hours, [], 30, now, '', [], entries), null);
  }
  assert.equal(previewManualStudyWeek(tasks, ['a'], hours, [], 30, now, valid.day, [], [valid]), null);
  const plan = previewManualStudyWeek(tasks, ['a'], hours, [], 30, now, '', [], [valid]);
  assert.ok(plan);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, at('2027-03-13'), '', [], [valid]), false);
});

test('can narrow exactly three independent dates in one weekly review', () => {
  const now = at('2027-03-12', '08:00:00');
  const tasks = [deadline('a', '2027-03-13'), deadline('b', '2027-03-14'), deadline('c', '2027-03-15')];
  const windows = [
    { day: '2027-03-12', start: '10:00', end: '10:30' },
    { day: '2027-03-13', start: '10:15', end: '10:45' },
    { day: '2027-03-14', start: '09:45', end: '10:15' },
  ];
  const plan = previewManualStudyWeek(tasks, ['a', 'b', 'c'], hours, [], 30, now, '', [], windows);
  assert.ok(plan);
  assert.deepEqual(plan.map(item => item.slot), windows.map(window => ({ kind: 'slot', ...window })));
});

test('a single explicit UTC event temporarily removes time without changing the stored blocks', () => {
  const iso = (time: string) => at(day, time).toISOString().replace(/[-:]/g, '').replace('.000Z', 'Z');
  const ics = (start: string, end: string) => previewCalendar(new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:local-test-only',
    'SUMMARY:Synthetic appointment', 'DTSTART:' + iso(start), 'DTEND:' + iso(end),
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'))).items[0];
  const preview = ics('09:15:00', '10:00:00');
  assert.ok(preview);
  const conflict = temporaryCalendarConflict(preview, at(day, '08:00:00'));
  assert.deepEqual(conflict, { day, start: '09:15', end: '10:00' });
  assert.ok(conflict);
  const saved = [block('09:50', '10:30')];
  const baseline = structuredClone(saved);
  assert.deepEqual(compareStudySlots(hours, saved, 30, day, at(day), '', conflict), {
    kind: 'choices', slots: [{ kind: 'slot', day, start: '10:30', end: '11:00' }],
  });
  assert.deepEqual(saved, baseline);
  assert.equal(compareStudySlots(hours, saved, 30, day, at(day)).kind, 'choices');
  const secondPrecision = ics('09:15:30', '10:00:00');
  assert.ok(secondPrecision);
  assert.equal(temporaryCalendarConflict(secondPrecision, at(day)), null);
  assert.equal(temporaryCalendarConflict(preview, at(day, '10:00:00')), null);
  assert.equal(temporaryCalendarConflict({ ...preview, kind: 'deadline' }, at(day)), null);
  assert.equal(temporaryCalendarConflict({ ...preview, explicitUtcEnd: undefined }, at(day)), null);
});

test('a positive UTC event duration blocks only the exact temporary interval', () => {
  const date = '2027-02-15';
  const now = at(date, '08:00:00');
  const iso = (time: string) => at(date, time).toISOString().replace(/[-:]/g, '').replace('.000Z', 'Z');
  const item = (time: string, ...extra: string[]) => previewCalendar(new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:duration-fixture',
    'DTSTART:' + iso(time), 'DURATION:PT45M', ...extra, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'))).items[0];
  const busy = item('09:00:00');
  assert.ok(busy);
  const exact = temporaryCalendarConflict(busy, now);
  assert.deepEqual(exact, { day: date, start: '09:00', end: '09:45' });
  assert.ok(exact);
  const original = compareStudySlots(hours, [], 30, date, now);
  assert.ok(original.kind === 'choices');
  assert.deepEqual(original.slots[0], { kind: 'slot', day: date, start: '09:00', end: '09:30' });
  const moved = compareStudySlots(hours, [], 30, date, now, '', exact);
  assert.ok(moved.kind === 'choices');
  assert.deepEqual(moved.slots[0], { kind: 'slot', day: date, start: '09:45', end: '10:15' });
  assert.equal(temporaryCalendarConflict(busy, at(date, '09:45:00')), null);
  assert.equal(temporaryCalendarConflict({ ...busy, explicitUtcEnd: busy.utcDurationEnd }, now), null);
  for (const candidate of [item('09:00:01'), item('09:00:00', 'TRANSP:TRANSPARENT')]) {
    assert.ok(candidate?.utcDurationEnd);
    assert.equal(temporaryCalendarConflict(candidate, now), null);
  }
});

test('temporary calendar conflict rejects DST gaps and either copy of a repeated clock time', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { temporaryCalendarConflict as conflict } from './apps/web/src/study-slot.ts';
    const instant = value => ({kind: 'instant', value, timeZone: 'UTC'});
    const event = (start, end) => ({kind: 'event', when: instant(start), explicitUtcEnd: instant(end)});
    const spring = new Date('2027-03-14T00:00:00');
    assert.equal(conflict(event('2027-03-14T09:50:00Z', '2027-03-14T10:10:00Z'), spring), null);
    assert.deepEqual(conflict(event('2027-03-14T10:15:00Z', '2027-03-14T10:45:00Z'), spring),
      {day: '2027-03-14', start: '03:15', end: '03:45'});
    const autumn = new Date('2027-11-07T00:00:00');
    assert.equal(conflict(event('2027-11-07T08:20:00Z', '2027-11-07T08:40:00Z'), autumn), null);
    assert.equal(conflict(event('2027-11-07T09:20:00Z', '2027-11-07T09:40:00Z'), autumn), null);
    assert.equal(conflict(event('2027-11-07T06:50:00Z', '2027-11-07T10:10:00Z'), autumn), null);
    assert.equal(conflict(event('2027-03-14T07:50:00Z', '2027-03-14T10:10:00Z'), new Date('2027-03-13T00:00:00')), null);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});

test('weekly exclusion uses the exact named-zone instants, not the source clock on this device', () => {
  const bytes = new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-zone',
    'DTSTART;TZID=America/New_York:20270312T120000', 'DTEND;TZID=America/New_York:20270312T124000',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
  const item = previewCalendar(bytes).items[0];
  assert.ok(item?.explicitNamedEnd);
  const start = new Date(item.when.value);
  const end = new Date(item.explicitNamedEnd.value);
  const atClock = (d: Date) => [d.getHours(), d.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
  const now = new Date('2027-03-12T07:00:00Z');
  const actual = temporaryCalendarConflict(item, now);
  const date = [start.getFullYear(), start.getMonth() + 1, start.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
  assert.deepEqual(actual, { day: date, start: atClock(start), end: atClock(end) });
  assert.equal(temporaryCalendarConflict({ ...item, explicitNamedEnd: { ...item.explicitNamedEnd, timeZone: 'UTC' } }, now), null);
  assert.equal(temporaryCalendarConflict(item, end), null);
});

test('a weekly calendar exclusion blocks exact times without becoming a saved block or a hypothetical suggestion', () => {
  const date = '2027-03-10';
  const now = at(date, '08:00:00');
  const deadlines = [deadline('a', '2027-03-11'), deadline('b', '2027-03-12')];
  const occupied = [block('10:00', '10:15', date)];
  const exclusion = { day: date, start: '09:00', end: '09:40' };
  const plan = previewManualStudyWeek(deadlines, ['a', 'b'], hours, occupied, 30, now, '', [], [], exclusion);
  assert.ok(plan);
  assert.deepEqual(plan.map(entry => entry.slot), [
    { kind: 'slot', day: date, start: '10:15', end: '10:45' },
    { kind: 'slot', day: '2027-03-11', start: '09:00', end: '09:30' },
  ]);
  assert.equal(occupied.length, 1);
  assert.equal(manualWeekIsCurrent(plan, hours, occupied, 30, now, '', [], [], exclusion), true);
  assert.equal(manualWeekIsCurrent(plan, hours, occupied, 30, now), false);
  const narrow = { start: '09:00', end: '09:40' };
  const short = previewManualStudyWeek(deadlines, ['a'], narrow, [], 30, now, '', [], [], exclusion);
  assert.ok(short);
  assert.equal(short[0]?.slot, null);
  assert.deepEqual(explainManualWeekShortfalls(short, narrow, [], 30, now, '', [], [], exclusion),
    [{ deadlineId: 'a', reason: 'calendar-exclusion' }]);
});

test('a reviewed explicit all-day span excludes only its local dates from weekly suggestions', () => {
  const now = at('2027-03-13', '08:00:00');
  const bytes = new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-closure',
    'DTSTART;VALUE=DATE:20270313', 'DTEND;VALUE=DATE:20270315', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
  const item = previewCalendar(bytes).items[0];
  assert.ok(item);
  const dates = temporaryAllDayDates(item, now);
  assert.deepEqual(dates, { day: '2027-03-13', lastDay: '2027-03-14' });
  assert.equal(temporaryCalendarConflict(item, now), null);
  assert.equal(temporaryAllDayDates({ ...item, kind: 'deadline' }, now), null);
  assert.equal(temporaryAllDayDates({ ...item, allDayLastDate: undefined }, now), null);
  assert.equal(temporaryAllDayDates({ ...item, allDayLastDate: '2027-03-31' }, now), null);
  assert.equal(temporaryAllDayDates(item, at('2027-03-15')), null);
  assert.deepEqual(temporaryAllDayDates(item, at('2027-03-14')), dates);
  assert.ok(dates);
  const tasks = [deadline('a', '2027-03-15'), deadline('b', '2027-03-16')];
  const baseline = previewManualStudyWeek(tasks, ['a', 'b'], hours, [], 30, now);
  assert.equal(baseline?.[0]?.slot?.day, '2027-03-13');
  const plan = previewManualStudyWeek(tasks, ['a', 'b'], hours, [], 30, now, '', [], [], dates);
  assert.ok(plan);
  assert.deepEqual(plan.map(row => row.slot), [null,
    { kind: 'slot', day: '2027-03-15', start: '09:00', end: '09:30' },
  ]);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, now, '', [], [], dates), true);
  assert.equal(manualWeekIsCurrent(plan, hours, [], 30, now), false);
});

test('one exact all-day DATE can be avoided without also excluding the next date', () => {
  const now = at('2027-02-15', '08:00:00');
  const event = (uid: string, ...fields: string[]) => ['BEGIN:VEVENT', 'UID:' + uid, 'SUMMARY:One day',
    'DTSTART;VALUE=DATE:20270215', ...fields, 'END:VEVENT'];
  const bytes = new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    ...event('default'), ...event('exclusive-end', 'DTEND;VALUE=DATE:20270216'),
    ...event('invalid-end', 'DTEND;VALUE=DATE:20270215'), ...event('duration-only', 'DURATION:P1D'),
    ...event('transparent', 'TRANSP:TRANSPARENT'), 'END:VCALENDAR', '',
  ].join('\r\n'));
  const items = previewCalendar(bytes).items;
  const tasks = [deadline('one-day', '2027-02-17')];
  assert.equal(previewManualStudyWeek(tasks, ['one-day'], hours, [], 30, now)?.[0]?.slot?.day, '2027-02-15');
  for (const uid of ['default', 'exclusive-end']) {
    const item = items.find(item => item.uid === uid);
    assert.ok(item);
    const dates = temporaryAllDayDates(item, now);
    assert.deepEqual(dates, { day: '2027-02-15', lastDay: '2027-02-15' });
    assert.ok(dates);
    const after = previewManualStudyWeek(tasks, ['one-day'], hours, [], 30, now, '', [], [], dates);
    assert.deepEqual(after?.[0]?.slot, { kind: 'slot', day: '2027-02-16', start: '09:00', end: '09:30' });
    assert.equal(temporaryAllDayDates(item, at('2027-02-16')), null);
  }
  for (const uid of ['invalid-end', 'duration-only', 'transparent']) {
    const item = items.find(item => item.uid === uid);
    assert.ok(item);
    assert.equal(temporaryAllDayDates(item, now), null);
  }
});

test('transparent or invalid busy declarations remain visible but never reserve study availability', () => {
  const now = at('2027-02-15', '08:00:00');
  const allDay = (uid: string, ...extra: string[]) => ['BEGIN:VEVENT', 'UID:' + uid, 'SUMMARY:All-day label',
    'DTSTART;VALUE=DATE:20270215', 'DTEND;VALUE=DATE:20270217', ...extra, 'END:VEVENT'];
  const timed = (uid: string, ...extra: string[]) => ['BEGIN:VEVENT', 'UID:' + uid, 'SUMMARY:Timed label',
    'DTSTART:' + at('2027-02-15', '11:00:00').toISOString().replace(/[-:]|\.000/g, ''),
    'DTEND:' + at('2027-02-15', '11:40:00').toISOString().replace(/[-:]|\.000/g, ''), ...extra, 'END:VEVENT'];
  const bytes = new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    ...allDay('default-busy'), ...allDay('clear', 'TRANSP:transparent'),
    ...allDay('duplicate', 'TRANSP:OPAQUE', 'TRANSP:TRANSPARENT'),
    ...allDay('ambiguous', 'TRANSP:OPAQUE'), ...allDay('ambiguous', 'TRANSP:TRANSPARENT'),
    ...allDay('new-revision', 'TRANSP:TRANSPARENT'), ...allDay('new-revision', 'SEQUENCE:1', 'TRANSP:OPAQUE'),
    ...timed('opaque-time', 'TRANSP:OPAQUE'), ...timed('transparent-time', 'TRANSP:TRANSPARENT'),
    ...timed('malformed-time', 'TRANSP:UNRECOGNIZED'), 'END:VCALENDAR', '',
  ].join('\r\n'));
  const preview = previewCalendar(bytes);
  assert.equal(preview.skipped, 0);
  const row = (uid: string) => {
    const result = preview.items.find(item => item.uid === uid);
    assert.ok(result);
    return result;
  };
  for (const uid of ['clear', 'duplicate', 'ambiguous']) {
    const item = row(uid);
    assert.equal(item.noAvailability, true);
    assert.equal(item.allDayLastDate, '2027-02-16');
    assert.equal(temporaryAllDayDates(item, now), null);
  }
  for (const uid of ['default-busy', 'new-revision']) {
    assert.deepEqual(temporaryAllDayDates(row(uid), now), { day: '2027-02-15', lastDay: '2027-02-16' });
    assert.equal(temporaryAllDayDates(row(uid), at('2027-02-17')), null);
  }
  assert.deepEqual(temporaryCalendarConflict(row('opaque-time'), now), { day: '2027-02-15', start: '11:00', end: '11:40' });
  for (const uid of ['transparent-time', 'malformed-time']) {
    const item = row(uid);
    assert.ok(item.explicitUtcEnd);
    assert.equal(item.noAvailability, true);
    assert.equal(temporaryCalendarConflict(item, now), null);
  }
});

test('weekly preview combines two selected intervals and does not silently accept a third', () => {
  const now = at('2027-03-10', '08:00:00');
  const tasks = [deadline('a', '2027-03-11'), deadline('b', '2027-03-12')];
  const blocks = [block('10:00', '10:15', '2027-03-10')];
  const first = { day: '2027-03-10', start: '09:00', end: '09:40' };
  const second = { day: '2027-03-11', start: '09:00', end: '09:45' };
  const plan = previewManualStudyWeek(tasks, ['a', 'b'], hours, blocks, 30, now, '', [], [], [first, second]);
  assert.ok(plan);
  assert.deepEqual(plan.map(row => row.slot), [
    { kind: 'slot', day: '2027-03-10', start: '10:15', end: '10:45' },
    { kind: 'slot', day: '2027-03-11', start: '09:45', end: '10:15' },
  ]);
  assert.equal(manualWeekIsCurrent(plan, hours, blocks, 30, now, '', [], [], [first, second]), true);
  assert.equal(manualWeekIsCurrent(plan, hours, blocks, 30, now, '', [], [], [first]), false);
  assert.equal(manualWeekIsCurrent(plan, hours, blocks, 30, now, '', [], [], [second]), false);
  assert.equal(previewManualStudyWeek(tasks, ['a', 'b'], hours, blocks, 30, now, '', [], [], [first, second, first]), null);
  assert.equal(blocks.length, 1);
});

test('splits one exact overnight UTC event into two half-open busy dates without changing saved blocks', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { compareStudySlots, previewManualStudyWeek, temporaryCalendarConflict } from './apps/web/src/study-slot.ts';
    const instant = value => ({kind: 'instant', value, timeZone: 'UTC'});
    const event = (start, end) => ({kind: 'event', when: instant(start), explicitUtcEnd: instant(end)});
    const now = new Date('2027-12-31T20:00:00');
    const entry = event('2028-01-01T07:30:00Z', '2028-01-01T08:45:00Z');
    const avoid = temporaryCalendarConflict(entry, now);
    assert.deepEqual(avoid, { day: '2027-12-31', start: '23:30', end: '00:45', endDay: '2028-01-01' });
    const busy = Object.freeze([Object.freeze({ day: '2028-01-01', title: 'Synthetic saved', id: 'saved', start: '00:30', end: '00:50' })]);
    const slot = (day, start, end) => ({ kind: 'slot', day, start, end });
    assert.deepEqual(compareStudySlots({ start: '23:00', end: '23:59' }, busy, 30, '2027-12-31', now, '', avoid),
      { kind: 'choices', slots: [slot('2027-12-31', '23:00', '23:30')] });
    assert.deepEqual(compareStudySlots({ start: '00:00', end: '01:30' }, busy, 30, '2028-01-01', now, '2028-01-01', avoid),
      { kind: 'choices', slots: [slot('2028-01-01', '00:50', '01:20')] });
    const afterMidnight = new Date('2028-01-01T00:15:00');
    const active = temporaryCalendarConflict(entry, afterMidnight);
    assert.deepEqual(active, avoid);
    assert.deepEqual(compareStudySlots({ start: '00:00', end: '01:30' }, [], 30, '2028-01-01', afterMidnight, '', active),
      { kind: 'choices', slots: [slot('2028-01-01', '00:45', '01:15')] });
    const deadlines = [{ id: 'midnight', title: 'Synthetic overnight prep', subject: '', dueDate: '2028-01-02',
      completed: false, snoozedUntil: null }];
    const weeklyHours = { start: '00:00', end: '01:30' };
    const onlyCalendar = previewManualStudyWeek(deadlines, ['midnight'], weeklyHours, [],
      30, afterMidnight, '', [], [], active);
    assert.deepEqual(onlyCalendar?.[0]?.slot, slot('2028-01-01', '00:45', '01:15'));
    const combined = previewManualStudyWeek(deadlines, ['midnight'], weeklyHours, busy,
      30, afterMidnight, '', [], [], active);
    assert.deepEqual(combined?.[0]?.slot, slot('2028-01-01', '00:50', '01:20'));
    assert.equal(temporaryCalendarConflict(entry, new Date('2028-01-01T00:45:00')), null);
    const midnight = temporaryCalendarConflict(event('2028-01-01T07:30:00Z', '2028-01-01T08:00:00Z'), now);
    assert.deepEqual(compareStudySlots({ start: '00:00', end: '00:30' }, [], 30, '2028-01-01', now, '2028-01-01', midnight),
      { kind: 'choices', slots: [slot('2028-01-01', '00:00', '00:30')] });
    for (const item of [
      event('2028-01-01T07:30:00Z', '2028-01-02T09:00:00Z'),
      event('2027-12-31T10:00:00Z', '2028-01-01T11:00:00Z'),
      event('2028-01-07T07:30:00Z', '2028-01-07T08:45:00Z'),
      { ...entry, when: { kind: 'floating', value: '2027-12-31T23:30:00' } },
      { ...entry, explicitUtcEnd: { ...entry.explicitUtcEnd, timeZone: 'America/Los_Angeles' } },
    ]) assert.equal(temporaryCalendarConflict(item, now), null);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});

test('Canvas date-only study preview is strictly before its due day and uses the seven-day local scanner', () => {
  const now = new Date(2027, 2, 12, 8);
  const hours = { start: '09:00', end: '11:00' };
  const occupied = { id: 'other', title: 'Synthetic saved block', day: '2027-03-12', start: '09:00', end: '09:15' };
  assert.deepEqual(previewCanvasDateStudySlot(hours, [occupied], '2027-03-13', now),
    { kind: 'slot', day: '2027-03-12', start: '09:15', end: '09:40' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [occupied], '2027-03-12', now), { kind: 'no-fit' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [], '2027-03-11', now), { kind: 'no-fit' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [{ ...occupied, end: '11:00' }], '2027-03-13', now), { kind: 'no-fit' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [], '2027-03-19', now),
    { kind: 'slot', day: '2027-03-12', start: '09:00', end: '09:25' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [], '2027-03-20', now), { kind: 'invalid-range' });
  assert.deepEqual(previewCanvasDateStudySlot(hours, [], '2027-03-13T00:00:00Z', now), { kind: 'invalid-date' });
});

test('Canvas timed study preview can use its due day but must end strictly before the exact instant', () => {
  const now = new Date(2027, 2, 12, 8);
  const earliest = new Date(2027, 2, 12, 9, 40).getTime();
  const busy = block('09:00', '09:15', '2027-03-12');
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [busy], earliest + 1, now),
    { kind: 'slot', day: '2027-03-12', start: '09:15', end: '09:40' });
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [busy], earliest, now), { kind: 'no-fit' });
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [], now.getTime(), now), { kind: 'no-fit' });
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [], Number.NaN, now), { kind: 'invalid-date' });
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [], Infinity, now), { kind: 'invalid-date' });
  assert.deepEqual(previewCanvasTimedStudySlot(hours, [], new Date(2027, 2, 20, 9).getTime(), now),
    { kind: 'invalid-range' });
});

test('Canvas timed previews honor browser-local dates, the missing DST hour and the repeated hour', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { previewCanvasTimedStudySlot } from './apps/web/src/study-slot.ts';
    const preview = (hours, due, now) => previewCanvasTimedStudySlot(hours, [], Date.parse(due), new Date(now));
    assert.deepEqual(preview({ start: '16:00', end: '18:00' }, '2027-03-13T01:00:00Z', '2027-03-12T23:00:00Z'),
      { kind: 'slot', day: '2027-03-12', start: '16:00', end: '16:25' });
    assert.deepEqual(preview({ start: '01:30', end: '04:00' }, '2027-03-14T10:26:00Z', '2027-03-14T09:45:00Z'),
      { kind: 'slot', day: '2027-03-14', start: '03:00', end: '03:25' });
    const fold = { start: '00:30', end: '02:30' };
    assert.deepEqual(preview(fold, '2027-11-07T10:25:00Z', '2027-11-07T09:15:00Z'), { kind: 'no-fit' });
    assert.deepEqual(preview(fold, '2027-11-07T10:25:00.001Z', '2027-11-07T09:15:00Z'),
      { kind: 'slot', day: '2027-11-07', start: '02:00', end: '02:25' });
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});

test('Canvas weekly preview caps distinct safely linked deadlines at five even with an ambiguous timed record', () => {
  const now = at('2027-03-12', '08:00:00');
  const entry = (suffix: string, value = '2027-03-13', kind: 'date' | 'instant' = 'date') =>
    ({ title: 'Synthetic identical title', due: { kind, value }, sourceUrl: 'https://example.invalid/' + suffix });
  const input = [entry('later', '2027-03-16'), entry('duplicate'), entry('duplicate', '2027-03-13T09:00:00Z', 'instant'),
    entry('today', '2027-03-12'), entry('outside-week', '2027-03-19'), entry('invalid', '2027-02-29'),
    { ...entry('missing'), sourceUrl: null }, { ...entry('credential'), sourceUrl: 'https://test:synthetic@example.invalid/private' },
    ...['first', 'second', 'third', 'fourth', 'fifth', 'sixth'].map(name => entry(name))];
  assert.deepEqual(canvasWeekCandidates(input, now).map(({ href }) => href),
    ['first', 'second', 'third', 'fourth', 'fifth'].map(name => 'https://example.invalid/' + name));
  assert.deepEqual(canvasWeekCandidates([...input].reverse(), now).map(({ href }) => href),
    ['sixth', 'fifth', 'fourth', 'third', 'second'].map(name => 'https://example.invalid/' + name));
});

test('Canvas weekly preview uses temporary nonoverlapping slots and reports shortfalls without modifying saved blocks', () => {
  const now = at('2027-03-12', '08:00:00');
  const deadlines = [1, 2, 3].map(id => ({ title: 'Same title', due: { kind: 'date' as const, value: '2027-03-13' },
    sourceUrl: 'https://example.invalid/' + id }));
  const busy = [block('09:00', '09:15', '2027-03-12')];
  const chosenHours = { start: '09:00', end: '10:10' };
  assert.deepEqual(previewCanvasStudyWeek(deadlines.slice(0, 1), chosenHours, busy, now), { kind: 'insufficient' });
  const plan = previewCanvasStudyWeek(deadlines, chosenHours, busy, now);
  assert.equal(plan.kind, 'plan');
  if (plan.kind !== 'plan') assert.fail();
  assert.deepEqual(plan.rows.map(row => row.candidate.href), deadlines.map(row => row.sourceUrl));
  assert.deepEqual(plan.rows.map(row => row.slot), [
    { kind: 'slot', day: '2027-03-12', start: '09:15', end: '09:40' },
    { kind: 'slot', day: '2027-03-12', start: '09:40', end: '10:05' },
    null,
  ]);
  assert.equal(plan.expiresAt, at('2027-03-12', '09:15:00').getTime());
  assert.deepEqual(busy, [block('09:00', '09:15', '2027-03-12')]);
  const atBoundary = previewCanvasStudyWeek(deadlines, chosenHours, busy, at('2027-03-12', '09:15:00'));
  if (atBoundary.kind !== 'plan') assert.fail();
  assert.equal(atBoundary.rows[0]?.slot?.start, '09:16');
  assert.equal(atBoundary.expiresAt, at('2027-03-12', '09:16:00').getTime());
  const noFits = previewCanvasStudyWeek(deadlines, chosenHours, busy, at('2027-03-12', '10:10:00'));
  if (noFits.kind !== 'plan') assert.fail();
  assert.ok(noFits.rows.every(({ slot }) => slot === null));
  assert.equal(noFits.expiresAt, at('2027-03-13', '00:00:00').getTime());
});

test('Canvas week expiry uses a real unambiguous start after DST gaps and folds', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { previewCanvasStudyWeek } from ${JSON.stringify(new URL('../apps/web/src/study-slot.ts', import.meta.url).href)};
    const preview = (due, instant, start, wanted, cutoff) => {
      const deadlines = ['one', 'two'].map(key => ({ title: key, due: { kind: 'date', value: due },
        sourceUrl: 'https://example.invalid/' + key }));
      const plan = previewCanvasStudyWeek(deadlines, { start, end: '04:00' }, [], new Date(instant));
      assert.equal(plan.kind, 'plan');
      assert.equal(plan.rows[0].slot.start, wanted);
      assert.equal(plan.expiresAt, Date.parse(cutoff));
    };
    preview('2027-03-15', '2027-03-14T09:45:00Z', '01:30', '03:00', '2027-03-14T10:00:00Z');
    preview('2027-11-08', '2027-11-07T09:15:00Z', '00:30', '02:00', '2027-11-07T10:00:00Z');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});

test('Canvas weekly preview optionally avoids one selected timed interval or all-day span', () => {
  const now = at('2027-03-12', '08:00:00');
  const deadlines = [1, 2].map(id => ({ title: 'Same title',
    due: { kind: 'date' as const, value: '2027-03-15' }, sourceUrl: 'https://example.invalid/' + id }));
  const busy = [block('09:00', '09:15', '2027-03-12')];
  const ordinary = previewCanvasStudyWeek(deadlines, hours, busy, now);
  if (ordinary.kind !== 'plan') assert.fail();
  assert.equal(ordinary.rows[0]?.slot?.start, '09:15');

  const timed = previewCanvasStudyWeek(deadlines, hours, busy, now, { day: '2027-03-12', start: '09:40', end: '10:30' });
  if (timed.kind !== 'plan') assert.fail();
  assert.deepEqual(timed.rows.map(({ slot }) => slot?.start), ['09:15', '10:30']);
  assert.equal(timed.expiresAt, ordinary.expiresAt);
  assert.deepEqual(timed.rows.map(({ candidate }) => candidate.href), deadlines.map(({ sourceUrl }) => sourceUrl));

  const allDay = previewCanvasStudyWeek(deadlines, hours, busy, now, { day: '2027-03-12', lastDay: '2027-03-13' });
  if (allDay.kind !== 'plan') assert.fail();
  assert.deepEqual(allDay.rows.map(({ slot }) => slot?.day), ['2027-03-14', '2027-03-14']);
  assert.equal(allDay.expiresAt, at('2027-03-13').getTime());
  assert.deepEqual(busy, [block('09:00', '09:15', '2027-03-12')]);
});

test('Canvas weekly preview respects both reviewed calendar intervals and rejects more than the manual week cap', () => {
  const now = at('2027-03-12', '08:00:00');
  const deadlines = [1, 2].map(id => ({ title: 'Synthetic linked deadline',
    due: { kind: 'date' as const, value: '2027-03-15' }, sourceUrl: 'https://example.invalid/' + id }));
  const busy = [block('09:00', '09:15', '2027-03-12')];
  const first = { day: '2027-03-12', start: '09:40', end: '10:30' };
  const second = { day: '2027-03-12', start: '10:35', end: '10:45' };
  const longHours = { start: '09:00', end: '11:30' };
  const starts = (plan: ReturnType<typeof previewCanvasStudyWeek>) =>
    plan.kind === 'plan' ? plan.rows.map(({ slot }) => slot?.start) : assert.fail('Expected a plan');
  assert.deepEqual(starts(previewCanvasStudyWeek(deadlines, longHours, busy, now, [first, second])), ['09:15', '10:45']);
  assert.deepEqual(starts(previewCanvasStudyWeek(deadlines, longHours, busy, now, [second, first])), ['09:15', '10:45']);
  assert.deepEqual(starts(previewCanvasStudyWeek(deadlines, longHours, busy, now, [second])), ['09:15', '09:40']);
  assert.deepEqual(previewCanvasStudyWeek(deadlines, longHours, busy, now, [first, second, first]), { kind: 'unavailable' });
  assert.deepEqual(busy, [block('09:00', '09:15', '2027-03-12')]);
});

test('Canvas weekly preview prioritizes exact UTC instants without changing date-only cutoffs or identities', () => {
  const now = at('2027-03-12', '08:00:00');
  const dueEqual = at('2027-03-12', '09:40:00');
  const dueAfter = new Date(dueEqual.getTime() + 1);
  const item = (id: string, value: string, kind: 'date' | 'instant' = 'instant') =>
    ({ title: 'Synthetic same-title', due: { kind, value }, sourceUrl: 'https://example.invalid/' + id });
  const later = item('later', '2027-03-13', 'date');
  const mixed = [later,
    item('fit', dueAfter.toISOString()), item('equal', dueEqual.toISOString().replace('.000Z', 'Z')),
    item('expired', now.toISOString()), item('invalid', '2027-02-30T09:40:00Z'),
    item('floating', '2027-03-12T09:40:00'), item('offset', '2027-03-12T09:40:00+00:00'),
    item('outside', at('2027-03-19', '09:40:00').toISOString())];
  const candidates = canvasWeekCandidates(mixed, now);
  assert.deepEqual(candidates.map(({ href }) => href.split('/').at(-1)), ['equal', 'fit', 'later']);
  const busy = [block('09:00', '09:15', '2027-03-12')];
  const plan = previewCanvasStudyWeek(mixed, hours, busy, now);
  if (plan.kind !== 'plan') assert.fail();
  assert.deepEqual(plan.rows.map(({ slot }) => slot?.start), [undefined, '09:15', '09:40']);
  assert.equal(plan.expiresAt, at('2027-03-12', '09:15:00').getTime());

  const afterOpen = previewCanvasStudyWeek(mixed, { start: '10:00', end: '11:00' }, busy, now);
  if (afterOpen.kind !== 'plan') assert.fail();
  assert.deepEqual(afterOpen.rows.map(({ slot }) => slot?.start), [undefined, undefined, '10:00']);
  assert.equal(afterOpen.expiresAt, dueEqual.getTime(), 'A no-fit deadline still expires at its exact due instant.');
  assert.deepEqual(canvasWeekCandidates(mixed, dueEqual).map(({ href }) => href.split('/').at(-1)), ['fit', 'later']);
  assert.deepEqual(canvasWeekCandidates(mixed, dueAfter).map(({ href }) => href.split('/').at(-1)), ['later']);
  const tomorrowTimed = item('tomorrow-time', at('2027-03-13', '00:00:00').toISOString());
  assert.deepEqual(canvasWeekCandidates([tomorrowTimed, later], now).map(({ href }) => href.split('/').at(-1)),
    ['later', 'tomorrow-time'], 'Same-day date-only cutoffs precede any known time that day.');
});

test('Canvas weekly timed cutoffs require valid absolute end times through a DST jump or fold', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { previewCanvasStudyWeek } from ${JSON.stringify(new URL('../apps/web/src/study-slot.ts', import.meta.url).href)};
    const prove = (now, opening, equal, beforeEnd) => {
      const boundary = new Date(equal);
      const deadlines = ['equal', 'fit'].map((id, index) => ({ title: 'Same title',
        due: { kind: 'instant', value: new Date(boundary.getTime() + index).toISOString() },
        sourceUrl: 'https://example.invalid/' + id }));
      const plan = previewCanvasStudyWeek(deadlines, { start: opening, end: '04:00' }, [], new Date(now));
      assert.equal(plan.kind, 'plan');
      assert.deepEqual(plan.rows.map(({slot}) => slot?.start), [undefined, beforeEnd]);
    };
    prove('2027-03-14T09:45:00Z', '01:30', '2027-03-14T10:25:00Z', '03:00');
    prove('2027-11-07T09:15:00Z', '00:30', '2027-11-07T10:25:00Z', '02:00');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});
