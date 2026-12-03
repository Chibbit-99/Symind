// Actual renderer entry point, synthetic native pickers and SQLite files.
// No server is started and the packaged renderer never loads this test bridge.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createArchiveActions } from '../apps/desktop/src/archive-actions.mjs';
import { archiveFileOperation } from '../apps/desktop/src/archive-files.mjs';
import { createArchivePickers } from '../apps/desktop/src/archive-pickers.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

const testOrigin = 'https://symind-archive.test';
const assets = new Map([
  ['archive.html', 'text/html; charset=utf-8'],
  ['archive.css', 'text/css; charset=utf-8'],
  ['archive.js', 'text/javascript; charset=utf-8'],
  ['notes.js', 'text/javascript; charset=utf-8'],
]);
const launch = process.env.SYMIND_TEST_CHROMIUM
  ? { executablePath: process.env.SYMIND_TEST_CHROMIUM }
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
    const message = async value => {
      await page.getByText(value, { exact: true }).waitFor();
      assert.equal(await page.getByRole('status').textContent(), value);
    };
    await page.goto(`${testOrigin}/archive.html`);
    await message('Open this screen in the Symind desktop app to use archive controls.');
    assert.equal(await page.locator('#notes-preview').isVisible(), false);
    assert.equal(await page.getByRole('button', { disabled: true }).count(), 4);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    let pendingFolder = async () => dir;
    let portablePath = json;
    let backupFile;
    let rejectBridge = false;
    const commands = [];
    const actions = createArchiveActions({
      archivePath: input,
      ...createArchivePickers({
        selectFolder: () => pendingFolder(),
        openFile: ({ extensions }) => extensions.includes('json') ? json : backupFile,
        saveFile: ({ suggestedName }) => {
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

    const backup = button('Back up archive');
    const exportNotes = button('Export notes');
    const restoreJson = button('Recover from JSON export');
    const restoreSqlite = button('Recover from SQLite backup');
    const holding = Promise.withResolvers();
    pendingFolder = () => holding.promise;
    await backup.focus();
    await backup.press('Enter');
    await message('Backing up the archive…');
    assert.equal(await page.getByRole('button', { disabled: true }).count(), 4);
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
    assert.deepEqual(outside, []);
    assert.deepEqual(errors, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
} finally {
  await browser.close();
}
console.log('Desktop archive renderer: offline; real button operations, cancelled dialog, focus, recovery, and redacted errors passed.');
