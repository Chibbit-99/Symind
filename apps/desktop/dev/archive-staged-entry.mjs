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
let phase = 'validating disposable acceptance profile';
const watchdog = setTimeout(() => {
  console.error(`Staged desktop acceptance timed out while ${phase}.`);
  app.exit(1);
}, process.env.SYMIND_NATIVE_DIALOG_MODE === 'windows-export' ? 50_000 : 30_000);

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

async function exerciseNativeExport(root, archivePath, version, backend) {
  assert(version === '0.0.1');
  const gtk = backend === 'gtk';
  if (gtk) {
    assert(process.platform === 'linux' && process.getuid() > 0);
    // This specifically tests the real GTK fallback, not portal or KDE.
    app.commandLine.appendSwitch('xdg-portal-required-version', '999');
    app.commandLine.appendSwitch('gtk-version', '3');
  } else {
    assert(backend === 'windows' && process.platform === 'win32');
  }
  const label = gtk ? 'GTK' : 'Windows';
  closeSync(openSync(archivePath, 'wx', 0o600));
  const store = openStudyStore(archivePath);
  let fixture;
  try { fixture = store.create({ title, body }); }
  finally { store.close(); }
  const original = await readFile(archivePath);
  phase = `loading the real ${label} export test window`;
  // Deliberately do not supply the injected dialogs used by staged QA.
  const preview = await openArchiveWindow({ archivePath });
  try {
    const { webContents } = preview.window;
    // Electron can replace the native window title with the page title. Use
    // the actual X11 window or Windows HWND, not the constructor label.
    const handle = preview.window.getNativeWindowHandle();
    assert(handle.length === 4 || handle.length === 8);
    const parentHandle = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE(0));
    assert(parentHandle > 0);
    if (gtk) assert(parentHandle <= 0xffffffffn);
    const parent = String(parentHandle);
    const exportButton = "document.querySelector('[data-command=export]').click()";
    const waitForStatus = async expected => {
      for (let i = 0; i < 170; i++) {
        if (await webContents.executeJavaScript("document.querySelector('#archive-status').textContent") === expected) return;
        await wait(100);
      }
      throw new Error('Expected archive action status did not appear.');
    };
    phase = `awaiting native ${label} save dialog cancellation`;
    await writeFile(join(root, `${backend}-cancel-ready`), parent, { flag: 'wx', mode: 0o600 });
    console.log(`Opening the real ${label} export chooser for cancellation.`);
    await webContents.executeJavaScript(exportButton);
    await waitForStatus('Cancelled. No changes were made.');
    assert.deepEqual((await readdir(dirname(archivePath))).sort(), ['symind-study.sqlite']);
    assert.deepEqual(await readFile(archivePath), original);
    console.log(`Real ${label} save dialog cancelled without writing an export.`);

    phase = `awaiting native ${label} save dialog acceptance`;
    await writeFile(join(root, `${backend}-save-ready`), parent, { flag: 'wx', mode: 0o600 });
    console.log(`Reopening the real ${label} export chooser for saving.`);
    await webContents.executeJavaScript(exportButton);
    await waitForStatus('Notes export saved.');
    const exportPath = join(dirname(archivePath), 'nativechooser.json');
    assert(lstatSync(exportPath).isFile());
    const saved = JSON.parse(await readFile(exportPath, 'utf8'));
    assert.equal(saved.format, 'symind-notes');
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.notes, [fixture]);
    assert.deepEqual(await readFile(archivePath), original);
    console.log(`Real ${label} save dialog wrote the named synthetic export without changing the archive.`);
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
  if (process.env.SYMIND_NATIVE_DIALOG_MODE === 'gtk-export') {
    await exerciseNativeExport(root, archivePath, version, 'gtk');
    return;
  }
  if (process.env.SYMIND_NATIVE_DIALOG_MODE === 'windows-export') {
    await exerciseNativeExport(root, archivePath, version, 'windows');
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
