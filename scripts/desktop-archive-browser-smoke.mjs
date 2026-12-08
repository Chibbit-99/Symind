// Actual renderer entry point, synthetic native pickers and SQLite files.
// No server is started and the packaged renderer never loads this test bridge.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createArchiveActions } from '../apps/desktop/src/archive-actions.mjs';
import { archiveFileOperation } from '../apps/desktop/src/archive-files.mjs';
import { createArchivePickers } from '../apps/desktop/src/archive-pickers.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';
import { runLocalNotes } from '../apps/desktop/src/local-notes.mjs';

const testOrigin = 'https://symind-archive.test';
const assets = new Map([
  ['archive.html', 'text/html; charset=utf-8'],
  ['archive.css', 'text/css; charset=utf-8'],
  ['archive.js', 'text/javascript; charset=utf-8'],
  ['notes.js', 'text/javascript; charset=utf-8'],
]);
const launch = process.env.SYMIND_TEST_CHROMIUM
  ? { executablePath: process.env.SYMIND_TEST_CHROMIUM, chromiumSandbox: true }
  : { channel: 'chrome' };
const browser = await chromium.launch({ ...launch, headless: true, timeout: 20_000 });

try {
  const dir = await mkdtemp(join(tmpdir(), 'symind-archive-panel-'));
  try {
    const input = join(dir, 'study.sqlite');
    const json = join(dir, 'notes.json');
    const fromJson = join(dir, 'recovered-json.sqlite');
    const fromBackup = join(dir, 'recovered-backup.sqlite');
    const db = openStudyStore(input);
    let note;
    try { note = db.create({ title: 'Synthetic geography note', body: 'Private fixture, not rendered.' }); }
    finally { db.close(); }

    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 375, height: 900 } });
    context.setDefaultTimeout(8_000);
    const outside = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const asset = url.pathname.slice(1);
      const mime = assets.get(asset);
      if (url.origin === testOrigin && request.method() === 'GET' && mime) {
        const path = fileURLToPath(new URL(`../apps/desktop/renderer/${asset}`, import.meta.url));
        return route.fulfill({ path, contentType: mime });
      }
      if (url.origin === testOrigin && url.pathname === '/favicon.ico') return route.fulfill({ status: 404 });
      outside.push(url.href);
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    const button = name => page.getByRole('button', { name, exact: true });
    const commandNames = new Map([
      ['backup', 'Back up archive'],
      ['export', 'Export notes'],
      ['verify-backup', 'Check detached SQLite backup'],
      ['restore-sqlite', 'Recover from SQLite backup'],
      ['restore-json', 'Recover from JSON export'],
    ]);
    const assertArchiveControls = async disabled => {
      const controls = page.locator('button[data-command]');
      assert.deepEqual(await controls.evaluateAll(items => items.map(item => item.dataset.command)), [...commandNames.keys()]);
      for (const [command, name] of commandNames) {
        const control = button(name);
        assert.equal(await control.getAttribute('data-command'), command);
        assert.equal(await control.isDisabled(), disabled);
      }
    };
    const message = async value => {
      await page.getByText(value, { exact: true }).waitFor();
      assert.equal(await page.getByRole('status').textContent(), value);
    };
    await page.goto(`${testOrigin}/archive.html`);
    await message('Open this screen in the Symind desktop app to use archive controls.');
    assert.equal(await page.locator('#notes-preview').isVisible(), false);
    await assertArchiveControls(true);
    await button('Check detached SQLite backup').dispatchEvent('click');
    await message('Open this screen in the Symind desktop app to use archive controls.');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    let pendingFolder = async () => dir;
    let portablePath = json;
    let backupFile;
    let rejectBridge = false;
    let backupCheckOpens = 0;
    let saveDialogs = 0;
    const commands = [];
    const actions = createArchiveActions({
      archivePath: input,
      ...createArchivePickers({
        selectFolder: () => pendingFolder(),
        openFile: ({ extensions, title }) => {
          if (title === 'Check a closed, detached Symind SQLite backup') backupCheckOpens++;
          return extensions.includes('json') ? json : backupFile;
        },
        saveFile: ({ suggestedName }) => {
          saveDialogs++;
          if (suggestedName === 'symind-notes.json') return json;
          return portablePath;
        },
      }),
      runOnStorage: async (command, source, destination) => {
        const response = archiveFileOperation(command, source, destination);
        if (command === 'backup') backupFile = response.path;
        return response;
      },
    });

    await page.exposeFunction('testArchiveInvocation', (...args) => {
      assert.equal(args.length, 1);
      assert.equal(typeof args[0], 'string');
      commands.push(args[0]);
      if (rejectBridge) throw new Error(`Do not display ${input}`);
      return actions(args[0]);
    });
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, 'symindArchive', {
        value: Object.freeze({ run: command => globalThis.testArchiveInvocation(command) }),
      });
    });
    await page.reload();
    await message('Ready. Choose an archive operation.');
    await assertArchiveControls(false);

    const backup = button('Back up archive');
    const exportNotes = button('Export notes');
    const restoreJson = button('Recover from JSON export');
    const restoreSqlite = button('Recover from SQLite backup');
    const holding = Promise.withResolvers();
    pendingFolder = () => holding.promise;
    await backup.focus();
    await backup.press('Enter');
    await message('Backing up the archive…');
    await assertArchiveControls(true);
    await button('Check detached SQLite backup').dispatchEvent('click');
    assert.equal(backupCheckOpens, 0);
    assert.equal(await backup.evaluate(element => element === document.activeElement), true);
    await exportNotes.dispatchEvent('click'); // Even a synthetic click cannot bypass the busy guard.
    assert.deepEqual(commands, ['backup']);
    holding.resolve(null);
    await message('Cancelled. No changes were made.');
    assert.deepEqual(await readdir(dir), ['study.sqlite']);

    pendingFolder = async () => dir;
    await backup.click();
    await message('Archive backup saved.');
    assert.equal(typeof backupFile, 'string');

    const verify = button('Check detached SQLite backup');
    const beforeCheck = await Promise.all([readFile(input), readFile(backupFile)]);
    const tree = (await readdir(dir, { recursive: true })).sort();
    await verify.focus();
    await verify.press('Enter');
    await message('Detached backup is readable: 1 note. No files were changed. This does not confirm its origin or test search or recovery.');
    await assertArchiveControls(false);
    assert.equal(backupCheckOpens, 1);
    assert.equal(saveDialogs, 0);
    assert.deepEqual(commands, ['backup', 'backup', 'verify-backup']);
    assert.deepEqual(await Promise.all([readFile(input), readFile(backupFile)]), beforeCheck);
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), tree);

    await exportNotes.click();
    await message('Notes export saved.');
    await exportNotes.click();
    await message('That file or folder already exists. Choose a new destination. Nothing was replaced.');

    portablePath = fromJson;
    await restoreJson.click();
    await message('Recovered 1 note to a separate archive. Your current archive is unchanged.');
    portablePath = fromBackup;
    await restoreSqlite.click();
    await message('Recovered 1 note to a separate archive. Your current archive is unchanged.');
    for (const path of [input, fromJson, fromBackup]) {
      const archive = openStudyStore(path, { readOnly: true });
      try { assert.deepEqual(archive.read(note.id), note); }
      finally { archive.close(); }
    }

    rejectBridge = true;
    await exportNotes.click();
    await message('The archive operation did not finish. If a file is in use, close it or choose a different private location and try again.');
    const rendered = await page.locator('body').innerText();
    assert(!rendered.includes(dir) && !rendered.includes(note.body));

    // Test-only probe: restrictive page CSP should block the request before it
    // reaches the route fallback. Interception never forwards network requests.
    const cspBlocked = await page.evaluate(() => new Promise(resolve => {
      document.addEventListener('securitypolicyviolation', event => resolve(event.effectiveDirective === 'connect-src'), { once: true });
      void fetch('https://example.invalid/symind-archive-test').catch(() => {});
      setTimeout(() => resolve(false), 1500);
    }));
    assert.equal(cspBlocked, true);

    // Use the real notes renderer and read-only SQLite actions, with a held
    // test-only response in place of the native IPC on this headless host.
    const notes = await context.newPage();
    await notes.setViewportSize({ width: 320, height: 820 });
    notes.on('pageerror', error => errors.push(error.message));
    const noteCalls = [];
    let heldRead;
    let heldSearch;
    await notes.exposeFunction('testNotesInvocation', async request => {
      assert.ok(['browse', 'read', 'search'].includes(request.operation), 'Clearing or hiding must not request a write.');
      noteCalls.push(request.operation);
      const result = runLocalNotes(input, request);
      if (heldRead && request.operation === 'read') {
        const hold = heldRead;
        heldRead = undefined;
        hold.arrived.resolve();
        await hold.release.promise;
      }
      if (heldSearch && request.operation === 'search') {
        const hold = heldSearch;
        heldSearch = undefined;
        hold.arrived.resolve(result);
        await hold.release.promise;
      }
      return result;
    });
    await notes.addInitScript(() => {
      Object.defineProperty(globalThis, 'symindNotesPreview', {
        value: Object.freeze({ run: input => globalThis.testNotesInvocation(input) }),
      });
    });
    const account = name => notes.getByRole('button', { name, exact: true });
    const hide = account('Clear and hide notes');
    const show = account('Show notes controls');
    const recent = account('Show recent notes');
    const listed = () => account(note.title);
    const statusPrivacy = notes.locator('#notes-privacy-status');
    const noteFields = ['note-title', 'note-body', 'note-query', 'note-day', 'note-edit-title', 'note-edit-body', 'note-find-input'];
    const noteText = ['notes-status', 'notes-results', 'note-detail-title', 'note-detail-body',
      'note-remove-title', 'note-latest-title', 'note-latest-body', 'note-search-position', 'note-find-status'];
    const assertClearedNotes = async () => {
      assert.equal(await notes.locator('#notes-content').evaluate(el => el.hidden && el.inert), true);
      assert.deepEqual(await Promise.all(noteFields.map(id => notes.locator('#' + id).inputValue())), noteFields.map(() => ''));
      assert.deepEqual(await Promise.all(noteText.map(id => notes.locator('#' + id).textContent())), noteText.map(() => ''));
      assert.equal(await notes.locator('#note-search-in-day').isChecked(), false);
      assert.equal(await notes.locator('#note-detail').isVisible(), false);
      assert.equal(await notes.locator('#note-edit-form').isVisible(), false);
    };
    const beforeHideBytes = await readFile(input);
    await notes.goto(`${testOrigin}/archive.html`);
    await recent.press('Enter');
    await listed().press('Enter');
    await notes.getByText(note.body, { exact: true }).waitFor();
    await account('Find in this note').press('Enter');
    await notes.locator('#note-find-input').fill('Private fixture');
    assert.equal(await notes.locator('#note-detail-body mark').count(), 1);
    await account('Edit trial note').press('Enter');
    await notes.locator('#note-edit-title').fill('Synthetic unsaved editor title');
    await notes.locator('#note-edit-body').fill('Synthetic unsaved editor body');
    await notes.locator('#note-title').fill('Synthetic unsaved new title');
    await notes.locator('#note-body').fill('Synthetic unsaved new body');
    await notes.locator('#note-query').fill('Synthetic search');
    await notes.locator('#note-day').fill('2027-03-01');
    await notes.locator('#note-search-in-day').check();
    const oldRow = await listed().elementHandle();
    assert.ok(oldRow);
    await notes.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await hide.evaluate(button => button.scrollIntoView({ block: 'center' }));
    assert.equal(await hide.evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
        button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2));
    }), true);
    await hide.press('Enter');
    await statusPrivacy.getByText('Notes hidden.', { exact: true }).waitFor();
    await assertClearedNotes();
    assert.equal(await show.evaluate(el => el === document.activeElement), true);
    await oldRow.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await oldRow.dispose();
    await notes.locator('#note-create').dispatchEvent('submit');
    assert.deepEqual(noteCalls, ['browse', 'read']);
    await show.press('Enter');
    assert.equal(await recent.evaluate(el => el === document.activeElement), true);
    assert.equal(await notes.locator('#notes-results li').count(), 0);
    assert.deepEqual(noteCalls, ['browse', 'read'], 'Showing controls does not reveal notes or read the archive.');
    await recent.press('Enter');
    const hold = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      heldRead = hold;
      await listed().press('Enter');
      await hold.arrived.promise;
      await hide.press('Enter');
      await assertClearedNotes();
      assert.equal(await show.isDisabled(), true);
      assert.equal(await statusPrivacy.evaluate(el => el === document.activeElement), true);
      await show.dispatchEvent('click');
      await assertClearedNotes();
    } finally { hold.release.resolve(); }
    await notes.locator('#notes-show:enabled').waitFor();
    assert.equal(await show.evaluate(el => el === document.activeElement), true);
    await assertClearedNotes();
    await show.press('Enter');
    assert.equal(await notes.locator('#notes-results li').count(), 0);
    assert.equal(await notes.locator('#note-detail').isVisible(), false);
    assert.deepEqual(noteCalls, ['browse', 'read', 'browse', 'read']);

    const searchBox = notes.getByRole('searchbox', { name: 'Search titles and note text', exact: true });
    const noteDate = notes.locator('#note-day');
    const onlyThatDate = notes.locator('#note-search-in-day');
    const results = notes.locator('#notes-results');
    const archiveNotice = notes.locator('#notes-status');
    const chosenDate = await notes.evaluate(ms => new Intl.DateTimeFormat('sv-SE').format(ms), note.updatedAt);
    await noteDate.fill(chosenDate);
    await onlyThatDate.check();
    await searchBox.fill('geography');
    await searchBox.press('Enter');
    await listed().press('Enter');
    await account('Edit trial note').press('Enter');
    const draftFields = ['note-edit-title', 'note-edit-body', 'note-title', 'note-body'].map(id => notes.locator('#' + id));
    const drafts = ['Synthetic private edit title', 'Synthetic private edit text', 'Synthetic new title', 'Synthetic new text'];
    for (const [i, draftField] of draftFields.entries()) await draftField.fill(drafts[i]);
    const clearSearch = async () => {
      const before = [...noteCalls];
      await searchBox.press('Escape');
      assert.equal(await searchBox.inputValue(), '');
      assert.equal(await searchBox.evaluate(el => el === document.activeElement), true);
      assert.equal(await results.locator('li').count(), 0);
      assert.equal(await notes.locator('#note-search-steps').isVisible(), false);
      assert.equal(await archiveNotice.textContent(), 'Search cleared.');
      assert.equal(await noteDate.inputValue(), chosenDate);
      assert.equal(await onlyThatDate.isChecked(), true);
      assert.deepEqual(noteCalls, before, 'Clearing visible search must not invoke IPC.');
    };
    await clearSearch();
    assert.equal(await notes.locator('#note-edit-form').isVisible(), true);
    assert.deepEqual(await Promise.all(draftFields.map(field => field.inputValue())), drafts);
    assert.equal(await notes.locator('#note-detail-title').textContent(), note.title);

    const delayed = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      heldSearch = delayed;
      await searchBox.fill('geography');
      await searchBox.press('Enter');
      const result = await delayed.arrived.promise;
      assert.deepEqual(result.notes.map(row => row.id), [note.id], 'The original SQLite search actually found the note.');
      await clearSearch();
      await searchBox.fill('geography'); // Same text does not revive the cleared request.
    } finally { delayed.release.resolve(); }
    await notes.locator('#notes-preview:not([aria-busy])').waitFor();
    assert.equal(await results.locator('li').count(), 0);
    assert.equal(await archiveNotice.textContent(), 'Search cleared.');
    assert.deepEqual(await Promise.all(draftFields.map(field => field.inputValue())), drafts);
    await account('Discard draft').press('Enter');
    await searchBox.press('Enter'); // New explicit search can recreate the list.
    await listed().waitFor();
    const lateNote = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      heldRead = lateNote;
      await listed().press('Enter');
      await lateNote.arrived.promise;
      await clearSearch();
    } finally { lateNote.release.resolve(); }
    await notes.locator('#notes-preview:not([aria-busy])').waitFor();
    assert.equal(await notes.locator('#note-detail').isVisible(), false);
    assert.equal(await searchBox.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(await Promise.all(draftFields.slice(2).map(field => field.inputValue())), drafts.slice(2));
    await notes.locator('#note-day-submit').press('Enter');
    await listed().waitFor();
    await searchBox.fill('not a submitted search');
    await searchBox.press('Escape');
    assert.equal(await searchBox.inputValue(), '');
    assert.equal(await results.locator('li').count(), 1, 'Clearing the input does not clear a separate date browse.');
    assert.deepEqual(noteCalls, ['browse', 'read', 'browse', 'read', 'search', 'read', 'search', 'search', 'read', 'browse']);
    assert.deepEqual(await readFile(input), beforeHideBytes);
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}
console.log('Desktop archive renderer: offline; real button operations, cancelled dialog, focus, recovery, redacted errors, and safe note hiding and search clearing during pending SQLite reads passed.');
