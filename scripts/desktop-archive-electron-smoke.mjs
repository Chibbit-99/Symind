// Entry point for the pinned external runtime, not part of the default web build.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { app, BrowserWindow, ipcMain } from 'electron';
import { archivePreload, openArchiveWindow } from '../apps/desktop/dev/archive-window.mjs';
import { ARCHIVE_PANEL_URL } from '../apps/desktop/src/archive-host.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

app.on('window-all-closed', () => {});

let phase = 'initializing disposable profile';
function progress(stage) {
  phase = stage;
  console.log(`Desktop archive smoke: ${stage}.`);
}
const watchdog = setTimeout(() => {
  console.error(`Desktop archive smoke timed out while ${phase}.`);
  app.exit(1);
}, 25_000);

async function runSmoke() {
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
    let portableDestinationDialogs = 0;
    let portableSourceDialogs = 0;
    let portableMode = 'unchanged';
    let backupCheckSource = null;
    let backupCheckDialogs = 0;
    const portableJson = join(folder, 'disposable-export.json');
    const portableOutput = join(folder, 'disposable-recovered.sqlite');
    const invalidJson = join(folder, 'not-a-notes-export.json');
    let bridgeInvocations = 0;
    let holdNextPreviewRead;
    let holdNextPreviewUpdate;
    const registerHandler = ipcMain.handle;
    ipcMain.handle = function (channel, listener) {
      return registerHandler.call(this, channel, async (event, ...args) => {
        bridgeInvocations++;
        if (holdNextPreviewRead && channel === 'symind:notes:run' && args[0]?.operation === 'read') {
          const hold = holdNextPreviewRead;
          holdNextPreviewRead = undefined;
          const outcome = await listener(event, ...args);
          hold.arrived.resolve(args[0]);
          await hold.release.promise;
          return outcome;
        }
        if (holdNextPreviewUpdate && channel === 'symind:notes:run' && args[0]?.operation === 'update') {
          const hold = holdNextPreviewUpdate;
          holdNextPreviewUpdate = undefined;
          const outcome = await listener(event, ...args);
          hold.arrived.resolve(outcome);
          await hold.release.promise;
          return outcome;
        }
        return listener(event, ...args);
      });
    };
    try {
      preview = await openArchiveWindow({
        archivePath, progress,
        dialogs: {
          async selectFolder() { dialogs++; return folder; },
          async openFile({ extensions, title }) {
            if (title === 'Check a closed, detached Symind SQLite backup') {
              assert.deepEqual(extensions, ['sqlite', 'sqlite3', 'db']);
              backupCheckDialogs++;
              return backupCheckSource;
            }
            assert.deepEqual(extensions, ['json']);
            portableSourceDialogs++;
            return portableMode === 'invalid' ? invalidJson : portableJson;
          },
          async saveFile({ suggestedName }) {
            portableDestinationDialogs++;
            if (suggestedName === 'symind-notes.json') return portableJson;
            assert.equal(suggestedName, 'symind-recovered.sqlite');
            if (portableMode === 'cancel') return null;
            if (portableMode === 'changed') {
              // Same JSON meaning, different bytes while the destination dialog is open.
              await writeFile(portableJson, (await readFile(portableJson, 'utf8')) + '\n');
            }
            return portableOutput;
          },
        },
      });
    } finally { ipcMain.handle = registerHandler; }
    const { window } = preview;
    const contents = window.webContents;
    progress('checking preload isolation and command shape');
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
    progress('checking a second native window has no archive access');
    foreign = new BrowserWindow({
      show: false,
      webPreferences: {
        session: contents.session, preload: archivePreload, sandbox: true, contextIsolation: true, nodeIntegration: false,
      },
    });
    await foreign.loadURL(ARCHIVE_PANEL_URL);
    assert.deepEqual(await foreign.webContents.executeJavaScript("window.symindArchive.run('backup')"), { status: 'denied' });
    assert.deepEqual(await foreign.webContents.executeJavaScript("window.symindNotesPreview.run({operation:'list'})"), { status: 'denied' });
    assert.deepEqual(await foreign.webContents.executeJavaScript(
      `window.symindNotesPreview.run(${JSON.stringify({ operation: 'remove', id: note.id, revision: note.revision })})`,
    ), { status: 'denied' });
    assert.equal(dialogs, 0);

    progress('saving and finding plain-text notes in the native preview');
    const title = 'Synthetic physics note';
    const body = '<img src="https://example.invalid/"> Momentum in collisions.';
    assert.deepEqual(await contents.executeJavaScript("window.symindNotesPreview.run({operation:'list',path:'/not/allowed'})"), { status: 'invalid' });
    async function expectNotesStatus(expected, client = contents) {
      const notesStatus = () => client.executeJavaScript("document.querySelector('#notes-status').textContent");
      for (let step = 0; step < 60; step++) {
        if (await notesStatus() === expected) return;
        await wait(100);
      }
      assert.equal(await notesStatus(), expected);
    }
    await contents.executeJavaScript(`
      document.querySelector('#note-title').value = ${JSON.stringify(title)};
      document.querySelector('#note-body').value = ${JSON.stringify(body)};
      document.querySelector('#note-create button').click();
    `);
    await expectNotesStatus('Trial note saved.');
    const beforeClosingCreated = bridgeInvocations;
    await contents.executeJavaScript("document.querySelector('#note-close').click()");
    await expectNotesStatus('Trial note closed.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-detail').hidden,
      document.querySelector('#note-detail-title').textContent,
      document.querySelector('#note-detail-body').textContent,
      document.activeElement.id,
    ]`), [true, '', '', 'note-list']);
    assert.equal(bridgeInvocations, beforeClosingCreated, 'Closing a new note without a result opener is local.');
    await contents.executeJavaScript("document.querySelector('#note-list').click()");
    await expectNotesStatus('Showing 2 notes.');
    await contents.executeJavaScript(`
      document.querySelector('#note-query').value = 'momentum';
      document.querySelector('#note-search button[type=submit]').click();
    `);
    await expectNotesStatus('Showing 1 note.');
    assert.equal(await contents.executeJavaScript("document.querySelector('#notes-results button').textContent"), title);
    await contents.executeJavaScript("document.querySelector('#notes-results button').click()");
    await expectNotesStatus('Note opened.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-detail-body').textContent,
      document.querySelector('#note-detail-body img') === null,
      document.activeElement.id,
    ]`), [body, true, 'note-detail']);

    progress('reviewing an edit conflict without losing the trial draft');
    const draft = 'Momentum in collisions. Edited conservation practice.';
    const concurrentText = 'Momentum in collisions. Another revision of the fixture.';
    await contents.executeJavaScript(`
      document.querySelector('#note-edit').click();
      document.querySelector('#note-edit-body').value = ${JSON.stringify(draft)};
    `);
    const concurrentStore = openStudyStore(archivePath);
    let createdId;
    try {
      const [entry] = concurrentStore.search('momentum');
      createdId = entry.id;
      const stored = concurrentStore.read(createdId);
      assert(concurrentStore.update(stored.id, stored.revision, { title, body: concurrentText }));
    } finally { concurrentStore.close(); }
    await contents.executeJavaScript("document.querySelector('#note-edit-save').click()");
    await expectNotesStatus('Could not save: review the latest version first.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-edit-body').value,
      document.querySelector('#note-edit-save').disabled,
    ]`), [draft, true]);
    await contents.executeJavaScript("document.querySelector('#note-review').click()");
    await expectNotesStatus('Latest saved version shown below your draft. Your draft is unchanged.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-edit-body').value,
      document.querySelector('#note-latest-body').textContent,
      document.querySelector('#note-edit-save').disabled,
    ]`), [draft, concurrentText, true]);
    await contents.executeJavaScript("document.querySelector('#note-use-latest').click()");
    await expectNotesStatus('Latest revision selected. Your draft is unchanged. Save when ready.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-latest-title').textContent,
      document.querySelector('#note-latest-body').textContent,
    ]`), ['', ''], 'The dismissed comparison no longer retains its contents in the DOM.');
    const beforeExplicitSave = openStudyStore(archivePath, { readOnly: true });
    try { assert.equal(beforeExplicitSave.read(createdId).body, concurrentText); }
    finally { beforeExplicitSave.close(); }
    await contents.executeJavaScript("document.querySelector('#note-edit-save').click()");
    await expectNotesStatus('Changes saved.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.querySelector('#note-detail-body').textContent,
      document.querySelector('#note-edit-form').hidden,
    ]`), [draft, true]);

    progress('checking blocked navigation, network and permissions');
    assert.equal(await contents.executeJavaScript("window.open('https://example.invalid/') === null"), true);
    assert.equal(await contents.executeJavaScript("fetch('https://example.invalid/').then(() => false, () => true)"), true);
    assert.equal(await contents.executeJavaScript("navigator.permissions.query({name: 'geolocation'}).then(result => result.state)"), 'denied');
    progress('backing up a synthetic SQLite archive');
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
    try {
      assert.deepEqual(copy.read(note.id), note);
      const saved = copy.search('momentum');
      assert.equal(saved.length, 1);
      assert.equal(copy.read(saved[0].id).id, createdId);
      assert.equal(copy.read(saved[0].id).revision, 3);
      assert.equal(copy.read(saved[0].id).body, draft);
    }
    finally { copy.close(); }

    progress('checking portable JSON prevalidation in the trusted disposable window');
    const clickArchive = async (command, expected) => {
      await contents.executeJavaScript(`document.querySelector('[data-command="${command}"]').click()`);
      for (let step = 0; step < 60; step++) {
        if (await contents.executeJavaScript("document.getElementById('archive-status').textContent") === expected) return;
        await wait(100);
      }
      assert.equal(await contents.executeJavaScript("document.getElementById('archive-status').textContent"), expected);
    };
    progress('checking a detached SQLite backup without writing or selecting a destination');
    const detachedBackup = join(folder, copyName, 'symind-study.sqlite');
    const beforeVerify = await Promise.all([readFile(detachedBackup), readFile(archivePath)]);
    const treeBeforeVerify = (await readdir(folder, { recursive: true })).sort();
    const badBackup = 'Could not verify a detached Symind SQLite backup. Choose a closed copy separate from the current archive. No files were changed.';
    assert.deepEqual(await foreign.webContents.executeJavaScript("window.symindArchive.run('verify-backup')"), { status: 'denied' });
    assert.deepEqual(await contents.executeJavaScript("window.symindArchive.run({command: 'verify-backup', path: '/not/allowed'})"), { status: 'unsupported' });
    assert.equal(backupCheckDialogs, 0);
    await clickArchive('verify-backup', 'Cancelled. No changes were made.');
    backupCheckSource = archivePath;
    await clickArchive('verify-backup', badBackup);
    backupCheckSource = detachedBackup;
    await clickArchive('verify-backup', 'Detached backup is readable: 2 notes. No files were changed. This does not confirm its origin or test search or recovery.');
    assert.equal(backupCheckDialogs, 3);
    assert.equal(portableDestinationDialogs, 0);
    assert.equal(dialogs, 1, 'No new backup folder may be requested by verification.');
    assert.deepEqual((await readdir(folder, { recursive: true })).sort(), treeBeforeVerify);
    assert.deepEqual(await Promise.all([readFile(detachedBackup), readFile(archivePath)]), beforeVerify);

    assert.deepEqual(await contents.executeJavaScript("window.symindArchive.run('validate-restore-json')"), { status: 'unsupported' });
    assert.equal(portableSourceDialogs, 0);
    const currentBeforePortable = await readFile(archivePath);
    await clickArchive('export', 'Notes export saved.');
    const exported = await readFile(portableJson, 'utf8');
    assert.equal(portableDestinationDialogs, 1);

    await writeFile(invalidJson, '{"title":"not a Symind export"}');
    portableMode = 'invalid';
    await clickArchive('restore-json', 'Choose a valid Symind notes JSON export of at most 16 MiB. No new archive was created.');
    assert.equal(portableDestinationDialogs, 1, 'An invalid source must not open a destination dialog.');
    portableMode = 'cancel';
    await clickArchive('restore-json', 'Cancelled. No changes were made.');
    portableMode = 'changed';
    await clickArchive('restore-json', 'The selected JSON changed or could not be read again. Choose it again. No new archive was created.');
    assert.equal((await readdir(folder)).includes('disposable-recovered.sqlite'), false);
    assert.equal(await readFile(portableJson, 'utf8'), exported + '\n');

    await writeFile(portableJson, exported);
    portableMode = 'unchanged';
    await clickArchive('restore-json', 'Recovered 2 notes to a separate archive. Your current archive is unchanged.');
    assert.equal(portableSourceDialogs, 4);
    assert.equal(portableDestinationDialogs, 4);
    const recoveredPortable = openStudyStore(portableOutput, { readOnly: true });
    try {
      assert.deepEqual(recoveredPortable.read(note.id), note);
      const recoveredEdit = recoveredPortable.read(createdId);
      assert.equal(recoveredEdit.revision, 3);
      assert.equal(recoveredEdit.body, draft);
      assert.deepEqual(recoveredPortable.search('momentum').map(row => row.id), [createdId]);
    } finally { recoveredPortable.close(); }
    assert.deepEqual(await readFile(archivePath), currentBeforePortable);
    assert.equal(await readFile(portableJson, 'utf8'), exported);
    console.log('Portable JSON: real trusted Electron button, IPC, worker and SQLite; disposable injected selectors, not native chooser acceptance.');

    progress('reviewing trial note removal with drafts and a newer revision');
    const unsavedCreate = 'Synthetic unsaved new title';
    const unsavedEdit = 'Synthetic unsaved current edit';
    assert.deepEqual(await contents.executeJavaScript(`
      document.querySelector('#note-title').value = ${JSON.stringify(unsavedCreate)};
      document.querySelector('#note-edit').click();
      document.querySelector('#note-edit-body').value = ${JSON.stringify(unsavedEdit)};
      document.querySelector('#note-remove').click();
      [
        document.querySelector('#note-remove-review').hidden,
        document.querySelector('#note-edit-body').value,
      ]
    `), [true, unsavedEdit]);
    await contents.executeJavaScript("document.querySelector('#note-edit-cancel').click()");
    await expectNotesStatus('Draft discarded.');
    await contents.executeJavaScript("document.querySelector('#note-remove').click()");
    await expectNotesStatus('Review the saved trial note before removing it.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.activeElement.id,
      document.querySelector('#note-remove-title').textContent,
      document.querySelector('#note-title').value,
    ]`), ['note-remove-cancel', title, unsavedCreate]);
    await contents.executeJavaScript("document.querySelector('#note-remove-cancel').click()");
    await expectNotesStatus('Removal canceled. No note was removed.');
    assert.equal(await contents.executeJavaScript("document.activeElement.id"), 'note-remove');

    await contents.executeJavaScript("document.querySelector('#note-remove').click()");
    await expectNotesStatus('Review the saved trial note before removing it.');
    const newerBody = 'Momentum in collisions. A concurrent saved trial note.';
    const updater = openStudyStore(archivePath);
    try {
      const current = updater.read(createdId);
      assert.equal(current.revision, 3);
      assert(updater.update(createdId, current.revision, { title, body: newerBody }));
    } finally { updater.close(); }
    await contents.executeJavaScript("document.querySelector('#note-remove-confirm').click()");
    await expectNotesStatus('The trial note changed or is no longer available. Nothing was removed. Open it before reviewing removal again.');
    const checkNewer = openStudyStore(archivePath, { readOnly: true });
    try { assert.equal(checkNewer.read(createdId).body, newerBody); }
    finally { checkNewer.close(); }
    await contents.executeJavaScript("document.querySelector('#note-search button[type=submit]').click()");
    await expectNotesStatus('Showing 1 note.');
    await contents.executeJavaScript("document.querySelector('#notes-results button').click()");
    await expectNotesStatus('Note opened.');
    await contents.executeJavaScript("document.querySelector('#note-remove').click()");
    await expectNotesStatus('Review the saved trial note before removing it.');
    await contents.executeJavaScript("document.querySelector('#note-remove-confirm').click()");
    await expectNotesStatus('Reviewed trial note removed.');
    assert.deepEqual(await contents.executeJavaScript(`[
      document.activeElement.id,
      document.querySelector('#note-detail').hidden,
      document.querySelector('#note-detail-body').textContent,
      document.querySelector('#note-title').value,
      document.querySelectorAll('#notes-results button').length,
    ]`), ['note-list', true, '', unsavedCreate, 0]);
    const afterRemoval = openStudyStore(archivePath, { readOnly: true });
    try {
      assert.equal(afterRemoval.read(createdId), null);
      assert.deepEqual(afterRemoval.search('momentum'), []);
      assert.deepEqual(afterRemoval.read(note.id), note);
    } finally { afterRemoval.close(); }
    const earlierBackup = openStudyStore(join(folder, copyName, 'symind-study.sqlite'), { readOnly: true });
    try { assert.equal(earlierBackup.read(createdId).revision, 3); }
    finally { earlierBackup.close(); }

    // Use Chromium's real composition pipeline, not DOM-dispatched events.
    // CDP commits text, not an OS candidate window's Enter key.
    const debuggerClient = contents.debugger;
    const inNotes = async source => contents.executeJavaScript(source);
    const readArchive = callback => {
      const store = openStudyStore(archivePath, { readOnly: true });
      try { return callback(store); }
      finally { store.close(); }
    };
    const beginCompositionProbe = async field => inNotes(`(() => {
      window.notesCompositionProbe?.controller.abort();
      const controller = new AbortController();
      const field = document.getElementById(${JSON.stringify(field)});
      field.focus();
      field.select();
      const events = [];
      const probe = { controller, field, events, submits: 0 };
      window.notesCompositionProbe = probe;
      for (const name of ['compositionstart', 'compositionupdate', 'compositionend']) {
        field.addEventListener(name, event => events.push([event.type, event.isTrusted]),
          { signal: controller.signal });
      }
      field.form.addEventListener('submit', () => probe.submits++, { signal: controller.signal });
    })()`);
    const compositionState = () => inNotes(`(() => {
      const { field, events, submits } = window.notesCompositionProbe;
      return { field: field.id, focused: document.activeElement === field, value: field.value, events, submits,
        busy: document.getElementById('notes-preview').hasAttribute('aria-busy'),
        status: document.getElementById('notes-status').textContent,
        results: document.getElementById('notes-results').textContent };
    })()`);
    function reportCompositionState(path, state, expectedValue, before) {
      const counts = ['compositionstart', 'compositionupdate', 'compositionend']
        .map(name => state.events.filter(([eventName]) => eventName === name).length);
      const firstIsStart = state.events[0]?.[0] === 'compositionstart';
      const lastIsEnd = state.events.at(-1)?.[0] === 'compositionend';
      console.log(`Chromium composition ${path}: focus=${state.focused}, value=${state.value === expectedValue}, ` +
        `events=${counts.join('/')}, trusted=${state.events.every(([, trusted]) => trusted)}, ` +
        `first-start=${firstIsStart}, last-end=${lastIsEnd}, submits=${state.submits}, busy=${state.busy}, ` +
        `status-unchanged=${state.status === before.status}, results-unchanged=${state.results === before.results}.`);
    }
    async function composeWithoutSubmission(field, candidate, committed) {
      await beginCompositionProbe(field);
      const before = await compositionState();
      console.log(`Chromium composition initial focus: ${before.focused}.`);
      assert.equal(before.focused, true);
      await debuggerClient.sendCommand('Input.imeSetComposition', {
        text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length,
      });
      const candidateState = await compositionState();
      reportCompositionState('candidate', candidateState, candidate, before);
      assert.deepEqual(candidateState, {
        ...before, value: candidate,
        events: [['compositionstart', true], ['compositionupdate', true]],
      });
      await debuggerClient.sendCommand('Input.insertText', { text: committed });
      const after = await compositionState();
      reportCompositionState('commit', after, committed, before);
      assert.equal(after.field, field);
      assert.equal(after.focused, true);
      assert.equal(after.value, committed);
      assert.equal(after.submits, 0);
      assert.equal(after.busy, false);
      assert.equal(after.status, before.status);
      assert.equal(after.results, before.results);
      // The CDP text commit can add an untrusted event. Check the observed
      // update/end sequence, not native OS IME trust semantics for that suffix.
      assert.deepEqual(after.events.slice(0, 2), candidateState.events);
      assert.deepEqual(after.events.slice(2).map(([name]) => name),
        ['compositionupdate', 'compositionend']);
    }
    async function pressEnter(modifiers = 0, client = debuggerClient) {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers };
      await client.sendCommand('Input.dispatchKeyEvent', {
        ...key, type: 'keyDown', text: '\r', unmodifiedText: '\r',
      });
      await client.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
    async function pressEscape(modifiers = 0) {
      const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, modifiers };
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
    async function deliberateEnter(expected) {
      await pressEnter();
      await expectNotesStatus(expected);
      const { submits } = await compositionState();
      console.log(`Chromium composition explicit Enter: submits=${submits}.`);
      assert.equal(submits, 1);
    }

    debuggerClient.attach('1.3');
    try {
      const firstTitle = '天文学';
      const updatedTitle = '物理学';
      const initialCount = readArchive(store => store.list().length);
      progress('checking Chromium composition in the trial note title');
      await composeWithoutSubmission('note-title', 'てんもんがく', firstTitle);
      const unchangedCount = readArchive(store => store.list().length) === initialCount;
      console.log(`Chromium composition create check: SQLite count unchanged=${unchangedCount}.`);
      assert(unchangedCount);
      await deliberateEnter('Trial note saved.');
      const [imeNote] = readArchive(store => store.search(firstTitle));
      console.log(`Chromium composition create check: saved SQLite title matches=${imeNote?.title === firstTitle}.`);
      assert.equal(imeNote?.title, firstTitle);
      assert.equal(readArchive(store => store.list().length), initialCount + 1);

      progress('checking Chromium composition in the trial note editor');
      const initialRevision = readArchive(store => store.read(imeNote.id).revision);
      await inNotes("document.getElementById('note-edit').click()");
      await composeWithoutSubmission('note-edit-title', 'ぶつりがく', updatedTitle);
      assert.equal(readArchive(store => store.read(imeNote.id).revision), initialRevision);
      await deliberateEnter('Changes saved.');
      const savedImeNote = readArchive(store => store.read(imeNote.id));
      assert.equal(savedImeNote.title, updatedTitle);
      assert.equal(savedImeNote.revision, initialRevision + 1);

      progress('checking Chromium composition in trial note search');
      await composeWithoutSubmission('note-query', 'ぶつりがく', updatedTitle);
      await deliberateEnter('Showing 1 note.');
      assert.equal(await inNotes("document.querySelector('#notes-results button').textContent"), updatedTitle);
      assert.deepEqual(readArchive(store => store.read(imeNote.id)), savedImeNote);
      console.log('Chromium composition commits retained focus and did not submit. Separate Enter saved, edited and searched. OS IME not tested.');

      progress('browsing notes older than the newest 30 without removing drafts');
      const olderNotes = openStudyStore(archivePath);
      try {
        for (let i = 1; i <= 61; i++) olderNotes.create({
          title: `Synthetic browse note ${i}`, body: 'Older note body stays out of the list.',
        }, i);
      } finally { olderNotes.close(); }
      await inNotes(`
        document.querySelector('#note-title').value = ${JSON.stringify(unsavedCreate)};
        document.querySelector('#note-list').click();
      `);
      await expectNotesStatus('Showing 30 notes.');
      const visibleTitles = () => inNotes("Array.from(document.querySelectorAll('#notes-results button'), button => button.textContent)");
      const enterOn = async selector => {
        await inNotes(`document.querySelector(${JSON.stringify(selector)}).focus(); undefined;`);
        await pressEnter();
      };
      const topTitles = await visibleTitles();
      assert.equal(topTitles.includes('Synthetic browse note 1'), false);
      assert.equal(await inNotes("document.querySelector('#notes-previous').disabled"), true);
      await enterOn('#notes-next');
      await expectNotesStatus('Showing 30 notes.');
      assert.notDeepEqual(await visibleTitles(), topTitles);
      await enterOn('#notes-next');
      await expectNotesStatus('Showing 3 notes.');
      assert.deepEqual(await visibleTitles(), ['Synthetic browse note 3', 'Synthetic browse note 2', 'Synthetic browse note 1']);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#notes-next').disabled,
        document.activeElement.id,
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-title').value,
      ]`), [true, 'notes-restart', true, unsavedCreate]);
      await enterOn('#notes-results li:last-child button');
      await expectNotesStatus('Note opened.');
      assert.equal(await inNotes("document.querySelector('#note-detail-body').textContent"), 'Older note body stays out of the list.');
      await inNotes(`
        document.querySelector('#note-edit').click();
        document.querySelector('#note-edit-body').value = ${JSON.stringify(unsavedEdit)};
      `);
      await enterOn('#notes-previous');
      await expectNotesStatus('Showing 30 notes.');
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-title').value,
      ]`), [false, unsavedEdit, unsavedCreate]);
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Save or discard this draft before opening another note.');
      await enterOn('#notes-previous');
      await expectNotesStatus('Showing 30 notes.');
      assert.deepEqual(await visibleTitles(), topTitles);
      assert.equal(await inNotes("document.activeElement.id"), 'notes-restart');

      progress('finding trial notes by the device last-edited date');
      const selectedDate = '2027-03-14';
      const [dayStart, dayEnd] = await inNotes('[new Date(2027, 2, 14).getTime(), new Date(2027, 2, 15).getTime()]');
      const dated = openStudyStore(archivePath);
      try {
        dated.create({ title: 'Synthetic note before selected date', body: 'Outside the date.' }, dayStart - 1);
        for (let i = 1; i <= 34; i++) dated.create({
          title: `Synthetic dated note ${i}`, body: 'Visible only after opening the dated note.',
        }, dayStart + i - 1);
        dated.create({ title: 'Synthetic note after selected date', body: 'Outside the date.' }, dayEnd);
      } finally { dated.close(); }
      const archiveBefore = await readFile(archivePath);
      await inNotes(`document.querySelector('#note-day').value = ${JSON.stringify(selectedDate)}; undefined;`);
      await enterOn('#note-day-submit');
      await expectNotesStatus(`Showing 30 notes last edited on ${selectedDate}.`);
      const datedTop = await visibleTitles();
      assert.equal(datedTop.length, 30);
      assert.equal(datedTop[0], 'Synthetic dated note 34');
      assert.equal(datedTop.at(-1), 'Synthetic dated note 5');
      assert.equal(await inNotes("document.querySelector('#notes-results').textContent.includes('Visible only after opening')"), false);
      await enterOn('#notes-next');
      await expectNotesStatus(`Showing 4 notes last edited on ${selectedDate}.`);
      assert.deepEqual(await visibleTitles(), ['Synthetic dated note 4', 'Synthetic dated note 3', 'Synthetic dated note 2', 'Synthetic dated note 1']);
      await enterOn('#notes-previous');
      await expectNotesStatus(`Showing 30 notes last edited on ${selectedDate}.`);
      assert.deepEqual(await visibleTitles(), datedTop);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-title').value,
      ]`), [false, unsavedEdit, unsavedCreate]);


      progress('searching trial note text within the selected last-edited date');
      const toggleSearchDay = async () => {
        await inNotes("document.querySelector('#note-search-in-day').focus(); undefined;");
        const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...space, type: 'keyDown' });
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...space, type: 'keyUp' });
      };
      assert.equal(await inNotes("document.querySelector('#note-search-in-day').checked"), false);
      await toggleSearchDay();
      assert.equal(await inNotes("document.querySelector('#note-search-in-day').checked"), true);
      await inNotes(`
        document.querySelector('#note-day').value = '';
        document.querySelector('#note-query').value = 'opening';
        undefined;
      `);
      const beforeInvalidDaySearch = bridgeInvocations;
      await enterOn('#note-query');
      await expectNotesStatus('Choose a valid last-edited date to limit text search.');
      assert.equal(await inNotes("document.activeElement.id"), 'note-day');
      assert.equal(bridgeInvocations, beforeInvalidDaySearch, 'A missing date must not invoke a global search.');

      await inNotes(`document.querySelector('#note-day').value = ${JSON.stringify(selectedDate)}; undefined;`);
      await enterOn('#note-query');
      await expectNotesStatus(`Showing 30 matching notes last edited on ${selectedDate}.`);
      assert.deepEqual(await visibleTitles(), datedTop);
      assert.equal(await inNotes("document.querySelector('#notes-pages').hidden"), true);
      assert.equal(await inNotes("document.querySelector('#notes-results').textContent.includes('Visible only after opening')"), false);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-title').value,
      ]`), [false, unsavedEdit, unsavedCreate]);

      await inNotes("document.querySelector('#note-query').value = 'outside'; undefined;");
      await enterOn('#note-query');
      await expectNotesStatus(`No matching notes last edited on ${selectedDate}.`);
      assert.deepEqual(await visibleTitles(), []);
      await toggleSearchDay();
      await expectNotesStatus('Date search scope changed. Search again.');
      assert.equal(await inNotes("document.querySelector('#note-search-in-day').checked"), false);
      await enterOn('#note-query');
      await expectNotesStatus('Showing 2 notes.');
      assert.deepEqual(await visibleTitles(), ['Synthetic note after selected date', 'Synthetic note before selected date']);
      await enterOn('#note-day-submit');
      await expectNotesStatus(`Showing 30 notes last edited on ${selectedDate}.`);
      assert.deepEqual(await visibleTitles(), datedTop);
      assert.deepEqual(await readFile(archivePath), archiveBefore);

      // Deliberately leave the old page visible while silently changing the
      // date to exercise the action-time guard, not just the input listener.
      await inNotes(`(() => {
        const stale = document.querySelector('#notes-results button');
        document.querySelector('#note-day').value = '2027-03-15';
        document.querySelector('#notes-next').click();
        stale.click();
      })()`);
      await expectNotesStatus('Date selection changed. Find notes by date again.');
      assert.deepEqual(await visibleTitles(), []);
      assert.equal(await inNotes("document.querySelector('#notes-pages').hidden"), true);
      await enterOn('#note-day-submit');
      await expectNotesStatus('Showing 1 note last edited on 2027-03-15.');
      assert.deepEqual(await visibleTitles(), ['Synthetic note after selected date']);

      await inNotes("document.querySelector('#note-edit-cancel').click()");
      await expectNotesStatus('Draft discarded.');
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.equal(await inNotes("document.querySelector('#note-detail-body').textContent"), 'Outside the date.');
      const beforeClosingDated = bridgeInvocations;
      assert.deepEqual(await inNotes(`[
        document.activeElement.id, document.querySelector('#note-close').getAttribute('aria-keyshortcuts'),
      ]`), ['note-detail', 'Escape']);
      // A separate deliberate Escape can decline removal, but another event
      // from holding that key must not close the reader after focus returns.
      await enterOn('#note-remove');
      await expectNotesStatus('Review the saved trial note before removing it.');
      const removalState = () => inNotes(`[
        document.querySelector('#note-remove-review').hidden,
        document.activeElement.id,
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-detail-body').textContent,
        document.querySelector('#note-title').value,
        document.querySelector('#note-day').value,
        document.querySelector('#note-remove-cancel').getAttribute('aria-keyshortcuts'),
      ]`);
      const openReview = [false, 'note-remove-cancel', false, 'Outside the date.', unsavedCreate, '2027-03-15', 'Escape'];
      assert.deepEqual(await removalState(), openReview);
      await pressEscape(8);
      assert.deepEqual(await removalState(), openReview);
      assert.equal(await inNotes(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true, isComposing: true,
      }))`), true);
      assert.deepEqual(await removalState(), openReview);
      await inNotes("document.querySelector('#note-remove').focus(); undefined;");
      await pressEscape();
      assert.deepEqual(await removalState(), [false, 'note-remove', ...openReview.slice(2)]);

      await inNotes(`(() => {
        const detail = document.querySelector('#note-detail');
        const button = document.querySelector('#note-remove-confirm');
        window.__removalEscapeEvents = [];
        const record = event => {
          if (event.key !== 'Escape') return;
          window.__removalEscapeEvents.push([event.isTrusted, event.repeat, event.target.id]);
          if (window.__removalEscapeEvents.length === 2) detail.removeEventListener('keydown', record, true);
        };
        detail.addEventListener('keydown', record, true);
        button.focus();
      })()`);
      const escapeKey = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
      await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...escapeKey, type: 'keyDown' });
      try {
        await expectNotesStatus('Removal canceled. No note was removed.');
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...escapeKey, type: 'keyDown', autoRepeat: true });
      } finally {
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { ...escapeKey, type: 'keyUp' });
      }
      assert.deepEqual(await inNotes("window.__removalEscapeEvents.splice(0)"),
        [[true, false, 'note-remove-confirm'], [true, true, 'note-remove']]);
      assert.deepEqual(await removalState(), [true, 'note-remove', ...openReview.slice(2)]);
      assert.deepEqual(await visibleTitles(), ['Synthetic note after selected date']);
      assert.equal(bridgeInvocations, beforeClosingDated, 'Declining removal uses no bridge call.');
      assert.deepEqual(await readFile(archivePath), archiveBefore);
      await inNotes("document.querySelector('#note-detail').focus(); undefined;");
      await pressEscape(8); // Chromium's Shift modifier.
      assert.equal(await inNotes("document.querySelector('#note-detail').hidden"), false);
      assert.equal(await inNotes(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true, isComposing: true,
      }))`), true);
      assert.equal(await inNotes("document.querySelector('#note-detail').hidden"), false);
      await pressEscape();
      await expectNotesStatus('Trial note closed.');
      assert.deepEqual(await visibleTitles(), ['Synthetic note after selected date']);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-day').value,
        document.querySelector('#notes-pages').hidden,
        document.activeElement === document.querySelector('#notes-results li:first-child button'),
      ]`), ['2027-03-15', false, true]);
      assert.equal(bridgeInvocations, beforeClosingDated, 'Escape does not refresh the date scope or page.');
      await enterOn('#note-day-clear');
      await expectNotesStatus('Showing 30 notes.');
      assert.equal(await inNotes("document.querySelector('#note-day').value"), '');
      assert.equal(await inNotes("document.querySelector('#note-title').value"), unsavedCreate);
      await inNotes(`document.querySelector('#note-query').value = ${JSON.stringify(updatedTitle)}; undefined;`);
      await enterOn('#note-query');
      await expectNotesStatus('Showing 1 note.');
      assert.deepEqual(await visibleTitles(), [updatedTitle]);
      assert.deepEqual(await readFile(archivePath), archiveBefore);
      console.log('Desktop trial notes by date: real keyboard/SQLite, date boundaries, guarded paging, drafts, existing search and unchanged archive bytes.');

      progress('moving between currently displayed search results without writing');
      const stepState = () => inNotes(`[
        getComputedStyle(document.querySelector('#note-search-steps')).display === 'none',
        document.querySelector('#note-search-previous').disabled,
        document.querySelector('#note-search-next').disabled,
        document.querySelector('#note-search-position').textContent,
        document.querySelector('#note-detail-title').textContent,
      ]`);
      const noteTitle = () => inNotes("document.querySelector('#note-detail-title').textContent");
      assert.equal((await stepState())[0], true);
      await inNotes("document.querySelector('#note-query').value = 'outside'; undefined;");
      await enterOn('#note-query');
      await expectNotesStatus('Showing 2 notes.');
      const outsideTitles = await visibleTitles();
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await stepState(), [false, true, false, 'Result 1 of 2 in this search.', outsideTitles[0]]);
      const firstStepCall = bridgeInvocations;
      await inNotes("document.querySelector('#note-search-previous').dispatchEvent(new MouseEvent('click')); undefined;");
      assert.equal(bridgeInvocations, firstStepCall, 'The first result cannot navigate backwards or wrap.');
      await enterOn('#note-search-next');
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await stepState(), [false, false, true, 'Result 2 of 2 in this search.', outsideTitles[1]]);
      assert.equal(bridgeInvocations, firstStepCall + 1, 'One explicit next action reads once.');
      assert.equal(await inNotes("document.activeElement.id"), 'note-detail');
      await inNotes("document.querySelector('#note-search-next').dispatchEvent(new MouseEvent('click')); undefined;");
      assert.equal(bridgeInvocations, firstStepCall + 1, 'The last result cannot navigate forwards or wrap.');
      await enterOn('#note-edit');
      await inNotes(`document.querySelector('#note-edit-body').value = ${JSON.stringify(unsavedEdit)}; undefined;`);
      assert.equal((await stepState())[0], true);
      await inNotes("document.querySelector('#note-search-previous').dispatchEvent(new MouseEvent('click')); undefined;");
      assert.equal(bridgeInvocations, firstStepCall + 1);
      assert.equal(await inNotes("document.querySelector('#note-edit-body').value"), unsavedEdit);
      await enterOn('#note-edit-cancel');
      await expectNotesStatus('Draft discarded.');
      await enterOn('#note-search-previous');
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await stepState(), [false, true, false, 'Result 1 of 2 in this search.', outsideTitles[0]]);
      assert.equal(bridgeInvocations, firstStepCall + 2, 'One explicit previous action reads once.');
      assert.deepEqual(await visibleTitles(), outsideTitles);
      assert.equal(await inNotes("document.querySelector('#note-query').value"), 'outside');

      await enterOn('#note-close');
      await expectNotesStatus('Trial note closed.');
      assert.equal(await inNotes("document.activeElement === document.querySelector('#notes-results li:first-child button')"), true);
      await toggleSearchDay();
      await inNotes(`
        document.querySelector('#note-query').value = 'opening';
        document.querySelector('#note-day').value = ${JSON.stringify(selectedDate)};
        undefined;
      `);
      await enterOn('#note-query');
      await expectNotesStatus(`Showing 30 matching notes last edited on ${selectedDate}.`);
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await stepState(), [false, true, false, 'Result 1 of 30 in this search.', datedTop[0]]);
      const hold = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
      try {
        holdNextPreviewRead = hold;
        const beforeHold = bridgeInvocations;
        await enterOn('#note-search-next');
        const entered = await Promise.race([hold.arrived.promise, wait(2000).then(() => null)]);
        assert(entered && entered.operation === 'read' && typeof entered.id === 'string');
        assert.equal(bridgeInvocations, beforeHold + 1);
        assert.equal(await inNotes("document.querySelector('#note-search-next').getAttribute('aria-disabled')"), 'true');
        assert.equal(await inNotes("document.activeElement.id"), 'note-search-next');
        await pressEscape();
        assert.equal(await noteTitle(), datedTop[0], 'Escape leaves the current note open during a pending read.');
        assert.equal(bridgeInvocations, beforeHold + 1);
        await inNotes("document.querySelector('#note-search-next').dispatchEvent(new MouseEvent('click')); undefined;");
        assert.equal(bridgeInvocations, beforeHold + 1, 'A pending read cannot be duplicated.');
        await inNotes(`(() => {
          const query = document.querySelector('#note-query');
          query.value = 'new search text';
          query.dispatchEvent(new Event('input', { bubbles: true }));
          query.focus();
        })()`);
        await expectNotesStatus('Search changed. Run Search again to move between results.');
        assert.equal((await stepState())[0], true);
        assert.equal(await noteTitle(), datedTop[0]);
        hold.release.resolve();
        for (let attempt = 0; attempt < 60; attempt++) {
          if (!await inNotes("document.querySelector('#notes-preview').hasAttribute('aria-busy')")) break;
          await wait(100);
        }
        assert.equal(await inNotes("document.querySelector('#notes-preview').hasAttribute('aria-busy')"), false);
        assert.equal(await noteTitle(), datedTop[0], 'A late result cannot replace the reader after a new query is typed.');
        assert.equal(await inNotes("document.activeElement.id"), 'note-query');
        assert.equal(bridgeInvocations, beforeHold + 1, 'No refresh or fallback read follows a stale result.');
      } finally {
        holdNextPreviewRead = undefined;
        hold.release.resolve();
      }
      assert.deepEqual(await visibleTitles(), datedTop);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-day').value,
        document.querySelector('#notes-pages').hidden,
        document.querySelector('#note-title').value,
        document.querySelector('#note-query').value,
      ]`), [selectedDate, true, unsavedCreate, 'new search text']);
      assert.deepEqual(await readFile(archivePath), archiveBefore);
      await toggleSearchDay();
      await inNotes("document.querySelector('#note-day').value = ''; undefined;");
      console.log('Desktop trial note navigation: real keyboard, exact read count, no wrapping or draft loss, stale response suppressed, archive unchanged.');

      progress('finding text only in the explicitly opened trial note');
      const focusedTitle = 'Synthetic exact-match locator';
      const literal = '[α+?] ✨';
      const folded = '[Α+?] ✨';
      const bodyToFind = `Intro <svg> literal. ${literal}\n${'Private fixture line. '.repeat(520)}\n${literal}\n${'🎯 '.repeat(257)}`;
      const findSeed = openStudyStore(archivePath);
      try { findSeed.create({ title: focusedTitle, body: bodyToFind }); }
      finally { findSeed.close(); }
      const beforeFindBytes = await readFile(archivePath);
      await inNotes(`document.querySelector('#note-query').value = ${JSON.stringify(focusedTitle)}; undefined;`);
      await enterOn('#note-query');
      await expectNotesStatus('Showing 1 note.');
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.equal(await inNotes("document.querySelector('#note-detail-body').textContent"), bodyToFind);

      await inNotes(`
        document.querySelector('#note-edit').click();
        document.querySelector('#note-edit-body').value = ${JSON.stringify(unsavedEdit)};
      `);
      assert(bridgeInvocations > 0, 'The IPC probe must observe genuine preview calls before measuring Find.');
      const beforeFindCalls = bridgeInvocations;
      const findState = () => inNotes(`[
        document.querySelector('#note-find-status').textContent,
        document.querySelector('#note-detail-body mark')?.textContent ?? null,
        document.querySelector('#note-detail-body mark')?.previousSibling.textContent.length ?? null,
        document.querySelector('#note-detail-body').textContent,
      ]`);
      const findText = async value => inNotes(`(() => {
        const input = document.querySelector('#note-find-input');
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      })()`);
      await enterOn('#note-find-open');
      assert.equal(await inNotes("document.activeElement.id"), 'note-find-input');
      await findText(literal);
      assert.deepEqual(await findState(), ['Match 1 of 2.', literal, bodyToFind.indexOf(literal), bodyToFind]);
      await pressEnter();
      assert.deepEqual(await findState(), ['Match 2 of 2.', literal, bodyToFind.lastIndexOf(literal), bodyToFind]);
      await pressEnter(8); // Chromium's Shift modifier.
      assert.deepEqual(await findState(), ['Match 1 of 2.', literal, bodyToFind.indexOf(literal), bodyToFind]);
      await enterOn('#note-find-next');
      assert.equal((await findState())[0], 'Match 2 of 2.');
      await enterOn('#note-find-previous');
      assert.equal((await findState())[0], 'Match 1 of 2.');
      assert.equal(await inNotes("document.querySelector('#note-detail-body svg') === null"), true);

      await findText(folded);
      assert.deepEqual(await findState(), ['No exact matches.', null, null, bodyToFind]);
      await findText('x'.repeat(161));
      assert.deepEqual(await findState(), ['Use up to 160 characters.', null, null, bodyToFind]);
      await findText('🎯');
      assert.equal((await findState())[0], 'Match 1 of the first 256 listed matches (more exist).');
      await enterOn('#note-find-previous');
      assert.equal((await findState())[0], 'Match 256 of the first 256 listed matches (more exist).');

      await findText(literal);
      await inNotes("document.querySelector('#note-find-next').focus(); undefined;");
      assert.equal(await inNotes("document.activeElement.id"), 'note-find-next');
      await pressEscape();
      assert.equal(await inNotes("document.querySelector('#note-find-form').hidden"), false);
      assert.equal(await inNotes("document.querySelector('#note-detail').hidden"), false);
      await findText(literal);
      await pressEscape();
      assert.equal(await inNotes("document.activeElement.id"), 'note-find-open');
      assert.deepEqual(await findState(), ['', null, null, bodyToFind]);
      await enterOn('#note-find-open');
      await findText(literal);
      await inNotes("window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); undefined");
      assert.deepEqual(await findState(), ['', null, null, bodyToFind]);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-find-form').hidden,
        document.querySelector('#note-find-input').value,
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-title').value,
      ]`), [true, '', false, unsavedEdit, unsavedCreate]);
      assert.equal(bridgeInvocations, beforeFindCalls, 'Find never calls the notes or archive bridge.');

      assert.deepEqual(await inNotes(`(() => {
        const close = document.querySelector('#note-close');
        close.click(); // A delayed click must not discard the currently open edit.
        return [close.hidden, document.querySelector('#note-edit-form').hidden, document.querySelector('#note-edit-body').value];
      })()`), [true, false, unsavedEdit]);
      assert.equal(bridgeInvocations, beforeFindCalls);
      await inNotes("document.querySelector('#note-edit-body').focus(); undefined;");
      await pressEscape();
      assert.deepEqual(await inNotes(`[
        document.activeElement.id,
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-detail').hidden,
      ]`), ['note-edit-body', false, unsavedEdit, false]);
      await inNotes("document.querySelector('#note-edit-cancel').click()");
      await expectNotesStatus('Draft discarded.');
      progress('cancelling removal while keeping the Find test note open');
      await enterOn('#note-remove');
      await expectNotesStatus('Review the saved trial note before removing it.');
      await pressEscape();
      await expectNotesStatus('Removal canceled. No note was removed.');
      assert.deepEqual(await inNotes(`[
        document.activeElement.id,
        document.querySelector('#note-remove-review').hidden,
        document.querySelector('#note-detail').hidden,
      ]`), ['note-remove', true, false]);
      assert.equal(bridgeInvocations, beforeFindCalls, 'Cancelling removal from the reader stays local.');
      progress('reopening Find after declining removal');
      await enterOn('#note-find-open');
      await findText(literal);
      await enterOn('#note-remove');
      await expectNotesStatus('Review the saved trial note before removing it.');
      const beforeCloseCalls = bridgeInvocations;
      await enterOn('#note-close');
      await expectNotesStatus('Trial note closed.');
      assert.deepEqual(await visibleTitles(), [focusedTitle]);
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-detail-title').textContent,
        document.querySelector('#note-detail-body').textContent,
        document.querySelector('#note-find-form').hidden,
        document.querySelector('#note-find-input').value,
        document.querySelector('#note-find-status').textContent,
        document.querySelector('#note-remove-review').hidden,
        document.querySelector('#note-remove-title').textContent,
        document.querySelector('#note-latest-title').textContent,
        document.querySelector('#note-latest-body').textContent,
        document.querySelector('#note-title').value,
        document.querySelector('#note-query').value,
        document.activeElement === document.querySelector('#notes-results li:first-child button'),
      ]`), [true, '', '', true, '', '', true, '', '', '', unsavedCreate, focusedTitle, true]);
      await inNotes("document.querySelector('#note-remove-confirm').click()");
      assert.equal(bridgeInvocations, beforeCloseCalls, 'Reader dismissal and any old review add no IPC.');
      assert.deepEqual(await readFile(archivePath), beforeFindBytes);
      await pressEnter();
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await findState(), ['', null, null, bodyToFind]);
      assert.equal(bridgeInvocations, beforeCloseCalls + 1, 'Only the explicit reopen reads the note.');
      await enterOn('#note-find-open');
      await findText(literal);
      await inNotes(`document.querySelector('#note-query').value = ${JSON.stringify(updatedTitle)}; undefined;`);
      await enterOn('#note-query');
      await expectNotesStatus('Showing 1 note.');
      assert.deepEqual(await inNotes(`[
        document.querySelector('#note-find-form').hidden,
        document.querySelector('#note-find-input').value,
        document.querySelector('#note-detail-title').textContent,
        document.querySelector('#note-detail-body').textContent,
      ]`), [true, '', '', '']);
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.deepEqual(await findState(), ['', null, null, savedImeNote.body]);
      assert.deepEqual(await readFile(archivePath), beforeFindBytes);
      console.log('Find in open trial note: literal Unicode, real forward/backward keyboard, capped results, privacy and zero bridge calls.');

      progress('clearing note presentation during a real pending IPC read');
      const beforeHideCalls = bridgeInvocations;
      const pendingHide = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
      holdNextPreviewRead = pendingHide;
      try {
        await enterOn('#notes-results li:first-child button');
        const received = await Promise.race([pendingHide.arrived.promise, wait(2000).then(() => null)]);
        assert.equal(received?.operation, 'read');
        await enterOn('#notes-hide');
        assert.deepEqual(await inNotes(`[
          document.querySelector('#notes-content').hidden,
          document.querySelector('#notes-content').inert,
          document.activeElement.id,
          document.querySelector('#notes-results').textContent,
          document.querySelector('#note-detail-body').textContent,
          document.querySelector('#note-title').value,
          document.querySelector('#note-query').value,
          document.querySelector('#notes-show').disabled,
        ]`), [true, true, 'notes-privacy-status', '', '', '', '', true]);
        assert.equal(bridgeInvocations, beforeHideCalls + 1);
      } finally {
        holdNextPreviewRead = undefined;
        pendingHide.release.resolve();
      }
      for (let attempt = 0; attempt < 60; attempt++) {
        if (!await inNotes("document.querySelector('#notes-show').disabled")) break;
        await wait(100);
      }
      assert.equal(await inNotes("document.activeElement.id"), 'notes-show');
      await enterOn('#notes-show');
      assert.deepEqual(await inNotes(`[
        document.activeElement.id,
        document.querySelector('#notes-results').textContent,
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-detail-body').textContent,
      ]`), ['note-list', '', true, '']);
      assert.equal(bridgeInvocations, beforeHideCalls + 1);
      assert.deepEqual(await readFile(archivePath), beforeFindBytes);
      console.log('Desktop privacy clear discarded note presentation and ignored a late real IPC reply; showing controls read nothing and SQLite was unchanged.');

      progress('clearing note presentation while a committed edit response is pending');
      await inNotes(`document.querySelector('#note-query').value = ${JSON.stringify(updatedTitle)}; undefined;`);
      await enterOn('#note-query');
      await expectNotesStatus('Showing 1 note.');
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      await enterOn('#note-edit');
      const continuityBody = 'Spectromicroscopy practice: compare both samples.';
      await inNotes(`
        document.querySelector('#note-title').value = 'Unsent separate draft';
        document.querySelector('#note-edit-body').value = ${JSON.stringify(continuityBody)};
        undefined;
      `);
      const beforeSaveCalls = bridgeInvocations;
      const pendingUpdate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
      holdNextPreviewUpdate = pendingUpdate;
      const notePresentation = () => inNotes(`[
        document.querySelector('#notes-content').hidden,
        document.querySelector('#notes-content').inert,
        document.querySelector('#notes-preview').hasAttribute('aria-busy'),
        document.activeElement.id,
        document.querySelector('#notes-results').textContent,
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-detail-title').textContent,
        document.querySelector('#note-detail-body').textContent,
        document.querySelector('#note-edit-form').hidden,
        document.querySelector('#note-edit-title').value,
        document.querySelector('#note-edit-body').value,
        document.querySelector('#note-title').value,
        document.querySelector('#note-query').value,
        document.querySelector('#notes-status').textContent,
        document.querySelector('#notes-show').disabled,
      ]`);
      let committedBytes;
      try {
        await enterOn('#note-edit-save');
        const outcome = await Promise.race([pendingUpdate.arrived.promise, wait(2000).then(() => null)]);
        const expectedRevision = savedImeNote.revision + 1;
        const updatedAt = outcome?.note?.updatedAt;
        assert(Number.isSafeInteger(updatedAt) && updatedAt >= savedImeNote.updatedAt);
        const { createdAt, ...previousReceipt } = savedImeNote;
        const committed = { ...previousReceipt, body: continuityBody, revision: expectedRevision, updatedAt };
        assert.deepEqual(outcome, { status: 'complete', note: committed });
        assert.deepEqual(readArchive(store => store.read(savedImeNote.id)), { ...committed, createdAt });
        committedBytes = await readFile(archivePath);
        await enterOn('#notes-hide');
        assert.deepEqual(await notePresentation(),
          [true, true, true, 'notes-privacy-status', '', true, '', '', true, '', '', '', '', '', true]);
        assert.equal(bridgeInvocations, beforeSaveCalls + 1);
      } finally {
        holdNextPreviewUpdate = undefined;
        pendingUpdate.release.resolve();
      }
      for (let attempt = 0; attempt < 60; attempt++) {
        if (!await inNotes("document.querySelector('#notes-show').disabled")) break;
        await wait(100);
      }
      assert.deepEqual(await notePresentation(),
        [true, true, false, 'notes-show', '', true, '', '', true, '', '', '', '', '', false]);
      await enterOn('#notes-show');
      assert.deepEqual(await notePresentation(),
        [false, false, false, 'note-list', '', true, '', '', true, '', '', '', '', '', false]);
      assert.equal(bridgeInvocations, beforeSaveCalls + 1, 'Showing controls must not replay the edit or read notes.');
      await inNotes("document.querySelector('#note-query').value = 'spectromicroscopy'; undefined;");
      await enterOn('#note-query');
      await expectNotesStatus('Showing 1 note.');
      await enterOn('#notes-results li:first-child button');
      await expectNotesStatus('Note opened.');
      assert.equal(await noteTitle(), updatedTitle);
      assert.equal(await inNotes("document.querySelector('#note-detail-body').textContent"), continuityBody);
      assert.equal(bridgeInvocations, beforeSaveCalls + 3, 'Only the saved edit and explicit search/read invoke IPC.');
      assert.deepEqual(readArchive(store => store.search('spectromicroscopy').map(hit => hit.id)), [savedImeNote.id]);
      assert.deepEqual(readArchive(store => store.read(note.id)), note);
      assert.deepEqual(await readFile(archivePath), committedBytes);
      console.log('Cleared during a committed trial edit: no late private content or replay; one saved revision found by explicit keyboard search.');
    } finally {
      try {
        await inNotes('window.notesCompositionProbe?.controller.abort(); delete window.notesCompositionProbe;');
      } finally {
        if (debuggerClient.isAttached()) debuggerClient.detach();
      }
    }

    progress('checking document revocation');
    await contents.executeJavaScript("location.hash = '#changed'; undefined");
    assert.deepEqual(await contents.executeJavaScript("window.symindArchive.run('backup')"), { status: 'denied' });
    assert.deepEqual(await contents.executeJavaScript("window.symindNotesPreview.run({operation:'list'})"), { status: 'denied' });
    assert.deepEqual(await contents.executeJavaScript(
      `window.symindNotesPreview.run(${JSON.stringify({ operation: 'remove', id: note.id, revision: note.revision })})`,
    ), { status: 'denied' });
    assert.equal(dialogs, 1);
    console.log('Electron development archive smoke: native window, local notes and SQLite backup, no external navigation, and rejected foreign/stale IPC.');

    progress('closing the original preview and opening the separate recovered JSON archive');
    const previousSession = contents.session;
    await preview.close();
    assert.equal(window.isDestroyed(), true);
    if (!foreign.isDestroyed()) foreign.destroy();
    const originalNow = openStudyStore(archivePath, { readOnly: true });
    try {
      assert.equal(originalNow.read(createdId), null);
      assert.deepEqual(originalNow.search('momentum'), []);
    } finally { originalNow.close(); }
    const originalBytes = await readFile(archivePath);
    const recoveredBytes = await readFile(portableOutput);
    const reopenedCalls = [];
    ipcMain.handle = function (channel, listener) {
      return registerHandler.call(this, channel, (event, ...args) => {
        reopenedCalls.push([channel, args[0]]);
        return listener(event, ...args);
      });
    };
    try {
      preview = await openArchiveWindow({ archivePath: portableOutput, progress });
    } finally { ipcMain.handle = registerHandler; }
    progress('searching and reading the separate recovered archive with the keyboard');
    const reopened = preview.window.webContents;
    assert.equal(preview.window.isVisible(), true);
    assert.notEqual(reopened.session, previousSession);
    assert.deepEqual(await reopened.executeJavaScript(`[
      document.querySelector('#notes-preview').hidden,
      document.querySelector('#note-query').value,
      document.querySelector('#notes-results').textContent,
      document.querySelector('#note-detail').hidden,
    ]`), [false, '', '', true]);
    assert.deepEqual(reopenedCalls, []);
    const recoveredDebugger = reopened.debugger;
    recoveredDebugger.attach('1.3');
    try {
      const focus = selector => reopened.executeJavaScript(`(() => {
        const control = document.querySelector(${JSON.stringify(selector)});
        control.focus();
        return document.activeElement === control;
      })()`);
      assert.equal(await focus('#note-query'), true);
      await recoveredDebugger.sendCommand('Input.insertText', { text: 'momentum' });
      await pressEnter(0, recoveredDebugger);
      await expectNotesStatus('Showing 1 note.', reopened);
      assert.deepEqual(await reopened.executeJavaScript(`
        Array.from(document.querySelectorAll('#notes-results button'), button => button.textContent)
      `), [title]);
      assert.equal(await focus('#notes-results button'), true);
      await pressEnter(0, recoveredDebugger);
      await expectNotesStatus('Note opened.', reopened);
      assert.deepEqual(await reopened.executeJavaScript(`[
        document.activeElement.id,
        document.querySelector('#note-detail').hidden,
        document.querySelector('#note-detail-title').textContent,
        document.querySelector('#note-detail-body').textContent,
      ]`), ['note-detail', false, title, draft]);
      assert.deepEqual(reopenedCalls, [
        ['symind:notes:run', { operation: 'search', query: 'momentum' }],
        ['symind:notes:run', { operation: 'read', id: createdId }],
      ]);
    } finally {
      if (recoveredDebugger.isAttached()) recoveredDebugger.detach();
    }
    await preview.close();
    assert.deepEqual(await readFile(archivePath), originalBytes);
    assert.deepEqual(await readFile(portableOutput), recoveredBytes);
    assert.equal(await readFile(portableJson, 'utf8'), exported);
    const recoveredNow = openStudyStore(portableOutput, { readOnly: true });
    try {
      const recoveredNote = recoveredNow.read(createdId);
      assert.deepEqual([recoveredNote.id, recoveredNote.revision, recoveredNote.title, recoveredNote.body],
        [createdId, 3, title, draft]);
    } finally { recoveredNow.close(); }
    console.log('Reopened separate recovered JSON archive: fresh sandboxed Electron study window, keyboard search and reader, exact restored revision, and unchanged files. Restore used injected disposable selectors.');
  } catch (error) {
    const kind = error?.code === 'ERR_ASSERTION' ? 'assertion did not pass' : 'runtime error';
    console.error(`Desktop archive smoke failed while ${phase}: ${kind}.`);
    code = 1;
  } finally {
    if (foreign && !foreign.isDestroyed()) foreign.destroy();
    progress('revoking the archive bridge and draining storage');
    await preview?.close();
    // Chromium may retain Windows profile locks until its process exits.
    // CI owns a private temporary root and removes it after Electron exits.
    if (process.env.SYMIND_SMOKE_CLEANUP_BY_LAUNCHER !== '1') {
      progress('removing the disposable fixture');
      const removed = await Promise.race([
        rm(folder, { recursive: true, force: true, maxRetries: 1, retryDelay: 100 }).then(() => true, () => false),
        wait(1_000, false),
      ]);
      if (!removed) console.warn('The runtime still holds its disposable development profile open.');
    }
    progress('exiting the native smoke process');
    clearTimeout(watchdog);
    app.exit(code);
  }
}

// Returning from ESM evaluation lets Electron emit ready inside runSmoke.
void runSmoke().catch(() => {
  console.error(`Desktop archive smoke failed while ${phase}: startup or cleanup did not finish.`);
  clearTimeout(watchdog);
  app.exit(1);
});
