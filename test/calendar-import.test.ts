import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { calendarRetentionRange, compareCalendarReplacement, savedCalendarDeadlines, savedCalendarEvents, savedFileDeadlineCounts } from '../apps/web/src/calendar.ts';
import { calendarStorage } from '../apps/web/src/calendar-import-store.ts';
import { previewCalendar } from '../packages/shared/src/calendar.ts';
import type { SavedCalendar } from '../apps/web/src/calendar-import-store.ts';
import type { CalendarItem, CalendarPreview } from '../packages/shared/src/calendar.ts';

const feed = (uid: string, summary: string) => previewCalendar(new TextEncoder().encode(
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nDTSTART;VALUE=DATE:20270311\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
));

test('replacement review compares persisted rows as exact bounded multisets, without exposing links', () => {
  const item = { kind: 'event', title: 'Café [Lab]+', when: { kind: 'instant', value: '2027-03-11T12:00:00.000Z',
    timeZone: 'UTC' }, sourceUrl: 'https://calendar.example/original' } as const;
  const distinctZone = { ...item, when: { ...item.when, timeZone: 'Europe/London' } };
  const distinctLink = { ...item, sourceUrl: 'https://calendar.example/new' };
  const previewOnlyEnd = { ...item, explicitUtcEnd: { ...item.when, value: '2027-03-11T13:00:00.000Z' } };
  const difference = compareCalendarReplacement([item, item, distinctZone], [distinctLink, previewOnlyEnd]);
  assert.deepEqual(difference, {
    added: { total: 1, shown: [{ kind: item.kind, title: item.title, when: item.when }] },
    removed: { total: 2, shown: [
      { kind: item.kind, title: item.title, when: item.when },
      { kind: item.kind, title: item.title, when: distinctZone.when },
    ] },
    unchanged: 1,
  });
  const duplicates = Array.from({ length: 250 }, () => item);
  const capped = compareCalendarReplacement([], duplicates);
  assert.equal(capped?.added.total, 250);
  assert.equal(capped.added.shown.length, 10);
  assert.equal(compareCalendarReplacement([...duplicates, item], []), null);
  assert.equal(compareCalendarReplacement([], [...duplicates, item]), null);
  assert.deepEqual(compareCalendarReplacement([item, distinctLink], [distinctLink, item]), {
    added: { total: 0, shown: [] }, removed: { total: 0, shown: [] }, unchanged: 2,
  });
});

test('a reviewed calendar range is inclusive and uses the due/start date written or shown in each source zone', () => {
  const text = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:span', 'DTSTART;VALUE=DATE:20270312', 'DTEND;VALUE=DATE:20270315', 'END:VEVENT',
    'BEGIN:VTODO', 'UID:named', 'DUE;TZID=America/Los_Angeles:20270313T233000', 'END:VTODO',
    'BEGIN:VTODO', 'UID:utc', 'DUE:20270314T073000Z', 'END:VTODO',
    'BEGIN:VTODO', 'UID:floating', 'DUE:20270313T233000', 'END:VTODO',
    'BEGIN:VTODO', 'UID:date', 'DUE;VALUE=DATE:20270313', 'END:VTODO',
    'END:VCALENDAR', '',
  ].join('\r\n');
  const preview = previewCalendar(new TextEncoder().encode(text));
  assert.equal(preview.items.length, 5);
  const selected = calendarRetentionRange(preview, '2027-03-13', '2027-03-13');
  assert.deepEqual(selected?.items.map(({ uid }) => uid).sort(), ['date', 'floating', 'named']);
  assert.deepEqual(calendarRetentionRange(preview, '2027-03-13', '2027-03-14')?.items.map(({ uid }) => uid).sort(),
    ['date', 'floating', 'named', 'utc']);
  assert.equal(selected?.skipped, preview.skipped);
  assert.equal(preview.items.length, 5, 'the full preview is not changed');
  assert.deepEqual(calendarRetentionRange(preview, '2027-03-20', '2027-03-20')?.items, []);
  for (const day of ['', '2027-02-29', '2027-03-2', '2027-03-14']) {
    assert.equal(calendarRetentionRange(preview, day, '2027-03-13'), null);
  }
  const malformed = { items: [{ ...preview.items[0]!, when: {
    kind: 'instant' as const, value: '2027-03-14T07:30:00.000Z', timeZone: 'Unrecognized/Zone',
  } }], skipped: 0 };
  assert.equal(calendarRetentionRange(malformed, '2027-03-13', '2027-03-14'), null);
});

const mayWrite = () => true;
async function saveReviewed(db: ReturnType<typeof calendarStorage>, preview: CalendarPreview,
  expected: SavedCalendar | null, timestamp: number): Promise<SavedCalendar> {
  const result = await db.save(preview, expected, mayWrite, timestamp);
  assert.equal(result.kind, 'saved');
  return result.current;
}

test('a calendar import explicitly keeps a single normalized snapshot on this browser only', async () => {
  const profile = new IDBFactory();
  const db = calendarStorage(profile);
  assert.equal(await db.read(), null);
  const first = await saveReviewed(db, feed('synthetic-private-uid', 'First export'), null, 100);
  assert.deepEqual(first, {
    importedAt: 100, items: [{ kind: 'event', title: 'First export',
      when: { kind: 'date', value: '2027-03-11' }, sourceUrl: null }], skipped: 0,
  });
  assert(!JSON.stringify(first).includes('synthetic-private-uid'));
  const reopened = calendarStorage(profile);
  assert.deepEqual(await reopened.read(), first);
  await assert.rejects(() => reopened.save({ items: [], skipped: 1 }, first, mayWrite, 200), /No supported/);
  assert.deepEqual(await reopened.read(), first);
  const replaced = await saveReviewed(reopened, feed('next-uid', 'Second export'), first, 300);
  assert.equal(replaced?.importedAt, 300);
  assert.equal(replaced?.items[0]?.title, 'Second export');
  assert.deepEqual(await db.read(), replaced);
  const otherProfile = calendarStorage(new IDBFactory());
  assert.equal(await otherProfile.read(), null);
  assert.deepEqual(await reopened.remove(replaced), { kind: 'removed' });
  assert.equal(await db.read(), null);
  assert.deepEqual(await reopened.remove(replaced), { kind: 'changed', current: null });
});

test('saved calendar deletion compares the full reviewed snapshot in the same transaction', async () => {
  const profile = new IDBFactory();
  const tabA = calendarStorage(profile);
  const tabB = calendarStorage(profile);
  const instant: CalendarItem = { uid: 'synthetic-one', sequence: 0, kind: 'event', title: 'Reviewed first',
    when: { kind: 'instant', value: '2027-03-11T02:00:00Z', timeZone: 'Australia/Sydney' },
    sourceUrl: 'https://example.test/calendar/one' };
  const allDay: CalendarItem = { uid: 'synthetic-two', sequence: 0, kind: 'event', title: 'Reviewed second',
    when: { kind: 'date', value: '2027-03-11' }, sourceUrl: null };
  const original: CalendarPreview = { items: [instant, allDay], skipped: 0 };
  const mutations: CalendarPreview[] = [
    { items: [{ ...instant, title: 'Changed title' }, allDay], skipped: 0 },
    { items: [{ ...instant, kind: 'deadline' }, allDay], skipped: 0 },
    { items: [{ ...instant, sourceUrl: 'https://example.test/calendar/changed' }, allDay], skipped: 0 },
    { items: [{ ...instant, when: { kind: 'floating', value: '2027-03-11T02:00:00' } }, allDay], skipped: 0 },
    { items: [{ ...instant, when: { kind: 'instant', value: '2027-03-11T02:00:00Z', timeZone: 'UTC' } },
      allDay], skipped: 0 },
    { items: [instant, { ...allDay, when: { kind: 'date', value: '2027-03-12' } }], skipped: 0 },
    { items: [allDay, instant], skipped: 0 },
    { items: [instant], skipped: 0 },
    { items: [instant, allDay], skipped: 1 },
  ];
  for (const mutation of mutations) {
    const reviewed = await saveReviewed(tabA, original, await tabA.read(), 100);
    const replacement = await saveReviewed(tabB, mutation, reviewed, 100); // Timestamps deliberately collide.
    assert.deepEqual(await tabA.save(original, reviewed, mayWrite, 100), { kind: 'changed', current: replacement });
    assert.deepEqual(await tabA.remove(reviewed), { kind: 'changed', current: replacement });
    assert.deepEqual(await tabB.read(), replacement);
  }
  const reviewed = await saveReviewed(tabA, original, await tabA.read(), 100);
  const replacement = await saveReviewed(tabB, original, reviewed, 101);
  assert.deepEqual(await tabA.remove(reviewed), { kind: 'changed', current: replacement });
  assert.deepEqual(await tabB.read(), replacement);
  assert.deepEqual(await tabA.remove(replacement), { kind: 'removed' });
  assert.equal(await tabB.read(), null);
});

test('a first save and a replacement both compare the exact reviewed calendar before writing', async () => {
  const profile = new IDBFactory();
  const tabA = calendarStorage(profile);
  const tabB = calendarStorage(profile);
  const baseline = feed('synthetic-a', 'Shown calendar');
  const newer = feed('synthetic-b', 'Newer calendar');
  const selected = feed('synthetic-c', 'Pending preview');
  const empty = await tabA.read();
  const first = await saveReviewed(tabB, baseline, empty, 100);
  assert.deepEqual(await tabA.save(selected, empty, mayWrite, 100), { kind: 'changed', current: first });
  const second = await saveReviewed(tabB, newer, first, 100);
  assert.deepEqual(await tabA.save(selected, first, mayWrite, 100), { kind: 'changed', current: second });
  assert.deepEqual(await tabA.read(), second);

  let stillVisible = true;
  const pending = tabA.save(selected, second, () => stillVisible, 100);
  stillVisible = false;
  assert.deepEqual(await pending, { kind: 'stale' });
  assert.deepEqual(await tabB.read(), second);

  assert.deepEqual(await tabB.remove(second), { kind: 'removed' });
  assert.deepEqual(await tabA.save(selected, second, mayWrite, 100), { kind: 'changed', current: null });
  const confirmed = await saveReviewed(tabA, selected, null, 100);
  assert.equal(confirmed.items[0]?.title, 'Pending preview');
  assert.deepEqual(await tabB.read(), confirmed);
});

test('saved calendar agenda uses seven calendar dates across a DST change, not seven elapsed days', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const row = (name: string, when: CalendarItem['when'], kind: CalendarItem['kind'] = 'deadline') => ({
      title: name, when, kind, sourceUrl: null,
    });
    const allDay = (date: string): CalendarItem['when'] => ({ kind: 'date', value: date });
    const instant = (value: string): CalendarItem['when'] => ({ kind: 'instant', value, timeZone: 'UTC' });
    const inputs = [
      row('Last included', allDay('2027-03-16')),
      row('Outside horizon', allDay('2027-03-17')),
      row('Previous local day', instant('2027-03-09T23:59:59-08:00')),
      row('UTC next-day deadline in browser’s previous day', instant('2027-03-13T06:00:00Z')),
      row('Today all day', allDay('2027-03-10')),
      row('Not a deadline', allDay('2027-03-10'), 'event'),
      row('Same local minute keeps snapshot order', instant('2027-03-13T06:00:05Z')),
      row('Floating as written', { kind: 'floating', value: '2027-03-12T22:00:20' }),
      row('Spring-forward after shift', instant('2027-03-14T10:30:00Z')),
      row('Invalid timestamp', instant('not a date')),
    ];
    const result = savedCalendarDeadlines(inputs, new Date('2027-03-10T09:00:00Z'));
    assert.equal(result.first, '2027-03-10');
    assert.equal(result.last, '2027-03-16');
    assert.deepEqual(result.rows.map(({ title, day, clock }) => [title, day, clock]), [
      ['Today all day', '2027-03-10', ''],
      ['UTC next-day deadline in browser’s previous day', '2027-03-12', '22:00'],
      ['Same local minute keeps snapshot order', '2027-03-12', '22:00'],
      ['Floating as written', '2027-03-12', '22:00'],
      ['Spring-forward after shift', '2027-03-14', '03:30'],
      ['Last included', '2027-03-16', ''],
    ]);
    assert.equal(result.additional, 0);
    assert.deepEqual(savedFileDeadlineCounts(inputs), new Map([
      ['2027-03-16', 1], ['2027-03-17', 1], ['2027-03-09', 1], ['2027-03-12', 3], ['2027-03-10', 1], ['2027-03-14', 1],
    ]));
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('saved calendar agenda caps visible rows and keeps the exact additional deadline count', () => {
  const items = Array.from({ length: 14 }, (_, index) => ({
    title: `Deadline ${index}`, when: { kind: 'date' as const, value: '2027-03-11' },
    sourceUrl: null, kind: index === 5 ? 'event' as const : 'deadline' as const,
  }));
  const { rows, additional } = savedCalendarDeadlines(items, new Date(2027, 2, 11, 12));
  assert.deepEqual(savedFileDeadlineCounts(items), new Map([['2027-03-11', 13]]));
  const single = items[0];
  assert(single);
  assert.deepEqual(savedFileDeadlineCounts(Array.from({ length: 250 }, () => single)), new Map([['2027-03-11', 250]]));
  assert.equal(savedFileDeadlineCounts(Array.from({ length: 251 }, () => single)), null);
  assert.deepEqual(rows.map(row => row.title), [0, 1, 2, 3, 4, 6, 7, 8, 9, 10].map(i => `Deadline ${i}`));
  assert.equal(additional, 3);
});

test('saved event starts have an independent seven-local-date window and ten-row cap', () => {
  const previousZone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const extra = Array.from({ length: 10 }, (_, n) => ({
      title: 'Last date event ' + n, kind: 'event' as const, when: { kind: 'date' as const, value: '2027-03-16' },
      sourceUrl: null,
    }));
    const items = [
      { title: 'Only a deadline', kind: 'deadline', when: { kind: 'date', value: '2027-03-10' }, sourceUrl: null },
      { title: 'First date event', kind: 'event', when: { kind: 'date', value: '2027-03-10' }, sourceUrl: null },
      { title: 'Previous local day', kind: 'event', when: { kind: 'instant', value: '2027-03-10T07:59:00Z', timeZone: 'UTC' }, sourceUrl: null },
      { title: 'Spring forward', kind: 'event', when: { kind: 'instant', value: '2027-03-14T10:30:00Z', timeZone: 'UTC' }, sourceUrl: null },
      { title: 'Floating local', kind: 'event', when: { kind: 'floating', value: '2027-03-10T11:15:00' }, sourceUrl: null },
      { title: 'Past window end', kind: 'event', when: { kind: 'date', value: '2027-03-17' }, sourceUrl: null },
      ...extra,
    ] as const;
    const now = new Date('2027-03-10T09:00:00Z');
    const { first, last, rows, additional } = savedCalendarEvents(items, now);
    assert.deepEqual([first, last, rows.length, additional], ['2027-03-10', '2027-03-16', 10, 3]);
    assert.deepEqual(rows.map(({ sourceIndex, day, clock }) => [sourceIndex, day, clock]), [
      [1, '2027-03-10', ''], [4, '2027-03-10', '11:15'], [3, '2027-03-14', '03:30'],
      ...Array.from({ length: 7 }, (_, n) => [6 + n, '2027-03-16', '']),
    ]);
    assert.deepEqual(savedCalendarDeadlines(items, now).rows.map(item => item.title), ['Only a deadline']);
    assert.deepEqual(savedFileDeadlineCounts(items), new Map([['2027-03-10', 1]]));
    assert.deepEqual(savedCalendarEvents([items[0]], now).rows, []);
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});
