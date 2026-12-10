import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('Use a synthetic token and a separate disposable local Worker database.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath
  ? { executablePath, chromiumSandbox: true }
  : { channel: 'chrome' });
const goalPath = '/api/owner/goals/school-day';
const isFocused = locator => locator.evaluate(node => node === document.activeElement);

try {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 780 },
    colorScheme: process.env.SYMIND_SMOKE_GOAL_DARK === '1' ? 'dark' : 'light' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  page.setDefaultTimeout(8_000);
  const forbidden = [];
  const pauseRequests = [];
  let pendingPause;
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin !== origin.origin || (method !== 'GET' &&
        !(method === 'POST' && ['/api/owner/login', '/api/owner/connections/canvas', goalPath].includes(url.pathname)))) {
      forbidden.push(method);
      return route.abort();
    }
    if (method !== 'POST' || url.pathname !== goalPath || request.postDataJSON()?.action !== 'pause') {
      return route.continue();
    }
    pauseRequests.push('pause');
    const held = pendingPause;
    if (!held || held.received) return route.fulfill({ status: 409, json: {} });
    held.received = true;
    const actual = held.fail ? null : await route.fetch();
    const payload = actual && await actual.json();
    held.capture({ status: actual?.status() ?? 503, payload });
    await held.untilRelease;
    if (actual) return route.fulfill({ response: actual });
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto(origin.href + '#school-goal');
  const goals = page.getByRole('region', { name: 'School-day deadline check', exact: true });
  const button = name => goals.getByRole('button', { name, exact: true });
  const status = page.locator('#goal-status');
  await page.getByLabel('Owner access token').evaluate((node, value) => { node.value = value; }, token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await status.getByText(/^Save an approved Canvas feed first/).waitFor();
  const feed = page.getByLabel('Private Canvas calendar feed URL');
  await feed.fill('https://symind-fixture.instructure.com/feeds/calendars/synthetic-pause-focus_123456.ics');
  await page.getByRole('button', { name: 'Save private feed', exact: true }).press('Enter');
  await page.getByText('Private feed saved. Manage automatic checks in Goals.', { exact: true }).waitFor();
  await status.getByText(/^No weekday schedule is saved/).waitFor();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  const review = button('Review weekday schedule');
  const pause = button('Pause schedule');

  async function checkPause(mode) {
    if (mode === 'lock') await goals.getByLabel('Check time', { exact: true }).fill('08:01');
    await review.press('Enter');
    const armed = page.waitForResponse(result => result.url() === origin.origin + goalPath &&
      result.request().method() === 'POST' && result.request().postDataJSON()?.action === 'save');
    await button(mode === 'stay' ? 'Arm weekday schedule' :
      mode === 'lock' ? 'Update weekday schedule' : 'Resume weekday schedule').press('Enter');
    assert.equal((await (await armed).json()).goal.status, 'active');
    await status.getByText(/^Weekday schedule saved/).waitFor();
    await pause.waitFor();
    const before = pauseRequests.length;
    const { promise, resolve } = Promise.withResolvers();
    const { promise: untilRelease, resolve: release } = Promise.withResolvers();
    pendingPause = { untilRelease, capture: resolve, fail: mode === 'error' };
    try {
      await pause.press('Enter');
      const response = await promise;
      assert.equal(response.status, mode === 'error' ? 503 : 200);
      if (mode !== 'error') assert.equal(response.payload.goal.status, 'paused');
      assert.equal(await isFocused(pause), true, 'Pending Pause must retain keyboard focus.');
      assert.equal(await pause.getAttribute('aria-disabled'), 'true');
      assert.equal(await pause.evaluate(node => node.disabled), false);
      if (mode === 'stay') {
        await page.keyboard.press('Enter');
        await page.keyboard.press('Space');
        await pause.click({ force: true });
        assert.equal(pauseRequests.length, before + 1);
      } else if (mode === 'tab') {
        await page.keyboard.press('Tab');
        assert.equal(await isFocused(pause), false);
      } else if (mode === 'route') {
        await goals.getByRole('link', { name: 'View Canvas check history', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#activity');
      } else if (mode === 'lock') {
        await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        assert.equal(await goals.isVisible(), false);
      }
      const priorFocus = await page.evaluateHandle(() => document.activeElement);
      const finished = page.waitForResponse(result => result.url() === origin.origin + goalPath &&
        result.request().method() === 'POST');
      release();
      const received = await finished;
      assert.equal(await received.finished(), null);
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
      if (mode === 'lock') {
        assert.equal(await goals.isVisible(), false);
        assert.equal(await status.textContent(), '');
      } else if (mode === 'error') {
        await status.getByText(/^Goal settings are unavailable/).waitFor();
        assert.equal(await pause.getAttribute('aria-disabled'), null);
      } else {
        await status.getByText(/^Schedule paused/).waitFor();
        assert.equal(await pause.isVisible(), false);
      }
      if (mode === 'stay') assert.equal(await isFocused(review), true);
      else assert.equal(await priorFocus.evaluate(node => node === document.activeElement), true);
      await priorFocus.dispose();
      assert.equal(pauseRequests.length, before + 1);
      if (mode === 'route') {
        await page.getByRole('link', { name: 'Back to Canvas schedule', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#school-goal');
      }
      if (mode === 'error') {
        // The failed response leaves the actual saved goal armed; reload the
        // projection via its existing source-change path before the next case.
        const refreshed = page.waitForResponse(origin.origin + goalPath);
        await page.evaluate(() => document.dispatchEvent(new Event('symind-canvas-settings')));
        await refreshed;
        await status.getByText(/^Weekday schedule saved/).waitFor();
      }
    } finally {
      release();
      pendingPause = undefined;
    }
  }
  for (const mode of ['stay', 'tab', 'route', 'error', 'lock']) await checkPause(mode);
  assert.deepEqual(forbidden, []);
  assert.deepEqual(errors, []);
  await context.close();
  console.log('Actual local Goals Pause: 320px/200% keyboard, one request per action, pending focus and conditional handoff.');
} finally {
  await browser.close();
}
