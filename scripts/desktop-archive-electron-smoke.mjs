// Entry point for the pinned external runtime, not part of the default web build.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { app, BrowserWindow } from 'electron';
import { archivePreload, openArchiveWindow } from '../apps/desktop/dev/archive-window.mjs';
import { ARCHIVE_PANEL_URL } from '../apps/desktop/src/archive-host.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

app.on('window-all-closed', () => {});

const watchdog = setTimeout(() => {
  console.error('Timed out in the desktop archive native-window smoke.');
  app.exit(1);
}, 25_000);

const folder = mkdtempSync(join(tmpdir(), 'symind-archive-electron-'));
let preview;
let foreign;
let code = 0;

try {
  const profile = join(folder, 'chromium-profile');
  mkdirSync(profile);
  app.setPath('userData', profile);
  const archivePath = join(folder, 'synthetic.sqlite');
  const original = openStudyStore(archivePath);
  let note = null;
  try { note = original.create({ title: 'Synthetic astronomy note', body: 'Local archive fixture.' }); }
  finally { original.close(); }

  let dialogs = 0;
  preview = await openArchiveWindow({
    archivePath,
    dialogs: {
      async selectFolder() { dialogs++; return folder; },
      async openFile() { throw new Error('Unexpected dialog.'); },
      async saveFile() { throw new Error('Unexpected dialog.'); },
    },
  });
  const { window } = preview;
  const contents = window.webContents;
  assert.equal(window.isVisible(), true);
  const exposed = await contents.executeJavaScript(`({
    archive: Object.keys(globalThis.symindArchive ?? {}),
    node: [typeof globalThis.require, typeof globalThis.process],
    ready: document.getElementById('archive-status').textContent,
  })`);
  assert.deepEqual(exposed.archive, ['run']);
  assert.deepEqual(exposed.node, ['undefined', 'undefined']);
  assert.match(exposed.ready, /^Ready/);
  assert.deepEqual(await contents.executeJavaScript("window.symindArchive.run({command: 'backup', path: '/not/allowed'})"), { status: 'unsupported' });
  assert.equal(dialogs, 0);

  // Even a second native window given the same app URL and preload cannot
  // invoke the archive operation, because its native WebContents is different.
  foreign = new BrowserWindow({
    show: false,
    webPreferences: {
      session: contents.session, preload: archivePreload, sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  await foreign.loadURL(ARCHIVE_PANEL_URL);
  assert.deepEqual(await foreign.webContents.executeJavaScript("window.symindArchive.run('backup')"), { status: 'denied' });
  assert.equal(dialogs, 0);

  assert.equal(await contents.executeJavaScript("window.open('https://example.invalid/') === null"), true);
  assert.equal(await contents.executeJavaScript("fetch('https://example.invalid/').then(() => false, () => true)"), true);
  assert.equal(await contents.executeJavaScript("navigator.permissions.query({name: 'geolocation'}).then(result => result.state)"), 'denied');
  await contents.executeJavaScript("document.querySelector('[data-command=backup]').click()");
  for (let step = 0; step < 60; step++) {
    const status = await contents.executeJavaScript("document.getElementById('archive-status').textContent");
    if (status === 'Archive backup saved.') break;
    await wait(100);
  }
  assert.equal(await contents.executeJavaScript("document.getElementById('archive-status').textContent"), 'Archive backup saved.');
  assert.equal(dialogs, 1);
  const copyName = (await readdir(folder)).find(name => name.startsWith('Symind-backup-'));
  assert(copyName);
  const copy = openStudyStore(join(folder, copyName, 'symind-study.sqlite'), { readOnly: true });
  try { assert.deepEqual(copy.read(note.id), note); }
  finally { copy.close(); }

  await contents.executeJavaScript("location.hash = '#changed'; undefined");
  assert.deepEqual(await contents.executeJavaScript("window.symindArchive.run('backup')"), { status: 'denied' });
  assert.equal(dialogs, 1);
  console.log('Electron development archive smoke: native window, local SQLite backup, no external navigation, and rejected foreign/stale IPC.');
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  foreign?.destroy();
  preview?.window.destroy();
  await preview?.closed;
  clearTimeout(watchdog);
  try { await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
  catch { console.warn('The runtime still holds its disposable development profile open.'); }
  app.exit(code);
}
