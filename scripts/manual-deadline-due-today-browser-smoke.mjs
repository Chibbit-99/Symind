import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.protocol, 'http:');
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');

const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
try {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'Australia/Sydney',
    viewport: { width: 320, height: 780 } });
  const blocked = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin.origin) return route.continue();
    blocked.push(route.request().method());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: new Date('2027-03-10T12:00:00Z') });
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = form.getByLabel('Title', { exact: true });
  const draftSubject = form.getByLabel('Subject (optional)');
  const due = form.getByLabel('Due date');
  const save = form.getByRole('button', { name: 'Add draft', exact: true });
  const rows = page.locator('#draft-groups [data-deadline-row]');
  const subject = page.getByLabel('Filter by subject');
  const search = page.getByLabel('Search manual deadlines');
  const toggle = page.getByRole('button', { name: 'Due today only', exact: true });
  const reset = page.getByRole('button', { name: 'Reset deadline filters', exact: true });
  const cleanup = page.getByRole('button', { name: 'Review completed deadlines for removal', exact: true });
  async function add(name, topic, date) {
    await title.fill(name);
    await draftSubject.fill(topic);
    await due.fill(date);
    await save.press('Enter');
    await rows.filter({ hasText: name }).waitFor();
  }
  await add('Synthetic atlas', 'Geography', '2027-03-10');
  await add('Synthetic equation', 'Maths', '2027-03-10');
  await add('Synthetic snoozed', 'Maths', '2027-03-10');
  await add('Synthetic completed', 'Maths', '2027-03-10');
  await add('Synthetic overdue', 'Maths', '2027-03-09');
  await add('Synthetic tomorrow', 'Maths', '2027-03-11');
  await add('Synthetic following day', 'Maths', '2027-03-12');
  await page.getByRole('button', { name: 'Snooze until tomorrow: Synthetic snoozed', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Unsnooze: Synthetic snoozed', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Mark done: Synthetic completed', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Reopen: Synthetic completed', exact: true }).waitFor();
  const stale = await page.getByRole('button', { name: 'Mark done: Synthetic overdue', exact: true }).elementHandle();
  const original = await rows.allTextContents();
  assert.equal(original.length, 7);
  await title.fill('Unsaved deadline');
  await draftSubject.fill('Science');
  await due.fill('2027-03-13');
  await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.dueTodayStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  await page.evaluate(() => {
    const set = window.setTimeout;
    const clear = window.clearTimeout;
    const wakes = new Map();
    const probe = { wakes, extraDelay: 0 };
    globalThis.dueTodayWakeProbe = probe;
    window.setTimeout = function (callback, delay, ...args) {
      if (typeof callback !== 'function' || callback.name !== 'wakeDueToday') return set.call(this, callback, delay, ...args);
      const id = set.call(this, (...invoked) => {
        wakes.delete(id);
        callback(...invoked);
      }, delay + probe.extraDelay, ...args);
      wakes.set(id, delay);
      return id;
    };
    window.clearTimeout = function (id) { wakes.delete(id); clear.call(this, id); };
  });
  const scheduled = () => page.evaluate(() => [...globalThis.dueTodayWakeProbe.wakes.values()]);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await scheduled(), []);
  await search.focus();
  await page.keyboard.press('Tab');
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Space');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await scheduled(), [59 * 60 * 1000]);
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  assert.deepEqual(await rows.allTextContents(), original.filter(text => /atlas|equation/.test(text)));
  await stale.evaluate(button => button.click());
  const bounds = await toggle.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320);
  assert.equal(await cleanup.isDisabled(), true);

  await subject.selectOption('Maths');
  await search.fill('equation');
  assert.deepEqual(await rows.allTextContents(), original.filter(text => text.includes('equation')));
  await search.fill('overdue');
  assert.equal(await rows.count(), 0);
  await search.fill('');
  assert.equal(await cleanup.isDisabled(), true);
  assert.equal(await page.locator('#subject-rename-name').isDisabled(), true);
  await toggle.press('Enter');
  assert.equal(await subject.inputValue(), 'Maths');
  assert.equal(await cleanup.isEnabled(), true);
  await cleanup.press('Enter');
  const review = page.getByRole('region', { name: 'Review removal of completed deadlines' });
  await review.waitFor();
  assert.equal(await toggle.isDisabled(), true);
  await toggle.dispatchEvent('click');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await review.isVisible(), true);
  await review.getByRole('button', { name: 'Cancel removal', exact: true }).press('Enter');

  await toggle.press('Enter');
  await search.fill('Synthetic');
  await reset.press('Enter');
  assert.deepEqual(await scheduled(), []);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await subject.inputValue(), '');
  assert.equal(await search.inputValue(), '');
  assert.deepEqual(await rows.allTextContents(), original);
  assert.deepEqual(await Promise.all([title.inputValue(), draftSubject.inputValue(), due.inputValue()]),
    ['Unsaved deadline', 'Science', '2027-03-13']);

  await toggle.press('Enter');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.deepEqual(await scheduled(), []);
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.deepEqual(await scheduled(), [59 * 60 * 1000]);

  await page.getByRole('button', { name: 'Edit: Synthetic atlas', exact: true }).press('Enter');
  const editor = page.getByRole('form', { name: 'Edit a manual deadline', exact: true });
  const editTitle = editor.getByLabel('Title', { exact: true });
  await editTitle.fill('Unsaved edit through midnight');
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await page.evaluate(() => new Date().getDate()), 10);
  await page.clock.fastForward(60 * 60 * 1000);
  assert.equal(await page.evaluate(() => new Date().getDate()), 11);
  assert.equal(await page.evaluate(() => new Date().getUTCDate()), 10);
  assert.equal(await page.evaluate(() => document.visibilityState), 'visible');
  assert.deepEqual(await rows.allTextContents(), original.filter(text => text.includes('Synthetic tomorrow ·')),
    'A continuously visible tab must repaint at local midnight without a visibility event.');
  assert.equal(await editTitle.inputValue(), 'Unsaved edit through midnight');
  assert.equal(await editTitle.evaluate(node => node === document.activeElement), true);
  await editor.getByRole('button', { name: 'Save changes', exact: true }).press('Enter');
  assert.equal(await page.locator('#draft-status').textContent(), 'Turn off Due today only to finish the open deadline draft.');
  assert.equal(await toggle.isEnabled(), true);
  await toggle.press('Enter');
  assert.equal(await editTitle.inputValue(), 'Unsaved edit through midnight');
  assert.deepEqual((await rows.allTextContents()).sort(),
    original.map(text => text.replace(' · Snoozed until 2027-03-11', '')).sort());
  assert.deepEqual(await scheduled(), []);
  await editor.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');

  await page.evaluate(() => { globalThis.dueTodayWakeProbe.extraDelay = 2 * 60 * 60 * 1000; });
  await toggle.press('Enter');
  const staleTomorrow = page.getByRole('button', { name: 'Mark done: Synthetic tomorrow', exact: true });
  await staleTomorrow.focus();
  await page.clock.fastForward(24 * 60 * 60 * 1000);
  assert.equal(await page.evaluate(() => new Date().getDate()), 12);
  assert.equal(await staleTomorrow.isVisible(), true, 'Fixture deliberately delays the boundary callback.');
  await staleTomorrow.press('Enter');
  assert.deepEqual(await rows.allTextContents(), original.filter(text => text.includes('Synthetic following day ·')));
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  assert.equal((await scheduled()).length, 1, 'The delayed wake was canceled, leaving one fresh wake.');

  assert.deepEqual(await page.evaluate(() => globalThis.dueTodayStorageCalls), []);
  await toggle.press('Enter');
  await page.evaluate(() => {
    globalThis.dueTodayWakeProbe.extraDelay = 0;
    const transaction = IDBDatabase.prototype.transaction;
    const put = IDBObjectStore.prototype.put;
    let abortReady;
    globalThis.dueTodayAbortReady = new Promise(resolve => { abortReady = resolve; });
    IDBObjectStore.prototype.put = function (...args) {
      globalThis.dueTodayStorageCalls.push('put');
      return put.apply(this, args);
    };
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (this.name === 'symind-browser-drafts' && args[1] === 'readwrite') {
        Object.defineProperty(tx, 'onabort', { configurable: true, set(callback) {
          tx.addEventListener('abort', event => {
            globalThis.deliverDueTodayAbort = () => callback.call(tx, event);
            abortReady();
          }, { once: true });
        } });
        queueMicrotask(() => tx.abort());
      }
      return tx;
    };
  });
  await page.clock.setSystemTime(new Date('2027-03-12T12:59:50Z'));
  await toggle.press('Enter');
  assert.deepEqual(await scheduled(), [10_000]);
  const busyRow = page.getByRole('button', { name: 'Mark done: Synthetic following day', exact: true });
  await busyRow.press('Enter');
  await page.evaluate(() => globalThis.dueTodayAbortReady);
  await page.clock.fastForward(10_001);
  assert.equal(await busyRow.evaluate(node => node === document.activeElement), true,
    'Rollover may not replace the focused row while the planner operation is pending.');
  assert.deepEqual(await scheduled(), []);
  await page.evaluate(() => globalThis.deliverDueTodayAbort());
  assert.equal(await page.locator('#draft-status').textContent(), 'Could not finish using browser storage. Try refreshing.');
  assert.equal(await rows.count(), 0);
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
  assert.equal((await scheduled()).length, 1);
  assert.deepEqual(await page.evaluate(() => globalThis.dueTodayStorageCalls), ['transaction'],
    'The explicit synthetic operation began one transaction, aborted before put. Rollover did not touch storage.');

  await toggle.press('Enter');
  await page.clock.setSystemTime(new Date('2027-04-03T13:00:00Z'));
  await toggle.press('Enter');
  assert.deepEqual(await scheduled(), [25 * 60 * 60 * 1000], 'Sydney fall-back day has a 25-hour local midnight boundary.');
  assert.deepEqual(await Promise.all([title.inputValue(), draftSubject.inputValue(), due.inputValue()]),
    ['Unsaved deadline', 'Science', '2027-03-13']);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  const locked = page.locator('#draft-due-today-only');
  assert.equal(await locked.isVisible(), false);
  assert.equal(await locked.isDisabled(), true);
  await locked.dispatchEvent('click');
  assert.equal(await locked.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await scheduled(), []);
  assert.equal(await rows.count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.dueTodayStorageCalls), ['transaction']);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium manual deadlines: Due today filter, continuous Sydney rollover, DST, delayed-callback refusal, draft retention, busy abort, and timer disposal. No network or rollover storage calls.');
} finally {
  await browser.close();
}
