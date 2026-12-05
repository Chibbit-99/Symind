import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import {
  MAX_CAPTURE_DRAFTS,
  MAX_CAPTURE_TEXT,
  openCaptureDraftStore,
} from '../apps/web/src/capture-draft-store.ts';
import { openDraftStore } from '../apps/web/src/planner-store.ts';

const workspaceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const workspaceB = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb';
const draftID = (number: number) => `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`;
const localDraft = { id: draftID(1), text: 'Synthetic draft <b>literal</b>\n学習' };

test('an explicit local workspace excludes malformed and implicit scopes before opening storage', async () => {
  const factory = new IDBFactory();
  for (const bad of ['', 'default', ' owner-access-token ', workspaceA.toUpperCase()]) {
    await assert.rejects(openCaptureDraftStore(factory, bad), /explicit local workspace ID/);
  }
  assert.deepEqual(await factory.databases(), []);
});

test('local capture drafts are separate by workspace and browser storage', async t => {
  const factory = new IDBFactory();
  const first = await openCaptureDraftStore(factory, workspaceA);
  const other = await openCaptureDraftStore(factory, workspaceB);
  const differentProfile = await openCaptureDraftStore(new IDBFactory(), workspaceA);
  t.after(() => { first.close(); other.close(); differentProfile.close(); });

  assert.deepEqual(await first.list(), []);
  assert.equal(await first.save(localDraft), 'saved');
  assert.deepEqual(await other.list(), []);
  assert.deepEqual(await differentProfile.list(), []);
  const otherDraft = { ...localDraft, text: 'Synthetic other workspace' };
  assert.equal(await other.save(otherDraft), 'saved');
  assert.equal(await other.remove(localDraft.id), true);
  assert.deepEqual(await first.list(), [localDraft]);

  first.close();
  await assert.rejects(first.list(), /local capture drafts/);
  const reopened = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.list(), [localDraft]);
});

test('parallel same-ID retries save once while the draft exists and do not overwrite on conflict', async t => {
  const factory = new IDBFactory();
  const a = await openCaptureDraftStore(factory, workspaceA);
  const b = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => { a.close(); b.close(); });

  assert.deepEqual((await Promise.all([a.save(localDraft), b.save(localDraft)])).sort(), ['saved', 'unchanged']);
  await Promise.all([
    a.save({ id: draftID(2), text: 'Synthetic follow-up A' }),
    b.save({ id: draftID(3), text: 'Synthetic follow-up B' }),
  ]);
  await assert.rejects(b.save({ ...localDraft, text: 'Conflicting synthetic copy' }), /different text/);
  const records = await b.list();
  assert.equal(records.find(record => record.id === localDraft.id)?.text, localDraft.text);
  assert.deepEqual(records.map(record => record.id).sort(), [draftID(1), draftID(2), draftID(3)]);
  assert.equal(await b.remove(localDraft.id), true);
  assert.equal(await a.remove(localDraft.id), false);
  assert.equal((await a.list()).some(record => record.id === localDraft.id), false);
});

test('validation and bounds leave all previously saved drafts intact', async t => {
  const a = await openCaptureDraftStore(new IDBFactory(), workspaceA);
  t.after(() => a.close());
  await a.save(localDraft);
  const extra = { ...localDraft, privateURL: 'synthetic-should-not-be-saved' };
  for (const invalid of [
    { ...localDraft, id: 'bad' }, { ...localDraft, text: '\n\t' },
    { ...localDraft, text: 'a'.repeat(MAX_CAPTURE_TEXT + 1) },
    { ...localDraft, text: 'x\0x' }, extra,
  ]) {
    await assert.rejects(a.save(invalid), /bounded, nonempty plain text/);
  }
  await assert.rejects(a.remove('not-a-uuid'), /stable local draft ID/);
  const boundary = { id: draftID(2), text: 'a'.repeat(MAX_CAPTURE_TEXT) };
  assert.equal(await a.save(boundary), 'saved');
  for (let i = 3; i <= MAX_CAPTURE_DRAFTS; i++) {
    await a.save({ id: draftID(i), text: 'Synthetic bounded record' });
  }
  assert.equal(await a.save(localDraft), 'unchanged');
  await assert.rejects(a.save({ id: draftID(MAX_CAPTURE_DRAFTS + 1), text: 'Synthetic over cap' }), /workspace is full/);
  const records = await a.list();
  assert.equal(records.length, MAX_CAPTURE_DRAFTS);
  assert.deepEqual(records.slice(0, 2), [localDraft, boundary]);
});

test('capture operations never read, migrate, or write the existing planner database', async t => {
  const factory = new IDBFactory();
  const planner = await openDraftStore(factory);
  t.after(() => planner.close());
  const input = { id: 'synthetic-task', title: 'Existing draft', subject: '', dueDate: '2027-03-10' };
  await planner.update({ kind: 'add', input });
  await planner.writeStudyHours({ start: '14:00', end: '15:00' }, null, () => true);

  const capture = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => capture.close());
  assert.deepEqual(await capture.list(), []);
  await capture.save(localDraft);
  await capture.remove(localDraft.id);

  assert.deepEqual(await planner.read(), [{ ...input, completed: false, snoozedUntil: null }]);
  assert.deepEqual(await planner.readStudyHours(), { start: '14:00', end: '15:00' });
  assert.deepEqual((await factory.databases()).map(db => db.name).sort(),
    ['symind-browser-drafts', 'symind-local-capture-drafts']);
});
