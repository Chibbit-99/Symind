import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import {
  DeadlineReviewConflict, inspectManualPlannerCopy, isLocalDay, localDay, MAX_DRAFTS, MAX_MANUAL_PLANNER_COPY_BYTES, MAX_STUDY_BLOCKS, openDraftStore,
  openManualPlannerRestoreReview, orderedStudyBlocks, overlappingStudyBlocks, tasksForView, validateStudyHours, weeklyStudyBlockCopyDates,
} from '../apps/web/src/planner-store.ts';

const make = (id: string, dueDate = '2027-03-10', subject = 'Maths') =>
  ({ kind: 'add', input: { id, title: `Practice ${id}`, dueDate, subject } }) as const;

async function changeReviewedStatus(store: Awaited<ReturnType<typeof openDraftStore>>, id: string,
  kind: 'complete' | 'reopen') {
  const reviewed = (await store.read()).find(draft => draft.id === id);
  assert.ok(reviewed);
  return store.update({ kind, id, reviewed });
}

async function changeReviewedSnooze(store: Awaited<ReturnType<typeof openDraftStore>>, id: string,
  dates?: { today: string; until: string }) {
  const reviewed = (await store.read()).find(draft => draft.id === id);
  assert.ok(reviewed);
  return store.update(dates ? { kind: 'snooze', id, reviewed, ...dates } : { kind: 'unsnooze', id, reviewed });
}

test('row and custom snooze actions reject stale reviews without saving, and fresh actions work', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  const id = 'shared-snooze-review';
  const today = '2027-03-10';
  const snooze = (reviewed: Awaited<ReturnType<typeof first.read>>[number], until: string) =>
    ({ kind: 'snooze', reviewed, id, today, until } as const);
  const put = FakeObjectStore.prototype.put;
  let writes = 0;
  FakeObjectStore.prototype.put = function (this: IDBObjectStore, value, key) {
    writes++;
    return put.call(this, value, key);
  };
  try {
    const [initial] = await first.update(make(id));
    assert.ok(initial);
    const [firstSnooze] = await second.update(snooze(initial, '2027-03-15'));
    assert.ok(firstSnooze);
    assert.equal(firstSnooze.snoozedUntil, '2027-03-15');
    writes = 0;
    await assert.rejects(first.update(snooze(initial, '2027-03-11')), /Nothing was changed/);
    assert.equal(writes, 0, 'Stale Snooze until tomorrow must not write.');
    const [extended] = await second.update(snooze(firstSnooze, '2027-03-18'));
    assert.ok(extended);
    assert.equal(extended.snoozedUntil, '2027-03-18');
    writes = 0;
    await assert.rejects(first.update(snooze(firstSnooze, '2027-03-14')), /Nothing was changed/);
    await assert.rejects(first.update({ kind: 'unsnooze', id, reviewed: firstSnooze }), /Nothing was changed/);
    assert.deepEqual(await second.update(snooze(extended, '2027-03-18')), [extended]);
    assert.deepEqual(await first.read(), [extended]);
    assert.equal(writes, 0, 'Stale custom/Unsnooze and an exact same date must not write.');
    const [released] = await second.update({ kind: 'unsnooze', id, reviewed: extended });
    assert.ok(released);
    assert.equal(released.snoozedUntil, null);
    assert.equal(writes, 1);
    assert.deepEqual(await first.update({ kind: 'unsnooze', id, reviewed: released }), [released]);
    assert.equal(writes, 1, 'An exact no-op Unsnooze must not write.');
  } finally {
    FakeObjectStore.prototype.put = put;
    first.close();
    second.close();
  }
});

test('a local snooze review reads the current revision but a second intervening write still refuses it', async () => {
  const factory = new IDBFactory();
  const reviewer = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const id = 'offline-snooze-recovery';
  const today = '2027-03-10';
  try {
    const [initial] = await reviewer.update(make(id));
    assert.ok(initial);
    const [first] = await other.update({ kind: 'snooze', id, reviewed: initial, today, until: '2027-03-15' });
    assert.ok(first);
    await assert.rejects(reviewer.update({ kind: 'snooze', id, reviewed: initial, today, until: '2027-03-14' }),
      DeadlineReviewConflict);
    const [review] = await reviewer.read();
    assert.deepEqual(review, first);
    const [second] = await other.update({ kind: 'snooze', id, reviewed: first, today, until: '2027-03-16' });
    assert.ok(second);
    assert.ok(review);
    await assert.rejects(reviewer.update({ kind: 'snooze', id, reviewed: review, today, until: '2027-03-14' }),
      DeadlineReviewConflict);
    assert.deepEqual(await reviewer.read(), [second]);
    const latestReview = (await reviewer.read())[0];
    assert.ok(latestReview);
    const [saved] = await reviewer.update({ kind: 'snooze', id, reviewed: latestReview, today, until: '2027-03-14' });
    assert.ok(saved);
    assert.equal(saved.snoozedUntil, '2027-03-14');
    await other.removeReviewed(saved, () => true);
    await assert.rejects(reviewer.update({ kind: 'snooze', id, reviewed: saved, today, until: '2027-03-17' }),
      DeadlineReviewConflict);
    assert.deepEqual(await reviewer.read(), []);
  } finally {
    reviewer.close();
    other.close();
  }
});

test('completion and reopening compare the exact deadline in the write transaction', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  const id = 'shared-review';
  try {
    const [initial] = await first.update({ kind: 'add',
      input: { title: 'Synthetic original', subject: 'Practice', dueDate: '2027-03-11', id } });
    assert.ok(initial);
    await changeReviewedSnooze(second, id, { today: '2027-03-10', until: '2027-03-13' });
    const [snoozed] = await second.read();
    assert.ok(snoozed);
    await assert.rejects(first.update({ kind: 'complete', id, reviewed: initial }), /Nothing was changed/);
    assert.deepEqual(await first.update({ kind: 'reopen', id, reviewed: snoozed }), [snoozed]);
    assert.deepEqual(await second.read(), [snoozed], 'A no-op reopen must preserve the current snooze.');
    const [done] = await first.update({ kind: 'complete', id, reviewed: snoozed });
    assert.ok(done);
    assert.equal(done.completed, true);
    assert.equal(done.snoozedUntil, null);
    assert.deepEqual(await first.update({ kind: 'complete', id, reviewed: done }), [done]);
    const [revised] = await second.update({ kind: 'edit', id, expected: done,
      input: { ...done, title: 'Synthetic revised', dueDate: '2027-03-15' } });
    assert.ok(revised);
    await assert.rejects(first.update({ kind: 'reopen', id, reviewed: done }), /Nothing was changed/);
    assert.deepEqual(await second.read(), [revised]);
    const [reopened] = await first.update({ kind: 'reopen', id, reviewed: revised });
    assert.ok(reopened);
    assert.deepEqual(reopened, { ...revised, completed: false });
    await second.removeReviewed(reopened, () => true);
    await assert.rejects(first.update({ kind: 'complete', id, reviewed: reopened }), /no longer available/);
    assert.deepEqual(await second.read(), []);
  } finally {
    first.close();
    second.close();
  }
});

test('undo of one removed deadline preserves ID, completion, snooze and unrelated stored changes', async t => {
  const factory = new IDBFactory();
  const planner = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  t.after(() => { planner.close(); other.close(); });
  await planner.update(make('snoozed', '2027-03-10', 'Chemistry'));
  await planner.update(make('complete', '2027-03-11', 'Music'));
  await changeReviewedSnooze(planner, 'snoozed', { today: '2027-03-10', until: '2027-03-13' });
  await changeReviewedStatus(planner, 'complete', 'complete');
  const [snoozed, completed] = await planner.read();
  assert.ok(snoozed && completed);

  await planner.removeReviewed(snoozed, () => true);
  const kept = await other.update(make('other-tab'));
  await assert.rejects(planner.restoreRemoved(snoozed, () => false), /no longer current/);
  assert.deepEqual(await other.read(), kept);
  assert.deepEqual(await planner.restoreRemoved(snoozed, () => true), [...kept, snoozed]);
  await assert.rejects(other.restoreRemoved(snoozed, () => true), /already in use/);
  await planner.removeReviewed(completed, () => true);
  await other.restoreRemoved(completed, () => true);
  assert.deepEqual(await planner.read(), [kept[1], snoozed, completed]);
});

test('undo refuses absent and malformed storage, a reoccupied ID and late capacity without writing', async t => {
  const factory = new IDBFactory();
  const planner = await openDraftStore(factory);
  t.after(() => planner.close());
  const removed = { ...make('removed').input, completed: false, snoozedUntil: null };
  await assert.rejects(planner.restoreRemoved(removed, () => true), /list is unavailable/);
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open('symind-browser-drafts');
    open.onerror = reject;
    open.onsuccess = () => resolve(open.result);
  });
  t.after(() => raw.close());
  const seed = async (rows: unknown) => new Promise<void>((resolve, reject) => {
    const tx = raw.transaction('planner', 'readwrite');
    tx.objectStore('planner').put(rows, 'drafts');
    tx.oncomplete = () => resolve();
    tx.onabort = reject;
  });
  for (const damaged of [null, { drafts: [] }, [removed, removed], [{ id: 'invalid-but-has-id' }]]) {
    await seed(damaged);
    await assert.rejects(planner.restoreRemoved(removed, () => true), /list is unavailable/);
  }
  const replacement = { ...removed, title: 'Kept replacement' };
  await seed([replacement]);
  await assert.rejects(planner.restoreRemoved(removed, () => true), /already in use/);
  assert.deepEqual(await planner.read(), [replacement]);
  const full = Array.from({ length: MAX_DRAFTS }, (_, index) => ({ ...removed, id: 'other-' + index }));
  await seed(full);
  await assert.rejects(planner.restoreRemoved(removed, () => true), /draft list is full/);
  assert.deepEqual(await planner.read(), full);
  await seed([]);
  await assert.rejects(planner.restoreRemoved({ ...removed, snoozedUntil: '2027-02-29' }, () => true),
    /removed deadline is invalid/);
  assert.deepEqual(await planner.read(), []);
});

test('reviewed backup deadlines append atomically as new open tasks into occupied storage', async () => {
  const factory = new IDBFactory();
  const store = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  try {
    await store.update(make('existing'));
    await changeReviewedStatus(store, 'existing', 'complete');
    await store.writeStudyHours({ start: '13:00', end: '14:00' }, null, () => true);
    const block = { id: 'kept', title: 'Kept block', day: '2027-03-08', start: '13:00', end: '14:00' };
    await store.updateStudyBlocks({ kind: 'add', block });
    const before = await store.read();
    const first = { id: 'new-first', title: 'Synthetic copied title', subject: '', dueDate: '2027-03-15' };
    const last = { id: 'new-last', title: 'Synthetic late collision', subject: 'Maths', dueDate: '2027-03-16' };
    await other.update({ kind: 'add', input: { ...last, id: 'cross-tab' } });
    const occupied = await other.read();
    await assert.rejects(store.appendDeadlinesFromCopy([first, last], () => true), /matching deadline/);
    await assert.rejects(store.appendDeadlinesFromCopy([first, { ...last, id: 'existing', title: 'Other title' }],
      () => true), /matching deadline/);
    await assert.rejects(store.appendDeadlinesFromCopy([first, { ...first, id: 'duplicate' }], () => true), /matching deadline/);
    await assert.rejects(store.appendDeadlinesFromCopy([first], () => false), /no longer current/);
    await assert.rejects(store.appendDeadlinesFromCopy([], () => true), /between one and five/);
    await assert.rejects(store.appendDeadlinesFromCopy(Array(6).fill(first), () => true), /between one and five/);
    await assert.rejects(store.appendDeadlinesFromCopy([first, { ...last, dueDate: '2027-02-29' }], () => true), /valid due date/);
    assert.deepEqual(await store.read(), occupied);

    const pending = [{ ...first, completed: true, snoozedUntil: '2027-04-01' }];
    const saved = store.appendDeadlinesFromCopy(pending, () => true);
    pending[0]!.title = 'Modified after review';
    const appended = { ...first, completed: false, snoozedUntil: null };
    assert.deepEqual(await saved, [...occupied, appended]);
    assert.deepEqual(await other.read(), [...before, occupied.at(-1), appended]);
    assert.deepEqual(await other.readStudyBlocks(), [block]);
    assert.deepEqual(await other.readStudyHours(), { start: '13:00', end: '14:00' });
  } finally {
    other.close();
    store.close();
  }
});

test('selected deadline append accepts an absent key but refuses present unreadable values without replacing them', async t => {
  const factory = new IDBFactory();
  const store = await openDraftStore(factory);
  const raw = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open('symind-browser-drafts');
    open.onsuccess = () => resolve(open.result);
    open.onerror = reject;
  });
  t.after(() => { raw.close(); store.close(); });
  const candidate = make('accepted', '2027-03-11').input;
  const original = { ...candidate, completed: false, snoozedUntil: null };
  assert.deepEqual(await store.appendDeadlinesFromCopy([candidate], () => true), [original]);
  assert.deepEqual(tasksForView([original], '2027-03-10').later, [original]);
  const seed = (value: unknown) => new Promise<void>((resolve, reject) => {
    const tx = raw.transaction('planner', 'readwrite');
    tx.objectStore('planner').put(value, 'drafts');
    tx.oncomplete = () => resolve();
    tx.onabort = reject;
  });
  const rawValue = () => new Promise<{ value: unknown } | null>((resolve, reject) => {
    const tx = raw.transaction('planner', 'readonly');
    const request = tx.objectStore('planner').openCursor('drafts');
    request.onsuccess = () => resolve(request.result ? { value: request.result.value } : null);
    tx.onabort = reject;
  });
  const later = make('after-corruption', '2027-03-13').input;
  const sparse = Array(2);
  sparse[1] = original;
  for (const invalid of [undefined, null, { ...original }, [{ id: 'partially-readable' }], [original, original], sparse]) {
    await seed(invalid);
    assert.deepEqual(await rawValue(), { value: invalid });
    await assert.rejects(store.appendDeadlinesFromCopy([later], () => true), /saved deadline list is unavailable/);
    assert.deepEqual(await rawValue(), { value: invalid }, 'The exact damaged value, including present undefined, must remain.');
  }
  await seed([original]);
  await assert.rejects(store.appendDeadlinesFromCopy([later], () => false), /review is no longer current/);
  assert.deepEqual(await rawValue(), { value: [original] });
});

test('backup deadline append refuses a batch that only partly fits without changing the draft list', async () => {
  const store = await openDraftStore(new IDBFactory());
  try {
    for (let index = 0; index < MAX_DRAFTS - 1; index++) await store.update(make(`capacity-${index}`));
    const before = await store.read();
    await assert.rejects(store.appendDeadlinesFromCopy([make('first-cap').input, make('last-cap').input],
      () => true), /Not enough room/);
    assert.deepEqual(await store.read(), before);
  } finally {
    store.close();
  }
});

test('reviewed study hours compare current window or absence before save and clear', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  const initial = { start: '09:00', end: '11:00' };
  const newer = { start: '12:00', end: '14:00' };
  const typed = { start: '09:30', end: '11:30' };
  const live = () => true;
  try {
    await first.update(make('unchanged-deadline'));
    const block = { id: 'unchanged', title: 'Unchanged block', day: '2027-03-11', start: '16:00', end: '17:00' };
    await first.updateStudyBlocks({ kind: 'add', block });
    assert.deepEqual(await first.writeStudyHours(initial, null, live), { kind: 'saved' });
    assert.deepEqual(await second.writeStudyHours(newer, initial, live), { kind: 'saved' });
    assert.deepEqual(await first.writeStudyHours(typed, initial, live), { kind: 'changed', current: newer });
    assert.deepEqual(await first.writeStudyHours(null, initial, live), { kind: 'changed', current: newer });
    assert.deepEqual(await first.writeStudyHours(typed, null, live), { kind: 'changed', current: newer });
    assert.deepEqual(await first.writeStudyHours(null, newer, () => false), { kind: 'stale' });
    assert.deepEqual(await second.readStudyHours(), newer);
    assert.deepEqual(await second.writeStudyHours(null, newer, live), { kind: 'saved' });
    assert.deepEqual(await first.writeStudyHours(typed, newer, live), { kind: 'changed', current: null });
    const reviewed = { ...typed };
    const pending = first.writeStudyHours(reviewed, null, live);
    reviewed.start = '10:15';
    assert.deepEqual(await pending, { kind: 'saved' });
    assert.deepEqual(await second.readStudyHours(), typed);

    const replaceRawHours = (value: unknown) => new Promise<void>((resolve, reject) => {
      const open = factory.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Could not open the synthetic database.'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readwrite');
        tx.objectStore('planner').put(value, 'study-hours');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(new Error('Could not seed malformed synthetic study hours.')); };
      };
    });
    const malformed = [undefined, null, { ...initial, other: 'unsupported' },
      { start: '11:00', end: '09:00' }, { start: '09:00\n', end: '11:00' }];
    for (const raw of malformed) {
      await replaceRawHours(raw);
      await assert.rejects(first.writeStudyHours(typed, null, live), /Could not verify the saved study hours/);
      await assert.rejects(first.writeStudyHours(null, null, live), /Could not verify the saved study hours/);
    }
    assert.deepEqual(await second.readStudyBlocks(), [block]);
    assert.deepEqual((await second.read()).map(draft => draft.id), ['unchanged-deadline']);
  } finally {
    second.close();
    first.close();
  }
});

test('study block removal requires the exact reviewed row and live approval', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  const original = { id: 'reviewed', title: 'Original study time', day: '2027-03-10', start: '14:00', end: '15:00' };
  const kept = { ...original, id: 'kept', title: 'Unrelated study time' };
  const remove = (reviewed: typeof original, mayWrite = () => true) =>
    first.updateStudyBlocks({ kind: 'remove', reviewed, mayWrite });
  try {
    await first.updateStudyBlocks({ kind: 'add', block: original });
    await first.updateStudyBlocks({ kind: 'add', block: kept });
    await first.update(make('unrelated-deadline'));
    await first.writeStudyHours({ start: '13:00', end: '16:00' }, null, () => true);
    const newer = { ...original, title: 'Changed in second tab', end: '15:30' };
    await second.updateStudyBlocks({ kind: 'edit', id: original.id, expected: original, input: newer });
    for (const change of [original, { ...newer, title: original.title }, { ...newer, day: '2027-03-11' },
      { ...newer, start: '13:00' }, { ...newer, end: original.end }, { ...newer, id: 'missing' }]) {
      await assert.rejects(remove(change), /reviewed study block changed or is no longer available/);
      assert.deepEqual(await second.readStudyBlocks(), [newer, kept]);
    }
    await assert.rejects(remove({ ...newer, id: 'bad id' }), /title and a valid date/);
    await assert.rejects(remove(newer, () => false), /review is no longer current/);
    assert.deepEqual(await second.readStudyBlocks(), [newer, kept]);

    const reviewed = { ...newer };
    const committed = remove(reviewed);
    reviewed.title = 'Mutation after snapshot';
    assert.deepEqual(await committed, [kept]);
    assert.deepEqual(await second.readStudyBlocks(), [kept]);
    assert.deepEqual((await second.read()).map(task => task.id), ['unrelated-deadline']);
    assert.deepEqual(await second.readStudyHours(), { start: '13:00', end: '16:00' });
  } finally {
    second.close();
    first.close();
  }
});

test('undo restores one exact removed study block only while authorized and absent', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  const removed = { id: 'removed', title: 'Synthetic study time', day: '2027-03-10', start: '14:00', end: '15:00' };
  const kept = { ...removed, id: 'kept', title: 'Unrelated block', start: '11:00', end: '12:00' };
  const undo = (reviewed = removed, mayWrite = () => true) =>
    first.updateStudyBlocks({ kind: 'undo-remove', reviewed, mayWrite });
  const remove = (reviewed: typeof removed) =>
    second.updateStudyBlocks({ kind: 'remove', reviewed, mayWrite: () => true });
  try {
    await first.updateStudyBlocks({ kind: 'add', block: removed });
    await first.updateStudyBlocks({ kind: 'add', block: kept });
    await first.update(make('unrelated-deadline'));
    await first.writeStudyHours({ start: '10:00', end: '14:00' }, null, () => true);
    await remove(removed);

    let live = true;
    const invalidated = undo(removed, () => live);
    live = false;
    await assert.rejects(invalidated, /undo is no longer current/);
    await assert.rejects(undo({ ...removed, title: ' Synthetic study time ' }), /cannot be restored exactly/);
    assert.deepEqual(await second.readStudyBlocks(), [kept]);

    const reviewed = { ...removed };
    const pending = undo(reviewed);
    reviewed.title = 'Mutation after review';
    assert.deepEqual(await pending, [kept, removed]);
    await assert.rejects(undo(), /already present/);
    assert.deepEqual(await second.readStudyBlocks(), [kept, removed]);
    await remove(removed);

    const sameId = { ...removed, title: 'New block using that identity' };
    await second.updateStudyBlocks({ kind: 'add', block: sameId });
    await assert.rejects(undo(), /already present/);
    assert.deepEqual(await second.readStudyBlocks(), [kept, sameId]);
    await remove(sameId);

    const sameDetails = { ...removed, id: 'different-id' };
    await second.updateStudyBlocks({ kind: 'add', block: sameDetails });
    await assert.rejects(undo(), /already present/);
    assert.deepEqual(await second.readStudyBlocks(), [kept, sameDetails]);
    await remove(sameDetails);

    for (let i = 1; i < MAX_STUDY_BLOCKS; i++) {
      await second.updateStudyBlocks({ kind: 'add', block: { ...kept, id: `capacity-${i}` } });
    }
    const full = await second.readStudyBlocks();
    await assert.rejects(undo(), /list is full/);
    assert.deepEqual(await second.readStudyBlocks(), full);
    assert.deepEqual((await second.read()).map(task => task.id), ['unrelated-deadline']);
    assert.deepEqual(await second.readStudyHours(), { start: '10:00', end: '14:00' });
  } finally {
    second.close();
    first.close();
  }
});

test('reviewed subject rename changes only the exact bounded named bucket in place', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  try {
    const from = 'Mathematics';
    const to = 'Applied maths';
    await first.update(make('active', '2027-03-10', from));
    await first.update(make('completed', '2027-03-11', from));
    await first.update(make('snoozed', '2027-03-12', from));
    await first.update(make('unassigned', '2027-03-13', ''));
    await first.update(make('unrelated', '2027-03-14', 'Language arts'));
    await changeReviewedStatus(first, 'completed', 'complete');
    await changeReviewedSnooze(first, 'snoozed', { today: '2027-03-10', until: '2027-03-16' });
    const reviewed = (await first.read()).filter(task => task.subject === from);
    const review = { from, to: ' ' + to + ' ', reviewed };
    const mayWrite = () => true;
    assert.equal(reviewed.length, 3);
    for (const bad of ['', from, 'a'.repeat(61), 'bad\nname']) {
      await assert.rejects(first.renameSubject({ ...review, to: bad }, mayWrite), /different, non-empty/);
    }
    await assert.rejects(first.renameSubject({ ...review, from: '' }, mayWrite), /different, non-empty/);
    await assert.rejects(first.renameSubject({ ...review, to: 'Language arts' }, mayWrite), /merging is not supported/);
    await assert.rejects(first.renameSubject(review, () => false), /review is no longer current/);
    await assert.rejects(first.renameSubject({ ...review, reviewed: [reviewed[0]!, reviewed[0]!, reviewed[2]!] }, mayWrite),
      /The reviewed subject changed/);
    await changeReviewedStatus(other, 'unrelated', 'complete');

    const before = await other.read();
    const expected = before.map(task => task.subject === from ? { ...task, subject: to } : task);
    assert.deepEqual(await first.renameSubject(review, mayWrite), expected);
    first.close();
    const reopened = await openDraftStore(factory);
    try { assert.deepEqual(await reopened.read(), expected); }
    finally { reopened.close(); }
  } finally { first.close(); other.close(); }
});

test('a stale affected value, source membership change or newly used destination aborts the whole rename', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  try {
    const from = 'Biology';
    const to = 'Life science';
    const reviewed = [make('first', '2027-03-10', from), make('second', '2027-03-11', from)];
    for (const change of reviewed) await first.update(change);
    const review = async () => ({ from, to, reviewed: (await first.read()).filter(task => task.subject === from) });
    const mayWrite = () => true;
    const rejectsWithoutWrite = async (expected: Awaited<ReturnType<typeof review>>, error: RegExp) => {
      const before = await other.read();
      await assert.rejects(first.renameSubject(expected, mayWrite), error);
      assert.deepEqual(await other.read(), before);
    };

    const beforeDone = await review();
    await changeReviewedStatus(other, 'first', 'complete');
    await rejectsWithoutWrite(beforeDone, /The reviewed subject changed/);
    const beforeSnooze = await review();
    await changeReviewedSnooze(other, 'second', { today: '2027-03-10', until: '2027-03-16' });
    await rejectsWithoutWrite(beforeSnooze, /The reviewed subject changed/);
    const beforeEdit = await review();
    const original = reviewed[1]!.input;
    await other.update({ kind: 'edit', id: original.id, expected: original,
      input: { ...original, title: 'Synthetic newer title', dueDate: '2027-03-12' } });
    await rejectsWithoutWrite(beforeEdit, /The reviewed subject changed/);
    const beforeAdd = await review();
    await other.update(make('third', '2027-03-12', from));
    await rejectsWithoutWrite(beforeAdd, /The reviewed subject changed/);
    const beforeRemove = await review();
    await other.removeReviewed((await other.read()).find(task => task.id === 'third')!, mayWrite);
    await rejectsWithoutWrite(beforeRemove, /The reviewed subject changed/);
    const beforeCollision = await review();
    await other.update(make('destination', '2027-03-12', to));
    await rejectsWithoutWrite(beforeCollision, /merging is not supported/);
  } finally { first.close(); other.close(); }
});

test('copying one reviewed block keeps the original and unrelated data and uses a new ID and same clock times', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const source = { id: 'copy-source', day: '2027-03-11', start: '15:00', end: '16:00', title: 'Practice' };
  const neighbor = { id: 'neighbor', day: '2027-03-12', start: '15:30', end: '16:30', title: 'Different block' };
  const copy = { source, id: 'new-copy', day: '2027-03-12' };
  try {
    await first.updateStudyBlocks({ kind: 'add', block: source });
    await first.update(make('separate-deadline'));
    await other.updateStudyBlocks({ kind: 'add', block: neighbor });
    const before = await other.readStudyBlocks();
    const deadline = await other.read();
    for (const invalid of [source.day, '', '2027-02-29']) {
      await assert.rejects(first.copyStudyBlock({ ...copy, day: invalid }, () => true), /different valid date/);
    }
    await assert.rejects(first.copyStudyBlock({ ...copy, id: source.id }, () => true), /ID already exists/);
    await assert.rejects(first.copyStudyBlock({ ...copy, id: 'invalid id' }, () => true), /title and a valid date/);
    await assert.rejects(first.copyStudyBlock(copy, () => false), /review is no longer current/);
    assert.deepEqual(await other.readStudyBlocks(), before);

    const copied = { ...source, day: copy.day, id: copy.id };
    const result = await first.copyStudyBlock(copy, () => true);
    assert.deepEqual(result, [...before, copied]);
    assert.deepEqual(overlappingStudyBlocks(copied, result), [neighbor]);
    assert.deepEqual(await other.read(), deadline);
    await assert.rejects(first.copyStudyBlock({ ...copy, id: 'other-copy' }, () => true), /already exists on that date/);
    const reopened = await openDraftStore(factory);
    try { assert.deepEqual(await reopened.readStudyBlocks(), result); }
    finally { reopened.close(); }
  } finally { first.close(); other.close(); }
});

test('a changed or deleted source, late identical target, or full store aborts the reviewed block copy', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const source = { id: 'stale-source', day: '2027-03-11', start: '15:00', end: '16:00', title: 'Practice' };
  const changed = { ...source, title: 'Newer title', end: '16:30' };
  const reviewed = { source, id: 'new-copy', day: '2027-03-12' };
  const refuses = async (copy: typeof reviewed, message: RegExp) => {
    const before = await other.readStudyBlocks();
    await assert.rejects(first.copyStudyBlock(copy, () => true), message);
    assert.deepEqual(await other.readStudyBlocks(), before);
  };
  try {
    await first.updateStudyBlocks({ kind: 'add', block: source });
    await other.updateStudyBlocks({ kind: 'edit', id: source.id, expected: source, input: changed });
    await refuses(reviewed, /reviewed study block changed/);
    await other.updateStudyBlocks({ kind: 'remove', reviewed: changed, mayWrite: () => true });
    await refuses({ ...reviewed, source: changed }, /no longer available/);

    await other.updateStudyBlocks({ kind: 'add', block: source });
    await other.updateStudyBlocks({ kind: 'add', block: { ...source, day: reviewed.day, id: 'late-collision' } });
    await refuses(reviewed, /already exists on that date/);
    for (let i = 0; i < MAX_STUDY_BLOCKS - 2; i++) {
      await other.updateStudyBlocks({ kind: 'add', block: { ...source, id: `fill-${i}` } });
    }
    await refuses({ ...reviewed, day: '2027-03-13' }, /study block list is full/);
  } finally { first.close(); other.close(); }
});

test('weekly block dates advance by Gregorian weeks without changing the original or guessing a timezone', () => {
  assert.deepEqual(weeklyStudyBlockCopyDates('2027-11-01', '2027-12-24', 4),
    ['2027-12-24', '2027-12-31', '2028-01-07', '2028-01-14']);
  assert.deepEqual(weeklyStudyBlockCopyDates('2027-03-01', '2027-03-07', 3),
    ['2027-03-07', '2027-03-14', '2027-03-21']);
  assert.equal(weeklyStudyBlockCopyDates('2027-12-31', '2027-12-24', 3), null);
  assert.equal(weeklyStudyBlockCopyDates('2027-11-01', '9999-12-27', 2), null);
  assert.equal(weeklyStudyBlockCopyDates('2027-11-01', '2027-02-29', 2), null);
  for (const count of [1, 5, 2.5, Number.NaN]) assert.equal(weeklyStudyBlockCopyDates('2027-11-01', '2027-12-24', count), null);
});

test('weekly copies are all-or-none on stale source, guard, malformed target, ID, overlap, or capacity', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const source = { id: 'weekly-source', day: '2027-11-01', start: '15:00', end: '16:00', title: 'Practice' };
  const targets = ['2027-12-24', '2027-12-31', '2028-01-07'].map((day, index) => ({ day, id: `weekly-copy-${index}` }));
  const review = { source, targets };
  const refuses = async (candidate: typeof review, error: RegExp, mayWrite = () => true) => {
    const before = await other.readStudyBlocks();
    await assert.rejects(first.copyWeeklyStudyBlock(candidate, mayWrite), error);
    assert.deepEqual(await other.readStudyBlocks(), before);
  };
  try {
    await other.updateStudyBlocks({ kind: 'add', block: source });
    await other.update(make('separate-weekly-deadline'));
    const drafts = await other.read();
    await refuses(review, /review is no longer current/, () => false);
    await refuses({ source: { ...source, title: 'Stale title' }, targets }, /reviewed study block changed/);
    await refuses({ source: { ...source, id: 'no-longer-there' }, targets }, /no longer available/);
    await refuses({ source, targets: targets.slice(0, 1) }, /two and four/);
    const sparse = [...targets];
    Reflect.deleteProperty(sparse, '1');
    await refuses({ source, targets: sparse }, /weekly dates are not valid/);
    await refuses({ source, targets: targets.map((t, i) => i === 1 ? { ...t, day: '2027-12-30' } : t) }, /weekly dates/);
    await refuses({ source, targets: targets.map((t, i) => i === 2 ? { ...t, id: 'weekly-copy-0' } : t) }, /ID already exists/);
    await refuses({ source, targets: targets.map((t, i) => i === 2 ? { ...t, id: source.id } : t) }, /ID already exists/);
    const conflict = { ...source, title: 'Other study period', id: 'late-overlap', day: '2028-01-07', start: '15:30' };
    await other.updateStudyBlocks({ kind: 'add', block: conflict });
    await refuses(review, /overlaps an existing manual study block/);
    await other.updateStudyBlocks({ kind: 'remove', reviewed: conflict, mayWrite: () => true });
    const adjacent = { ...conflict, id: 'adjacent', start: '16:00', end: '16:30' };
    await other.updateStudyBlocks({ kind: 'add', block: adjacent });
    const before = await other.readStudyBlocks();
    const after = await first.copyWeeklyStudyBlock(review, () => true);
    assert.deepEqual(after, [...before, ...targets.map(target => ({ ...source, ...target }))]);
    assert.deepEqual(await other.read(), drafts);
    await refuses({ source, targets: targets.map((t, i) => ({ ...t, id: `duplicate-series-${i}` })) }, /overlaps/);

    for (let i = after.length; i < MAX_STUDY_BLOCKS - 1; i++) {
      await other.updateStudyBlocks({ kind: 'add', block: { ...source, id: `capacity-${i}` } });
    }
    const next = ['2028-02-04', '2028-02-11'].map((day, i) => ({ day, id: `next-series-${i}` }));
    await refuses({ source, targets: next }, /does not have room/);
  } finally { first.close(); other.close(); }
});

test('adding a reviewed weekly batch appends every session atomically and leaves deadlines and hours unchanged', async () => {
  const factory = new IDBFactory();
  const local = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  try {
    await local.update(make('batch-a', '2027-03-12'));
    await local.update(make('batch-b', '2027-03-13'));
    const hours = { start: '09:00', end: '11:00' };
    await local.writeStudyHours(hours, null, () => true);
    const block = { id: 'fixed-block', title: 'Other work', day: '2027-03-10', start: '09:00', end: '09:15' };
    await local.updateStudyBlocks({ kind: 'add', block });
    const selected = await local.read();
    const first = { id: 'weekly-a', title: 'Practice batch-a', day: '2027-03-10', start: '09:15', end: '09:45' };
    const second = { id: 'weekly-b', title: 'Practice batch-b', day: '2027-03-10', start: '09:45', end: '10:15' };
    const valid = { selected, hours, existingBlocks: [block], sessions: [
      { deadlineId: 'batch-a', block: first }, { deadlineId: 'batch-b', block: second },
    ] };
    assert.deepEqual(await local.saveStudyWeek(valid, () => false), { kind: 'stale' });
    const conflicting = { ...valid, sessions: [
      { deadlineId: 'batch-a', block: first }, { deadlineId: 'batch-b', block: { ...second, start: '09:30' } },
    ] };
    assert.deepEqual(await local.saveStudyWeek(conflicting, () => true), { kind: 'invalid' });
    assert.deepEqual(await other.readStudyBlocks(), [block]);
    assert.deepEqual(await local.saveStudyWeek(valid, () => true), { kind: 'added', blocks: [block, first, second] });
    assert.deepEqual(await other.readStudyBlocks(), [block, first, second]);
    assert.deepEqual(await other.read(), selected);
    assert.deepEqual(await other.readStudyHours(), hours);
  } finally { local.close(); other.close(); }
});

test('changed cross-tab deadlines, hours, busy blocks or exhausted capacity leave no weekly block additions', async () => {
  const factory = new IDBFactory();
  const local = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const hours = { start: '09:00', end: '11:00' };
  const fixed = { id: 'existing', title: 'Fixed', day: '2027-03-10', start: '09:00', end: '09:10' };
  try {
    await local.update(make('batch', '2027-03-12'));
    await local.writeStudyHours(hours, null, () => true);
    await local.updateStudyBlocks({ kind: 'add', block: fixed });
    const sessions = [{ deadlineId: 'batch', block: {
      id: 'candidate', title: 'Practice batch', day: '2027-03-10', start: '09:10', end: '09:35',
    } }];
    const review = async () => ({
      selected: await local.read(), hours, existingBlocks: await local.readStudyBlocks(), sessions,
    });
    const refused = async (snapshot: Awaited<ReturnType<typeof review>>, expected: string) => {
      const before = await other.readStudyBlocks();
      assert.deepEqual(await local.saveStudyWeek(snapshot, () => true), { kind: expected });
      assert.deepEqual(await other.readStudyBlocks(), before);
    };
    const beforeSnooze = await review();
    await changeReviewedSnooze(other, 'batch', { today: '2027-03-10', until: '2027-03-11' });
    await refused(beforeSnooze, 'stale');
    await changeReviewedSnooze(other, 'batch');
    const beforeHours = await review();
    const movedHours = { start: '09:00', end: '11:30' };
    await other.writeStudyHours(movedHours, hours, () => true);
    await refused(beforeHours, 'stale');
    await other.writeStudyHours(hours, movedHours, () => true);
    const beforeBlock = await review();
    await other.updateStudyBlocks({ kind: 'add', block: { ...fixed, id: 'another-block', day: '2027-03-11' } });
    await refused(beforeBlock, 'stale');
    for (let i = 0; i < MAX_STUDY_BLOCKS - 2; i++) {
      await other.updateStudyBlocks({ kind: 'add', block: { ...fixed, id: `busy-${i}`, day: '2027-03-11' } });
    }
    await refused(await review(), 'capacity');
  } finally { local.close(); other.close(); }
});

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
  const saved = await changeReviewedSnooze(store, 'one', { today: '2027-03-10', until: '2027-03-11' });
  assert.deepEqual(tasksForView(saved, '2027-03-10').snoozed.map(task => task.id), ['one']);
  assert.deepEqual(tasksForView(saved, '2027-03-10', 'English').later.map(task => task.id), ['two']);
  assert.equal(tasksForView(saved, '2027-03-11', 'Maths').due[0]?.dueDate, '2027-03-10');
  const done = await changeReviewedStatus(store, 'one', 'complete');
  assert.equal(tasksForView(done, '2027-03-10').completed[0]?.snoozedUntil, null);
  await assert.rejects(changeReviewedSnooze(store, 'one', { today: '2027-03-10', until: '2027-03-11' }), /not completed/);
  assert.equal((await changeReviewedStatus(store, 'one', 'reopen')).find(x => x.id === 'one')?.completed, false);
  assert.deepEqual((await store.removeReviewed((await store.read()).find(task => task.id === 'one')!, () => true))
    .map(x => x.id), ['two']);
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

test('edits keep stable IDs and the latest completion and snooze state', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory);
  const b = await openDraftStore(factory);
  try {
    const first = make('first').input;
    const second = make('second').input;
    await a.update({ kind: 'add', input: first });
    await a.update({ kind: 'add', input: second });
    await changeReviewedStatus(b, first.id, 'complete');
    await changeReviewedSnooze(b, second.id, { today: '2027-03-10', until: '2027-03-11' });
    await a.update({ kind: 'edit', id: first.id, expected: first,
      input: { title: ' Revised first ', subject: ' General ', dueDate: '2027-03-12' } });
    await a.update({ kind: 'edit', id: second.id, expected: second,
      input: { title: 'Revised second', subject: '', dueDate: '2027-03-13' } });
  } finally {
    a.close();
    b.close();
  }
  const fresh = await openDraftStore(factory);
  try {
    assert.deepEqual(await fresh.read(), [
      { id: 'first', title: 'Revised first', subject: 'General', dueDate: '2027-03-12',
        completed: true, snoozedUntil: null },
      { id: 'second', title: 'Revised second', subject: '', dueDate: '2027-03-13',
        completed: false, snoozedUntil: '2027-03-11' },
    ]);
  } finally { fresh.close(); }
});

test('invalid, stale and removed deadline edits do not overwrite saved records', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory);
  const b = await openDraftStore(factory);
  try {
    const first = make('first').input;
    await a.update({ kind: 'add', input: first });
    const before = await a.read();
    await assert.rejects(a.update({ kind: 'edit', id: first.id, expected: first,
      input: { ...first, dueDate: '2027-02-29' } }), /valid due date/);
    assert.deepEqual(await a.read(), before);
    const saved = await b.update({ kind: 'edit', id: first.id, expected: first,
      input: { ...first, title: 'Saved by other tab' } });
    const edit = { kind: 'edit', id: first.id, expected: first,
      input: { ...first, subject: 'Conflicting edit' } } as const;
    await assert.rejects(a.update(edit), error => error instanceof DeadlineReviewConflict && /changed in another tab/.test(error.message));
    assert.deepEqual(await a.read(), saved);
    const [reviewed] = await a.read();
    assert.ok(reviewed);
    const latest = await b.update({ kind: 'edit', id: first.id, expected: reviewed,
      input: { ...reviewed, subject: 'Changed again' } });
    await assert.rejects(a.update({ ...edit, expected: reviewed }), DeadlineReviewConflict);
    assert.deepEqual(await a.read(), latest);
    await b.removeReviewed(latest.find(task => task.id === first.id)!, () => true);
    const recreated = await b.update({ kind: 'add', input: { ...first, id: 'recreated' } });
    await assert.rejects(a.update({ ...edit, expected: reviewed }),
      error => error instanceof DeadlineReviewConflict && /no longer available/.test(error.message));
    assert.deepEqual(await a.read(), recreated);
  } finally {
    a.close();
    b.close();
  }
});

test('single removal requires the exact review and a current guard inside the write transaction', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  try {
    const makeTarget = make('single-target');
    await first.update(makeTarget);
    const records = await first.update(make('leave-alone'));
    const reviewed = records.find(task => task.id === makeTarget.input.id)!;
    const mayWrite = () => true;
    const assertUnchanged = async (expected: typeof reviewed) => {
      const before = await other.read();
      await assert.rejects(first.removeReviewed(expected, mayWrite), /Nothing was removed/);
      assert.deepEqual(await other.read(), before);
    };

    for (const altered of [
      { id: 'missing' }, { title: 'Different title' }, { subject: 'Different subject' }, { dueDate: '2027-03-14' },
      { completed: true }, { snoozedUntil: '2027-03-15' },
    ]) await assertUnchanged({ ...reviewed, ...altered });

    // The original title is unchanged, but a different browser tab saved other fields.
    await other.update({ kind: 'edit', id: reviewed.id, expected: reviewed,
      input: { ...reviewed, subject: 'History', dueDate: '2027-03-14' } });
    await changeReviewedSnooze(other, reviewed.id, { today: '2027-03-10', until: '2027-03-12' });
    await assertUnchanged(reviewed);
    const latest = (await other.read()).find(task => task.id === reviewed.id)!;

    let stillCurrent = true;
    const pendingRemoval = first.removeReviewed(latest, () => stillCurrent);
    stillCurrent = false;
    await assert.rejects(pendingRemoval, /review is no longer current/);
    assert.deepEqual((await other.read()).find(task => task.id === latest.id), latest);

    // Passing exact fresh state removes only that one record.
    const remaining = records.filter(task => task.id !== reviewed.id);
    assert.deepEqual(await first.removeReviewed(latest, mayWrite), remaining);
    await assertUnchanged(latest);
    assert.deepEqual(await other.read(), remaining);
  } finally {
    first.close();
    other.close();
  }
});

test('preferred hours are a strict same-day local interval', () => {
  assert.deepEqual(validateStudyHours({ start: '00:00', end: '23:59' }), { start: '00:00', end: '23:59' });
  for (const [start, end] of [
    ['', '18:00'], ['9:00', '18:00'], ['09:00:00', '18:00'], ['12:60', '18:00'],
    ['18:00', '24:00'], ['18:00', '18:00'], ['22:30', '08:30'],
  ]) {
    assert.throws(() => validateStudyHours({ start, end }), /same day/);
  }
});

test('preferred hours survive reopening, preserve tasks and are only cleared explicitly', async () => {
  const factory = new IDBFactory();
  const one = await openDraftStore(factory);
  const two = await openDraftStore(factory);
  assert.equal(await one.readStudyHours(), null);
  const hours = { start: '16:15', end: '18:30' };
  await Promise.all([one.writeStudyHours(hours, null, () => true), two.update(make('unrelated'))]);
  await assert.rejects(two.writeStudyHours({ start: '18:30', end: '16:15' }, hours, () => true), /same day/);
  assert.deepEqual(await two.readStudyHours(), hours);
  one.close();
  two.close();

  const reopened = await openDraftStore(factory);
  assert.deepEqual(await reopened.readStudyHours(), hours);
  assert.deepEqual((await reopened.read()).map(task => task.id), ['unrelated']);
  await reopened.writeStudyHours(null, hours, () => true);
  reopened.close();
  const cleared = await openDraftStore(factory);
  assert.equal(await cleared.readStudyHours(), null);
  assert.deepEqual((await cleared.read()).map(task => task.id), ['unrelated']);
  cleared.close();
});

const block = (id: string, start = '16:00', end = '17:00', day = '2027-03-10') =>
  ({ id, title: `Study ${id}`, day, start, end });

test('study blocks flag both same-day overlaps but not an exact boundary or another day', () => {
  const base = block('base');
  const identical = block('identical');
  const nested = block('nested', '16:15', '16:45');
  const crossing = block('crossing', '16:45', '18:00');
  const adjacent = block('adjacent', '17:00', '18:00');
  const dayAfter = block('tomorrow', '16:00', '17:00', '2027-03-11');
  const items = [dayAfter, adjacent, crossing, nested, identical, base];
  assert.deepEqual(orderedStudyBlocks(items).map(item => item.id),
    ['base', 'identical', 'nested', 'crossing', 'adjacent', 'tomorrow']);
  assert.deepEqual(overlappingStudyBlocks(base, items).map(item => item.id), ['crossing', 'nested', 'identical']);
  assert.deepEqual(overlappingStudyBlocks(adjacent, items).map(item => item.id), ['crossing']);
  assert.deepEqual(overlappingStudyBlocks(nested, [base, nested]).map(item => item.id), ['base']);
  assert.deepEqual(overlappingStudyBlocks(dayAfter, items), []);
  assert.deepEqual(overlappingStudyBlocks(base, [base, adjacent]), []);
});

test('parallel study blocks reopen with warnings, and removal does not affect other local planner records', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory);
  const b = await openDraftStore(factory);
  const hours = { start: '17:30', end: '20:00' };
  const first = block('first');
  const second = block('second', '16:15', '17:15');
  assert.deepEqual(await a.readStudyBlocks(), []);
  await Promise.all([
    a.updateStudyBlocks({ kind: 'add', block: first }),
    b.updateStudyBlocks({ kind: 'add', block: second }),
    a.update(make('draft')),
    b.writeStudyHours(hours, null, () => true),
  ]);
  a.close();
  b.close();
  const reopened = await openDraftStore(factory);
  assert.deepEqual(orderedStudyBlocks(await reopened.readStudyBlocks()), [first, second]);
  assert.deepEqual(overlappingStudyBlocks(first, await reopened.readStudyBlocks()), [second]);
  const remaining = await reopened.updateStudyBlocks({ kind: 'remove', reviewed: second, mayWrite: () => true });
  assert.deepEqual(remaining, [first]);
  assert.deepEqual(overlappingStudyBlocks(first, remaining), []);
  assert.deepEqual((await reopened.read()).map(item => item.id), ['draft']);
  assert.deepEqual(await reopened.readStudyHours(), hours);
  reopened.close();
});

test('invalid, duplicate, stale and over-cap study block writes do not change saved records', async () => {
  const store = await openDraftStore(new IDBFactory());
  const first = block('first');
  await store.updateStudyBlocks({ kind: 'add', block: first });
  await store.updateStudyBlocks({ kind: 'add', block: { ...first, title: 'Duplicate' } });
  await assert.rejects(store.updateStudyBlocks({ kind: 'add', block: { ...block('bad-day'), day: '2027-02-29' } }), /valid date/);
  await assert.rejects(store.updateStudyBlocks({ kind: 'add', block: { ...block('bad-title'), title: '   ' } }), /title/);
  await assert.rejects(store.updateStudyBlocks({ kind: 'add', block: block('overnight', '22:00', '07:00') }), /same day/);
  await assert.rejects(store.updateStudyBlocks({ kind: 'add', block: block('zero', '16:00', '16:00') }), /same day/);
  await assert.rejects(store.updateStudyBlocks({ kind: 'remove', reviewed: { ...first, id: 'not-found' },
    mayWrite: () => true }), /no longer available/);
  assert.deepEqual(await store.readStudyBlocks(), [first]);
  for (let i = 1; i < MAX_STUDY_BLOCKS; i++) {
    await store.updateStudyBlocks({ kind: 'add', block: block(String(i)) });
  }
  await assert.rejects(store.updateStudyBlocks({ kind: 'add', block: block('overflow') }), /list is full/);
  const saved = await store.readStudyBlocks();
  assert.equal(saved.length, MAX_STUDY_BLOCKS);
  assert.deepEqual(saved[0], first);
  const updated = await store.updateStudyBlocks({
    kind: 'edit', id: first.id, expected: first, input: { ...first, title: 'Edited at capacity' },
  });
  assert.equal(updated.length, MAX_STUDY_BLOCKS);
  assert.deepEqual(updated[0], { ...first, title: 'Edited at capacity' });
  store.close();
});

test('rescheduling a study block retains its ID, updates overlap, and survives reopening', async () => {
  const factory = new IDBFactory();
  const store = await openDraftStore(factory);
  const original = block('move-me', '16:00', '17:00');
  const other = block('neighbor', '16:30', '17:30');
  const moved = { ...original, title: 'Revised review', day: '2027-03-11', start: '18:00', end: '19:00' };
  try {
    await store.updateStudyBlocks({ kind: 'add', block: original });
    await store.updateStudyBlocks({ kind: 'add', block: other });
    const updated = await store.updateStudyBlocks({ kind: 'edit', id: original.id, expected: original, input: moved });
    assert.deepEqual(orderedStudyBlocks(updated), [other, moved]);
    assert.deepEqual(overlappingStudyBlocks(moved, updated), []);
    const reopened = await openDraftStore(factory);
    try {
      assert.deepEqual(orderedStudyBlocks(await reopened.readStudyBlocks()), [other, moved]);
    } finally { reopened.close(); }
  } finally { store.close(); }
});

test('invalid, stale or deleted study-block edits never replace or recreate records', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory);
  const b = await openDraftStore(factory);
  const initial = block('edit-once');
  try {
    await a.updateStudyBlocks({ kind: 'add', block: initial });
    await assert.rejects(a.updateStudyBlocks({
      kind: 'edit', id: initial.id, expected: initial, input: { ...initial, start: '22:00', end: '01:00' },
    }), /same day/);
    await assert.rejects(a.updateStudyBlocks({
      kind: 'edit', id: initial.id, expected: initial, input: { ...initial, day: '2027-02-29' },
    }), /valid date/);
    assert.deepEqual(await a.readStudyBlocks(), [initial]);
    const otherTab = await b.updateStudyBlocks({
      kind: 'edit', id: initial.id, expected: initial, input: { ...initial, end: '17:30' },
    });
    await assert.rejects(a.updateStudyBlocks({
      kind: 'edit', id: initial.id, expected: initial, input: { ...initial, title: 'Stale attempt' },
    }), /changed in another tab/);
    assert.deepEqual(await a.readStudyBlocks(), otherTab);
    const [current] = otherTab;
    assert(current);
    await b.updateStudyBlocks({ kind: 'remove', reviewed: current, mayWrite: () => true });
    await assert.rejects(a.updateStudyBlocks({
      kind: 'edit', id: initial.id, expected: initial, input: { ...initial, title: 'Must not reappear' },
    }), /no longer available/);
    assert.deepEqual(await a.readStudyBlocks(), []);
  } finally { a.close(); b.close(); }
});

test('reviewed completed cleanup compares the whole batch before deleting only the listed drafts', async () => {
  const factory = new IDBFactory();
  const first = await openDraftStore(factory);
  const second = await openDraftStore(factory);
  try {
    for (const id of ['review-a', 'review-b', 'active', 'snoozed', 'other-subject', 'completed-later']) {
      await first.update(make(id, '2027-03-10', id === 'other-subject' ? 'Other' : 'Maths'));
    }
    for (const id of ['review-a', 'review-b', 'other-subject']) await changeReviewedStatus(first, id, 'complete');
    await changeReviewedSnooze(first, 'snoozed', { today: '2027-03-10', until: '2027-03-12' });
    await first.writeStudyHours({ start: '14:00', end: '16:00' }, null, () => true);
    const blocks = await first.updateStudyBlocks({ kind: 'add',
      block: { id: 'separate-block', title: 'Separate block', day: '2027-03-11', start: '14:00', end: '15:00' } });
    const targets = await first.read();
    const reviewed = targets.filter(task => task.id.startsWith('review-'));
    const active = targets.filter(task => task.id === 'active');
    await assert.rejects(first.removeCompleted([]), /Nothing was removed/);
    await assert.rejects(first.removeCompleted([...reviewed, ...active]), /Nothing was removed/);
    await assert.rejects(first.removeCompleted([...reviewed, ...reviewed]), /Nothing was removed/);
    for (const field of ['title', 'subject', 'dueDate', 'snoozedUntil'] as const) {
      const stale = reviewed.map(task => task.id === 'review-b' ? { ...task, [field]: 'different' } : task);
      await assert.rejects(first.removeCompleted(stale), /Nothing was removed/);
      assert.deepEqual(await first.read(), targets);
    }
    await changeReviewedStatus(second, 'review-b', 'reopen');
    const afterReopen = await second.read();
    await assert.rejects(first.removeCompleted(reviewed), /Nothing was removed/);
    assert.deepEqual(await first.read(), afterReopen);
    await second.removeReviewed(afterReopen.find(task => task.id === 'review-b')!, () => true);
    await changeReviewedStatus(second, 'completed-later', 'complete');
    const latest = await second.read();
    await assert.rejects(first.removeCompleted(reviewed), /Nothing was removed/);
    assert.deepEqual(await first.read(), latest);

    const removeJustA = reviewed.filter(task => task.id === 'review-a');
    assert.deepEqual(await first.removeCompleted(removeJustA), latest.filter(task => task.id !== 'review-a'));
    assert.deepEqual(await second.read(), latest.filter(task => task.id !== 'review-a'));
    assert.deepEqual(await second.readStudyBlocks(), blocks);
    assert.deepEqual(await second.readStudyHours(), { start: '14:00', end: '16:00' });
  } finally {
    first.close();
    second.close();
  }
});

test('manual planner copy freezes only allowed saved data, and rejects malformed or over-cap records', async () => {
  const factory = new IDBFactory();
  const store = await openDraftStore(factory);
  const other = await openDraftStore(factory);
  const raw = await new Promise<IDBDatabase>((finish, fail) => {
    const request = factory.open('symind-browser-drafts', 1);
    request.onsuccess = () => finish(request.result);
    request.onerror = () => fail(request.error);
  });
  const set = (key: string, value: unknown) => new Promise<void>((finish, fail) => {
    const tx = raw.transaction('planner', 'readwrite');
    tx.oncomplete = () => finish();
    tx.onabort = () => fail(tx.error);
    tx.objectStore('planner').put(value, key);
  });
  try {
    const empty = await store.prepareManualCopy();
    assert.deepEqual(JSON.parse(empty.json), {
      kind: 'symind-manual-planner-copy', version: 1, deadlines: [], studyBlocks: [], preferredStudyHours: null,
    });
    const completed = { id: 'copied', title: 'Literal <copy> 🧪', dueDate: '2027-03-10', subject: 'General',
      completed: true, snoozedUntil: null };
    const snoozed = { id: 'waiting', title: 'Waiting', dueDate: '2027-03-10', subject: '',
      completed: false, snoozedUntil: '2027-03-12' };
    const block = { id: 'session', day: '2027-03-11', title: 'Local block', start: '14:00', end: '15:00' };
    await set('drafts', [{ ...completed, extra: 'excluded draft marker' }, snoozed]);
    await set('study-blocks', [{ ...block, extra: 'excluded block marker' }]);
    await set('study-hours', { start: '14:00', end: '16:00', extra: 'excluded preference marker' });
    await set('unrelated', { private: 'excluded unrelated marker' });
    const copy = await store.prepareManualCopy();
    assert.deepEqual([copy.deadlines, copy.blocks, copy.hasPreferredHours], [2, 1, true]);
    assert.deepEqual(JSON.parse(copy.json), {
      kind: 'symind-manual-planner-copy', version: 1, deadlines: [completed, snoozed], studyBlocks: [block],
      preferredStudyHours: { start: '14:00', end: '16:00' },
    });
    assert(!copy.json.includes('excluded'));
    const inspected = inspectManualPlannerCopy(new TextEncoder().encode(copy.json));
    assert.deepEqual(inspected, {
      deadlineCount: 2, blockCount: 1,
      deadlines: [
        { title: completed.title, dueDate: completed.dueDate, subject: 'General', completed: true, snoozedUntil: null },
        { title: snoozed.title, dueDate: snoozed.dueDate, subject: '', completed: false, snoozedUntil: '2027-03-12' },
      ],
      blocks: [{ title: block.title, day: block.day, start: block.start, end: block.end }],
      preferredStudyHours: { start: '14:00', end: '16:00' },
    });
    await changeReviewedStatus(other, 'copied', 'reopen');
    assert.equal(JSON.parse(copy.json).deadlines[0].completed, true);
    assert.equal(JSON.parse((await store.prepareManualCopy()).json).deadlines[0].completed, false);
    for (const invalid of [
      [{ ...completed, completed: 'true' }], [{ ...completed, dueDate: '2027-02-29' }],
      [{ ...completed, snoozedUntil: '2027-03-11' }], [{ ...completed, title: 'x'.repeat(161) }],
      [completed, completed], new Array(1),
      Array.from({ length: MAX_DRAFTS + 1 }, (_, n) => ({ ...completed, id: String(n) })),
    ]) {
      await set('drafts', invalid);
      await assert.rejects(store.prepareManualCopy(), /No copy was prepared/);
    }
    await set('drafts', [completed]);
    await set('study-hours', { start: '17:00', end: '15:00' });
    await assert.rejects(store.prepareManualCopy(), /No copy was prepared/);
    assert.equal((await store.read()).length, 1);
  } finally {
    raw.close();
    store.close();
    other.close();
  }
});

test('manual planner inspection accepts only a bounded original v1 file and never reveals internal IDs', () => {
  const deadlines = Array.from({ length: 12 }, (_, index) => ({
    id: `synthetic-private-id-${index}`, title: `Deadline <literal> ${index} 🧪`, subject: 'General',
    dueDate: '2027-03-10', completed: false, snoozedUntil: null,
  }));
  const studyBlocks = Array.from({ length: 11 }, (_, index) => ({
    id: `internal-block-id-${index}`, day: '2027-03-12', title: `Study ${index}`, start: '14:00', end: '15:00',
  }));
  const canonical = JSON.stringify({
    kind: 'symind-manual-planner-copy', version: 1, deadlines, studyBlocks, preferredStudyHours: null,
  }, null, 2) + '\n';
  const encode = (value: string) => new TextEncoder().encode(value);
  const preview = inspectManualPlannerCopy(encode(canonical));
  assert.deepEqual([preview.deadlineCount, preview.deadlines.length, preview.blockCount, preview.blocks.length], [12, 10, 11, 10]);
  assert.equal(preview.deadlines[0]?.title, deadlines[0]?.title);
  assert.equal(preview.preferredStudyHours, null);
  assert.doesNotMatch(JSON.stringify(preview), /synthetic-private-id|internal-block-id/);
  for (const invalid of [
    '', '{}', '\uFEFF' + canonical, canonical.trimEnd(), canonical.replace('"version": 1', '"version": 2'),
    canonical.replace('"version": 1,', '"version": 1,\n  "version": 1,'),
    canonical.replace('"deadlines": [', '"extra": "hidden marker",\n  "deadlines": ['),
    canonical.replace('"title": "Deadline', '"secret": "another hidden marker", "title": "Deadline'),
    canonical.replace('synthetic-private-id-1"', 'synthetic-private-id-0"'),
    canonical.replace('2027-03-10"', '2027-02-29"'),
    canonical.replace('symind-manual-planner-copy', 'symind-desktop-archive'),
  ]) {
    assert.throws(() => inspectManualPlannerCopy(encode(invalid)), /^Error: Choose an original, unedited Symind manual planner JSON copy of 512 KiB or less\.$/);
  }
  const malformedUtf8 = encode(canonical);
  malformedUtf8[0] = 0xc0;
  assert.throws(() => inspectManualPlannerCopy(malformedUtf8), /Choose an original/);
  assert.throws(() => inspectManualPlannerCopy(new Uint8Array(MAX_MANUAL_PLANNER_COPY_BYTES + 1)), /Choose an original/);
});

test('portable restore review pages the whole exact validated snapshot without exposing IDs or retaining caller mutations', () => {
  const deadlines = Array.from({ length: 22 }, (_, i) => ({
    id: `restore-deadline-${i}`, title: `Deadline ${i}`, subject: 'General',
    dueDate: '2027-03-10', completed: i === 21, snoozedUntil: i === 20 ? '2027-03-12' : null,
  }));
  const studyBlocks = Array.from({ length: 11 }, (_, i) => ({
    id: `restore-block-${i}`, day: '2027-03-12', title: `Study ${i}`, start: '14:00', end: '15:00',
  }));
  const bytes = new TextEncoder().encode(JSON.stringify({
    kind: 'symind-manual-planner-copy', version: 1, deadlines, studyBlocks,
    preferredStudyHours: { start: '14:30', end: '15:30' },
  }, null, 2) + '\n');
  const first = inspectManualPlannerCopy(bytes);
  const review = openManualPlannerRestoreReview(bytes);
  assert.equal(review.totalPages, 3);
  assert.deepEqual(review.page(0), { offset: 0, copy: first });
  const middle = review.page(1);
  assert.ok(middle);
  assert.equal(middle.offset, 10);
  assert.deepEqual(middle.copy.deadlines.map(row => row.title), deadlines.slice(10, 20).map(row => row.title));
  assert.deepEqual(middle.copy.blocks.map(row => row.title), ['Study 10']);
  const last = review.page(2);
  assert.ok(last);
  assert.equal(last.offset, 20);
  assert.deepEqual(last.copy.deadlines, [
    { title: 'Deadline 20', subject: 'General', dueDate: '2027-03-10', completed: false, snoozedUntil: '2027-03-12' },
    { title: 'Deadline 21', subject: 'General', dueDate: '2027-03-10', completed: true, snoozedUntil: null },
  ]);
  assert.deepEqual(last.copy.blocks, []);
  assert.doesNotMatch(JSON.stringify([middle, last]), /restore-deadline|restore-block|"id"/);
  for (const i of [-1, 3, 1.5, NaN, Infinity]) assert.equal(review.page(i), null);
  const firstLastRow = last.copy.deadlines[0];
  const lastHours = last.copy.preferredStudyHours;
  assert.ok(firstLastRow && lastHours);
  firstLastRow.title = 'Mutation is not retained';
  lastHours.start = '01:00';
  bytes.fill(0);
  assert.equal(review.page(2)?.copy.deadlines[0]?.title, 'Deadline 20');
  assert.deepEqual(review.page(2)?.copy.preferredStudyHours, { start: '14:30', end: '15:30' });
  assert.throws(() => openManualPlannerRestoreReview(bytes), /Choose an original/);
});

test('restores the exact validated copy to a fresh local planner only, without touching other keys', async () => {
  const source = await openDraftStore(new IDBFactory());
  const factory = new IDBFactory();
  const target = await openDraftStore(factory);
  const anotherTab = await openDraftStore(factory);
  const raw = await new Promise<IDBDatabase>((finish, fail) => {
    const req = factory.open('symind-browser-drafts', 1);
    req.onsuccess = () => finish(req.result);
    req.onerror = () => fail(req.error);
  });
  const set = (key: string, value: unknown) => new Promise<void>((finish, fail) => {
    const tx = raw.transaction('planner', 'readwrite');
    tx.onabort = () => fail(tx.error);
    tx.oncomplete = () => finish();
    tx.objectStore('planner').put(value, key);
  });
  const keys = () => new Promise<IDBValidKey[]>((finish, fail) => {
    const tx = raw.transaction('planner', 'readonly');
    const req = tx.objectStore('planner').getAllKeys();
    tx.oncomplete = () => finish(req.result);
    tx.onabort = () => fail(tx.error);
  });
  try {
    const nothing = new TextEncoder().encode((await source.prepareManualCopy()).json);
    assert.deepEqual(await target.restoreManualCopy(nothing), { kind: 'empty' });
    assert.deepEqual(await keys(), []);
    await source.update(make('restore-completed'));
    await changeReviewedStatus(source, 'restore-completed', 'complete');
    await source.update(make('restore-snoozed'));
    await changeReviewedSnooze(source, 'restore-snoozed', { today: '2027-03-10', until: '2027-03-11' });
    await source.updateStudyBlocks({ kind: 'add',
      block: { id: 'restore-block', title: 'Synthetic local block', day: '2027-03-13', start: '11:00', end: '12:00' } });
    await source.writeStudyHours({ start: '11:00', end: '12:00' }, null, () => true);
    const exact = await source.prepareManualCopy();
    const bytes = new TextEncoder().encode(exact.json);
    await set('unrelated-synthetic', true);
    await assert.rejects(target.restoreManualCopy(new TextEncoder().encode(exact.json.trimEnd())), /unedited/);
    assert.deepEqual(await keys(), ['unrelated-synthetic']);

    const add = FakeObjectStore.prototype.add;
    let additions = 0;
    FakeObjectStore.prototype.add = function (this: IDBObjectStore, value, key) {
      if (++additions === 2) throw new Error('Synthetic second-key failure');
      return add.call(this, value, key);
    };
    try {
      await assert.rejects(target.restoreManualCopy(bytes), /Nothing was restored/);
    } finally { FakeObjectStore.prototype.add = add; }
    assert.equal(additions, 2);
    assert.deepEqual(await keys(), ['unrelated-synthetic'], 'Aborting the second insert rolls back the first.');

    const restored = await target.restoreManualCopy(bytes);
    assert.equal(restored.kind, 'restored');
    assert.deepEqual(await anotherTab.prepareManualCopy(), exact);
    assert.deepEqual(await keys(), ['drafts', 'study-blocks', 'study-hours', 'unrelated-synthetic']);
    assert.deepEqual(await target.restoreManualCopy(bytes), { kind: 'occupied' });
    assert.deepEqual(await anotherTab.prepareManualCopy(), exact);
    assert.deepEqual(await source.prepareManualCopy(), exact);
  } finally { raw.close(); anotherTab.close(); target.close(); source.close(); }
});

test('opt-in planner copies restore saved subject names without overwriting a shelf or changing v1', async () => {
  const source = await openDraftStore(new IDBFactory());
  const target = await openDraftStore(new IDBFactory());
  const occupied = await openDraftStore(new IDBFactory());
  const stale = await openDraftStore(new IDBFactory());
  const subject = { id: 'synthetic-chemistry', name: '化学 practicals' };
  const existing = { id: 'synthetic-physics', name: 'Already saved physics' };
  const encode = (value: string) => new TextEncoder().encode(value);
  try {
    await source.changeSavedSubjects({ kind: 'remember', subject }, () => true);
    const regular = await source.prepareManualCopy();
    assert.equal(JSON.parse(regular.json).version, 1);
    assert.equal(regular.json.includes(subject.name), false);
    assert.equal(inspectManualPlannerCopy(encode(regular.json)).savedSubjectNames, undefined);
    const full = await source.prepareManualCopy(true);
    assert.equal(full.savedSubjectCount, 1);
    assert.equal(JSON.parse(full.json).version, 2);
    const bytes = encode(full.json);
    assert.deepEqual(inspectManualPlannerCopy(bytes).savedSubjectNames, [subject.name]);
    assert.equal((await target.checkManualRestoreDestination(true)).kind, 'empty');
    assert.equal((await target.restoreManualCopy(bytes)).kind, 'restored');
    assert.deepEqual(await target.readSavedSubjects(), [subject]);
    assert.deepEqual(await target.prepareManualCopy(true), full);

    await occupied.changeSavedSubjects({ kind: 'remember', subject: existing }, () => true);
    assert.equal((await occupied.checkManualRestoreDestination()).kind, 'empty');
    assert.equal((await occupied.checkManualRestoreDestination(true)).kind, 'occupied');
    assert.deepEqual(await occupied.restoreManualCopy(bytes), { kind: 'occupied' });
    assert.deepEqual(await occupied.readSavedSubjects(), [existing]);
    assert.equal((await stale.checkManualRestoreDestination(true)).kind, 'empty');
    await stale.changeSavedSubjects({ kind: 'remember', subject: existing }, () => true);
    assert.deepEqual(await stale.restoreManualCopy(bytes), { kind: 'occupied' });
    assert.deepEqual(await stale.readSavedSubjects(), [existing]);

    await source.writeStudyHours({ start: '15:00', end: '16:00' }, null, () => true);
    const withHours = encode((await source.prepareManualCopy(true)).json);
    assert.deepEqual(await occupied.restoreManualCopy(withHours), { kind: 'occupied' });
    assert.equal(await occupied.readStudyHours(), null);
    const revoked = await openDraftStore(new IDBFactory());
    try {
      assert.deepEqual(await revoked.restoreManualCopy(withHours, () => false), { kind: 'stale' });
      assert.deepEqual(await revoked.readSavedSubjects(), []);
      assert.equal(await revoked.readStudyHours(), null);
    } finally { revoked.close(); }
    const old = encode((await source.prepareManualCopy()).json);
    assert.equal((await occupied.restoreManualCopy(old)).kind, 'restored');
    assert.deepEqual(await occupied.readSavedSubjects(), [existing]);
    assert.deepEqual(await occupied.readStudyHours(), { start: '15:00', end: '16:00' });

    const duplicate = full.json.replace(/("savedSubjects": \[\s*)(\{[^}]+\})/, '$1$2, $2');
    assert.notEqual(duplicate, full.json);
    assert.throws(() => inspectManualPlannerCopy(encode(duplicate)), /unedited/);
  } finally { source.close(); target.close(); occupied.close(); stale.close(); }
});

test('selected study blocks from a planner copy append atomically without replacing existing data', async () => {
  const target = await openDraftStore(new IDBFactory());
  const seed = { id: 'kept', title: 'Already saved', day: '2027-03-10', start: '09:30', end: '10:00' };
  const first = { ...seed, id: 'new-first', title: 'Recovered first', start: '08:45', end: '09:15' };
  const next = { ...seed, id: 'new-second', title: 'Recovered second', start: '10:00', end: '10:30' };
  try {
    await target.updateStudyBlocks({ kind: 'add', block: seed });
    await target.writeStudyHours({ start: '08:00', end: '12:00' }, null, () => true);
    await target.update(make('retained-deadline'));
    const before = await target.prepareManualCopy();
    await assert.rejects(target.appendStudyBlocksFromCopy([first, { ...next, start: '09:59' }], () => true),
      /overlaps another block/);
    await assert.rejects(target.appendStudyBlocksFromCopy([first, { ...first, id: 'other' }], () => true), /duplicates/);
    await assert.rejects(target.appendStudyBlocksFromCopy([first], () => false), /no longer current/);
    assert.deepEqual(await target.prepareManualCopy(), before);
    const saved = await target.appendStudyBlocksFromCopy([first, next], () => true);
    assert.deepEqual(saved, [seed, first, next]);
    assert.deepEqual(await target.readStudyBlocks(), [seed, first, next]);
    assert.deepEqual(await target.readStudyHours(), { start: '08:00', end: '12:00' });
    assert.deepEqual((await target.read()).map(task => task.id), ['retained-deadline']);
    await assert.rejects(target.appendStudyBlocksFromCopy([{ ...first, id: 'replayed' }], () => true), /duplicates/);
    assert.deepEqual(await target.readStudyBlocks(), saved);
  } finally { target.close(); }
});

test('a present manual planner key blocks restore even if the record is empty or undefined', async () => {
  const source = await openDraftStore(new IDBFactory());
  try {
    await source.update(make('synthetic-origin'));
    const bytes = new TextEncoder().encode((await source.prepareManualCopy()).json);
    for (const [key, value] of [['drafts', []], ['study-blocks', []], ['study-hours', undefined]] as const) {
      const factory = new IDBFactory();
      const target = await openDraftStore(factory);
      const raw = await new Promise<IDBDatabase>((finish, fail) => {
        const req = factory.open('symind-browser-drafts', 1);
        req.onsuccess = () => finish(req.result);
        req.onerror = () => fail(req.error);
      });
      try {
        const before = await target.checkManualRestoreDestination();
        assert.equal(before.kind, 'empty');
        assert.deepEqual(Object.keys(before).sort(), ['checkedAt', 'kind']);
        assert(Number.isSafeInteger(before.checkedAt));
        await new Promise<void>((finish, fail) => {
          const tx = raw.transaction('planner', 'readwrite');
          tx.onabort = () => fail(tx.error);
          tx.oncomplete = () => finish();
          tx.objectStore('planner').put(value, key);
        });
        const after = await target.checkManualRestoreDestination();
        assert.equal(after.kind, 'occupied');
        assert.deepEqual(Object.keys(after).sort(), ['checkedAt', 'kind']);
        assert(after.checkedAt >= before.checkedAt);
        assert.deepEqual(await target.restoreManualCopy(bytes), { kind: 'occupied' });
        assert.deepEqual(await new Promise((finish, fail) => {
          const tx = raw.transaction('planner', 'readonly');
          const req = tx.objectStore('planner').getAllKeys();
          tx.oncomplete = () => finish(req.result);
          tx.onabort = () => fail(tx.error);
        }), [key]);
      } finally { raw.close(); target.close(); }
    }
  } finally { source.close(); }
});

test('the browser-local subject shelf is bounded, survives reopen and preserves concurrent names and unrelated data', async () => {
  const factory = new IDBFactory();
  const a = await openDraftStore(factory), b = await openDraftStore(factory);
  const live = () => true;
  const remember = (id: string, name: string) => ({ kind: 'remember' as const, subject: { id, name } });
  assert.deepEqual(await a.readSavedSubjects(), []);
  const drafts = await a.update(make('existing', '2027-03-11', 'Café [lab]+'));
  const backup = await a.prepareManualCopy();
  const both = await Promise.all([
    a.changeSavedSubjects(remember('a', 'Café [lab]+'), live), b.changeSavedSubjects(remember('b', 'Another'), live),
  ]);
  assert.deepEqual(both.map(outcome => outcome.kind), ['saved', 'saved']);
  const names = await a.readSavedSubjects();
  assert.deepEqual(names, [{ id: 'a', name: 'Café [lab]+' }, { id: 'b', name: 'Another' }]);
  assert.equal((await b.changeSavedSubjects(remember('third', 'Café [lab]+'), live)).kind, 'duplicate');
  assert.deepEqual(await b.changeSavedSubjects(remember('c', 'Locked'), () => false), { kind: 'stale' });
  const forget = { kind: 'forget' as const, subject: names[0] };
  assert.equal((await b.changeSavedSubjects(forget, live)).kind, 'saved');
  assert.equal((await b.changeSavedSubjects(remember('c', 'Café [lab]+'), live)).kind, 'saved');
  assert.equal((await a.changeSavedSubjects(forget, live)).kind, 'changed');
  a.close();
  const reopened = await openDraftStore(factory);
  assert.deepEqual(await reopened.readSavedSubjects(), [{ id: 'b', name: 'Another' }, { id: 'c', name: 'Café [lab]+' }]);
  assert.deepEqual(await reopened.read(), drafts);
  assert.deepEqual(await reopened.prepareManualCopy(), backup);
  for (let i = 0; i < 30; i++) assert.equal((await reopened.changeSavedSubjects(remember('fill-' + i, 'Name ' + i), live)).kind, 'saved');
  assert.equal((await reopened.changeSavedSubjects(remember('over', 'Too many'), live)).kind, 'full');
  for (const name of [' ', 'Leading ', 'a'.repeat(61), 'Control\u0000']) {
    await assert.rejects(reopened.changeSavedSubjects(remember('invalid', name), live));
  }
  const all = await reopened.readSavedSubjects();
  assert.equal(all.length, 32);
  for (const subject of all) assert.equal((await reopened.changeSavedSubjects({ kind: 'forget', subject }, live)).kind, 'saved');
  assert.deepEqual(await reopened.readSavedSubjects(), []);
  b.close();
  reopened.close();
});
