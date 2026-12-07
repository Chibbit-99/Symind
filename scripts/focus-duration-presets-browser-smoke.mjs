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
  await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.focusPresetStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  const focus = page.locator('#focus-timer');
  const presets = focus.getByRole('group', { name: 'Quick focus durations', exact: true });
  const five = presets.getByRole('button', { name: '5 min', exact: true });
  const fifteen = presets.getByRole('button', { name: '15 min', exact: true });
  const twentyFive = presets.getByRole('button', { name: '25 min', exact: true });
  const minutes = focus.getByLabel('Focus minutes');
  const time = focus.getByRole('timer');
  const start = focus.getByRole('button', { name: 'Start focus timer', exact: true });
  const pause = focus.getByRole('button', { name: 'Pause focus timer', exact: true });
  const reset = focus.getByRole('button', { name: 'Reset focus timer', exact: true });
  assert.equal(await twentyFive.getAttribute('aria-pressed'), 'true');
  await minutes.fill('7');
  assert.deepEqual(await presets.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-pressed'))),
    ['false', 'false', 'false']);
  await minutes.focus();
  await page.keyboard.press('Tab');
  assert.equal(await five.evaluate(button => button === document.activeElement), true);
  await five.press('Space');
  assert.equal(await five.evaluate(button => button === document.activeElement), true);
  assert.equal(await five.getAttribute('aria-pressed'), 'true');
  assert.equal(await minutes.inputValue(), '5');
  assert.equal(await time.textContent(), '05:00');
  await page.clock.fastForward(30_000);
  assert.equal(await time.textContent(), '05:00', 'A preset must not start the timer.');

  await start.press('Enter');
  await page.clock.fastForward(30_000);
  assert.equal(await time.textContent(), '04:30');
  assert.equal(await fifteen.isDisabled(), true);
  await fifteen.dispatchEvent('click');
  assert.equal(await minutes.inputValue(), '5');
  await pause.press('Enter');
  assert.equal(await twentyFive.isDisabled(), true);
  await twentyFive.dispatchEvent('click');
  await page.clock.fastForward(35_000);
  assert.equal(await time.textContent(), '04:30', 'A preset must not replace or resume a paused timer.');
  await reset.press('Enter');
  await fifteen.press('Enter');
  assert.equal(await time.textContent(), '15:00');
  assert.equal(await fifteen.getAttribute('aria-pressed'), 'true');
  await start.press('Enter');
  await page.clock.fastForward(15 * 60_000 + 1_000);
  await focus.getByText('Focus session complete.', { exact: true }).waitFor();
  await focus.getByRole('button', { name: 'Start break timer', exact: true }).press('Enter');
  assert.equal(await time.getAttribute('aria-label'), 'Break time remaining');
  assert.equal(await five.isDisabled(), true);
  await five.dispatchEvent('click');
  assert.equal(await minutes.inputValue(), '15');
  await page.clock.fastForward(5 * 60_000 + 1_000);
  await focus.getByText('Break complete.', { exact: true }).waitFor();
  await five.press('Enter');
  assert.equal(await time.getAttribute('aria-label'), 'Time remaining');
  assert.equal(await time.textContent(), '05:00');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await presets.isVisible(), false);
  await focus.locator('button').filter({ hasText: /^15 min$/ }).dispatchEvent('click');
  assert.equal(await minutes.inputValue(), '25');
  assert.equal(await focus.locator('#focus-time').textContent(), '25:00');
  assert.deepEqual(await page.evaluate(() => globalThis.focusPresetStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium focus durations: keyboard and 320px layout, no implicit countdown, active/paused/break/lock protections, zero network or storage calls.');
} finally {
  await browser.close();
}
