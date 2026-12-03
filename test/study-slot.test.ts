import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { findStudySlot, previewPrepSessions } from '../apps/web/src/study-slot.ts';
import type { StudyBlock } from '../apps/web/src/planner-store.ts';

const hours = { start: '09:00', end: '11:00' };
const day = '2027-03-14';
const at = (date: string, time = '00:00:00') => new Date(date + 'T' + time);
const block = (start: string, end: string, date = day): StudyBlock =>
  ({ id: date + '-' + start, title: 'Synthetic block', start, end, day: date });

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
      import { findStudySlot, previewPrepSessions } from ${JSON.stringify(moduleUrl)};
      assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, ${JSON.stringify(zone)});
      const spring = ${JSON.stringify(spring)}, autumn = ${JSON.stringify(autumn)};
      const on = (day, start, end, duration, blocks = []) =>
        findStudySlot({ start, end }, blocks, duration, day, new Date(day + 'T00:00:00'));
      assert.deepEqual(on(spring, '02:00', '02:45', 20), { kind: 'no-fit' });
      assert.deepEqual(on(spring, '01:30', '03:30', 120), { kind: 'no-fit' });
      assert.deepEqual(on(spring, '01:45', '04:00', 30), { kind: 'slot', day: spring, start: '03:00', end: '03:30' });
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
