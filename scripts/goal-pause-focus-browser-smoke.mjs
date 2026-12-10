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
  const goalReads = [];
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
    if (method === 'GET' && url.pathname === goalPath) goalReads.push(method);
    if (method !== 'POST' || url.pathname !== goalPath || request.postDataJSON()?.action !== 'pause') {
      return route.continue();
    }
    pauseRequests.push('pause');
    const held = pendingPause;
    if (!held || held.received) return route.fulfill({ status: 409, json: {} });
    held.received = true;
    assert.deepEqual(request.postDataJSON(), { action: 'pause' });
    assert.equal(request.headers()['x-symind-goal-review'], undefined);
    const actual = held.withheldStatus ? null : await route.fetch();
    const payload = actual && await actual.json();
    held.capture({ status: actual?.status() ?? held.withheldStatus, payload });
    await held.untilRelease;
    if (actual && !held.loseReceipt) return route.fulfill({ response: actual });
    return route.fulfill({ status: held.withheldStatus || 503, json: {} });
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
  const time = goals.getByLabel('Check time', { exact: true });
  const zone = page.locator('#goal-zone');
  const reconcile = button('Check saved schedule');
  const plannerTitle = page.locator('#draft-form [name=title]');
  const separateDraft = 'Synthetic planner draft kept during Pause verification';
  await plannerTitle.fill(separateDraft);

  async function checkPause(mode) {
    const uncertain = mode === 'lost' || mode === 'error';
    const definitive = mode === 'unauthorized' || mode === 'conflict';
    const withheldStatus = mode === 'error' ? 503 : mode === 'unauthorized' ? 401 : mode === 'conflict' ? 409 : 0;
    if (definitive || mode === 'lock') await time.fill(
      mode === 'unauthorized' ? '08:02' : mode === 'conflict' ? '08:03' : '08:01');
    await review.press('Enter');
    const armed = page.waitForResponse(result => result.url() === origin.origin + goalPath &&
      result.request().method() === 'POST' && result.request().postDataJSON()?.action === 'save');
    await button(mode === 'stay' ? 'Arm weekday schedule' :
      definitive || mode === 'lock' ? 'Update weekday schedule' : 'Resume weekday schedule').press('Enter');
    const saved = (await (await armed).json()).goal;
    assert.equal(saved.status, 'active');
    const expectedPaused = { ...saved, status: 'paused', nextRunAt: null, revision: saved.revision + 1 };
    await status.getByText(/^Weekday schedule saved/).waitFor();
    await pause.waitFor();
    if (uncertain) {
      await time.fill('06:37');
      await zone.fill('Etc/UTC');
    }
    const before = pauseRequests.length;
    const beforeReads = goalReads.length;
    const { promise, resolve } = Promise.withResolvers();
    const { promise: untilRelease, resolve: release } = Promise.withResolvers();
    pendingPause = { untilRelease, capture: resolve, withheldStatus, loseReceipt: mode === 'lost' };
    try {
      await pause.press('Enter');
      const response = await promise;
      assert.equal(response.status, withheldStatus || 200);
      if (!withheldStatus) assert.deepEqual(response.payload.goal, expectedPaused);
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
      } else if (uncertain) {
        await status.getByText(/^Could not confirm whether the schedule was paused\. It may still be active\./).waitFor();
        assert.equal(received.status(), 503);
        assert.equal(await pause.getAttribute('aria-disabled'), 'true');
        assert.equal(await review.isDisabled(), true);
        assert.equal(await reconcile.isEnabled(), true);
        await reconcile.scrollIntoViewIfNeeded();
        assert.equal(await reconcile.evaluate(button => {
          const bounds = button.getBoundingClientRect();
          return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth &&
            button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
        }), true);
        assert.equal(await isFocused(reconcile), true);
        assert.equal(goalReads.length, beforeReads, 'Unconfirmed Pause must not automatically check or retry.');
        assert.deepEqual(await Promise.all([time.inputValue(), zone.inputValue(), plannerTitle.inputValue()]),
          ['06:37', 'Etc/UTC', separateDraft]);
      } else if (definitive) {
        const denial = mode === 'unauthorized' ? /^Goal settings are unavailable/ : /^Save an approved Canvas feed first/;
        await status.getByText(denial).waitFor();
        assert.equal(received.status(), withheldStatus);
        assert.equal(await reconcile.isVisible(), false);
        assert.equal(await pause.getAttribute('aria-disabled'), null);
        assert.equal(goalReads.length, beforeReads);
      } else {
        await status.getByText(/^Schedule paused/).waitFor();
        assert.equal(await pause.isVisible(), false);
      }
      if (mode === 'stay') assert.equal(await isFocused(review), true);
      else if (!uncertain) assert.equal(await priorFocus.evaluate(node => node === document.activeElement), true);
      await priorFocus.dispose();
      assert.equal(pauseRequests.length, before + 1);
      if (mode === 'route') {
        await page.getByRole('link', { name: 'Back to Canvas schedule', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#school-goal');
      }
      if (uncertain) {
        await pause.focus();
        await page.keyboard.press('Enter');
        assert.equal(pauseRequests.length, before + 1, 'The obsolete Pause control must not replay the action.');
        const checked = page.waitForResponse(result => result.url() === origin.origin + goalPath &&
          result.request().method() === 'GET');
        await reconcile.press('Enter');
        const answer = await checked;
        assert.equal(answer.status(), 200);
        const observed = (await answer.json()).goal;
        const paused = mode === 'lost';
        assert.deepEqual(observed, paused ? expectedPaused : saved);
        await status.getByText('Currently saved: ' + saved.localTime + ' (' + saved.timeZone + '), ' +
          (paused ? 'paused.' : 'not paused.'), { exact: false }).waitFor();
        assert.equal(await reconcile.isVisible(), false);
        assert.equal(await pause.isVisible(), !paused);
        if (!paused) assert.equal(await pause.getAttribute('aria-disabled'), null);
        assert.equal(await isFocused(status), true);
        assert.deepEqual(await Promise.all([time.inputValue(), zone.inputValue(), plannerTitle.inputValue()]),
          ['06:37', 'Etc/UTC', separateDraft]);
        assert.equal(goalReads.length, beforeReads + 1);
        assert.equal(pauseRequests.length, before + 1);
      } else if (definitive) {
        // Reset this negative fixture through the existing settings notification,
        // not through a recovery control: the failed Pause was never sent.
        const refreshed = page.waitForResponse(origin.origin + goalPath);
        await page.evaluate(() => document.dispatchEvent(new Event('symind-canvas-settings')));
        assert.equal((await refreshed).status(), 200);
        await status.getByText(/^Weekday schedule saved/).waitFor();
      }
    } finally {
      release();
      pendingPause = undefined;
    }
  }
  for (const mode of ['stay', 'tab', 'route', 'lost', 'error', 'unauthorized', 'conflict', 'lock']) await checkPause(mode);
  assert.deepEqual(forbidden, []);
  assert.deepEqual(errors, []);
  await context.close();
  console.log('Actual local Goals Pause: 320px/200% keyboard; unconfirmed reply checked with one explicit GET, committed and not-delivered outcomes distinguished, no replay, both drafts retained, definitive denial and Lock guarded.');
} finally {
  await browser.close();
}
