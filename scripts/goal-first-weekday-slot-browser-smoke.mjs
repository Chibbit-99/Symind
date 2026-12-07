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
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', locale: 'en-US',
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
  await page.clock.setFixedTime(new Date('2027-03-12T22:00:00Z'));
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  const goals = page.getByRole('region', { name: 'School-day deadline check', exact: true });
  const startReview = goals.getByRole('button', { name: 'Review weekday schedule', exact: true });
  const review = goals.getByRole('region', { name: 'Review weekday schedule', exact: true });
  const slot = page.locator('#goal-review-first-slot');
  const displayed = slot.locator('time');
  const cancel = review.getByRole('button', { name: 'Cancel review', exact: true });
  const confirm = page.locator('#goal-review-confirm');
  const time = goals.getByLabel('Check time');
  const zone = goals.getByLabel('Time zone (for example, Australia/Sydney)');
  assert.equal(await goals.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();

  // Establish the existing authorized source state using a disposable local-only fixture.
  const feed = page.getByLabel('Private Canvas calendar feed URL');
  await feed.fill('https://symind-fixture.instructure.com/feeds/calendars/synthetic-goal-preview_123456.ics');
  await page.getByRole('button', { name: 'Save private feed', exact: true }).press('Enter');
  await page.getByText('Private feed saved. Manage automatic checks in Goals.', { exact: true }).waitFor();
  await time.fill('07:45');
  await zone.fill('America/New_York');
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.goalPreviewStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  async function first(expected, weekday) {
    await startReview.press('Enter');
    assert.equal(await review.isVisible(), true);
    assert.equal(await cancel.evaluate(node => node === document.activeElement), true);
    assert.equal(await displayed.getAttribute('datetime'), expected);
    assert.match(await displayed.textContent(), new RegExp(weekday));
    assert.match(await slot.textContent(), /at review time: .+ This preview does not schedule a check\./);
    assert.ok((await confirm.getAttribute('aria-describedby')).split(' ').includes('goal-review-first-slot'));
  }

  await first('2027-03-15T11:45:00.000Z', 'Monday');
  assert.match(await slot.textContent(), /America\/New_York/);
  assert.equal(await review.getByText('Automatic checks are currently disabled for this deployment. Saving only records the schedule.',
    { exact: true }).isVisible(), true);
  // The Friday preview passes the spring DST transition, and will not recalculate silently.
  await page.clock.setFixedTime(new Date('2027-03-15T11:45:00Z'));
  assert.equal(await displayed.getAttribute('datetime'), '2027-03-15T11:45:00.000Z');
  await cancel.press('Enter');
  assert.equal(await displayed.count(), 0);
  assert.equal(await slot.textContent(), '');
  assert.equal(await startReview.evaluate(node => node === document.activeElement), true);
  assert.equal(await time.inputValue(), '07:45');
  assert.equal(await zone.inputValue(), 'America/New_York');
  await first('2027-03-16T11:45:00.000Z', 'Tuesday');

  // Bypass input events to verify the existing confirm-time stale draft guard.
  await zone.evaluate(node => { node.value = 'Australia/Sydney'; });
  await confirm.press('Enter');
  assert.equal(await review.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  assert.match(await goals.locator('#goal-status').textContent(), /Review the schedule again/);
  assert.equal(await zone.inputValue(), 'Australia/Sydney');
  await page.clock.setFixedTime(new Date('2027-03-12T22:00:00Z'));
  await time.fill('08:00');
  await first('2027-03-14T21:00:00.000Z', 'Monday');
  assert.match(await slot.textContent(), /Australia\/Sydney/);
  await time.fill('08:30');
  assert.equal(await review.isVisible(), false);
  assert.equal(await slot.textContent(), '');
  await zone.fill('Synthetic/Unknown');
  await startReview.press('Enter');
  assert.equal(await review.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  await zone.fill('Australia/Sydney');
  await first('2027-03-14T21:30:00.000Z', 'Monday');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await goals.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  assert.equal(await slot.textContent(), '');
  await confirm.dispatchEvent('click');
  assert.equal(await displayed.count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.goalPreviewStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium observer: draft first weekday slot, weekend/DST/strictly future, keyboard, stale review/cancel/lock clear, no schedule write or new I/O.');
} finally {
  await browser.close();
}
