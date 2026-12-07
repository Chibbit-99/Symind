import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
const expectedReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
const focused = target => target.evaluate(e => document.activeElement === e);
const expectText = (scope, text) => scope.getByText(text, { exact: true }).waitFor();
const rows = [
  { day: '2027-03-11', start: '19:00', end: '20:00' },
  { day: '2027-03-12', start: '08:30', end: '09:15' },
];
const name = 'Synthetic same-title practice';
const rowDetails = row => [name, row.day, row.start + '–' + row.end].join(' · ');
const selectName = row => 'Study block: ' + row.start + '–' + row.end + ' · ' + name + ' · ' + row.day + ' · Find in Study Blocks';

try {
  for (const [colorScheme, font] of [['light', ''], ['dark', 'DejaVu Sans']]) {
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, serviceWorkers: 'block',
      timezoneId: 'America/Los_Angeles', colorScheme });
    const requests = [];
    const denied = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin === origin.origin && (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
        requests.push([method, url.pathname]);
        return route.continue();
      }
      denied.push(method);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    let errors = 0;
    page.on('pageerror', () => errors++);
    await page.clock.setFixedTime(new Date('2027-03-12T07:58:00Z'));
    const agenda = page.getByRole('region', { name: 'Next 7 days', exact: true });
    const navStatus = agenda.locator('#weekly-agenda-navigation-status');
    const jump = row => agenda.getByRole('button', { name: selectName(row), exact: true });
    const blockList = page.locator('#study-block-list');
    const exactTitle = row => blockList.getByText(rowDetails(row), { exact: true });
    const editFor = row => blockList.getByRole('button', { name: 'Edit study block: ' + rowDetails(row), exact: true });
    const copyFor = row => blockList.getByRole('button', { name: 'Copy to another date: ' + rowDetails(row), exact: true });
    const filter = page.getByLabel('Show saved study blocks', { exact: true });
    const addForm = page.getByRole('form', { name: 'Add a study block', exact: true });
    const editForm = page.getByRole('form', { name: 'Edit a study block', exact: true });
    const copyForm = page.getByRole('form', { name: 'Copy a study block to another date', exact: true });
    const addTitle = addForm.getByLabel('Block title', { exact: true });
    const manualTitle = page.getByRole('form', { name: 'Add a manual deadline', exact: true }).getByLabel('Title', { exact: true });
    const io = () => page.evaluate(() => globalThis.blockFindIO);
    const view = () => filter.inputValue();
    const status = text => expectText(navStatus, text);

    await page.goto(origin.href);
    await expectText(page, 'Sign in with your deployment’s access token.');
    assert.equal(await jump(rows[0]).isVisible(), false);
    const ready = Promise.all(expectedReads.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').evaluate((e, value) => { e.value = value; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await ready;
    await expectText(page, 'Signed in as the owner.');
    const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('09:00');
    await hours.getByLabel('End time', { exact: true }).fill('18:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await expectText(page, 'Preferred study hours saved in this browser.');
    for (const row of rows) {
      await addTitle.fill(name);
      await addForm.getByLabel('Block date', { exact: true }).fill(row.day);
      await addForm.getByLabel('Block start', { exact: true }).fill(row.start);
      await addForm.getByLabel('Block end', { exact: true }).fill(row.end);
      await addForm.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      await jump(row).waitFor();
      await exactTitle(row).waitFor();
    }
    const preview = page.locator('#weekly-preferred-refresh');
    const localDraft = 'Unsubmitted manual deadline';
    const blockDraft = 'Unsubmitted study block';
    await manualTitle.fill(localDraft);
    await addTitle.fill(blockDraft);
    const before = requests.toSorted();
    await context.setOffline(true);
    await expectText(page, 'Browser offline');
    await page.evaluate(() => {
      globalThis.blockFindIO = [];
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'put', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) for (const method of names) {
        const original = proto[method];
        proto[method] = function (...args) {
          globalThis.blockFindIO.push(method === 'transaction' ? method + ':' + args[1] : method);
          return original.apply(this, args);
        };
      }
    });

    for (const [i, row] of rows.entries()) {
      if (i === 1) await page.evaluate(family => {
        document.documentElement.style.fontSize = '200%';
        if (family) document.documentElement.style.fontFamily = family;
      }, font);
      const control = jump(row);
      await control.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
      assert.equal(await control.evaluate(e => {
        const r = e.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(e);
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth &&
          document.elementFromPoint(r.left + 3, r.top + r.height / 2) === e &&
          Array.from(text.getClientRects()).every(glyph => glyph.left >= r.left && glyph.right <= r.right);
      }), true);
      if (i === 0) await control.press('Enter');
      else await control.click();
      assert.equal(await focused(exactTitle(row)), true);
      assert.equal(await exactTitle(row).getAttribute('tabindex'), '-1');
      await page.keyboard.press('Tab');
      assert.equal(await focused(editFor(row)), true, 'Tab must reach only the exact row’s existing Edit control');
      assert.equal(await editForm.isVisible(), false);
      assert.equal(await copyForm.isVisible(), false);
      assert.equal(await view(), 'all');
    }
    assert.equal(await manualTitle.inputValue(), localDraft);
    assert.equal(await addTitle.inputValue(), blockDraft);

    await filter.press('End');
    assert.equal(await view(), 'past');
    assert.equal(await exactTitle(rows[1]).isVisible(), false);
    await jump(rows[1]).press('Enter');
    await status('This study block is hidden by your Study Blocks date filter.');
    assert.equal(await focused(jump(rows[1])), true);
    assert.equal(await view(), 'past');
    await filter.press('Home');
    assert.equal(await view(), 'all');

    await editFor(rows[1]).press('Enter');
    const editTitle = editForm.getByLabel('Block title', { exact: true });
    await editTitle.fill('Unsubmitted edit');
    await jump(rows[0]).press('Enter');
    await status('Finish what you are doing in Study Blocks before finding a block.');
    assert.equal(await focused(jump(rows[0])), true);
    assert.equal(await editTitle.inputValue(), 'Unsubmitted edit');
    assert.equal(await editForm.isVisible(), true);
    await editForm.getByRole('button', { name: 'Cancel block edit', exact: true }).press('Enter');

    await copyFor(rows[0]).press('Enter');
    const copyDate = copyForm.getByLabel('Copy date', { exact: true });
    await copyDate.fill('2027-03-15');
    await jump(rows[1]).press('Enter');
    await status('Finish what you are doing in Study Blocks before finding a block.');
    assert.equal(await focused(jump(rows[1])), true);
    assert.equal(await copyDate.inputValue(), '2027-03-15');
    assert.equal(await copyForm.isVisible(), true);
    await copyForm.getByRole('button', { name: 'Cancel copy', exact: true }).press('Enter');
    assert.equal(await view(), 'all');
    assert.equal(await manualTitle.inputValue(), localDraft);
    assert.equal(await addTitle.inputValue(), blockDraft);

    const detached = await jump(rows[0]).elementHandle();
    assert.ok(detached);
    await preview.press('Enter');
    assert.equal(await detached.evaluate(e => e.isConnected), false);
    const snapshot = await navStatus.textContent();
    await detached.evaluate(e => e.click());
    assert.equal(await focused(preview), true);
    assert.equal(await navStatus.textContent(), snapshot);
    await detached.dispose();
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests.toSorted(), before);

    // Deliberately clear the synthetic drafts before the existing restore flow.
    // The real loaded blocks guarantee that restore will refuse occupied storage.
    await manualTitle.fill('');
    await addTitle.fill('');
    const restorePicker = page.getByLabel('Choose a manual planner copy to restore', { exact: true });
    const selected = page.waitForEvent('filechooser');
    await restorePicker.press('Space');
    const copyBytes = Buffer.from(JSON.stringify({ kind: 'symind-manual-planner-copy', version: 1,
      deadlines: [], studyBlocks: [], preferredStudyHours: { start: '10:00', end: '11:00' } }, null, 2) + '\n');
    await (await selected).setFiles({ name: 'synthetic-restore-copy.json', mimeType: 'application/json', buffer: copyBytes });
    await expectText(page.locator('#manual-planner-restore-status'),
      'Review: 0 deadline(s), 0 study block(s), and saved preferred hours. Nothing is restored unless you confirm.');
    // Keep a genuine readonly transaction active briefly. The native IDB
    // scheduler holds the actual overlapping restore transaction behind it.
    await page.evaluate(() => new Promise((ready, reject) => {
      const open = indexedDB.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Could not open disposable planner'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readonly');
        const store = tx.objectStore('planner');
        const start = performance.now();
        let hold = true;
        const done = new Promise(resolve => {
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onabort = () => { db.close(); resolve(false); };
        });
        globalThis.releaseWeekRestoreGate = () => { hold = false; return done; };
        const next = () => {
          if (hold && performance.now() - start < 8_000) store.count('study-blocks').onsuccess = next;
        };
        store.count('study-blocks').onsuccess = () => { next(); ready(); };
      };
    }));
    assert.deepEqual(await io(), ['open', 'transaction:readonly']);
    try {
      await page.getByRole('button', { name: 'Restore reviewed copy in this browser', exact: true }).press('Enter');
      await expectText(page.locator('#manual-planner-restore-status'), 'Checking that this browser planner is empty…');
      const pendingCalls = ['open', 'transaction:readonly', 'transaction:readwrite'];
      assert.deepEqual(await io(), pendingCalls);
      assert.equal(await addTitle.isDisabled(), true);
      await jump(rows[0]).press('Enter');
      await status('Finish what you are doing in the manual planner before finding a block.');
      assert.equal(await focused(jump(rows[0])), true);
      assert.equal(await restorePicker.isDisabled(), true);
      assert.deepEqual(await io(), pendingCalls);
    } finally {
      assert.equal(await page.evaluate(() => globalThis.releaseWeekRestoreGate()), true);
    }
    await expectText(page.locator('#manual-planner-restore-status'), 'This browser planner already has saved data. Nothing was restored.');
    const finalCalls = ['open', 'transaction:readonly', 'transaction:readwrite'];
    assert.deepEqual(await io(), finalCalls);
    assert.equal(await hours.getByLabel('Start time', { exact: true }).inputValue(), '09:00');
    assert.equal(await view(), 'all');

    await page.clock.setFixedTime(new Date('2027-03-12T08:02:00Z'));
    await jump(rows[1]).press('Enter');
    await status('The local date changed. Switch away and back to refresh the agenda.');
    assert.equal(await focused(jump(rows[1])), true);
    assert.equal(await view(), 'all');
    assert.deepEqual(await io(), finalCalls);
    await preview.press('Enter');
    assert.equal(await jump(rows[0]).isVisible(), false);
    await jump(rows[1]).press('Enter');
    assert.equal(await focused(exactTitle(rows[1])), true);
    const locked = await jump(rows[1]).elementHandle();
    assert.ok(locked);
    await page.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await agenda.isVisible(), false);
    assert.equal(await blockList.textContent(), '');
    await locked.evaluate(e => e.click());
    await locked.dispose();
    assert.equal(await page.locator('#weekly-agenda-navigation-status').textContent(), '');
    assert.deepEqual(await io(), finalCalls);
    assert.deepEqual(requests.toSorted(), before);
    assert.deepEqual(denied, []);
    assert.equal(errors, 0);
    await context.close();
  }
  console.log('Offline weekly study block jump: exact duplicate-title source, native 320px/200% focus and Tab to Edit, filter/drafts untouched, real occupied-restore race and local midnight refused, lock cleared, no jump I/O.');
} finally { await browser.close(); }
