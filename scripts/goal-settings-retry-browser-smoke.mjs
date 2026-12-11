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

async function witnessUnconfirmedSaves() {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 780 } });
  const goalCalls = [];
  const measured = [];
  const blocked = [];
  let stage = null;
  let delivered = 0;
  let measure = false;
  try {
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin !== origin.origin || (method !== 'GET' && !(method === 'POST' &&
          ['/api/owner/login', '/api/owner/connections/canvas', goalPath].includes(url.pathname)))) {
        blocked.push(method);
        return route.abort();
      }
      if (measure) measured.push([method, url.pathname]);
      if (url.pathname !== goalPath) return route.continue();
      goalCalls.push(method);
      if (method !== 'POST') return route.continue();
      assert.ok(stage);
      assert.equal(new URL(request.url()).search, '');
      assert.match(request.headers()['x-symind-goal-review'] ?? '', /^v1\./);
      assert.deepEqual(request.postDataJSON(), { action: 'save', ...stage.change });
      if (!stage.deliver) return route.fulfill({ status: 503, json: {} });
      // Submit the ordinary approved write exactly once on the loopback
      // Worker, then withhold its real receipt from the browser.
      delivered++;
      const response = await route.fetch({ maxRedirects: 0 });
      assert.equal(response.status(), 200);
      const { goal } = await response.json();
      assert.deepEqual({ localTime: goal.localTime, timeZone: goal.timeZone, status: goal.status },
        { ...stage.change, status: 'active' });
      assert.equal(goal.revision, 1);
      return route.abort('failed');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const startup = ['/api/owner/connections/canvas', goalPath, '/api/owner/inbox', '/api/owner/activity',
      '/api/owner/today/canvas'];
    await page.goto(origin.href);
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await Promise.all([...startup.map(async path => {
      const reply = await page.waitForResponse(origin.origin + path);
      assert.equal(reply.status(), 200);
      assert.equal(await reply.finished(), null);
    }), page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter')]);
    const status = page.locator('#goal-status');
    await status.getByText(/^Save an approved Canvas feed first\./).waitFor();
    await page.getByLabel('Private Canvas calendar feed URL')
      .fill('https://symind-fixture.instructure.com/feeds/calendars/synthetic-goal-retry_123456.ics');
    await Promise.all([page.waitForResponse(origin.origin + '/api/owner/today/canvas'),
      page.getByRole('button', { name: 'Save private feed', exact: true }).press('Enter')]);
    await status.getByText(/^No weekday schedule is saved\./).waitFor();
    assert.deepEqual(goalCalls, ['GET', 'GET']);

    const panel = page.locator('#school-goal');
    const draftTitle = page.locator('#draft-form').getByLabel('Title', { exact: true });
    const plannerDraft = 'Synthetic separate draft kept while checking a save';
    await draftTitle.fill(plannerDraft);
    await page.evaluate(() => {
      window.goalCheckDatabaseCalls = 0;
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = proto[name];
          proto[name] = function (...args) {
            window.goalCheckDatabaseCalls++;
            return original.apply(this, args);
          };
        }
      }
      document.documentElement.style.fontSize = '200%';
    });
    const time = page.locator('#goal-time');
    const zone = page.locator('#goal-zone');
    const review = panel.getByRole('button', { name: 'Review weekday schedule', exact: true });
    const check = panel.getByRole('button', { name: 'Check saved schedule', exact: true });
    const visibleReview = panel.getByRole('region', { name: 'Review weekday schedule', exact: true });
    const saved = { localTime: '07:45', timeZone: 'America/New_York' };
    const other = { localTime: '09:15', timeZone: 'Pacific/Auckland' };
    measure = true;
    for (const [i, change] of [saved, other].entries()) {
      stage = { change, deliver: i === 0 };
      const rawZone = ' ' + change.timeZone + ' ';
      const alreadyMeasured = measured.length;
      await time.fill(change.localTime);
      await zone.fill(rawZone);
      await review.press('Enter');
      assert.equal(await visibleReview.isVisible(), true);
      assert.equal(measured.length, alreadyMeasured);
      await visibleReview.getByRole('button', { name: i === 0 ? 'Arm weekday schedule' : 'Update weekday schedule',
        exact: true }).press('Enter');
      await status.getByText(/^Could not confirm whether the schedule was saved\./).waitFor();
      assert.equal(await visibleReview.isVisible(), false);
      assert.equal(await review.isDisabled(), true);
      assert.equal(await time.inputValue(), change.localTime);
      assert.equal(await zone.inputValue(), rawZone);
      assert.equal(await panel.getByRole('button', { name: label, exact: true }).count(), 0);
      await page.locator('#goal-review-confirm').dispatchEvent('click');
      assert.deepEqual(measured.slice(alreadyMeasured), [['POST', goalPath]]);

      await panel.getByRole('link', { name: 'View Canvas check history', exact: true }).focus();
      await page.keyboard.press('Tab');
      assert.equal(await focusOn(check), true);
      await check.scrollIntoViewIfNeeded();
      assert.equal(await check.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && button.scrollWidth <= button.clientWidth &&
          button.matches(':focus-visible') && button.contains(document.elementFromPoint(
            (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2));
      }), true);
      const checked = page.waitForResponse(reply => reply.url() === origin.origin + goalPath);
      await page.keyboard.press('Enter');
      const result = await checked;
      assert.equal(result.status(), 200);
      const { goal } = await result.json();
      assert.equal(goal.revision, 1);
      assert.equal(goal.localTime, saved.localTime);
      assert.equal(goal.timeZone, saved.timeZone);
      await status.getByText('Currently saved: 07:45 (America/New_York), not paused.', { exact: false }).waitFor();
      assert.equal(await check.isVisible(), false);
      assert.equal(await focusOn(status), true);
      assert.equal(await visibleReview.isVisible(), false);
      assert.equal(await time.inputValue(), change.localTime);
      assert.equal(await zone.inputValue(), rawZone);
      assert.equal(await draftTitle.inputValue(), plannerDraft);
      assert.deepEqual(measured.slice(alreadyMeasured), [['POST', goalPath], ['GET', goalPath]]);
    }
    await review.press('Enter');
    assert.match(await visibleReview.textContent(), /09:15 in Pacific\/Auckland/);
    await visibleReview.getByRole('button', { name: 'Cancel review', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await panel.isVisible(), false);
    assert.equal(await page.locator('#goal-status').textContent(), '');
    assert.equal(await zone.inputValue(), '');
    assert.equal(await draftTitle.inputValue(), '');
    assert.equal(await page.evaluate(() => window.goalCheckDatabaseCalls), 0);
    assert.equal(delivered, 1);
    assert.deepEqual(goalCalls, ['GET', 'GET', 'POST', 'GET', 'POST', 'GET']);
    assert.deepEqual(measured, [['POST', goalPath], ['GET', goalPath], ['POST', goalPath], ['GET', goalPath]]);
    assert.deepEqual(blocked, []);
  } finally { await context.close(); }
}

async function witnessCanvasSettings(colorScheme, mode) {
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme, viewport: { width: 320, height: 780 } });
  const canvasPath = '/api/owner/connections/canvas';
  const grabbed = defer();
  const release = defer();
  const settled = defer();
  const attempts = [];
  const unexpected = [];
  let measuring = false;
  const measured = [];
  let phase = 'boot';
  try {
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      if (url.origin !== origin.origin || (method !== 'GET' &&
          !(method === 'POST' && url.pathname === '/api/owner/login'))) {
        unexpected.push([method, url.origin === origin.origin]);
        return route.abort();
      }
      if (measuring) measured.push([method, url.pathname]);
      if (url.pathname !== canvasPath) return route.continue();
      assert.equal(url.search, '');
      attempts.push(phase);
      if (phase === 'boot') return route.fulfill({ status: mode === 'deny' ? 401 : 503, json: {} });
      if (phase === 'ready') return route.fulfill({ json: { available: true, saved: true, ready: true } });
      assert.equal(phase, 'held');
      grabbed.resolve();
      await release.promise;
      try {
        return await (mode === 'lock' ? route.fulfill({ json: { available: true, saved: true, ready: true } }) :
          route.fulfill({ status: 429, json: {} }));
      } catch (error) {
        if (mode !== 'lock') throw error;
      } finally { settled.resolve(); }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const panel = page.locator('#canvas-connection');
    const status = panel.locator('#canvas-status');
    const retry = panel.locator('#canvas-settings-retry');
    const form = panel.locator('#canvas-form');
    const source = panel.locator('#canvas-url');
    await page.goto(origin.href);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    assert.equal(await retry.isVisible(), false);
    const startup = [canvasPath, goalPath, '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'];
    const reads = Promise.all(startup.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await reads;
    await page.locator('#desk-nav a[href="#canvas-connection"]').press('Enter');
    const unavailable = 'Canvas settings unavailable.';
    const denied = 'Your session has ended. Reload and sign in to see Canvas settings.';
    await status.getByText(mode === 'deny' ? denied : unavailable, { exact: true }).waitFor();
    assert.equal(await form.isVisible(), false);
    assert.equal(await panel.locator('#canvas-goal-next').isVisible(), false);
    assert.equal(await source.inputValue(), '');
    measuring = true;
    if (mode === 'deny') {
      assert.equal(await retry.isVisible(), false);
      await retry.dispatchEvent('click');
      assert.deepEqual(attempts, ['boot']);
      assert.deepEqual(measured, []);
      assert.deepEqual(unexpected, []);
      return;
    }

    assert.equal(await retry.isVisible(), true);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    assert.equal(await retry.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    }), true);
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    await context.setOffline(false);
    await page.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    await retry.dispatchEvent('click');
    assert.deepEqual(attempts, ['boot']);
    assert.deepEqual(measured, []);

    phase = 'held';
    await retry.press('Enter');
    await grabbed.promise;
    try {
      assert.equal(await retry.getAttribute('aria-disabled'), 'true');
      assert.equal(await focusOn(retry), true);
      await page.keyboard.press('Enter');
      assert.deepEqual(attempts, ['boot', 'held']);
      if (mode === 'lock') await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    } finally { release.resolve(); }
    await settled.promise;
    if (mode === 'lock') {
      assert.equal(await panel.isVisible(), false);
      assert.equal(await retry.isVisible(), false);
      assert.equal(await status.textContent(), '');
      assert.equal(await source.inputValue(), '');
      assert.deepEqual(attempts, ['boot', 'held']);
    } else {
      await status.getByText(unavailable, { exact: true }).waitFor();
      assert.equal(await focusOn(retry), true);
      assert.equal(await retry.getAttribute('aria-disabled'), null);
      phase = 'ready';
      await retry.press('Enter');
      await status.getByText('Private feed saved. Manage automatic checks in Goals.', { exact: true }).waitFor();
      assert.equal(await retry.isVisible(), false);
      assert.equal(await focusOn(status), true);
      assert.equal(await source.inputValue(), '');
      assert.equal(await panel.locator('#canvas-goal-next').isVisible(), true);
      assert.deepEqual(attempts, ['boot', 'held', 'ready']);
    }
    assert.deepEqual(measured, Array(mode === 'lock' ? 1 : 2).fill(['GET', canvasPath]));
    assert.deepEqual(unexpected, []);
  } finally { await context.close(); }
}

async function witnessConfirmedCanvasChanges() {
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'dark',
    viewport: { width: 320, height: 780 } });
  const canvasPath = '/api/owner/connections/canvas';
  const todayPath = '/api/owner/today/canvas';
  const syntheticUrl = 'https://example.test/private/calendar_synthetic.ics';
  const attempts = [];
  const denied = [];
  let saved = false;
  let interruptNextRead = false;
  try {
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      if (url.origin !== origin.origin || (method !== 'GET' &&
          !(method === 'POST' && [canvasPath, '/api/owner/login'].includes(url.pathname)))) {
        denied.push([method, url.origin === origin.origin]);
        return route.abort();
      }
      if (url.pathname !== canvasPath) return route.continue();
      assert.equal(url.search, '');
      if (method === 'POST') {
        const expected = saved ? { action: 'remove' } : { action: 'save', url: syntheticUrl };
        assert.deepEqual(req.postDataJSON(), expected);
        attempts.push(['POST', expected.action]);
        saved = !saved;
        interruptNextRead = true;
        return route.fulfill({ json: { saved } });
      }
      attempts.push(['GET']);
      if (interruptNextRead) {
        interruptNextRead = false;
        return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: { available: true, saved, ready: saved } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(origin.href);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    const startup = [canvasPath, goalPath, '/api/owner/inbox', '/api/owner/activity', todayPath];
    const reads = Promise.all(startup.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await reads;
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await page.locator('#desk-nav a[href="#canvas-connection"]').press('Enter');
    const panel = page.locator('#canvas-connection');
    const status = panel.locator('#canvas-status');
    const form = panel.locator('#canvas-form');
    const source = panel.locator('#canvas-url');
    const save = panel.locator('#canvas-form button');
    const disconnect = panel.locator('#canvas-remove');
    const retry = panel.getByRole('button', { name: 'Check saved Canvas settings', exact: true });
    const goalLink = panel.locator('#canvas-goal-next');
    await status.getByText('No private feed is saved.', { exact: true }).waitFor();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const seen = [];
    page.on('request', req => {
      const requestPath = new URL(req.url()).pathname;
      if (requestPath.startsWith('/api/')) seen.push([req.method(), requestPath]);
    });

    for (const action of ['save', 'remove']) {
      const start = attempts.length;
      const before = seen.length;
      const fresh = Promise.all([goalPath, todayPath].map(path => page.waitForResponse(origin.origin + path)));
      if (action === 'save') {
        await source.fill(syntheticUrl);
        await save.press('Enter');
      } else {
        const confirm = page.waitForEvent('dialog');
        const key = disconnect.press('Enter');
        const dialog = await confirm;
        assert.match(dialog.message(), /Disconnect Canvas/);
        await dialog.accept();
        await key;
      }
      await fresh;
      const first = action === 'save' ? 'Symind confirmed the feed save.' : 'Symind confirmed the disconnect.';
      await status.getByText(first + ' Current settings are unavailable. Check saved settings before making another change.',
        { exact: true }).waitFor();
      assert.equal(await form.isVisible(), false);
      assert.equal(await disconnect.isVisible(), false);
      assert.equal(await goalLink.isVisible(), false);
      assert.equal(await source.inputValue(), '');
      assert.equal((await status.textContent()).includes(syntheticUrl), false);
      await form.dispatchEvent('submit');
      await disconnect.dispatchEvent('click');
      await retry.dispatchEvent('click');
      assert.deepEqual(attempts.slice(start), [['POST', action], ['GET']]);
      assert.deepEqual(seen.slice(before).toSorted(),
        [['POST', canvasPath], ['GET', canvasPath], ['GET', goalPath], ['GET', todayPath]].toSorted());
      await retry.focus();
      assert.equal(await retry.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
      }), true);
      await page.keyboard.press('Enter');
      await status.getByText(action === 'save' ? 'Private feed saved. Manage automatic checks in Goals.' :
        'No private feed is saved.', { exact: true }).waitFor();
      assert.equal(await retry.isVisible(), false);
      assert.equal(await focusOn(status), true);
      assert.equal(await disconnect.isVisible(), action === 'save');
      assert.equal(await goalLink.isVisible(), action === 'save');
      assert.deepEqual(attempts.slice(start), [['POST', action], ['GET'], ['GET']]);
      assert.deepEqual(seen.slice(before).toSorted(),
        [['POST', canvasPath], ['GET', canvasPath], ['GET', canvasPath], ['GET', goalPath], ['GET', todayPath]].toSorted());
    }
    assert.deepEqual(denied, []);
  } finally { await context.close(); }
}

try {
  for (const colorScheme of ['light', 'dark']) await witness(colorScheme, 'recover');
  await witness('light', 'lock');
  await witness('light', 'deny');
  await witnessUnconfirmedSaves();
  for (const colorScheme of ['light', 'dark']) await witnessCanvasSettings(colorScheme, 'recover');
  await witnessCanvasSettings('light', 'lock');
  await witnessCanvasSettings('light', 'deny');
  await witnessConfirmedCanvasChanges();
  console.log('Canvas acknowledged changes: Save and Disconnect followed by 503; exact GET-only recovery, no replay, redacted screen and one normal Goal/Today refresh.');
  console.log('Canvas settings manual retry: 503/429/read-only recovery, 320px/200% focus, no reconnect or duplicate requests, 401 and late Lock.');
  console.log('Goals manual retry: 429/503/transport then real owner GET, no reconnect, duplicate or hidden requests; 320px/200% focus, dirty draft kept, 401 and late Lock remain closed.');
  console.log('Goals unconfirmed Save: one real dropped receipt and one withheld 503; explicit GET reports the actual current schedule, both drafts kept, no replay or storage.');
} finally { await browser.close(); }
