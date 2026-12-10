// This entry goes into a disposable acceptance payload only. No production
// launcher may pass a personal archive path to it.
import assert from 'node:assert/strict';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { app } from 'electron';
import { assertAppImageAcceptance } from './appimage-acceptance-policy.mjs';
import { openArchiveWindow } from './archive-window.mjs';
import { desktopArchivePath } from '../src/archive-path.mjs';
import { openStudyStore } from '../src/study-store.mjs';

app.on('window-all-closed', () => {});
const title = 'Synthetic geology note';
const body = 'Synthetic archive recovery uses metamorphic rocks.';
const manualWindows = process.env.SYMIND_NATIVE_DIALOG_MODE === 'windows-manual-export';
let phase = 'validating disposable acceptance profile';
const watchdog = setTimeout(() => {
  console.error(`Staged desktop acceptance timed out while ${phase}.`);
  app.exit(1);
}, manualWindows ? 240_000 : 30_000);

function acceptanceRoot() {
  const supplied = process.env.SYMIND_STAGED_ACCEPTANCE_ROOT;
  const token = process.env.SYMIND_STAGED_ACCEPTANCE_TOKEN;
  if (!supplied || !isAbsolute(supplied) || !basename(supplied).startsWith('symind-staged-acceptance-') ||
      !token || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(token) ||
      !lstatSync(supplied).isDirectory()) throw new Error('Disposable acceptance marker is required.');
  const root = realpathSync(supplied);
  const marker = join(root, '.symind-synthetic-acceptance');
  if (!lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== token) {
    throw new Error('Disposable acceptance marker does not match.');
  }
  return root;
}

function archiveUnder(root) {
  // Explicit handoff only from the acceptance host, not a real HOME or
  // LOCALAPPDATA. Exercise the same production path resolver without using
  // inherited user paths or enabling a normal persistent profile.
  const dataRoot = join(root, 'data');
  const path = desktopArchivePath({ env: {
    LOCALAPPDATA: dataRoot, XDG_DATA_HOME: dataRoot, APPIMAGE: process.env.APPIMAGE, APPDIR: process.env.APPDIR,
  } });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assert.equal(relative(root, realpathSync(dirname(path))), join('data', process.platform === 'win32' ? 'Symind' : 'symind'));
  return path;
}

async function exerciseGtkExport(root, archivePath, version) {
  assert(process.platform === 'linux' && process.getuid() > 0 && version === '0.0.1');
  // This is a real native GTK dialog run, not portal, KDE or Windows coverage.
  app.commandLine.appendSwitch('xdg-portal-required-version', '999');
  app.commandLine.appendSwitch('gtk-version', '3');
  closeSync(openSync(archivePath, 'wx', 0o600));
  const store = openStudyStore(archivePath);
  let fixture;
  try { fixture = store.create({ title, body }); }
  finally { store.close(); }
  const original = await readFile(archivePath);
  phase = 'loading the real GTK export test window';
  // Deliberately do not supply the injected dialogs used by staged QA.
  const preview = await openArchiveWindow({ archivePath });
  try {
    const { webContents } = preview.window;
    // Electron can replace the native window title with the page title. Use
    // the actual private X11 handle, not the BrowserWindow constructor label.
    const handle = preview.window.getNativeWindowHandle();
    assert(handle.length === 4 || handle.length === 8);
    const parentXid = handle.readUInt32LE(0);
    assert(parentXid > 0);
    if (handle.length === 8) assert.equal(handle.readUInt32LE(4), 0);
    const parent = String(parentXid);
    const exportButton = "document.querySelector('[data-command=export]').click()";
    const waitForStatus = async expected => {
      for (let i = 0; i < 170; i++) {
        if (await webContents.executeJavaScript("document.querySelector('#archive-status').textContent") === expected) return;
        await wait(100);
      }
      throw new Error('Expected archive action status did not appear.');
    };
    phase = 'awaiting native GTK save dialog cancellation';
    await writeFile(join(root, 'gtk-cancel-ready'), parent, { flag: 'wx', mode: 0o600 });
    console.log('Opening the real GTK export chooser for cancellation.');
    await webContents.executeJavaScript(exportButton);
    await waitForStatus('Cancelled. No changes were made.');
    assert.deepEqual((await readdir(dirname(archivePath))).sort(), ['symind-study.sqlite']);
    assert.deepEqual(await readFile(archivePath), original);
    console.log('Real GTK save dialog cancelled without writing an export.');

    phase = 'awaiting native GTK save dialog acceptance';
    await writeFile(join(root, 'gtk-save-ready'), parent, { flag: 'wx', mode: 0o600 });
    console.log('Reopening the real GTK export chooser for saving.');
    await webContents.executeJavaScript(exportButton);
    await waitForStatus('Notes export saved.');
    const exportPath = join(dirname(archivePath), 'nativechooser.json');
    assert(lstatSync(exportPath).isFile());
    const saved = JSON.parse(await readFile(exportPath, 'utf8'));
    assert.equal(saved.format, 'symind-notes');
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.notes, [fixture]);
    assert.deepEqual(await readFile(archivePath), original);
    console.log('Real GTK save dialog wrote the named synthetic export without changing the archive.');
  } finally {
    await preview.close();
  }
}

async function exerciseManualWindowsExport(root, archivePath, version) {
  assert(process.platform === 'win32' && version === '0.0.1');
  const output = join(dirname(archivePath), 'nativechooser.json');
  closeSync(openSync(archivePath, 'wx', 0o600));
  const store = openStudyStore(archivePath);
  let fixture;
  try { fixture = store.create({ title, body }); }
  finally { store.close(); }
  const original = await readFile(archivePath);
  const preview = await openArchiveWindow({ archivePath, disposableExport: output });
  const { webContents } = preview.window;
  // Trigger the normal renderer button. The operator, not this application
  // harness, acts on the real native window-owned chooser.
  const openExport = () => webContents.executeJavaScript("document.querySelector('[data-command=export]').click()");
  const waitForStatus = async expected => {
    const deadline = Date.now() + 110_000;
    do {
      const status = await webContents.executeJavaScript("document.querySelector('#archive-status').textContent");
      if (status === expected) return true;
      if (!status.startsWith('Exporting')) return false;
      await wait(150);
    } while (Date.now() < deadline);
    return false;
  };
  try {
    phase = 'verifying manual Windows cancellation';
    console.log('Step 1: Click Cancel in the Windows export chooser. No file should be written.');
    await openExport();
    if (!await waitForStatus('Cancelled. No changes were made.')) {
      console.error('Expected Cancel in the first native dialog; no acceptance receipt was produced.');
      throw new Error('Unexpected cancellation result.');
    }
    assert.deepEqual((await readdir(dirname(archivePath))).sort(), ['symind-study.sqlite']);
    assert.deepEqual(await readFile(archivePath), original);
    console.log('Windows cancellation receipt: no JSON was created; SQLite was unchanged.');

    phase = 'verifying manual Windows save and reading the export';
    console.log(`Step 2: In the second chooser, select this exact filename and click Save:
${output}`);
    await openExport();
    if (!await waitForStatus('Notes export saved.')) {
      console.error('Save was not verified. Choose only the displayed disposable filename in its temporary folder; other destinations are rejected.');
      throw new Error('Unexpected save result.');
    }
    assert(lstatSync(output).isFile());
    const saved = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(saved.format, 'symind-notes');
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.notes, [fixture]);
    assert.deepEqual(await readFile(archivePath), original);
    await writeFile(join(root, 'windows-manual-export-receipt.json'), JSON.stringify({
      mode: 'windows-staged-manual', cancel: 'no-json-created', save: 'exact-synthetic-note', archive: 'unchanged',
    }), { flag: 'wx', mode: 0o600 });
    console.log('Windows save receipt: exact synthetic note exported; SQLite was unchanged.');
  } finally {
    await preview.close();
  }
}

async function exerciseGtkBackup(root, archivePath, version) {
  assert(process.platform === 'linux' && process.getuid() > 0 && version === '0.0.1');
  app.commandLine.appendSwitch('xdg-portal-required-version', '999');
  app.commandLine.appendSwitch('gtk-version', '3');
  const target = join(dirname(archivePath), 'nativebackup');
  mkdirSync(target, { mode: 0o700 });
  closeSync(openSync(archivePath, 'wx', 0o600));
  const store = openStudyStore(archivePath);
  let fixture;
  try { fixture = store.create({ title, body }); }
  finally { store.close(); }
  const original = await readFile(archivePath);

  phase = 'loading the real GTK backup test window';
  const preview = await openArchiveWindow({ archivePath, disposableBackup: target });
  try {
    const native = preview.window.getNativeWindowHandle();
    assert(native.length === 4 || native.length === 8);
    const parentXid = native.readUInt32LE(0);
    assert(parentXid > 0 && (native.length === 4 || native.readUInt32LE(4) === 0));
    const { webContents } = preview.window;
    const openBackup = () => webContents.executeJavaScript("document.querySelector('[data-command=backup]').click()");
    async function waitForBackupStatus(expected) {
      for (let i = 0; i < 150; i++) {
        const status = await webContents.executeJavaScript("document.querySelector('#archive-status').textContent");
        if (status === expected) return;
        if (!status.startsWith('Backing up')) throw new Error('Unexpected GTK backup completion state.');
        await wait(100);
      }
      throw new Error('Expected GTK backup status did not appear.');
    }
    phase = 'awaiting native GTK backup folder cancellation';
    await writeFile(join(root, 'gtk-cancel-ready'), String(parentXid), { flag: 'wx', mode: 0o600 });
    await openBackup();
    await waitForBackupStatus('Cancelled. No changes were made.');
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual((await readdir(dirname(archivePath))).sort(), ['nativebackup', 'symind-study.sqlite']);
    assert.deepEqual(await readFile(archivePath), original);
    console.log('Real GTK backup folder dialog cancelled without writing a backup.');

    phase = 'awaiting native GTK chosen backup folder and validating its SQLite copy';
    await writeFile(join(root, 'gtk-save-ready'), String(parentXid), { flag: 'wx', mode: 0o600 });
    await openBackup();
    await waitForBackupStatus('Archive backup saved.');
    const children = await readdir(target);
    assert.equal(children.length, 1);
    assert.match(children[0], /^Symind-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[0-9a-f-]{36}$/);
    const backupFile = join(target, children[0], 'symind-study.sqlite');
    assert(lstatSync(backupFile).isFile());
    const copy = openStudyStore(backupFile, { readOnly: true });
    try {
      assert.deepEqual(copy.read(fixture.id), fixture);
      assert.deepEqual(copy.search('metamorphic').map(note => note.id), [fixture.id]);
    } finally { copy.close(); }
    assert.deepEqual((await readdir(dirname(archivePath))).sort(), ['nativebackup', 'symind-study.sqlite']);
    assert.deepEqual(await readFile(archivePath), original);
    console.log('Real GTK backup folder dialog selected the synthetic folder, wrote a dated searchable SQLite copy, and left the original unchanged.');
  } finally {
    await preview.close();
  }
}

async function exerciseGtkRecovery(root, archivePath, version, restoreJson = false) {
  assert(process.platform === 'linux' && process.getuid() > 0 && version === '0.0.1');
  app.commandLine.appendSwitch('xdg-portal-required-version', '999');
  app.commandLine.appendSwitch('gtk-version', '3');
  const fixtures = join(root, 'recovery-fixtures');
  const backupFolder = join(fixtures, 'backup');
  const outputFolder = join(fixtures, 'recovered');
  const sourcePath = restoreJson ? join(fixtures, 'synthetic-notes.json') : join(backupFolder, 'symind-study.sqlite');
  const destination = join(outputFolder, 'native-recovered.sqlite');
  mkdirSync(fixtures, { mode: 0o700 });
  mkdirSync(outputFolder, { mode: 0o700 });

  closeSync(openSync(archivePath, 'wx', 0o600));
  const current = openStudyStore(archivePath);
  let currentNote;
  try { currentNote = current.create({ title, body }); }
  finally { current.close(); }
  const producer = openStudyStore(join(fixtures, 'backup-origin.sqlite'));
  let expected;
  try {
    const note = producer.create({ title: 'Synthetic physics recovery note', body: 'Initial fixture.' });
    expected = producer.update(note.id, note.revision, { title: note.title, body: 'The recovered pendulum study note.' });
    assert(expected);
    if (restoreJson) await writeFile(sourcePath, producer.exportNotes(), { flag: 'wx', mode: 0o600 });
    else producer.backupToNewFolder(backupFolder);
  } finally { producer.close(); }

  assert.deepEqual(await readdir(outputFolder), []);
  const original = await readFile(archivePath);
  const backup = await readFile(sourcePath);
  const kind = restoreJson ? 'JSON' : 'SQLite';
  phase = `loading the real GTK ${kind} recovery test window`;
  const preview = await openArchiveWindow({ archivePath, disposableRecovery: { source: sourcePath, destination } });
  try {
    const native = preview.window.getNativeWindowHandle();
    assert(native.length === 4 || native.length === 8);
    const parentXid = native.readUInt32LE(0);
    assert(parentXid > 0 && (native.length === 4 || native.readUInt32LE(4) === 0));
    const { webContents } = preview.window;
    const open = () => webContents.executeJavaScript(restoreJson ?
      "document.querySelector('[data-command=restore-json]').click()" :
      "document.querySelector('[data-command=restore-sqlite]').click()");
    const waitForRecovery = async expectedStatus => {
      for (let i = 0; i < 200; i++) {
        const status = await webContents.executeJavaScript("document.querySelector('#archive-status').textContent");
        if (status === expectedStatus) return;
        if (!status.startsWith('Recovering')) throw new Error(`Unexpected GTK ${kind} recovery completion state.`);
        await wait(100);
      }
      throw new Error(`Expected GTK ${kind} recovery status did not appear.`);
    };
    if (restoreJson) {
      phase = 'awaiting cancellation in the real GTK JSON source chooser';
      await writeFile(join(root, 'gtk-cancel-ready'), String(parentXid), { flag: 'wx', mode: 0o600 });
      await open();
      await waitForRecovery('Cancelled. No changes were made.');
      assert.deepEqual(await readdir(outputFolder), []);
      assert.deepEqual(await readFile(archivePath), original);
      assert.deepEqual(await readFile(sourcePath), backup);
      console.log('Real GTK JSON source chooser cancelled without changing either input or writing recovery output.');
    }
    phase = `awaiting the real GTK ${kind} source and new recovery destination`;
    await writeFile(join(root, 'gtk-open-ready'), String(parentXid), { flag: 'wx', mode: 0o600 });
    await open();
    await waitForRecovery('Recovered 1 note to a separate archive. Your current archive is unchanged.');
    assert.deepEqual(await readdir(outputFolder), ['native-recovered.sqlite']);
    assert(lstatSync(destination).isFile());
    const restored = openStudyStore(destination, { readOnly: true });
    try {
      assert.deepEqual(restored.read(expected.id), expected);
      assert.deepEqual(restored.search('pendulum').map(note => note.id), [expected.id]);
      assert.equal(restored.read(currentNote.id), null);
      assert.deepEqual(restored.search('metamorphic'), []);
    } finally { restored.close(); }
    assert.deepEqual(await readFile(archivePath), original);
    assert.deepEqual(await readFile(sourcePath), backup);
    console.log(`Real GTK ${kind} source and destination dialogs recovered the exact searchable note to a new SQLite file; both inputs were unchanged.`);
  } finally {
    await preview.close();
  }
}

async function exercise() {
  const root = acceptanceRoot();
  const version = app.getVersion();
  assert.equal(relative(process.resourcesPath, app.getAppPath()), 'app');
  assert(['0.0.1', '0.0.2'].includes(version));
  assertAppImageAcceptance(root, version);
  const profile = join(root, `chromium-${version}`);
  mkdirSync(profile, { mode: 0o700 });
  app.setPath('userData', profile);
  const archivePath = archiveUnder(root);
  if (manualWindows) {
    await exerciseManualWindowsExport(root, archivePath, version);
    return;
  }
  if (process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-export') {
    await exerciseGtkExport(root, archivePath, version);
    return;
  }
  if (process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-backup') {
    await exerciseGtkBackup(root, archivePath, version);
    return;
  }
  if (process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-restore' || process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-restore-json') {
    await exerciseGtkRecovery(root, archivePath, version, process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-restore-json');
    return;
  }
  const backupParent = join(root, 'backup');
  const recoveredPath = join(root, 'restored.sqlite');
  const idRecord = join(root, 'synthetic-note-id');
  if (version === '0.0.1') {
    mkdirSync(backupParent, { mode: 0o700 });
    closeSync(openSync(archivePath, 'wx', 0o600));
    openStudyStore(archivePath).close();
  }

  let pickCount = 0;
  phase = 'loading the bundled trusted panel';
  const preview = await openArchiveWindow({
    archivePath,
    show: false,
    dialogs: {
      async selectFolder() {
        assert.equal(version, '0.0.1');
        pickCount++;
        return backupParent;
      },
      async openFile() {
        assert.equal(version, '0.0.2');
        pickCount++;
        const folders = (await readdir(backupParent)).filter(name => name.startsWith('Symind-backup-'));
        assert.equal(folders.length, 1);
        return join(backupParent, folders[0], 'symind-study.sqlite');
      },
      async saveFile() {
        assert.equal(version, '0.0.2');
        pickCount++;
        return recoveredPath;
      },
    },
  });
  try {
    const { webContents } = preview.window;
    const notes = request => webContents.executeJavaScript(`window.symindNotesPreview.run(${JSON.stringify(request)})`);
    const archive = command => webContents.executeJavaScript(`window.symindArchive.run(${JSON.stringify(command)})`);
    if (version === '0.0.1') {
      phase = 'saving a trial note and backing up through the trusted worker';
      const saved = await notes({ operation: 'create', title, body });
      assert.equal(saved.status, 'complete');
      assert.equal(saved.note.revision, 1);
      assert.deepEqual(await archive('backup'), { status: 'complete' });
      assert.equal(pickCount, 1);
      await writeFile(idRecord, saved.note.id, { flag: 'wx' });
    } else {
      phase = 'reopening and searching the same device-local trial archive';
      const id = readFileSync(idRecord, 'utf8');
      const hit = await notes({ operation: 'search', query: 'metamorphic' });
      assert.equal(hit.status, 'complete');
      assert.deepEqual(hit.notes.map(note => [note.id, note.title]), [[id, title]]);
      assert.deepEqual(await notes({ operation: 'read', id }), {
        status: 'complete',
        note: { ...hit.notes[0], body, revision: 1 },
      });
      phase = 'restoring the backup into a separate fresh archive through the worker';
      assert.deepEqual(await archive('restore-sqlite'), { status: 'complete', count: 1 });
      assert.equal(pickCount, 2);
      const restored = openStudyStore(recoveredPath, { readOnly: true });
      try {
        assert.equal(restored.read(id).body, body);
        assert.equal(restored.read(id).revision, 1);
        assert.deepEqual(restored.search('metamorphic').map(note => note.id), [id]);
      } finally { restored.close(); }
    }
  } finally {
    phase = 'revoking and draining the bundled host';
    await preview.close();
  }
  console.log(`Staged desktop acceptance ${version} passed.`);
}

// ESM must finish evaluating before Electron emits ready.
void exercise().then(() => {
  clearTimeout(watchdog);
  app.exit(0);
}, () => {
  console.error(`Staged desktop acceptance failed while ${phase}.`);
  clearTimeout(watchdog);
  app.exit(1);
});
