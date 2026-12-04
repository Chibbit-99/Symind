import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ARCHIVE_PANEL_URL, createArchiveHost } from '../apps/desktop/src/archive-host.mjs';
import { runNotesInWorker } from '../apps/desktop/src/archive-storage.mjs';
import { NOTE_RESULT_LIMIT, parseNotesRequest } from '../apps/desktop/src/local-notes.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

test('notes requests allow only bounded, operation-specific fields', () => {
  for (const input of [
    null, [], 'list', { operation: 'delete' }, { operation: 'list', path: '/dev/null' },
    { operation: 'search', query: 'word '.repeat(13) }, { operation: 'search', query: 'x'.repeat(161) },
    { operation: 'search', query: '\0binary' }, { operation: 'search', query: '    ' },
    { operation: 'read', id: 'not-an-id' },
    { operation: 'browse' },
    { operation: 'browse', cursor: null, path: '/not/allowed' },
    ...[
      {}, { direction: 'outside', updatedAt: 0 },
      { direction: 'older', updatedAt: -1 }, { direction: 'newer', updatedAt: 0.25 },
      { direction: 'older', updatedAt: '500' }, { direction: 'older', updatedAt: Number.MAX_SAFE_INTEGER + 1 },
      { direction: 'newer', updatedAt: 0, id: 'not-an-id' },
      { direction: 'newer', updatedAt: 0, path: '/not/allowed' },
    ].map(cursor => ({ operation: 'browse', cursor: { id: '00000000-0000-0000-0000-000000000000', ...cursor } })),
    { operation: 'browse', cursor: [] },
    { operation: 'browse', cursor: 'older' },
    { operation: 'create', title: ' ', body: 'valid' }, { operation: 'create', title: 'two\nlines', body: '' },
    { operation: 'create', title: 'A', body: '星'.repeat(22_000) },
    ...[0, -1, 1.1, '1', Number.MAX_SAFE_INTEGER, undefined].map(revision => ({
      operation: 'update', id: '00000000-0000-0000-0000-000000000000', title: 'A', body: '', revision,
    })),
    { operation: 'update', id: 'invalid', title: 'A', body: '', revision: 1 },
    { operation: 'update', id: '00000000-0000-0000-0000-000000000000', title: 'A', body: '', revision: 1, path: '/a' },
    { operation: 'create', title: 'A', body: '\0bytes' }, { operation: 'create', title: 'A', body: '', noteId: 'injected' },
    ...[0, -1, 1.1, '1', Number.MAX_SAFE_INTEGER + 1, undefined].map(revision => ({
      operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision,
    })),
    { operation: 'remove', id: 'invalid', revision: 1 },
    { operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision: 1, path: '/not/allowed' },
    { operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision: 1, body: '' },
  ]) assert.equal(parseNotesRequest(input), null);
  assert.deepEqual(parseNotesRequest({ operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision: 1 }), {
    operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision: 1,
  });
  assert.deepEqual(parseNotesRequest({ operation: 'create', title: '  Notes  ', body: '留めて\n📘' }), {
    operation: 'create', title: 'Notes', body: '留めて\n📘',
  });
});

test('trusted preview storage creates, reopens, lists and searches a real synthetic SQLite archive', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-notes-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const path = join(fixture, 'synthetic.sqlite');
  const seeded = openStudyStore(path);
  try {
    for (let i = 0; i < NOTE_RESULT_LIMIT + 2; i++) seeded.create({ title: `Biology ${i}`, body: 'Synthetic cell.' }, 500);
  } finally { seeded.close(); }

  const added = await runNotesInWorker(path, { operation: 'create', title: '<b>Physics</b>', body: 'Synthetic momentum. 光の速度。' });
  assert.equal(added.status, 'complete');
  assert.deepEqual(Object.keys(added.note).sort(), ['body', 'id', 'revision', 'title', 'updatedAt']);

  const latest = await runNotesInWorker(path, { operation: 'list' });
  assert.equal(latest.status, 'complete');
  assert.equal(latest.notes.length, NOTE_RESULT_LIMIT);
  assert.equal(latest.notes[0].id, added.note.id);
  assert.deepEqual(Object.keys(latest.notes[0]).sort(), ['id', 'title', 'updatedAt']);
  for (const query of ['momentum', '速度']) {
    const found = await runNotesInWorker(path, { operation: 'search', query });
    assert.deepEqual(found.notes.map(note => note.id), [added.note.id]);
  }
  const allBiology = await runNotesInWorker(path, { operation: 'search', query: 'cell' });
  assert.equal(allBiology.notes.length, NOTE_RESULT_LIMIT);
  const reopened = await runNotesInWorker(path, { operation: 'read', id: added.note.id });
  assert.deepEqual(reopened.note, added.note);
  assert.deepEqual(await runNotesInWorker(path, { operation: 'read', id: '00000000-0000-0000-0000-000000000000' }), { status: 'not_found' });
  assert.deepEqual(await runNotesInWorker(join(fixture, 'missing.sqlite'), { operation: 'list' }), { status: 'failed' });
});

test('older and newer pages stay bounded, deterministic and metadata-only in real SQLite', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-pages-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const path = join(fixture, 'synthetic.sqlite');
  const seed = openStudyStore(path);
  const expected = [];
  try {
    for (let i = 0; i < 64; i++) expected.push(seed.create({
      title: `Synthetic trial note ${i}`, body: 'Not in the listing.',
    }, i < 2 ? 501 : 500));
  } finally { seed.close(); }
  expected.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
  const ordering = expected.map(note => note.id);

  const start = await runNotesInWorker(path, { operation: 'browse', cursor: null });
  assert.deepEqual(Object.keys(start).sort(), ['next', 'notes', 'previous', 'status']);
  assert.equal(start.status, 'complete');
  assert.equal(start.previous, null);
  assert.equal(start.next.direction, 'older');
  assert.deepEqual(start.notes.map(note => note.id), ordering.slice(0, 30));
  assert.deepEqual(Object.keys(start.notes[0]).sort(), ['id', 'title', 'updatedAt']);
  assert.deepEqual(Object.keys(start.next).sort(), ['direction', 'id', 'updatedAt']);

  const middle = await runNotesInWorker(path, { operation: 'browse', cursor: start.next });
  assert.deepEqual(middle.notes.map(note => note.id), ordering.slice(30, 60));
  const end = await runNotesInWorker(path, { operation: 'browse', cursor: middle.next });
  assert.deepEqual(end.notes.map(note => note.id), ordering.slice(60));
  assert.equal(end.next, null);
  assert.deepEqual(await runNotesInWorker(path, { operation: 'browse', cursor: end.previous }), middle);
  assert.deepEqual(await runNotesInWorker(path, { operation: 'browse', cursor: middle.previous }), start);
  assert.deepEqual(await runNotesInWorker(path, {
    operation: 'browse', cursor: { direction: 'older', id: ordering.at(-1), updatedAt: 0 },
  }), { status: 'complete', notes: [], previous: null, next: null });
  assert.deepEqual(await runNotesInWorker(path, {
    operation: 'browse', cursor: { ...start.next, path },
  }), { status: 'invalid' });
});

test('the trusted browse option uses one bounded last-edited day, exclusive end and tied-time paging', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-note-day-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const archivePath = join(fixture, 'synthetic.sqlite');
  // A 23-hour local day across a spring-forward transition.
  const start = Date.parse('2027-03-14T00:00:00-05:00');
  const end = Date.parse('2027-03-15T00:00:00-04:00');
  const range = { start, end };
  const study = openStudyStore(archivePath);
  const expected = [];
  try {
    study.create({ title: 'Previous day', body: 'Boundary.' }, start - 1);
    for (let n = 0; n < 64; n++) expected.push(study.create({
      title: `Synthetic last-edited day ${n}`, body: 'Never in the summary.',
    }, n === 0 ? start : n === 63 ? end - 1 : start + 500));
    study.create({ title: 'Next day', body: 'Boundary.' }, end);
    const edited = study.create({ title: 'Earlier creation', body: 'Edited on the selected day.' }, start - 999_999);
    expected.push(study.update(edited.id, edited.revision, { title: edited.title, body: edited.body }, end - 2));
  } finally { study.close(); }
  expected.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
  const trusted = { windowToken: {}, documentToken: {}, isMainFrame: true, url: ARCHIVE_PANEL_URL };
  const host = createArchiveHost({ ...trusted, archivePath, readLivePanel: () => trusted, notesEnabled: true, dialogs: {} });
  const page = cursor => host.dispatchNotes(trusted, { operation: 'browse', cursor, range });
  const first = await page(null);
  assert.equal(first.status, 'complete');
  assert.equal(first.previous, null);
  assert.deepEqual(first.notes.map(note => note.id), expected.slice(0, 30).map(note => note.id));
  assert.deepEqual(Object.keys(first.notes[0]).sort(), ['id', 'title', 'updatedAt']);
  const second = await page(first.next);
  const third = await page(second.next);
  assert.deepEqual(second.notes.map(note => note.id), expected.slice(30, 60).map(note => note.id));
  assert.deepEqual(third.notes.map(note => note.id), expected.slice(60).map(note => note.id));
  assert.equal(third.next, null);
  assert.deepEqual(await page(third.previous), second);
  assert.deepEqual(await page(second.previous), first);
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'browse', cursor: first.next,
    range: { start: end, end: end + 86_400_000 } }), { status: 'invalid' });
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'browse', cursor: null,
    range: { start: end, end: end + 86_400_000 } }).then(result => result.notes.map(note => note.title)), ['Next day']);
  for (const invalid of [null, {}, [], { ...range, path: archivePath }, { start: -1, end }, {
    start: '0', end,
  }, { start, end: start }, { start, end: start + 10 }, { start, end: start + 2 * 86_400_000 },
  { start, end: Number.MAX_SAFE_INTEGER }]) {
    assert.equal(parseNotesRequest({ operation: 'browse', cursor: null, range: invalid }), null);
  }
  assert.deepEqual(await host.dispatchNotes({ ...trusted, isMainFrame: false },
    { operation: 'browse', cursor: null, range }), { status: 'denied' });
});


test('the trusted text search filters the last-edited date before both search result caps', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-text-day-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const archivePath = join(fixture, 'synthetic.sqlite');
  const start = Date.parse('2027-03-14T00:00:00-05:00');
  const end = Date.parse('2027-03-15T00:00:00-04:00');
  const range = { start, end };
  const body = 'Synthetic quartz pieces. 光の速度。';
  const seed = openStudyStore(archivePath);
  let expected: string[] = [];
  try {
    seed.create({ title: 'Trial note row before', body }, start - 1);
    const first = seed.create({ title: 'Trial note row first', body }, start);
    const earlier = seed.create({ title: 'Trial note row edited', body }, start - 10);
    const edited = seed.update(earlier.id, earlier.revision, { title: earlier.title, body }, start + 1);
    const last = seed.create({ title: 'Trial note row last', body }, end - 1);
    seed.create({ title: 'Trial note row unrelated', body: 'No matching words.' }, start + 2);
    seed.create({ title: 'Trial note row boundary', body }, end);
    for (let index = 0; index < NOTE_RESULT_LIMIT + 5; index++) {
      seed.create({ title: `Trial note row ${index}`, body }, end + 1 + index);
    }
    expected = [last.id, edited.id, first.id];
  } finally { seed.close(); }
  const original = await readFile(archivePath);
  const trusted = { windowToken: {}, documentToken: {}, isMainFrame: true, url: ARCHIVE_PANEL_URL };
  const host = createArchiveHost({ ...trusted, archivePath, readLivePanel: () => trusted, notesEnabled: true, dialogs: {} });
  for (const query of ['quartz', '速度']) {
    const unscoped = await host.dispatchNotes(trusted, { operation: 'search', query });
    assert.equal(unscoped.status, 'complete');
    assert.equal(unscoped.notes.length, NOTE_RESULT_LIMIT);
    assert.equal(unscoped.notes.some(note => expected.includes(note.id)), false, 'Global cap would hide these three notes.');
    const scoped = await host.dispatchNotes(trusted, { operation: 'search', query, range });
    assert.equal(scoped.status, 'complete');
    assert.deepEqual(scoped.notes.map(note => note.id), expected);
    for (const note of scoped.notes) assert.deepEqual(Object.keys(note).sort(), ['id', 'title', 'updatedAt']);
    assert.deepEqual(await host.dispatchNotes({ ...trusted, isMainFrame: false },
      { operation: 'search', query, range }), { status: 'denied' });
  }
  assert.deepEqual(parseNotesRequest({ operation: 'search', query: '  quartz  ', range }),
    { operation: 'search', query: 'quartz', range });
  for (const invalid of [null, {}, [], { ...range, path: 'synthetic-invalid' },
    { start: -1, end }, { start, end: 'no' }, { start, end: end + 3 * 86_400_000 }, { start: end, end: start }]) {
    assert.equal(parseNotesRequest({ operation: 'search', query: 'quartz', range: invalid }), null);
    assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'search', query: 'quartz', range: invalid }),
      { status: 'invalid' });
  }
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'search', query: 'quartz', range, path: 'outside' }),
    { status: 'invalid' });
  const unchanged = openStudyStore(archivePath, { readOnly: true });
  try { assert.throws(() => unchanged.search('quartz', { start, end: start }), /valid last-edited date/); }
  finally { unchanged.close(); }
  assert.deepEqual(await readFile(archivePath), original);
});

test('trusted host blocks foreign, disabled and revoked notes access before returning results', async () => {
  const trusted = { windowToken: {}, documentToken: {}, isMainFrame: true, url: ARCHIVE_PANEL_URL };
  let live = trusted;
  let dispatched = 0;
  const waiting = Promise.withResolvers();
  const config = {
    archivePath: '/synthetic-only.sqlite',
    ...trusted,
    readLivePanel: () => live,
    dialogs: {},
    async runOnNotes(path, request) {
      assert.equal(path, '/synthetic-only.sqlite');
      assert.deepEqual(request, { operation: 'list' });
      dispatched++;
      return waiting.promise;
    },
  };
  const disabled = createArchiveHost(config);
  const host = createArchiveHost({ ...config, notesEnabled: true });
  assert.deepEqual(await disabled.dispatchNotes(trusted, { operation: 'list' }), { status: 'denied' });
  const removal = { operation: 'remove', id: '00000000-0000-0000-0000-000000000000', revision: 1 };
  assert.deepEqual(await disabled.dispatchNotes(trusted, removal), { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes({ ...trusted, isMainFrame: false }, removal), { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes({ ...trusted, windowToken: {} }, removal), { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes({ ...trusted, isMainFrame: false }, { operation: 'list' }), { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes({ ...trusted, windowToken: {} }, { operation: 'list' }), { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'list', path: '/secret' }), { status: 'invalid' });
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'list' }, 'extra'), { status: 'invalid' });
  assert.equal(dispatched, 0);
  const first = host.dispatchNotes(trusted, { operation: 'list' });
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'list' }), { status: 'busy' });
  live = { ...trusted, documentToken: {} };
  waiting.resolve({ status: 'complete', notes: [{ title: 'Never reaches revoked sender' }] });
  assert.deepEqual(await first, { status: 'denied' });
  assert.deepEqual(await host.dispatchNotes(trusted, removal), { status: 'denied' });
  assert.equal(dispatched, 1);
  live = trusted;
  host.dispose();
  assert.deepEqual(await host.dispatchNotes(trusted, { operation: 'list' }), { status: 'denied' });
});

test('revision-checked trial note editing preserves newer content and reindexes only committed writes', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-edits-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const path = join(fixture, 'synthetic.sqlite');
  const created = await runNotesInWorker(path, { operation: 'create', title: 'Experiment', body: 'Initial hypothesis' });
  assert.equal(created.status, 'complete');
  const id = created.note.id;
  const [a, b] = await Promise.all([
    runNotesInWorker(path, { operation: 'read', id }),
    runNotesInWorker(path, { operation: 'read', id }),
  ]);
  assert.equal(a.note.revision, 1);
  assert.equal(b.note.revision, a.note.revision);
  const first = await runNotesInWorker(path, {
    operation: 'update', id, revision: a.note.revision, title: 'Field experiment', body: 'Verified temperature',
  });
  assert.equal(first.status, 'complete');
  assert.equal(first.note.revision, 2);
  assert.deepEqual(await runNotesInWorker(path, {
    operation: 'update', id, revision: b.note.revision, title: 'Stale draft', body: 'Superseded result',
  }), { status: 'conflict' });
  const stored = await runNotesInWorker(path, { operation: 'read', id });
  assert.deepEqual(stored.note, first.note);
  const keyword = await runNotesInWorker(path, { operation: 'search', query: 'temperature' });
  assert.deepEqual(keyword.notes.map(note => note.id), [id]);
  const stale = await runNotesInWorker(path, { operation: 'search', query: 'Superseded' });
  assert.deepEqual(stale.notes, []);
  const conflict = await runNotesInWorker(path, {
    operation: 'update', id: '00000000-0000-0000-0000-000000000000', revision: 1, title: 'Not found', body: '',
  });
  assert.deepEqual(conflict, { status: 'conflict' });
});

test('only an exact reviewed revision can remove a trial note and its local search entries', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'symind-trial-removal-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const path = join(fixture, 'synthetic.sqlite');
  const seed = openStudyStore(path);
  let original: ReturnType<typeof seed.create>;
  let bystander: ReturnType<typeof seed.create>;
  try {
    original = seed.create({ title: 'Synthetic thermodynamics', body: 'Synthetic archive query: 藻類生態。' });
    bystander = seed.create({ title: 'Unrelated local note', body: 'A second record survives.' });
  } finally { seed.close(); }
  const reopened = await runNotesInWorker(path, { operation: 'read', id: original.id });
  assert.equal(reopened.note.revision, 1);
  const newer = await runNotesInWorker(path, {
    operation: 'update', id: original.id, revision: 1, title: original.title, body: original.body + ' Updated.',
  });
  assert.equal(newer.status, 'complete');
  assert.deepEqual(await runNotesInWorker(path, { operation: 'remove', id: original.id, revision: 1 }), { status: 'conflict' });
  assert.deepEqual((await runNotesInWorker(path, { operation: 'read', id: original.id })).note, newer.note);
  assert.deepEqual(await runNotesInWorker(path, { operation: 'remove', id: original.id, revision: 2 }), { status: 'complete' });
  assert.deepEqual(await runNotesInWorker(path, { operation: 'remove', id: original.id, revision: 2 }), { status: 'conflict' });
  assert.deepEqual(await runNotesInWorker(path, { operation: 'read', id: original.id }), { status: 'not_found' });
  for (const query of ['thermodynamics', '藻類']) {
    assert.deepEqual(await runNotesInWorker(path, { operation: 'search', query }), { status: 'complete', notes: [] });
  }
  const final = openStudyStore(path, { readOnly: true });
  try {
    assert.equal(final.read(original.id), null);
    assert.deepEqual(final.read(bystander.id), bystander);
    assert.equal(final.list().length, 1);
  } finally { final.close(); }
});
