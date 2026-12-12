import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { buildManualDeadlineIcs, isCalendarMarker, MAX_DEADLINES_PER_ICS, newCalendarMarkerUid, prepareStudyBlockCalendar, prepareStudyWeekCalendar } from '../apps/web/src/manual-deadline-ics.ts';
import { parseCalendarSnapshot, previewCalendar } from '../packages/shared/src/calendar.ts';
import { observeAllDayCalendarBytes } from '../packages/shared/src/connector-read.ts';

const now = new Date('2027-03-10T11:12:13.456+13:00');
const encoder = new TextEncoder();
const fixtureIds = () => {
  let next = 0;
  return () => '12345678-1234-4123-8123-' + String(++next).padStart(12, '0');
};
const marker = { title: 'Synthetic exam, topic; \\ notes 🧪', dueDate: '2028-02-29' };

test('exports date-only transparent events, not assignment deadlines, and escapes literal text', async () => {
  const privateFields = { ...marker, subject: 'discard this subject', id: 'local-id', sourceUrl: 'https://invalid.test/' };
  const result = buildManualDeadlineIcs([privateFields], now, fixtureIds());
  assert.deepEqual(result.split('\r\n'), [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Manual deadline markers//EN',
    'BEGIN:VEVENT', 'UID:12345678-1234-4123-8123-000000000001', 'DTSTAMP:20270309T221213Z',
    'DTSTART;VALUE=DATE:20280229', 'TRANSP:TRANSPARENT', 'SUMMARY:Synthetic exam\\, topic\\; \\\\ notes 🧪',
    'END:VEVENT', 'END:VCALENDAR', '',
  ]);
  const parsed = previewCalendar(encoder.encode(result));
  assert.equal(parsed.skipped, 0);
  assert.deepEqual(parsed.items.map(item => [item.kind, item.title, item.when, item.noAvailability]), [['event', marker.title,
    { kind: 'date', value: marker.dueDate }, true]]);
  const snapshot = parseCalendarSnapshot(encoder.encode(result), 'pilot');
  assert.deepEqual(snapshot.items.map(item => item.kind), ['event']);
  assert.equal(Object.hasOwn(snapshot.items[0] ?? {}, 'noAvailability'), false);
  const receipt = await observeAllDayCalendarBytes({
    version: 2, sourceId: 'synthetic-marker', sourceRevision: 1, read: 'assignment-deadlines',
    startDay: marker.dueDate, endDay: marker.dueDate, referenceOrigin: null,
  }, encoder.encode(result), now.getTime());
  assert.equal(receipt?.outcome, 'available');
  assert.deepEqual(receipt?.records, []);
});

test('folds UTF-8 without splitting codepoints and cannot inject content lines via a title', () => {
  const title = '🧪'.repeat(39) + '漢字'.repeat(19) + '\r\nATTENDEE:fake@example.test\nx\ry';
  const file = buildManualDeadlineIcs([{ ...marker, title }], now, fixtureIds());
  assert.doesNotMatch(file.replaceAll('\r\n', ''), /[\r\n]/);
  const physical = file.split('\r\n');
  assert.ok(physical.some(line => line.startsWith(' ')));
  assert.ok(physical.every(line => encoder.encode(line).byteLength <= 75));
  assert.ok(physical.every(line => !/[\p{Cs}\uFFFD]/u.test(line)));
  assert.equal(physical.filter(line => line.startsWith('ATTENDEE:')).length, 0);
  assert.ok(file.replaceAll('\r\n ', '').includes('SUMMARY:' + title.replace(/\r\n|\r|\n/g, '\\n')));
  assert.equal(previewCalendar(encoder.encode(file)).items[0]?.title, title.replace(/\r\n|\r|\n/g, ' '));
});

test('bounds counts, validates real dates and text, refuses duplicate/invalid UIDs and invalid stamp', () => {
  const maximum = Array.from({ length: MAX_DEADLINES_PER_ICS }, (_, i) => ({ ...marker, title: 'Marker ' + i }));
  assert.equal(previewCalendar(encoder.encode(buildManualDeadlineIcs(maximum, now, fixtureIds()))).items.length, 10);
  for (const rows of [[], [...maximum, marker], [{ ...marker, dueDate: '2027-02-29' }],
    [{ ...marker, dueDate: '2028-2-9' }], [{ ...marker, title: 'x\u0000y' }], [{ ...marker, title: 'x\uD800y' }],
    [{ ...marker, title: 'a'.repeat(161) }]]) {
    assert.throws(() => buildManualDeadlineIcs(rows, now, fixtureIds()), { message: 'Choose up to ten valid manual deadlines.' });
  }
  assert.equal(isCalendarMarker({ ...marker, dueDate: '9999-12-31' }), true);
  assert.throws(() => buildManualDeadlineIcs([marker], new Date('bad'), fixtureIds()));
  assert.throws(() => buildManualDeadlineIcs([marker], now, () => 'injected\r\nx'));
  const once = fixtureIds()();
  assert.throws(() => buildManualDeadlineIcs([marker, marker], now, () => once));
  assert.match(newCalendarMarkerUid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('one study block round trips as an exact timed event and never carries planner identity', () => {
  const block = { title: 'Synthetic, study; 名 \\ text', id: 'private-planner-key',
    day: '2027-03-12', start: '09:00', end: '09:30', note: 'discard this note' };
  const prepared = prepareStudyBlockCalendar(block, now, fixtureIds());
  assert.ok(prepared);
  assert.match(prepared.file, /TRANSP:OPAQUE\r\n/);
  assert.doesNotMatch(prepared.file, /private-planner-key|discard this note|DESCRIPTION|URL|ATTENDEE/);
  const [event] = previewCalendar(encoder.encode(prepared.file)).items;
  assert.ok(event?.explicitUtcEnd);
  assert.equal(event.title, block.title);
  assert.equal(event.when.value, new Date(prepared.times.start).toISOString());
  assert.equal(event.explicitUtcEnd.value, new Date(prepared.times.end).toISOString());
  assert.equal(prepared.times.end - prepared.times.start, 30 * 60_000);
  assert.equal(prepareStudyBlockCalendar({ ...block, end: '08:00' }, now, fixtureIds()), null);
  assert.equal(prepareStudyBlockCalendar(block, new Date('invalid'), fixtureIds()), null);
  assert.equal(prepareStudyBlockCalendar(block, now, () => 'internal-id'), null);
});

test('a saved week exports every exact block in one calendar and refuses partial or duplicate-ID results', () => {
  const first = { title: 'Synthetic 長い learning, exam', day: '2027-03-10', start: '09:00', end: '09:15',
    id: 'private-local-id', sourceUrl: 'https://example.invalid/do-not-copy' };
  const second = { ...first, title: 'Second synthetic study block', day: '2027-03-11', start: '10:00', end: '10:45' };
  const prepared = prepareStudyWeekCalendar([first, second], now, fixtureIds());
  assert(prepared);
  assert.deepEqual(prepared.times.map(({ end, start }) => (end - start) / 60_000), [15, 45]);
  const parsed = previewCalendar(encoder.encode(prepared.file));
  assert.equal(parsed.skipped, 0);
  assert.deepEqual(parsed.items.map(item => item.title), [first.title, second.title]);
  assert.deepEqual(parsed.items.map(item => item.when.value), prepared.times.map(span =>
    new Date(span.start).toISOString()));
  assert.deepEqual(parsed.items.map(item => item.explicitUtcEnd?.value), prepared.times.map(span =>
    new Date(span.end).toISOString()));
  assert.equal((prepared.file.match(/TRANSP:OPAQUE/g) ?? []).length, 2);
  assert.doesNotMatch(prepared.file, /private-local-id|do-not-copy|URL:/);
  assert.equal(prepareStudyWeekCalendar([first, { ...second, end: '09:00' }], now, fixtureIds()), null);
  assert.equal(prepareStudyWeekCalendar([first, second], now, () => fixtureIds()()), null);
  assert.equal(prepareStudyWeekCalendar(Array.from({ length: 6 }, () => first), now, fixtureIds()), null);
  assert.equal(prepareStudyWeekCalendar([first], now, fixtureIds())?.file,
    prepareStudyBlockCalendar(first, now, fixtureIds())?.file);
});

test('study block export converts named device time and refuses DST folds, gaps and changing elapsed lengths', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { studyBlockCalendarTimes as times } from './apps/web/src/manual-deadline-ics.ts';
    const block = { title:'Synthetic study session', day: '2027-03-12', start: '09:00', end: '09:30' };
    const result = times(block);
    assert.equal(result.timeZone, 'America/Los_Angeles');
    assert.equal(new Date(result.start).toISOString(), '2027-03-12T17:00:00.000Z');
    assert.equal(new Date(result.end).toISOString(), '2027-03-12T17:30:00.000Z');
    assert.equal(times({ ...block, day: '2027-03-14', start: '02:10', end: '03:30' }), null);
    assert.equal(times({ ...block, day: '2027-11-07', start: '01:10', end: '02:30' }), null);
    assert.equal(times({ ...block, day: '2027-03-14', start: '01:10', end: '03:30' }), null);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/Los_Angeles' }, timeout: 5000,
  });
});
