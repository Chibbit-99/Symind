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
type Store = Awaited<ReturnType<typeof openCaptureDraftStore>>;
const save = async (store: Store, draft: Parameters<Store['prepareSave']>[0]) => (await store.prepareSave(draft)).commit();
const remove = async (store: Store, id: string) => (await store.prepareRemoval(id))?.commit();

async function workspaceRow(factory: IDBFactory, seed?: typeof localDraft[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = factory.open('symind-local-capture-drafts');
    open.onerror = reject;
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('workspaces', seed ? 'readwrite' : 'readonly');
      const store = tx.objectStore('workspaces');
      const request = seed ? store.put(seed, workspaceA) : store.get(workspaceA);
      tx.onabort = reject;
      tx.oncomplete = () => resolve(request.result);
      db.close();
    };
  });
}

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
  assert.equal(await save(first, localDraft), 'saved');
  assert.deepEqual(await other.list(), []);
  assert.deepEqual(await differentProfile.list(), []);
  const otherDraft = { ...localDraft, text: 'Synthetic other workspace' };
  assert.equal(await save(other, otherDraft), 'saved');
  assert.equal(await remove(other, localDraft.id), 'removed');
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

  const [first, replay] = await Promise.all([a.prepareSave(localDraft), b.prepareSave(localDraft)]);
  assert.deepEqual(await a.list(), []);
  assert.equal(await workspaceRow(factory), undefined);
  assert.deepEqual((await Promise.all([first.commit(), replay.commit()])).sort(), ['saved', 'unchanged']);
  const followUpA = { id: draftID(2), text: 'Synthetic follow-up A' };
  const followUpB = { id: draftID(3), text: 'Synthetic follow-up B' };
  const [reviewA, reviewB] = await Promise.all([a.prepareSave(followUpA), b.prepareSave(followUpB)]);
  assert.equal(await reviewA.commit(), 'saved');
  assert.equal(await reviewB.commit(), 'stale');
  assert.equal(await save(b, followUpB), 'saved');
  await assert.rejects(save(b, { ...localDraft, text: 'Conflicting synthetic copy' }), /different text/);
  const records = await b.list();
  assert.equal(records.find(record => record.id === localDraft.id)?.text, localDraft.text);
  assert.deepEqual(records.map(record => record.id).sort(), [draftID(1), draftID(2), draftID(3)]);
  assert.equal(await remove(b, localDraft.id), 'removed');
  assert.equal(await remove(a, localDraft.id), undefined);
  assert.equal((await a.list()).some(record => record.id === localDraft.id), false);
});

test('reviewed replay cannot restore a deleted last draft or remove a later replacement', async t => {
  const factory = new IDBFactory();
  const a = await openCaptureDraftStore(factory, workspaceA);
  const b = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => { a.close(); b.close(); });
  const input = { ...localDraft };
  const action = await a.prepareSave(input);
  input.text = 'Unreviewed mutation';
  assert.deepEqual(action.draft, localDraft);
  assert.equal(await action.commit(), 'saved');
  assert.equal(await action.commit(), 'unchanged');
  const removal = await a.prepareRemoval(localDraft.id);
  assert.ok(removal);
  assert.deepEqual(removal.draft, localDraft);
  assert.equal(await remove(b, localDraft.id), 'removed');
  assert.equal(await removal.commit(), 'missing');

  const reopened = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => reopened.close());
  assert.equal(await action.commit(), 'stale');
  assert.deepEqual(await reopened.list(), []);
  const row = await workspaceRow(factory);
  assert.ok(row && typeof row === 'object' && 'revision' in row);
  assert.deepEqual(row, { revision: row.revision, drafts: [] });
  assert.match(String(row.revision), /^[0-9a-f-]{36}$/);

  const replacement = { ...localDraft, text: 'New explicit capture with the same synthetic ID' };
  assert.equal(await save(reopened, replacement), 'saved');
  assert.equal(await removal.commit(), 'stale');
  assert.equal(await action.commit(), 'stale');
  assert.deepEqual(await reopened.list(), [replacement]);
  a.close();
  await assert.rejects(action.commit(), /local capture drafts/);
});

test('legacy arrays remain readable and first mutation alone writes the revisioned form', async t => {
  const factory = new IDBFactory();
  const a = await openCaptureDraftStore(factory, workspaceA);
  t.after(() => a.close());
  await workspaceRow(factory, [localDraft]);
  assert.deepEqual(await a.list(), [localDraft]);
  const removal = await a.prepareRemoval(localDraft.id);
  assert.ok(removal);
  assert.deepEqual(await workspaceRow(factory), [localDraft]);
  assert.equal(await removal.commit(), 'removed');
  assert.deepEqual(await a.list(), []);
});

test('validation and bounds leave all previously saved drafts intact', async t => {
  const a = await openCaptureDraftStore(new IDBFactory(), workspaceA);
  t.after(() => a.close());
  await save(a, localDraft);
  const extra = { ...localDraft, privateURL: 'synthetic-should-not-be-saved' };
  for (const invalid of [
    { ...localDraft, id: 'bad' }, { ...localDraft, text: '\n\t' },
    { ...localDraft, text: 'a'.repeat(MAX_CAPTURE_TEXT + 1) },
    { ...localDraft, text: 'x\0x' }, extra,
  ]) {
    await assert.rejects(a.prepareSave(invalid), /bounded, nonempty plain text/);
  }
  await assert.rejects(a.prepareRemoval('not-a-uuid'), /stable local draft ID/);
  const boundary = { id: draftID(2), text: 'a'.repeat(MAX_CAPTURE_TEXT) };
  assert.equal(await save(a, boundary), 'saved');
  for (let i = 3; i <= MAX_CAPTURE_DRAFTS; i++) {
    await save(a, { id: draftID(i), text: 'Synthetic bounded record' });
  }
  assert.equal(await save(a, localDraft), 'unchanged');
  await assert.rejects(save(a, { id: draftID(MAX_CAPTURE_DRAFTS + 1), text: 'Synthetic over cap' }), /workspace is full/);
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
  await save(capture, localDraft);
  await remove(capture, localDraft.id);

  assert.deepEqual(await planner.read(), [{ ...input, completed: false, snoozedUntil: null }]);
  assert.deepEqual(await planner.readStudyHours(), { start: '14:00', end: '15:00' });
  assert.deepEqual((await factory.databases()).map(db => db.name).sort(),
    ['symind-browser-drafts', 'symind-local-capture-drafts']);
});
