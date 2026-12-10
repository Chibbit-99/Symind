import { strict as assert } from 'node:assert';
import { link, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARCHIVE_PANEL_URL, createArchiveHost } from '../apps/desktop/src/archive-host.mjs';
import { MAX_NOTES_EXPORT_BYTES, openStudyStore, verifyStudyBackup } from '../apps/desktop/src/study-store.mjs';
import { runArchiveInWorker } from '../apps/desktop/src/archive-storage.mjs';
import { inspectManualPlannerCopy } from '../apps/web/src/planner-store.ts';

function panelFixture() {
  const windowToken = Object.freeze({});
  const documentToken = Object.freeze({});
  const sender = { windowToken, documentToken, isMainFrame: true, url: ARCHIVE_PANEL_URL };
  let current = sender;
  return {
    windowToken, documentToken, sender,
    activate: (value: typeof sender) => { current = value; },
    readLivePanel: () => current,
  };
}

test('archive host rejects untrusted frames and renderer-supplied paths before showing a dialog', async () => {
  const fixture = panelFixture();
  const { sender } = fixture;
  let dialogCalls = 0;
  let storageCalls = 0;
  const selector = () => { dialogCalls++; return null; };
  const host = createArchiveHost({
    ...fixture,
    archivePath: '/private/study.sqlite',
    dialogs: { selectFolder: selector, openFile: selector, saveFile: selector },
    runOnStorage: () => { storageCalls++; return {}; },
  });

  for (const incoming of [
    null,
    { ...sender, isMainFrame: false },
    { ...sender, windowToken: Object.freeze({}) },
    { ...sender, documentToken: Object.freeze({}) },
    { ...sender, url: 'https://desktop/archive.html' },
    { ...sender, url: 'symind://desktop.example/archive.html' },
    { ...sender, url: 'symind://desktop/../../archive.html' },
    { ...sender, url: `${ARCHIVE_PANEL_URL}#replay` },
  ]) {
    assert.deepEqual(await host.dispatch(incoming, 'backup'), { status: 'denied' });
  }
  assert.deepEqual(await host.dispatch(sender, 'restore-sqlite', '/untrusted/file'), { status: 'unsupported' });
  assert.deepEqual(await host.dispatch(sender, { command: 'backup', target: '/untrusted/file' }), { status: 'unsupported' });
  assert.deepEqual(await host.dispatch(sender), { status: 'unsupported' });
  assert.deepEqual(await host.dispatch(sender, 'read'), { status: 'unsupported' });
  assert.deepEqual(await host.dispatch(sender, 'validate-restore-json'), { status: 'unsupported' });

  fixture.activate({ ...sender, documentToken: Object.freeze({}) });
  assert.deepEqual(await host.dispatch(sender, 'backup'), { status: 'denied' });
  fixture.activate(sender);
  host.dispose();
  assert.deepEqual(await host.dispatch(sender, 'backup'), { status: 'denied' });
  assert.equal(dialogCalls, 0);
  assert.equal(storageCalls, 0);
});

test('archive host rechecks the document after a dialog before selecting or writing anything else', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-archive-navigation-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const fixture = panelFixture();
  const { sender } = fixture;
  let selectedDestinations = 0;
  let storageCalls = 0;
  const source = Promise.withResolvers();
  const target = Promise.withResolvers();
  const targetOpened = Promise.withResolvers();
  const host = createArchiveHost({
    ...fixture,
    archivePath: join(folder, 'study.sqlite'),
    dialogs: {
      selectFolder: () => target.promise,
      openFile: () => source.promise,
      saveFile: () => {
        selectedDestinations++;
        targetOpened.resolve();
        return target.promise;
      },
    },
    runOnStorage: () => { storageCalls++; return { count: 1 }; },
  });

  const pendingSource = host.dispatch(sender, 'restore-sqlite');
  assert.deepEqual(await host.dispatch(sender, 'backup'), { status: 'busy' });
  fixture.activate({ ...sender, url: 'symind://desktop/home.html' });
  source.resolve(join(folder, 'source.sqlite'));
  assert.deepEqual(await pendingSource, { status: 'denied' });
  assert.equal(selectedDestinations, 0);

  fixture.activate(sender);
  const pendingTarget = host.dispatch(sender, 'restore-sqlite');
  await targetOpened.promise;
  host.dispose();
  target.resolve(join(folder, 'recovered.sqlite'));
  assert.deepEqual(await pendingTarget, { status: 'denied' });
  assert.equal(selectedDestinations, 1);
  assert.equal(storageCalls, 0);
  assert.deepEqual(await readdir(folder), []);
});

test('archive host uses the local storage worker; existing files and private paths stay protected', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-archive-host-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const study = join(folder, 'study.sqlite');
  const portable = join(folder, 'portable.json');
  const fromJson = join(folder, 'restored-json.sqlite');
  const fromBackup = join(folder, 'restored-backup.sqlite');
  let restored = fromJson;
  let backup: string | undefined;
  const db = openStudyStore(study);
  let note: ReturnType<typeof db.create>;
  try { note = db.create({ title: 'Fixture for geography', body: 'Synthetic note.' }); }
  finally { db.close(); }

  const fixture = panelFixture();
  const { sender } = fixture;
  const host = createArchiveHost({
    ...fixture,
    archivePath: study,
    dialogs: {
      selectFolder: async () => folder,
      openFile: async ({ extensions }) => extensions.includes('json') ? portable : backup,
      saveFile: async ({ suggestedName }) => suggestedName.endsWith('.json') ? portable : restored,
    },
  });

  assert.deepEqual(await host.dispatch(sender, 'backup'), { status: 'complete' });
  const backupFolder = (await readdir(folder)).find(name => name.startsWith('Symind-backup-'));
  assert(backupFolder);
  backup = join(folder, backupFolder, 'symind-study.sqlite');
  assert.deepEqual(await host.dispatch(sender, 'export'), { status: 'complete' });
  assert.deepEqual(await host.dispatch(sender, 'export'), { status: 'destination_exists' });
  assert.deepEqual(await host.dispatch(sender, 'restore-json'), { status: 'complete', count: 1 });
  restored = fromBackup;
  assert.deepEqual(await host.dispatch(sender, 'restore-sqlite'), { status: 'complete', count: 1 });
  for (const file of [study, fromJson, fromBackup]) {
    const archive = openStudyStore(file, { readOnly: true });
    try { assert.deepEqual(archive.read(note.id), note); }
    finally { archive.close(); }
  }
  restored = join(folder, 'nonexistent-subfolder', 'no.sqlite');
  assert.deepEqual(await host.dispatch(sender, 'restore-json'), { status: 'failed' });
});

test('portable recovery validates before a destination is chosen and restores only the validated bytes', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-portable-preflight-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const primary = join(folder, 'current.sqlite');
  const portable = join(folder, 'reviewed.json');
  const oversized = join(folder, 'too-large.json');
  const output = join(folder, 'separate.sqlite');
  const archive = openStudyStore(primary);
  let note: NonNullable<ReturnType<typeof archive.update>>;
  let exported: string;
  try {
    const old = archive.create({ title: 'Synthetic weather note', body: 'Wind and rain.' }, 100);
    const updated = archive.update(old.id, old.revision, { title: old.title, body: 'Wind and rain patterns.' }, 200);
    assert(updated);
    note = updated;
    exported = archive.exportNotes();
  } finally { archive.close(); }
  const untouched = await readFile(primary);
  const large = await open(oversized, 'wx');
  try { await large.truncate(MAX_NOTES_EXPORT_BYTES + 1); }
  finally { await large.close(); }
  let source = portable;
  let targetCalls = 0;
  let choice: 'cancel' | 'change' | 'valid' = 'valid';
  const fixture = panelFixture();
  const host = createArchiveHost({
    ...fixture, archivePath: primary,
    dialogs: {
      selectFolder: () => null,
      openFile: () => source,
      async saveFile() {
        targetCalls++;
        if (choice === 'cancel') return null;
        if (choice === 'change') await writeFile(portable, exported + '\n');
        return output;
      },
    },
  });
  const recover = () => host.dispatch(fixture.sender, 'restore-json');
  for (const malformed of [Buffer.from('{"not":"an export"}'), Buffer.from([0xc3, 0x28])]) {
    await writeFile(portable, malformed);
    assert.deepEqual(await recover(), { status: 'invalid_export' });
  }
  const planner = Buffer.from(JSON.stringify({
    kind: 'symind-manual-planner-copy', version: 1,
    deadlines: [{ id: 'synthetic-planner-deadline', title: 'Synthetic planner deadline', subject: 'General',
      dueDate: '2027-03-10', completed: false, snoozedUntil: null }],
    studyBlocks: [], preferredStudyHours: null,
  }, null, 2) + '\n');
  assert.equal(inspectManualPlannerCopy(planner).deadlineCount, 1);
  await writeFile(portable, planner);
  assert.deepEqual(await recover(), { status: 'invalid_export' });
  assert.equal(targetCalls, 0, 'A valid browser planner copy must not open desktop Save');
  assert.deepEqual(await readFile(portable), planner);
  assert.deepEqual(await readFile(primary), untouched);
  assert.deepEqual((await readdir(folder)).sort(), ['current.sqlite', 'reviewed.json', 'too-large.json']);

  source = oversized;
  assert.deepEqual(await recover(), { status: 'invalid_export' });
  assert.equal(targetCalls, 0);

  source = portable;
  await writeFile(portable, exported);
  choice = 'cancel';
  assert.deepEqual(await recover(), { status: 'cancelled' });
  choice = 'change';
  assert.deepEqual(await recover(), { status: 'source_changed' });
  assert.equal(await readFile(portable, 'utf8'), exported + '\n');
  assert.deepEqual((await readdir(folder)).sort(), ['current.sqlite', 'reviewed.json', 'too-large.json']);
  assert.deepEqual(await readFile(primary), untouched);

  await writeFile(portable, exported);
  choice = 'valid';
  assert.deepEqual(await recover(), { status: 'complete', count: 1 });
  const recovered = openStudyStore(output, { readOnly: true });
  try {
    assert.deepEqual(recovered.read(note.id), note);
    assert.deepEqual(recovered.search('patterns').map(row => row.id), [note.id]);
  } finally { recovered.close(); }
  const recoveredBytes = await readFile(output);
  assert.deepEqual(await recover(), { status: 'destination_exists' });
  assert.deepEqual(await readFile(output), recoveredBytes);
  assert.equal(targetCalls, 4);
  assert.deepEqual(await readFile(primary), untouched);
  assert.equal(await readFile(portable, 'utf8'), exported);
});

test('portable validation finishing after document revocation cannot start destination selection', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-portable-revocation-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const primary = join(folder, 'current.sqlite');
  const source = join(folder, 'portable.json');
  const archive = openStudyStore(primary);
  try { await writeFile(source, archive.exportNotes()); }
  finally { archive.close(); }

  const checked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = panelFixture();
  let targets = 0;
  const host = createArchiveHost({
    ...fixture, archivePath: primary,
    dialogs: { selectFolder: () => null, openFile: () => source,
      saveFile: () => { targets++; return join(folder, 'should-not-exist.sqlite'); } },
    async runOnStorage(command, input, output) {
      const result = await runArchiveInWorker(command, input, output);
      checked.resolve();
      await release.promise;
      return result;
    },
  });
  const pending = host.dispatch(fixture.sender, 'restore-json');
  try {
    await Promise.race([checked.promise, pending.then(() => { throw new Error('Expected real preflight to remain held.'); })]);
    fixture.activate({ ...fixture.sender, url: ARCHIVE_PANEL_URL + '#revoked' });
  } finally { release.resolve(); }
  assert.deepEqual(await pending, { status: 'denied' });
  assert.equal(targets, 0);
  assert.deepEqual((await readdir(folder)).sort(), ['current.sqlite', 'portable.json']);
});

test('archive host does not send storage outcomes to a panel revoked mid-operation', async () => {
  const started = Promise.withResolvers();
  const storage = Promise.withResolvers();
  const fixture = panelFixture();
  const { sender } = fixture;
  const host = createArchiveHost({
    ...fixture,
    archivePath: join(tmpdir(), 'not-opened-study.sqlite'),
    dialogs: { selectFolder: () => null, openFile: () => null, saveFile: () => join(tmpdir(), 'not-written-export.json') },
    runOnStorage() {
      started.resolve();
      return storage.promise;
    },
  });
  const pending = host.dispatch(sender, 'export');
  await started.promise;
  fixture.activate({ ...sender, documentToken: Object.freeze({}) });
  storage.resolve({ count: 1, path: '/private/should-not-be-returned' });
  assert.deepEqual(await pending, { status: 'denied' });
});

test('trusted trial backup check reads only a separate detached file and emits a fixed count', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-detached-check-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const author = openStudyStore(join(folder, 'author.sqlite'));
  try {
    author.backupToNewFolder(join(folder, 'empty'));
    author.create({ title: 'Synthetic detached note', body: 'Synthetic content is never in the receipt.' });
    author.backupToNewFolder(join(folder, 'configured'));
    author.backupToNewFolder(join(folder, 'detached'));
  } finally { author.close(); }
  const empty = join(folder, 'empty', 'symind-study.sqlite');
  const current = join(folder, 'configured', 'symind-study.sqlite');
  const detached = join(folder, 'detached', 'symind-study.sqlite');
  const alias = join(folder, 'same-archive.sqlite');
  const invalid = join(folder, 'invalid.sqlite');
  await writeFile(invalid, 'Synthetic unrelated text.');
  // Prove the configured file itself would pass standalone detached verification.
  assert.equal(verifyStudyBackup(current), 1);
  assert.throws(() => verifyStudyBackup(detached, { dev: 0n, ino: 0n }), /Could not verify a detached/);
  const panel = panelFixture();
  let selection: string | null = null;
  let openCalls = 0;
  let writeDialogs = 0;
  const source = Promise.withResolvers<string>();
  let hold = false;
  const dialogs = {
    openFile: () => { openCalls++; return hold ? source.promise : selection; },
    selectFolder: () => { writeDialogs++; return null; },
    saveFile: () => { writeDialogs++; return null; },
  };
  const host = createArchiveHost({ ...panel, archivePath: current, dialogs, notesEnabled: true });
  const restricted = createArchiveHost({ ...panel, archivePath: current, dialogs });
  const check = () => host.dispatch(panel.sender, 'verify-backup');
  assert.deepEqual(await restricted.dispatch(panel.sender, 'verify-backup'), { status: 'unsupported' });
  assert.deepEqual(await host.dispatch({ ...panel.sender, isMainFrame: false }, 'verify-backup'), { status: 'denied' });
  assert.deepEqual(await host.dispatch(panel.sender, 'verify-backup', detached), { status: 'unsupported' });
  assert.equal(openCalls, 0);
  assert.deepEqual(await check(), { status: 'cancelled' });
  selection = current;
  assert.deepEqual(await check(), { status: 'failed' }, 'A valid copy must still be rejected if it is the configured archive.');
  await link(current, alias);
  const paths = [current, detached, empty, alias, invalid];
  const before = await Promise.all(paths.map(file => readFile(file)));
  const tree = (await readdir(folder, { recursive: true })).sort();
  for (const file of [alias, invalid]) {
    selection = file;
    assert.deepEqual(await check(), { status: 'failed' });
  }
  selection = detached;
  assert.deepEqual(await check(), { status: 'complete', count: 1 });
  const sidecar = detached + '-wal';
  await writeFile(sidecar, 'Synthetic sidecar blocks detached check.');
  assert.deepEqual(await check(), { status: 'failed' });
  await rm(sidecar);
  selection = empty;
  assert.deepEqual(await check(), { status: 'complete', count: 0 });
  hold = true;
  const revoked = check();
  panel.activate({ ...panel.sender, documentToken: Object.freeze({}) });
  source.resolve(detached);
  assert.deepEqual(await revoked, { status: 'denied' });
  assert.equal(writeDialogs, 0);
  assert.deepEqual((await readdir(folder, { recursive: true })).sort(), tree);
  assert.deepEqual(await Promise.all(paths.map(file => readFile(file))), before);
});
