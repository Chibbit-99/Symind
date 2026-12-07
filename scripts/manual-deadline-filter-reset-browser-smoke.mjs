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
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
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
  const reset = page.getByRole('button', { name: 'Reset deadline filters', exact: true });
  const subject = page.getByLabel('Filter by subject');
  const search = page.getByLabel('Search manual deadlines');
  const clearSearch = page.getByRole('button', { name: 'Clear deadline search', exact: true });
  async function add(name, topic) {
    await title.fill(name);
    await draftSubject.fill(topic);
    await due.fill('2027-03-12');
    await save.press('Enter');
    await rows.filter({ hasText: name }).waitFor();
  }
  await add('Synthetic almanac', 'Geography');
  await add('Synthetic worksheet', 'Maths');
  await add('Synthetic reading', '');
  await page.getByRole('button', { name: 'Mark done: Synthetic almanac', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Reopen: Synthetic almanac', exact: true }).waitFor();
  const original = await rows.allTextContents();
  assert.equal(original.length, 3);
  assert.equal(await reset.isDisabled(), true);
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
    globalThis.deadlineFilterStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  await subject.selectOption({ label: 'Unassigned deadlines only' });
  await search.fill('no matches');
  assert.equal(await rows.count(), 0);
  await search.focus();
  await page.keyboard.press('Tab');
  assert.equal(await clearSearch.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await reset.evaluate(node => node === document.activeElement), true);
  const bounds = await reset.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320);
  await page.keyboard.press('Space');
  assert.equal(await subject.inputValue(), '');
  assert.equal(await search.inputValue(), '');
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  assert.equal(await reset.isDisabled(), true);
  assert.equal(await page.locator('#draft-search-status').textContent(), 'Deadline filters reset.');
  assert.deepEqual(await rows.allTextContents(), original);

  await subject.selectOption('Maths');
  await search.fill('no matches');
  await clearSearch.press('Enter');
  assert.equal(await subject.inputValue(), 'Maths', 'Search-only clear must leave the subject unchanged.');
  assert.equal(await rows.count(), 1);
  await reset.press('Enter');
  assert.deepEqual(await rows.allTextContents(), original);

  await subject.selectOption('Geography');
  await page.getByRole('button', { name: 'Review completed deadlines for removal', exact: true }).press('Enter');
  const review = page.getByRole('region', { name: 'Review removal of completed deadlines' });
  await review.waitFor();
  assert.equal(await reset.isDisabled(), true);
  await reset.dispatchEvent('click');
  assert.equal(await review.isVisible(), true);
  assert.equal(await subject.inputValue(), 'Geography');
  assert.equal(await review.getByText('Synthetic almanac', { exact: false }).isVisible(), true);
  await review.getByRole('button', { name: 'Cancel removal', exact: true }).press('Enter');
  await reset.press('Enter');
  assert.deepEqual(await rows.allTextContents(), original);
  assert.deepEqual(await Promise.all([title.inputValue(), draftSubject.inputValue(), due.inputValue()]),
    ['Unsaved deadline', 'Science', '2027-03-13']);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await search.fill('Synthetic');
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  const lockedReset = page.locator('#draft-filters-reset');
  assert.equal(await lockedReset.isVisible(), false);
  assert.equal(await lockedReset.isDisabled(), true);
  await lockedReset.dispatchEvent('click');
  assert.equal(await page.locator('#draft-search').inputValue(), '');
  assert.equal(await page.locator('#draft-subject-filter').inputValue(), '');
  assert.equal(await rows.count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.deadlineFilterStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium deadline filter reset: keyboard, 320px reflow, draft/completed-review/lock guards, zero network or storage calls.');
} finally {
  await browser.close();
}
