import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CALENDAR_BYTES, previewCalendar } from '../packages/shared/src/calendar.ts';

const encode = (s: string) => new TextEncoder().encode(s);
const calendar = (...entries: string[]) =>
  encode(['BEGIN:VCALENDAR', 'VERSION:2.0', ...entries, 'END:VCALENDAR', ''].join('\r\n'));
const event = (...entries: string[]) => ['BEGIN:VEVENT', ...entries, 'END:VEVENT'].join('\r\n');

test('preserves the synthetic school event ID, all-day date and HTTPS source', () => {
  const result = previewCalendar(readFileSync(new URL('./fixtures/school-deadlines.ics', import.meta.url)));
  assert.deepEqual(result, { skipped: 0, items: [{
    uid: 'fixture-chemistry-notes@example.test', kind: 'event', title: 'Chemistry practice notes',
    when: { kind: 'date', value: '2026-12-04' },
    sourceUrl: 'https://school.example.test/classes/chemistry/activity/123', sequence: 0,
  }] });
});

test('unfolds UTF-8 bytes before decoding and treats nested alarms as unrelated', () => {
  const original = calendar(event('UID:folded', 'DTSTART:20261204T235900Z',
    'SUMMARY:Café\\, practi\r\n ce', 'BEGIN:VALARM', 'SUMMARY:Ignored', 'END:VALARM'));
  const byte = original.indexOf(0xc3);
  assert.ok(byte > 0);
  const split = Buffer.concat([original.slice(0, byte + 1), encode('\r\n\t'), original.slice(byte + 1)]);
  assert.equal(previewCalendar(split).items[0]?.title, 'Café, practice');
});

test('normalizes UTC and zoned time, preserving floating time and skipping DST gaps', () => {
  const parsed = previewCalendar(calendar(
    event('UID:floating', 'DTSTART:20261204T080000'),
    event('UID:fold', 'DTSTART;TZID="America/New_York":20261101T013000'),
    event('UID:gap', 'DTSTART;TZID=America/New_York:20260308T023000'),
    event('UID:unknown', 'DTSTART;TZID=Unknown/Zone:20261204T080000'),
    'BEGIN:VTODO\r\nUID:due\r\nDUE:20261204T040500Z\r\nEND:VTODO',
    event('UID:invalid', 'DTSTART;VALUE=DATE:20260230'),
  ));
  assert.deepEqual(parsed.items.map(item => item.when), [
    { kind: 'floating', value: '2026-12-04T08:00:00' },
    { kind: 'instant', value: '2026-11-01T05:30:00.000Z', timeZone: 'America/New_York' },
    { kind: 'instant', value: '2026-12-04T04:05:00.000Z', timeZone: 'UTC' },
  ]);
  assert.equal(parsed.items[2]?.kind, 'deadline');
  assert.equal(parsed.skipped, 3);
});

test('suppresses cancelled, unsupported and ambiguous entries without reviving stale versions', () => {
  const date = 'DTSTART;VALUE=DATE:20261204';
  const result = previewCalendar(calendar(
    event('UID:recurring', date, 'RRULE:FREQ=DAILY'),
    event('UID:cancelled', 'SEQUENCE:2', 'STATUS:CANCELLED'),
    event('UID:cancelled', 'SEQUENCE:1', date),
    event('UID:ambiguous', date, 'SUMMARY:One'),
    event('UID:ambiguous', date, 'SUMMARY:Two'),
    event('UID:revision', 'SEQUENCE:1', date, 'SUMMARY:Outdated'),
    event('UID:revision', 'SEQUENCE:2', date, 'SUMMARY:Updated'),
  ));
  assert.deepEqual(result.items.map(({ title }) => title), ['Updated']);
  assert.equal(result.skipped, 3);
});

test('does not turn unsafe or credential-bearing URL values into source links', () => {
  const result = previewCalendar(calendar(...[
    'javascript:alert(1)', 'https://user:secret@school.example.test/x', 'https://school.example.test/a b',
    'http://school.example.test', 'https://school.example.test/a',
  ].map((url, index) => event(`UID:${index}`, 'DTSTART:20261204T234500Z', `URL:${url}`))));
  assert.deepEqual(result.items.map(x => x.sourceUrl), [null, null, null, null, 'https://school.example.test/a']);
});

test('rejects oversized files, too many items, malformed structure and invalid UTF-8', () => {
  assert.throws(() => previewCalendar(new Uint8Array(MAX_CALENDAR_BYTES + 1)), /256 KiB/);
  assert.throws(() => previewCalendar(calendar(...Array.from({ length: 251 }, (_, i) => event(`UID:${i}`)))), /250/);
  assert.throws(() => previewCalendar(calendar('BEGIN:VEVENT')), /incomplete/);
  assert.throws(() => previewCalendar(new Uint8Array([0xff])), /UTF-8/);
});


test('handles repeated LF, CRLF and tab folds and de-duplicates equivalent entries', () => {
  const data = calendar(
    event('UID:same', 'dtstart;VALUE="DATE":20261204', 'SUMMARY:Da\r\n\ty\n  off'),
    event('UID:same', 'DTSTART;VALUE=DATE:20261204', 'SUMMARY:Day off'),
    event('UID:bad-clock', 'DTSTART:20261204T006000Z'),
  );
  const result = previewCalendar(data);
  assert.equal(result.skipped, 1);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.title, 'Day off');
  assert.deepEqual(result.items[0]?.when, { kind: 'date', value: '2026-12-04' });
});
