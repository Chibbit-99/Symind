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
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
async function witness(colorScheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', locale: 'en-US', colorScheme,
    viewport: { width: 320, height: 780 } });
  const blocked = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin.origin && (request.method() === 'GET' ||
        (request.method() === 'POST' && ['/api/owner/login', '/api/owner/connections/canvas'].includes(url.pathname)))) {
      return route.continue();
    }
    blocked.push(request.method());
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
  const deviceSlot = page.locator('#goal-review-device-slot');
  const deviceTime = deviceSlot.locator('time');
  const cancel = review.getByRole('button', { name: 'Cancel review', exact: true });
  const confirm = page.locator('#goal-review-confirm');
  const time = goals.getByLabel('Check time');
  const zone = goals.getByLabel('Time zone (for example, Australia/Sydney)');
  assert.equal(await goals.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  assert.equal(await deviceSlot.isVisible(), false);
  await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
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

  async function noDeviceSlot() {
    assert.equal(await deviceSlot.isVisible(), false);
    assert.equal(await deviceSlot.textContent(), '');
    assert.equal(await deviceTime.count(), 0);
    assert.equal((await confirm.getAttribute('aria-describedby')).split(' ').includes('goal-review-device-slot'), false);
  }

  async function sameInstant(expected, localText) {
    assert.equal(await deviceSlot.isVisible(), true);
    assert.equal(await deviceTime.getAttribute('datetime'), expected);
    assert.equal(await deviceTime.getAttribute('datetime'), await displayed.getAttribute('datetime'));
    assert.match(await deviceTime.textContent(), localText);
    assert.match(await deviceSlot.textContent(), /^On this device at review time: .* \(UTC\)\.$/);
    assert.ok((await confirm.getAttribute('aria-describedby')).split(' ').includes('goal-review-device-slot'));
  }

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
  await sameInstant('2027-03-15T11:45:00.000Z', /Monday.*11:45\s*AM/);
  assert.match(await slot.textContent(), /America\/New_York/);
  assert.equal(await review.getByText('Automatic checks are currently disabled for this deployment. Saving only records the schedule.',
    { exact: true }).isVisible(), true);
  // The Friday preview passes the spring DST transition, and will not recalculate silently.
  await page.clock.setFixedTime(new Date('2027-03-15T11:45:00Z'));
  assert.equal(await displayed.getAttribute('datetime'), '2027-03-15T11:45:00.000Z');
  await sameInstant('2027-03-15T11:45:00.000Z', /Monday.*11:45\s*AM/);
  await cancel.press('Enter');
  await noDeviceSlot();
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
  await noDeviceSlot();
  assert.equal(await zone.inputValue(), 'Australia/Sydney');
  await page.clock.setFixedTime(new Date('2027-03-12T22:00:00Z'));
  await time.fill('08:00');
  await first('2027-03-14T21:00:00.000Z', 'Monday');
  await sameInstant('2027-03-14T21:00:00.000Z', /Sunday.*9:00\s*PM/);
  assert.match(await slot.textContent(), /Australia\/Sydney/);
  await time.fill('08:30');
  assert.equal(await review.isVisible(), false);
  assert.equal(await slot.textContent(), '');
  await noDeviceSlot();
  await zone.fill('Synthetic/Unknown');
  await startReview.press('Enter');
  assert.equal(await review.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  await noDeviceSlot();
  for (const sameZone of ['UTC', 'Etc/UTC']) {
    await zone.fill(sameZone);
    await first('2027-03-15T08:30:00.000Z', 'Monday');
    await noDeviceSlot();
    await cancel.press('Enter');
  }
  await zone.fill('Australia/Sydney');
  await page.clock.setFixedTime(new Date('1970-01-01T00:00:00Z'));
  await startReview.press('Enter');
  assert.equal(await review.isVisible(), true);
  assert.equal(await displayed.count(), 0);
  assert.match(await slot.textContent(), /A future weekday slot could not be calculated/);
  await noDeviceSlot();
  await cancel.press('Enter');
  await page.clock.setFixedTime(new Date('2027-03-12T22:00:00Z'));
  await first('2027-03-14T21:30:00.000Z', 'Monday');
  await sameInstant('2027-03-14T21:30:00.000Z', /Sunday.*9:30\s*PM/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  for (const percent of [100, 200]) {
    await page.evaluate(zoom => { document.documentElement.style.fontSize = zoom + '%'; }, percent);
    for (const label of [slot, deviceSlot]) {
      await label.evaluate(e => e.scrollIntoView({ block: 'center' }));
      assert.equal(await label.evaluate(e => {
        const range = document.createRange();
        range.selectNodeContents(e);
        const boxes = [...range.getClientRects()];
        return boxes.length > 0 && boxes.every(box => box.left >= 0 && box.right <= innerWidth);
      }), true, 'Both date/time presentations fit at 320px');
    }
    assert.equal(await cancel.evaluate(e => e === document.activeElement), true);
  }
  assert.equal(await time.inputValue(), '08:30');
  assert.equal(await zone.inputValue(), 'Australia/Sydney');
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await goals.isVisible(), false);
  assert.equal(await displayed.count(), 0);
  assert.equal(await slot.textContent(), '');
  await noDeviceSlot();
  await confirm.dispatchEvent('click');
  assert.equal(await displayed.count(), 0);
  await noDeviceSlot();
  assert.deepEqual(await page.evaluate(() => globalThis.goalPreviewStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  await context.close();
}
try {
  await witness('light');
  await witness('dark');
  console.log('Offline Chromium goal review: first weekday and device-local views of one instant, cross-day/DST, same-zone aliases, 320px/200% both themes, cancel/edit/stale/Lock and zero schedule/network/storage writes.');
} finally {
  await browser.close();
}
