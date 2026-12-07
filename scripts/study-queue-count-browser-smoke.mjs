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
  const neutral = 'Review the deadlines you keep in this browser.';
  const summary = page.locator('#study-queue-summary');
  assert.equal(await summary.textContent(), neutral);
  assert.equal(await summary.isVisible(), false);
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();

  async function expectCount(n) {
    const text = n === 0 ? 'No unfinished manual deadlines loaded in this tab.' :
      `${n} unfinished manual deadline${n === 1 ? '' : 's'} loaded in this tab.`;
    await summary.getByText(text, { exact: true }).waitFor();
  }
  await expectCount(0);
  const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = form.getByLabel('Title', { exact: true });
  const subject = form.getByLabel('Subject (optional)');
  const due = form.getByLabel('Due date');
  const rows = page.locator('#draft-groups [data-deadline-row]');
  async function add(name, topic, date) {
    await title.fill(name);
    await subject.fill(topic);
    await due.fill(date);
    await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await rows.filter({ hasText: name }).waitFor();
  }
  await add('Synthetic soon', 'Geography', '2027-03-12');
  await expectCount(1);
  await add('Synthetic next month', 'Maths', '2027-04-01');
  await expectCount(2);
  await page.getByRole('button', { name: 'Snooze until tomorrow: Synthetic soon', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Unsnooze: Synthetic soon', exact: true }).waitFor();
  await expectCount(2);
  await page.getByRole('button', { name: 'Mark done: Synthetic next month', exact: true }).press('Enter');
  await expectCount(1);
  await page.getByRole('button', { name: 'Reopen: Synthetic next month', exact: true }).press('Enter');
  await expectCount(2);

  const calendar = page.locator('#calendar-preview');
  await calendar.getByLabel('Choose a calendar export').setInputFiles({
    name: 'queue-exclusion.ics', mimeType: 'text/calendar', buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:synthetic-queue-exclusion',
      'DUE;VALUE=DATE:20270311', 'SUMMARY:Synthetic calendar deadline',
      'URL:https://example.test/calendar/synthetic', 'END:VTODO', 'END:VCALENDAR', '',
    ].join('\r\n')),
  });
  await calendar.locator('#calendar-items').getByText('Synthetic calendar deadline', { exact: false }).waitFor();
  await calendar.getByRole('button', { name: 'Save calendar on this browser' }).click();
  await calendar.locator('#calendar-saved-items').getByText('Synthetic calendar deadline', { exact: false }).waitFor();
  await expectCount(2);

  const failedPage = await context.newPage();
  await failedPage.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...args) {
      if (name === 'symind-browser-drafts') throw new Error('Synthetic unavailable planner storage');
      return open.call(this, name, ...args);
    };
  });
  await failedPage.goto(origin.href);
  await failedPage.getByText('Browser storage is unavailable. Drafts cannot be saved.', { exact: true }).waitFor();
  assert.equal(await failedPage.locator('#study-queue-summary').textContent(), neutral);
  await failedPage.close();
  await page.bringToFront();
  await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.studyQueueStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  await title.fill('Synthetic unsaved title');
  await subject.fill('Synthetic unsaved subject');
  await due.fill('2027-03-13');
  const filter = page.getByLabel('Filter by subject');
  const search = page.getByLabel('Search manual deadlines');
  await filter.selectOption('Maths');
  await search.fill('no matches');
  assert.equal(await rows.count(), 0);
  await expectCount(2);
  assert.deepEqual(await Promise.all([title.inputValue(), subject.inputValue(), due.inputValue()]),
    ['Synthetic unsaved title', 'Synthetic unsaved subject', '2027-03-13']);
  assert.equal(await filter.inputValue(), 'Maths');
  assert.equal(await search.inputValue(), 'no matches');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await summary.textContent(), neutral);
  assert.equal(await summary.isVisible(), false);
  assert.deepEqual(await page.evaluate(() => globalThis.studyQueueStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
  await page.getByText('Signed out.', { exact: true }).waitFor();
  assert.equal(await summary.textContent(), neutral);
  assert.equal(await summary.isVisible(), false);
  console.log('Offline Chromium Study queue count: empty, singular, plural, snoozed/open/completed, saved calendar exclusion, failed storage, filter/draft isolation and lock; no added requests or storage operations.');
} finally {
  await browser.close();
}
