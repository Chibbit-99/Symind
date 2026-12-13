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
  const refuseChangedSlot = async () => {
    await confirm.press('Enter');
    await goals.getByText('The first future weekday slot changed. Review the schedule again before saving.',
      { exact: true }).waitFor();
    assert.equal(await review.isVisible(), false);
    await noDeviceSlot();
    assert.equal(await displayed.count(), 0);
    assert.equal(await slot.textContent(), '');
    assert.equal(await startReview.evaluate(node => node === document.activeElement), true);
    assert.deepEqual([await time.inputValue(), await zone.inputValue()], ['07:45', 'America/New_York']);
    assert.deepEqual(requests, []);
  };
  await refuseChangedSlot(); // Equality at the old slot already means it is not in the future.
  await first('2027-03-16T11:45:00.000Z', 'Tuesday');
  await page.clock.setFixedTime(new Date('2027-03-15T11:44:59.999Z'));
  assert.equal(await displayed.getAttribute('datetime'), '2027-03-16T11:45:00.000Z');
  await refuseChangedSlot(); // A backwards clock adjustment changed the next slot too.
  await page.clock.setFixedTime(new Date('2027-03-15T11:45:00Z'));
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
async function witnessElapsed(colorScheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US', colorScheme,
    viewport: { width: 320, height: 800 } });
  try {
    const path = '/api/owner/goals/school-day';
    const planned = Date.parse('2027-03-16T12:00:00Z');
    const start = planned - 20_000;
    const status = { localTime: '08:00', timeZone: 'America/New_York', status: 'active', nextRunAt: planned };
    const armed = { sourceReady: true, dispatchEnabled: true, goal: status };
    let response = armed;
    const forbidden = [];
    const reads = [];
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin.origin || (request.method() !== 'GET' &&
          !(request.method() === 'POST' && url.pathname === '/api/owner/login'))) {
        forbidden.push(request.method());
        return route.abort();
      }
      if (url.pathname !== path) return route.continue();
      // Keep actual owner authorization. This fixture simulates the existing
      // response of an armed scheduler without enabling one in the Worker.
      const actual = await route.fetch();
      assert.equal(actual.status(), 200);
      reads.push(request.method());
      return response === null ? route.fulfill({ status: 503, json: {} }) :
        route.fulfill({ headers: response.sourceReady ? { 'X-Symind-Goal-Review': 'v1.1.1' } : {}, json: response });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    page.setDefaultTimeout(8_000);
    await page.clock.install({ time: new Date(start - 60_000) });
    await page.clock.pauseAt(new Date(start));
    await page.goto(origin.href);
    // Own the override on one page CDP session so it can change in place.
    const timezone = await context.newCDPSession(page);
    const setDeviceZone = async timezoneId => {
      await timezone.send('Emulation.setTimezoneOverride', { timezoneId });
      assert.equal(await page.evaluate(() => new Intl.DateTimeFormat().resolvedOptions().timeZone), timezoneId);
    };
    await setDeviceZone('UTC');
    const notice = page.locator('#goal-planned-elapsed');
    const devicePlan = page.locator('#goal-planned-device-time');
    const noDevicePlan = async () => {
      assert.equal(await devicePlan.isVisible(), false);
      assert.equal(await devicePlan.textContent(), '');
    };
    const expectDevicePlan = async (when = planned) => {
      await devicePlan.waitFor();
      assert.match(await devicePlan.textContent(), /^Last reported plan on this device: Mar 16, 2027, 12:00.* \(UTC\)\.$/);
      assert.equal(await devicePlan.locator('time').getAttribute('datetime'), new Date(when).toISOString());
      assert.equal(await devicePlan.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].every(line => line.left >= 0 && line.right <= innerWidth);
      }), true);
    };
    const sourceAction = page.locator('#goal-source-action a');
    const noSourceAction = async () => {
      assert.equal(await sourceAction.isVisible(), false);
      assert.equal(await sourceAction.getAttribute('href'), null);
    };
    await noSourceAction();
    await noDevicePlan();
    const unavailable = page.getByText(/^Goal settings are unavailable\./);
    const elapsed = notice.getByText('The last reported planned time has passed on this device. This does not show whether ' +
      'the check ran. See Canvas check history for recorded outcomes.', { exact: true });
    assert.equal(await notice.textContent(), '');
    const paths = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
      '/api/owner/activity', '/api/owner/today/canvas'];
    const authorized = Promise.all(paths.map(route => page.waitForResponse(origin.origin + route)));
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await authorized;
    const goals = page.getByRole('region', { name: 'School-day deadline check', exact: true });
    const activity = page.getByRole('region', { name: 'Activity', exact: true });
    const history = goals.getByRole('link', { name: 'View Canvas check history', exact: true });
    const scheduled = goals.getByText(/^Schedule armed\. Next planned check:/);
    await scheduled.waitFor();
    await expectDevicePlan();
    await noSourceAction();
    assert.equal(await notice.textContent(), '');
    const time = goals.getByLabel('Check time', { exact: true });
    const zone = goals.getByLabel('Time zone (for example, Australia/Sydney)', { exact: true });
    await time.fill('08:30');
    await zone.fill('Pacific/Auckland');
    await goals.getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    const review = goals.getByRole('region', { name: 'Review weekday schedule', exact: true });
    const draft = await review.textContent();
    const requests = [];
    page.on('request', req => requests.push(`${req.method()} ${new URL(req.url()).pathname}`));
    await page.evaluate(() => {
      globalThis.elapsedIO = [];
      for (const [proto, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) { globalThis.elapsedIO.push(method); return original.apply(this, args); };
        }
      }
    });
    await context.setOffline(true);
    await page.clock.runFor(19_999);
    assert.equal(await notice.textContent(), '');
    await page.clock.runFor(1);
    await elapsed.waitFor();
    assert.equal(await review.textContent(), draft);
    const focused = node => node === document.activeElement;
    assert.equal(await review.getByRole('button', { name: 'Cancel review', exact: true }).evaluate(focused), true);
    await page.clock.setSystemTime(new Date(start));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await notice.textContent(), '');
    await page.clock.runFor(20_000);
    await elapsed.waitFor();
    // Deterministic visibility signal on the actual owner document.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(await notice.textContent(), '');
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await elapsed.waitFor();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expectDevicePlan();
    const savedPlan = await scheduled.textContent();
    await setDeviceZone('Pacific/Auckland');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.match(await devicePlan.textContent(), /^Last reported plan on this device: Mar 17, 2027, 1:00.* \(Pacific\/Auckland\)\.$/);
    assert.equal(await devicePlan.locator('time').getAttribute('datetime'), new Date(planned).toISOString());
    assert.equal(await scheduled.textContent(), savedPlan);
    assert.equal(await review.textContent(), draft);
    assert.equal(await review.getByRole('button', { name: 'Cancel review', exact: true }).evaluate(focused), true);
    await setDeviceZone('America/New_York');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await noDevicePlan();
    await setDeviceZone('UTC');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectDevicePlan();
    assert.equal(await notice.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].every(line => line.left >= 0 && line.right <= innerWidth);
    }), true);
    await history.press('Enter');
    await page.waitForURL(url => url.hash === '#activity');
    assert.equal(await activity.evaluate(focused), true);
    await activity.getByRole('link', { name: 'Back to Canvas schedule', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#school-goal');
    assert.equal(await goals.evaluate(focused), true);
    assert.equal(await review.textContent(), draft);
    assert.deepEqual([await time.inputValue(), await zone.inputValue()], ['08:30', 'Pacific/Auckland']);
    assert.deepEqual(reads, ['GET']);
    assert.deepEqual(requests, []);

    await context.setOffline(false);
    const observeProjection = async (next, wasMissing = false) => {
      response = next;
      // Existing source-change event already refreshes Goals and Today.
      // Require precisely those two reads; the elapsed notice never fetches.
      const before = requests.length;
      const receipts = [path, '/api/owner/today/canvas'].map(url => page.waitForResponse(origin.origin + url));
      await page.evaluate(wasMissing => {
        document.dispatchEvent(new Event('symind-canvas-settings'));
        const equivalent = document.getElementById('goal-planned-device-time');
        if (!equivalent.hidden || equivalent.textContent) throw new Error('Stale device time during loading.');
        if (wasMissing) {
          const link = document.querySelector('#goal-source-action a');
          if (!link.closest('[hidden]') || link.hasAttribute('href')) {
            throw new Error('A stale source action remained active during review refresh.');
          }
        }
      }, wasMissing);
      await Promise.all(receipts);
      assert.deepEqual(requests.slice(before).sort(), [`GET ${path}`, 'GET /api/owner/today/canvas']);
    };
    const states = [
      [{ ...armed, dispatchEnabled: false }, /Weekday schedule saved/],
      [{ ...armed, goal: { ...status, status: 'paused', nextRunAt: null } }, /^Schedule paused\./],
      [{ ...armed, goal: { ...status, nextRunAt: null } }, /No next check is scheduled/],
      [{ ...armed, sourceReady: false }, /^Save an approved Canvas feed first/],
      [{ ...armed, goal: null }, /No weekday schedule is saved/],
    ];
    let wasMissing = false;
    for (const [next, expected] of states) {
      await observeProjection(next, wasMissing);
      await goals.getByText(expected).waitFor();
      await noDevicePlan();
      assert.equal(await notice.textContent(), '');
      wasMissing = !next.sourceReady;
      if (!wasMissing) {
        await noSourceAction();
        continue;
      }
      const link = goals.getByRole('link', { name: 'Open Canvas connection settings', exact: true });
      const connection = page.getByRole('region', { name: 'Canvas calendar', exact: true });
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), '#canvas-connection');
      assert.equal(await time.isDisabled(), true);
      assert.equal(await link.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()].every(rect => rect.left >= 0 && rect.right <= innerWidth);
      }), true);
      const before = requests.length;
      await context.setOffline(true);
      await link.press('Enter');
      await page.waitForURL(url => url.hash === '#canvas-connection');
      assert.equal(await connection.evaluate(focused), true);
      await connection.getByRole('link', { name: 'Review weekday schedule in Goals' }).press('Enter');
      await page.waitForURL(url => url.hash === '#school-goal');
      assert.equal(await goals.evaluate(focused), true);
      assert.equal(requests.length, before);
      await context.setOffline(false);
    }
    for (const timeZone of ['UTC', 'Etc/UTC']) {
      await observeProjection({ ...armed, goal: { ...status, timeZone, localTime: '12:00' } });
      await page.waitForFunction(zone => document.getElementById('goal-status').textContent.endsWith(` (${zone}).`), timeZone);
      await noDevicePlan();
    }
    await observeProjection({ ...armed, goal: { ...status, timeZone: 'Pacific/Auckland', localTime: '01:00' } });
    await goals.getByText(/^Schedule armed\. Next planned check: Mar 17, 2027, .* \(Pacific\/Auckland\)\.$/).waitFor();
    await expectDevicePlan();
    await elapsed.waitFor();
    await observeProjection(null);
    await unavailable.waitFor();
    await noSourceAction();
    await noDevicePlan();
    assert.equal(await notice.textContent(), '');
    await observeProjection({ ...armed, goal: { ...status, nextRunAt: planned + 1_000 } });
    await scheduled.waitFor();
    await expectDevicePlan(planned + 1_000);
    assert.equal(await notice.textContent(), '');
    await observeProjection({ ...armed, sourceReady: false });
    await sourceAction.waitFor();
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await page.clock.runFor(2_000);
    assert.equal(await notice.textContent(), '');
    assert.equal(await goals.isVisible(), false);
    await noSourceAction();
    await noDevicePlan();
    assert.deepEqual(reads, Array(1 + states.length + 6).fill('GET'));
    assert.equal(requests.length, 2 * (states.length + 6));
    assert.deepEqual(await page.evaluate(() => globalThis.elapsedIO), []);
    assert.deepEqual(forbidden, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
async function witnessDevicePlanLock() {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 800 } });
  const path = '/api/owner/goals/school-day';
  try {
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      assert.equal(url.origin, origin.origin);
      assert.ok(method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'));
      if (url.pathname !== path) return route.continue();
      assert.equal((await route.fetch()).status(), 200);
      return route.fulfill({ json: { sourceReady: true, dispatchEnabled: true,
        goal: { status: 'active', localTime: '08:00', timeZone: 'America/New_York', nextRunAt: Date.UTC(2027, 2, 16, 12) } } });
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2027-03-16T11:59:00Z'));
    await page.goto(origin.href);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    const ready = Promise.all([path, '/api/owner/connections/canvas', '/api/owner/inbox', '/api/owner/activity',
      '/api/owner/today/canvas'].map(route => page.waitForResponse(origin.origin + route)));
    await page.getByLabel('Owner access token').fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await ready;
    const devicePlan = page.locator('#goal-planned-device-time');
    await devicePlan.waitFor();
    const requests = [];
    page.on('request', req => requests.push(req.method()));
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await devicePlan.isVisible(), false);
    assert.equal(await devicePlan.textContent(), '');
    assert.deepEqual(requests, []);
  } finally {
    await context.close();
  }
}
try {
  await witness('light');
  await witness('dark');
  await witnessElapsed('light');
  await witnessElapsed('dark');
  await witnessDevicePlanLock();
  console.log('Saved goal device time: the same reported instant, Auckland date rollover, same-zone alias suppression, pending/stale/paused/Lock clearing, no extra I/O.');
  console.log('Offline planned-time notice: exact boundary, moved clock, hidden/Lock and replacement projections, existing keyboard Activity link, 320px/200% both palettes and zero additional I/O.');
  console.log('Offline Chromium goal review: first weekday and device-local views of one instant, cross-day/DST, same-zone aliases, 320px/200% both themes, cancel/edit/stale/Lock and zero schedule/network/storage writes.');
} finally {
  await browser.close();
}
