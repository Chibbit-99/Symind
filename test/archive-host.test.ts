import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARCHIVE_PANEL_URL, createArchiveHost } from '../apps/desktop/src/archive-host.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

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
