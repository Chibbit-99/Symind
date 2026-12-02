import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { calendarStorage } from '../apps/web/src/calendar-import-store.ts';
import { previewCalendar } from '../packages/shared/src/calendar.ts';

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
  await reopened.remove();
  assert.equal(await db.read(), null);
});
