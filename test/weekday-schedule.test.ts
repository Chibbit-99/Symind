import assert from 'node:assert/strict';
import test from 'node:test';
import { nextWeekdayOccurrence, weekdaySchedule } from '../packages/shared/src/weekday-schedule.ts';

test('validates minute precision and a named time zone', () => {
  for (const time of ['8:00', '24:00', '12:60', '08:00\n', 800]) assert.equal(weekdaySchedule(time, 'UTC'), null);
  for (const zone of ['Bad/Zone', '+01:00', 'UTC\n', null]) assert.equal(weekdaySchedule('08:00', zone), null);
  assert.deepEqual(weekdaySchedule('07:45', 'America/New_York'), { localTime: '07:45', timeZone: 'America/New_York' });
});

test('preserves the local weekday time across daylight saving and skips the weekend', () => {
  const schedule = { localTime: '07:45', timeZone: 'America/New_York' };
  const fri = 1804855500000;
  const mon = 1805111100000;
  assert.equal(new Date(fri).toISOString(), '2027-03-12T12:45:00.000Z');
  assert.equal(new Date(mon).toISOString(), '2027-03-15T11:45:00.000Z');
  assert.equal(nextWeekdayOccurrence(fri - 1, schedule), fri);
  assert.equal(nextWeekdayOccurrence(fri, schedule), mon);
  assert.equal(nextWeekdayOccurrence(mon - 1, schedule), mon);
  assert.equal(nextWeekdayOccurrence(mon, schedule), Date.parse('2027-03-16T11:45:00Z'));
});

test('picks the local day rather than UTC across a half-hour or date-line offset', () => {
  assert.equal(nextWeekdayOccurrence(Date.parse('2027-03-15T00:00:00Z'), {
    localTime: '08:00', timeZone: 'Asia/Kolkata',
  }), Date.parse('2027-03-15T02:30:00Z'));
  assert.equal(nextWeekdayOccurrence(Date.parse('2027-03-14T07:00:00Z'), {
    localTime: '08:00', timeZone: 'Pacific/Kiritimati',
  }), Date.parse('2027-03-14T18:00:00Z'));
});
