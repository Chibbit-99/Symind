import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshot } from '../apps/web/src/calendar-import-store.ts';
import { MAX_CALENDAR_BYTES, parseCalendarSnapshot, previewCalendar } from '../packages/shared/src/calendar.ts';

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
    allDayLastDate: '2026-12-04',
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

test('only browser preview keeps valid explicit UTC ends separate from duration-derived ends', () => {
  const start = 'DTSTART:20261204T230000Z';
  const end = 'DTEND:20261205T001500Z';
  const parsed = previewCalendar(calendar(
    event('UID:later', start, end),
    event('UID:missing', start),
    event('UID:malformed', start, 'DTEND:20261205T006000Z'),
    event('UID:earlier', start, 'DTEND:20261204T220000Z'),
    event('UID:equal', start, 'DTEND:20261204T230000Z'),
    event('UID:duplicate', start, end, end),
    event('UID:named-end', start, 'DTEND;TZID=UTC:20261205T001500'),
    event('UID:invalid-utc-zone', start, 'DTEND;TZID=UTC:20261205T001500Z'),
    event('UID:floating-end', start, 'DTEND:20261205T001500'),
    event('UID:all-day-end', start, 'DTEND;VALUE=DATE:20261205'),
    event('UID:named-start', 'DTSTART;TZID=UTC:20261204T230000', end),
    event('UID:floating-start', 'DTSTART:20261204T230000', end),
    event('UID:all-day-start', 'DTSTART;VALUE=DATE:20261204', end),
    event('UID:duration', start, 'DURATION:PT1H'),
    event('UID:conflicting-duration', start, end, 'DURATION:PT1H'),
    event('UID:nested', start, 'BEGIN:VALARM', end, 'END:VALARM'),
    'BEGIN:VTODO\r\nUID:deadline\r\nDUE:20261204T230000Z\r\nDTEND:20261205T001500Z\r\nEND:VTODO',
  ));
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.items.length, 17);
  assert.deepEqual(parsed.items.filter(item => Object.hasOwn(item, 'explicitUtcEnd')).map(item => [item.uid, item.explicitUtcEnd]),
    [['later', { kind: 'instant', value: '2026-12-05T00:15:00.000Z', timeZone: 'UTC' }]]);
});

test('preview derives bounded UTC ends from exact positive hour/minute durations only', () => {
  const start = 'DTSTART:20261204T231500Z';
  const rows = [
    event('UID:overnight', start, 'DURATION:PT1H30M'),
    event('UID:whole-day-elapsed', start, 'DURATION:+PT1440M'),
    event('UID:case', start, 'duration:pt45m'),
    event('UID:zero', start, 'DURATION:PT0M'),
    event('UID:negative', start, 'DURATION:-PT45M'),
    event('UID:too-long', start, 'DURATION:PT24H1M'),
    event('UID:seconds', start, 'DURATION:PT45M30S'),
    event('UID:fractional', start, 'DURATION:PT1.5H'),
    event('UID:days', start, 'DURATION:P1DT5H'), event('UID:weeks', start, 'DURATION:P1W'),
    event('UID:empty', start, 'DURATION:PT'),
    event('UID:named', 'DTSTART;TZID=America/New_York:20261204T231500', 'DURATION:PT45M'),
    event('UID:floating', 'DTSTART:20261204T231500', 'DURATION:PT45M'),
    event('UID:date', 'DTSTART;VALUE=DATE:20261204', 'DURATION:P1D'),
    event('UID:parameter', start, 'DURATION;X-SYNTHETIC=FLAG:PT45M'),
    event('UID:bare-parameter', start, 'DURATION;X-SYNTHETIC:PT45M'),
    event('UID:both', start, 'DURATION:PT45M', 'DTEND:20261205T000000Z'),
    event('UID:duplicate-duration', start, 'DURATION:PT45M', 'DURATION:PT45M'),
    event('UID:same-revision', start, 'DURATION:PT45M'),
    event('UID:same-revision', start, 'DURATION:PT50M'),
    event('UID:conflicting-encoding', start, 'DURATION:PT45M'),
    event('UID:conflicting-encoding', start, 'DTEND:20261205T000000Z'),
    event('UID:later-revision', start, 'DURATION:PT45M', 'SEQUENCE:1'),
    event('UID:later-revision', start, 'DURATION:PT30M', 'SEQUENCE:2'),
    event('UID:overflow', 'DTSTART:99991231T233000Z', 'DURATION:PT45M'),
    event('UID:transparent', start, 'DURATION:PT45M', 'TRANSP:TRANSPARENT'),
    'BEGIN:VTODO\r\nUID:deadline\r\nDUE:20261204T231500Z\r\nDURATION:PT45M\r\nEND:VTODO',
  ];
  const input = calendar(...rows);
  const parsed = previewCalendar(input);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.items.length, 24);
  assert.deepEqual(parsed.items.flatMap(item => item.utcDurationEnd ? [[item.uid, item.utcDurationEnd.value]] : []), [
    ['overnight', '2026-12-05T00:45:00.000Z'], ['whole-day-elapsed', '2026-12-05T23:15:00.000Z'],
    ['case', '2026-12-05T00:00:00.000Z'], ['later-revision', '2026-12-04T23:45:00.000Z'],
    ['transparent', '2026-12-05T00:00:00.000Z'],
  ]);
  assert.equal(parsed.items.some(item => item.explicitUtcEnd || item.explicitNamedEnd || item.allDayLastDate), false);
  assert.equal(parsed.items.find(item => item.uid === 'transparent')?.noAvailability, true);
  const withoutDuration = calendar(...rows.map(row => row.replace(/^duration[^\r\n]*\r\n/gim, '')));
  for (const profile of ['standard', 'pilot'] as const) {
    assert.deepEqual(parseCalendarSnapshot(input, profile), parseCalendarSnapshot(withoutDuration, profile));
  }
  const stamp = 1_800_000_000_000;
  assert.deepEqual(snapshot(parsed, stamp),
    snapshot({ ...parsed, items: parsed.items.map(({ utcDurationEnd: _duration, ...item }) => item) }, stamp));
});

test('only preview shows all-day dates through the last included Gregorian day', () => {
  const input = calendar(
    event('UID:leap-span', 'DTSTART;VALUE=DATE:20240228', 'DTEND;VALUE=DATE:20240301'),
    event('UID:month-span', 'DTSTART;VALUE=DATE:20260429', 'DTEND;VALUE=date:20260501'),
    event('UID:year-span', 'DTSTART;VALUE=DATE:20261230', 'DTEND;VALUE=DATE:20270101'),
    event('UID:single-day', 'DTSTART;VALUE=DATE:20240229', 'DTEND;VALUE=DATE:20240301'),
    event('UID:missing-end', 'DTSTART;VALUE=DATE:20240228'),
  );
  const preview = previewCalendar(input);
  assert.equal(preview.skipped, 0);
  assert.deepEqual(preview.items.map(({ uid, allDayLastDate }) => [uid, allDayLastDate]), [
    ['leap-span', '2024-02-29'], ['month-span', '2026-04-30'], ['year-span', '2026-12-31'],
    ['single-day', '2024-02-29'], ['missing-end', '2024-02-28'],
  ]);
  const baseline = calendar(...['leap-span', 'month-span', 'year-span', 'single-day', 'missing-end']
    .map((uid, index) => event(`UID:${uid}`, 'DTSTART;VALUE=DATE:' +
      ['20240228', '20260429', '20261230', '20240229', '20240228'][index])));
  const stamp = 1_800_000_000_000;
  assert.deepEqual(snapshot(preview, stamp), snapshot(previewCalendar(baseline), stamp));
  for (const profile of ['standard', 'pilot'] as const) {
    assert.deepEqual(parseCalendarSnapshot(input, profile), parseCalendarSnapshot(baseline, profile));
  }
});

test('only unsaved preview keeps explicit same-IANA-zone ends with separately unique endpoints', () => {
  const start = 'DTSTART;TZID=America/New_York:20270312T120000';
  const end = 'DTEND;TZID=America/New_York:20270312T124000';
  const unique = event('UID:unique', start, end);
  const rows = [
    unique,
    event('UID:floating', start, 'DTEND:20270312T124000'),
    event('UID:mixed', start, 'DTEND;TZID=America/Chicago:20270312T124000'),
    event('UID:utc-end', start, 'DTEND:20270312T174000Z'),
    event('UID:reversed', start, 'DTEND;TZID=America/New_York:20270312T110000'),
    event('UID:duplicates', start, end, end),
    event('UID:duration', start, end, 'DURATION:PT40M'),
    event('UID:conflicting-revisions', start, end),
    event('UID:conflicting-revisions', start),
    event('UID:unknown', 'DTSTART;TZID=Unknown/Zone:20270312T120000', 'DTEND;TZID=Unknown/Zone:20270312T124000'),
    event('UID:gap', 'DTSTART;TZID=America/New_York:20270314T013000', 'DTEND;TZID=America/New_York:20270314T023000'),
    event('UID:fold-start', 'DTSTART;TZID=America/New_York:20271107T013000',
      'DTEND;TZID=America/New_York:20271107T030000'),
    event('UID:fold-end', 'DTSTART;TZID=America/New_York:20271107T003000',
      'DTEND;TZID=America/New_York:20271107T013000'),
  ];
  const parsed = previewCalendar(calendar(...rows));
  assert.deepEqual(parsed.items.filter(item => item.explicitNamedEnd).map(item => [item.uid, item.explicitNamedEnd]),
    [['unique', { kind: 'instant', value: '2027-03-12T17:40:00.000Z', timeZone: 'America/New_York' }]]);
  assert.equal(parsed.items.find(item => item.uid === 'fold-start')?.when.value, '2027-11-07T05:30:00.000Z');
  const embedded = previewCalendar(calendar(unique, 'BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nEND:VTIMEZONE'));
  assert.equal(embedded.items[0]?.explicitNamedEnd, undefined);
  for (const profile of ['standard', 'pilot'] as const) {
    assert.deepEqual(parseCalendarSnapshot(calendar(unique), profile),
      parseCalendarSnapshot(calendar(event('UID:unique', start)), profile));
  }
});

test('omits invalid or conflicting all-day ends without losing otherwise valid event starts', () => {
  const start = 'DTSTART;VALUE=DATE:20260428';
  const end = 'DTEND;VALUE=DATE:20260501';
  const preview = previewCalendar(calendar(
    event('UID:invalid', start, 'DTEND;VALUE=DATE:20260431'),
    event('UID:earlier', start, 'DTEND;VALUE=DATE:20260427'),
    event('UID:equal', start, 'DTEND;VALUE=DATE:20260428'),
    event('UID:missing-type', start, 'DTEND:20260501'),
    event('UID:wrong-type', start, 'DTEND:20260501T000000Z'),
    event('UID:zoned-date', start, 'DTEND;VALUE=DATE;TZID=UTC:20260501'),
    event('UID:duplicate', start, end, end),
    event('UID:duration', start, end, 'DURATION:P3D'),
    event('UID:duration-only', start, 'DURATION:P1D'),
    event('UID:nested', start, 'BEGIN:VALARM', end, 'END:VALARM'),
    event('UID:equal-revisions', start, end),
    event('UID:equal-revisions', start, 'DTEND;VALUE=DATE:20260502'),
    event('UID:equal-revisions', start, end),
    event('UID:newer-revision', 'SEQUENCE:1', start, end),
    event('UID:newer-revision', 'SEQUENCE:2', start, 'DTEND;VALUE=DATE:20260502'),
    'BEGIN:VTODO\r\nUID:all-day-task\r\nDUE;VALUE=DATE:20260428\r\nDTEND;VALUE=DATE:20260501\r\nEND:VTODO',
  ));
  assert.equal(preview.skipped, 0);
  assert.equal(preview.items.length, 13);
  assert.deepEqual(preview.items.filter(item => Object.hasOwn(item, 'allDayLastDate'))
    .map(item => [item.uid, item.allDayLastDate]), [['nested', '2026-04-28'], ['newer-revision', '2026-05-01']]);
});

test('keeps the winning event revision while conflicting equal revisions lose only their preview end', () => {
  const start = 'DTSTART:20261204T230000Z';
  const end = 'DTEND:20261205T001500Z';
  const anotherEnd = 'DTEND:20261205T002000Z';
  const result = previewCalendar(calendar(
    event('UID:same-end', start, end),
    event('UID:same-end', start, end),
    event('UID:ambiguous-end', start, end),
    event('UID:ambiguous-end', start, anotherEnd),
    event('UID:ambiguous-end', start, end),
    event('UID:newer', 'SEQUENCE:1', start, end),
    event('UID:newer', 'SEQUENCE:2', start),
    event('UID:cancelled', 'SEQUENCE:1', start, end),
    event('UID:cancelled', 'SEQUENCE:2', 'STATUS:CANCELLED'),
    event('UID:recurring', start, end, 'RRULE:FREQ=DAILY'),
  ));
  assert.deepEqual(result.items.map(item => [item.uid, item.sequence, Boolean(item.explicitUtcEnd)]),
    [['same-end', 0, true], ['ambiguous-end', 0, false], ['newer', 2, false]]);
  assert.equal(result.skipped, 2);
});

test('standard and pilot Worker parses ignore preview ends and retain their previous bounded record shape', () => {
  const start = 'DTSTART:20261204T230000Z';
  const end = 'DTEND:20261205T001500Z';
  const input = calendar(event('UID:continued', start, end, 'SUMMARY:Synthetic event'),
    event('UID:duplicate', start, end, end), event('UID:duration', start, end, 'DURATION:PT2H'),
    event('UID:ambiguous', start, end), event('UID:ambiguous', start, 'DTEND:20261205T003000Z'));
  const previous = calendar(event('UID:continued', start, 'SUMMARY:Synthetic event'),
    event('UID:duplicate', start), event('UID:duration', start),
    event('UID:ambiguous', start), event('UID:ambiguous', start));
  for (const profile of ['standard', 'pilot'] as const) {
    const parsed = parseCalendarSnapshot(input, profile);
    assert.deepEqual(parsed, parseCalendarSnapshot(previous, profile));
    assert.equal(parsed.skipped, 0);
    assert.equal(parsed.items.length, 4);
    assert.deepEqual(Object.keys(parsed.items[0] ?? {}).sort(), ['kind', 'sequence', 'sourceUrl', 'title', 'uid', 'when']);
  }
  assert.throws(() => parseCalendarSnapshot(calendar(...Array.from({ length: 49 }, (_, i) =>
    event(`UID:over-${i}`, start, end))), 'pilot'), /48/);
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
