import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.protocol, 'http:');
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A disposable synthetic owner token is required.');
const goalPath = '/api/owner/goals/school-day';
const label = 'Retry loading goal settings';
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }),
  chromiumSandbox: true, headless: true, timeout: 20_000 });
const focusOn = locator => locator.evaluate(node => node === document.activeElement);
const defer = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function witness(colorScheme, mode) {
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme,
    viewport: { width: 320, height: 780 } });
  const attempts = [];
  const unexpected = [];
  const heldRequest = defer();
  const release = defer();
  const heldSettled = defer();
  let phase = 'boot';
  let measuring = false;
  const measured = [];
  try {
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const allowed = url.origin === origin.origin && (
        method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'));
      if (!allowed) {
        unexpected.push([method, url.origin === origin.origin]);
        return route.abort();
      }
      if (measuring) measured.push([method, url.pathname]);
      if (url.pathname !== goalPath) return route.continue();
      assert.equal(url.search, '');
      attempts.push(phase);
      if (phase === 'boot') {
        return route.fulfill({ status: mode === 'deny' ? 401 : 429, json: {} });
      }
      if (phase === 'transport') return route.abort('failed');
      if (phase === 'real') return route.continue();
      assert.equal(phase, 'held');
      heldRequest.resolve();
      await release.promise;
      try {
        return mode === 'lock' ? await route.continue() : await route.fulfill({ status: 503, json: {} });
      } finally { heldSettled.resolve(); }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin.href);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    const retry = page.getByRole('button', { name: label, exact: true });
    const rawRetry = page.locator('#goal-status ~ button').first();
    const panel = page.locator('#school-goal');
    const status = page.locator('#goal-status');
    const reviewButton = page.getByRole('button', { name: 'Review weekday schedule', exact: true });
    const dirtyTitle = page.locator('#draft-form').getByLabel('Title', { exact: true });
    const otherReads = ['/api/owner/connections/canvas', '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'];
    assert.equal(await retry.count(), 0);
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await Promise.all([
      ...otherReads.map(async path => {
        const response = await page.waitForResponse(candidate =>
          candidate.url() === origin.origin + path && candidate.request().method() === 'GET');
        assert.equal(response.status(), 200);
        assert.equal(await response.finished(), null);
      }),
      page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter'),
    ]);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    // Start measuring after the planner has completed its initial local read.
    await page.locator('#draft-groups').getByText(/No (?:manual deadlines|drafts)/i).first().waitFor();
    if (mode === 'deny') {
      await status.getByText(/^Goal settings are unavailable\./).waitFor();
      assert.equal(await rawRetry.isVisible(), false);
      await rawRetry.dispatchEvent('click');
      assert.deepEqual(attempts, ['boot']);
      assert.deepEqual(unexpected, []);
      return;
    }

    await retry.waitFor();
    assert.equal(await reviewButton.isDisabled(), true);
    assert.equal(await retry.getAttribute('aria-describedby'), 'goal-status');
    const draft = 'Synthetic dirty planner during Goals retry';
    await dirtyTitle.fill(draft);
    // Record only activity after bootstrap and the deliberate draft typing.
    await page.evaluate(() => {
      window.goalRetryStorageCalls = 0;
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = proto[name];
          proto[name] = function (...args) {
            window.goalRetryStorageCalls++;
            return original.apply(this, args);
          };
        }
      }
    });
    measuring = true;
    await page.locator('#desk-nav a[href="#school-goal"]').press('Enter');
    assert.equal(new URL(page.url()).hash, '#school-goal');
    await panel.getByRole('link', { name: 'View Canvas check history', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await focusOn(retry), true);
    for (const size of ['', '200%']) {
      await page.evaluate(font => { document.documentElement.style.fontSize = font; }, size);
      await retry.scrollIntoViewIfNeeded();
      assert.equal(await retry.evaluate(button => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 39 && button.scrollWidth <= button.clientWidth &&
          style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0;
      }), true);
    }
    assert.deepEqual(measured, []);
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    await context.setOffline(false);
    await page.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    assert.deepEqual(measured, [], 'Reconnect cannot automatically retry Goals.');
    phase = 'held';
    await Promise.all([
      page.waitForRequest(request => request.url() === origin.origin + goalPath),
      retry.press('Enter'),
    ]);
    await heldRequest.promise;
    assert.equal(await retry.getAttribute('aria-disabled'), 'true');
    assert.equal(await focusOn(retry), true);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await retry.dispatchEvent('click');
    assert.deepEqual(attempts, ['boot', 'held']);
    const settled = page.waitForResponse(response => response.url() === origin.origin + goalPath);
    if (mode === 'lock') {
      const lock = page.getByRole('button', { name: 'Lock this tab', exact: true });
      await lock.press('Enter');
      assert.equal(await panel.isVisible(), false);
      assert.equal(await rawRetry.isVisible(), false);
      await rawRetry.dispatchEvent('click');
      release.resolve();
      const response = await settled;
      assert.equal(response.status(), 200, 'The already-issued owner read really succeeded after Lock.');
      assert.equal(await response.finished(), null);
      await heldSettled.promise;
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await status.textContent(), '');
      assert.equal(await rawRetry.isVisible(), false);
      assert.equal(await dirtyTitle.inputValue(), '');
      assert.deepEqual(attempts, ['boot', 'held']);
    } else {
      release.resolve();
      assert.equal((await settled).status(), 503);
      await status.getByText('Goal settings are temporarily unavailable.', { exact: true }).waitFor();
      assert.equal(await retry.getAttribute('aria-disabled'), null);
      assert.equal(await focusOn(retry), true);
      phase = 'transport';
      await retry.press('Enter');
      await status.getByText('Goal settings are temporarily unavailable.', { exact: true }).waitFor();
      assert.equal(await retry.getAttribute('aria-disabled'), null);
      assert.equal(await focusOn(retry), true);
      phase = 'real';
      const recovered = page.waitForResponse(response => response.url() === origin.origin + goalPath);
      await retry.press('Enter');
      assert.equal((await recovered).status(), 200);
      await status.getByText(/^Save an approved Canvas feed first\./).waitFor();
      assert.equal(await rawRetry.isVisible(), false);
      assert.equal(await focusOn(status), true);
      assert.equal(await reviewButton.isDisabled(), true, 'A read must not grant source or scheduling approval.');
      assert.equal(await dirtyTitle.inputValue(), draft);
      await rawRetry.dispatchEvent('click');
      assert.deepEqual(attempts, ['boot', 'held', 'transport', 'real']);
    }
    assert.deepEqual(measured, attempts.slice(1).map(() => ['GET', goalPath]));
    assert.equal(await page.evaluate(() => window.goalRetryStorageCalls), 0);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await context.close();
  }
}

async function witnessFailedWrite() {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 780 } });
  const goalCalls = [];
  const blocked = [];
  try {
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin !== origin.origin || (method !== 'GET' && !(method === 'POST' &&
          ['/api/owner/login', '/api/owner/connections/canvas', goalPath].includes(url.pathname)))) {
        blocked.push(method);
        return route.abort();
      }
      if (url.pathname === goalPath) {
        goalCalls.push(method);
        if (method === 'POST') {
          assert.deepEqual(request.postDataJSON(), { action: 'save', localTime: '07:45', timeZone: 'America/New_York' });
          return route.fulfill({ status: 503, json: {} });
        }
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(origin.href);
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    const status = page.locator('#goal-status');
    await status.getByText(/^Save an approved Canvas feed first\./).waitFor();
    await page.getByLabel('Private Canvas calendar feed URL')
      .fill('https://symind-fixture.instructure.com/feeds/calendars/synthetic-goal-retry_123456.ics');
    await page.getByRole('button', { name: 'Save private feed', exact: true }).press('Enter');
    await status.getByText(/^No weekday schedule is saved\./).waitFor();
    await page.locator('#goal-time').fill('07:45');
    await page.locator('#goal-zone').fill('America/New_York');
    await page.getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    assert.deepEqual(goalCalls, ['GET', 'GET']);
    await page.getByRole('button', { name: 'Arm weekday schedule', exact: true }).press('Enter');
    await status.getByText(/^Goal settings are unavailable\./).waitFor();
    const retry = page.locator('#goal-status ~ button').first();
    assert.equal(await retry.isVisible(), false);
    await retry.dispatchEvent('click');
    assert.equal(await page.locator('#goal-time').inputValue(), '07:45');
    assert.equal(await page.locator('#goal-zone').inputValue(), 'America/New_York');
    assert.deepEqual(goalCalls, ['GET', 'GET', 'POST']);
    assert.deepEqual(blocked, []);
  } finally { await context.close(); }
}

try {
  for (const colorScheme of ['light', 'dark']) await witness(colorScheme, 'recover');
  await witness('light', 'lock');
  await witness('light', 'deny');
  await witnessFailedWrite();
  console.log('Goals manual retry: 429/503/transport then real owner GET, no reconnect, duplicate or hidden requests; 320px/200% focus, dirty draft kept, 401, failed Confirm and late Lock remain closed.');
} finally { await browser.close(); }
