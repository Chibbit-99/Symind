import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { calendarStorage } from '../apps/web/src/calendar-import-store.ts';
import { previewCalendar } from '../packages/shared/src/calendar.ts';
import type { CalendarItem, CalendarPreview } from '../packages/shared/src/calendar.ts';

const feed = (uid: string, summary: string) => previewCalendar(new TextEncoder().encode(
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nDTSTART;VALUE=DATE:20270311\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
));

test('a calendar import explicitly keeps a single normalized snapshot on this browser only', async () => {
  const profile = new IDBFactory();
  const db = calendarStorage(profile);
  assert.equal(await db.read(), null);
  const first = await db.save(feed('synthetic-private-uid', 'First export'), 100);
  assert.deepEqual(first, {
    importedAt: 100, items: [{ kind: 'event', title: 'First export',
      when: { kind: 'date', value: '2027-03-11' }, sourceUrl: null }], skipped: 0,
  });
  assert(!JSON.stringify(first).includes('synthetic-private-uid'));
  const reopened = calendarStorage(profile);
  assert.deepEqual(await reopened.read(), first);
  await assert.rejects(() => reopened.save({ items: [], skipped: 1 }, 200), /No supported/);
  assert.deepEqual(await reopened.read(), first);
  const replaced = await reopened.save(feed('next-uid', 'Second export'), 300);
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
    const reviewed = await tabA.save(original, 100);
    const replacement = await tabB.save(mutation, 100); // Timestamps deliberately collide.
    assert.deepEqual(await tabA.remove(reviewed), { kind: 'changed', current: replacement });
    assert.deepEqual(await tabB.read(), replacement);
  }
  const reviewed = await tabA.save(original, 100);
  const replacement = await tabB.save(original, 101);
  assert.deepEqual(await tabA.remove(reviewed), { kind: 'changed', current: replacement });
  assert.deepEqual(await tabB.read(), replacement);
  assert.deepEqual(await tabA.remove(replacement), { kind: 'removed' });
  assert.equal(await tabB.read(), null);
});
