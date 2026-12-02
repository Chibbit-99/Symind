import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { isLocalDay, localDay, MAX_DRAFTS, openDraftStore, tasksForView } from '../apps/web/src/planner-store.ts';

const make = (id: string, dueDate = '2027-03-10', subject = 'Maths') =>
  ({ kind: 'add', input: { id, title: `Practice ${id}`, dueDate, subject } }) as const;

test('date-only input is strict and day arithmetic survives month and year boundaries', () => {
  assert.equal(isLocalDay('2027-02-29'), false);
  assert.equal(isLocalDay('2028-02-29'), true);
  assert.equal(isLocalDay('2028-2-29'), false);
  assert.equal(localDay(new Date(2027, 11, 31, 23, 59), 1), '2028-01-01');
  assert.equal(localDay(new Date(2027, 2, 14, 1), 1), '2027-03-15');
});

test('parallel writes from separate tabs persist across closing and reopening the browser database', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory);
  const b = await openDraftStore(factory);
  await Promise.all([a.update(make('one')), b.update(make('two'))]);
  a.close();
  b.close();
  const fresh = await openDraftStore(factory);
  assert.deepEqual((await fresh.read()).map(task => task.id).sort(), ['one', 'two']);
  await fresh.update(make('one'));
  assert.equal((await fresh.read()).length, 2);
  fresh.close();
});

test('today, upcoming, snoozed, done and subject views keep the original due date', async () => {
  const store = await openDraftStore(new IDBFactory());
  await store.update(make('one'));
  await store.update(make('two', '2027-03-11', 'English'));
  const saved = await store.update({ kind: 'snooze', id: 'one', today: '2027-03-10', until: '2027-03-11' });
  assert.deepEqual(tasksForView(saved, '2027-03-10').snoozed.map(task => task.id), ['one']);
  assert.deepEqual(tasksForView(saved, '2027-03-10', 'English').later.map(task => task.id), ['two']);
  assert.equal(tasksForView(saved, '2027-03-11', 'Maths').due[0]?.dueDate, '2027-03-10');
  const done = await store.update({ kind: 'complete', id: 'one' });
  assert.equal(tasksForView(done, '2027-03-10').completed[0]?.snoozedUntil, null);
  await assert.rejects(store.update({ kind: 'snooze', id: 'one', today: '2027-03-10', until: '2027-03-11' }), /not completed/);
  assert.equal((await store.update({ kind: 'reopen', id: 'one' })).find(x => x.id === 'one')?.completed, false);
  assert.deepEqual((await store.update({ kind: 'remove', id: 'one' })).map(x => x.id), ['two']);
  store.close();
});

test('invalid drafts or writes over the cap do not replace existing data', async () => {
  const store = await openDraftStore(new IDBFactory());
  await assert.rejects(store.update(make('bad', '2027-02-31')), /valid due date/);
  for (let i = 0; i < MAX_DRAFTS; i++) await store.update(make(String(i)));
  await assert.rejects(store.update(make('extra')), /full/);
  assert.equal((await store.read()).length, MAX_DRAFTS);
  store.close();
});
