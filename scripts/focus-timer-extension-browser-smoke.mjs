import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath
  ? { executablePath, chromiumSandbox: true }
  : { channel: 'chrome' });
const confirm = (page, text) => page.getByText(text, { exact: true }).waitFor();
const scope = page => page.getByRole('region', { name: 'Focus timer', exact: true });
const which = (page, name) => scope(page).getByRole('button', { name, exact: true });
const add = page => which(page, 'Add 5 minutes');
const time = page => page.locator('#focus-time');
const receipt = page => page.locator('#desk-focus-receipt');
const receiptIs = (page, text) => receipt(page).getByText(text, { exact: true }).waitFor();
const field = page => page.locator('#focus-minutes');
const draft = page => page.getByRole('form', { name: 'Add a manual deadline', exact: true }).getByLabel('Title', { exact: true });
const storage = page => page.evaluate(() => globalThis.focusExtensionIO);
const focusIs = control => control.evaluate(e => e === document.activeElement);
const valueIs = (page, value) => time(page).getByText(value, { exact: true }).waitFor();
const start = page => which(page, 'Start focus timer');
const pause = page => which(page, 'Pause focus timer');
const reset = page => which(page, 'Reset focus timer');
const mainReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day',
  '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'];
const settle = page => Promise.all(mainReads.map(path => page.waitForResponse(origin.origin + path)));

try {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 800 },
    colorScheme: process.env.SYMIND_SMOKE_FOCUS_DARK === '1' ? 'dark' : 'light' });
  const requests = [];
  const blocked = [];
  const errors = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin === origin.origin && (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
      requests.push([method, url.pathname]);
      return route.continue();
    }
    blocked.push(method);
    return route.abort();
  });
  const a = await context.newPage();
  const b = await context.newPage();
  for (const page of [a, b]) {
    page.setDefaultTimeout(8_000);
    page.on('pageerror', () => errors.push('uncaught page error'));
    await page.clock.install({ time: new Date('2027-03-10T12:00:00Z') });
  }

  await a.goto(origin.href);
  await confirm(a, 'Sign in with your deployment’s access token.');
  assert.equal(await add(a).isVisible(), false);
  assert.equal(await receipt(a).isVisible(), false);
  assert.equal(await receipt(a).textContent(), '');
  const aReads = settle(a);
  await a.getByLabel('Owner access token').evaluate((e, value) => { e.value = value; }, token);
  await a.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await aReads;
  await confirm(a, 'Signed in as the owner.');
  const bReads = settle(b);
  await b.goto(origin.href);
  await bReads;
  await confirm(b, 'Signed in as the owner.');
  for (const page of [a, b]) {
    await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
    await valueIs(page, '25:00');
    await draft(page).fill(page === a ? 'Unsaved focus task' : 'Independent unsaved task');
    await page.evaluate(() => {
      const calls = [];
      globalThis.focusExtensionIO = calls;
      for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = prototype[name];
          prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
        }
      }
    });
  }

  const requestBaseline = requests.toSorted();
  await context.setOffline(true);
  await confirm(a, 'Browser offline');
  await confirm(b, 'Browser offline');
  await a.bringToFront();
  assert.equal(await add(a).isVisible(), false);
  const minutes = field(a);
  await minutes.fill('0');
  await minutes.press('Enter');
  assert.equal(await focusIs(minutes), true, 'Invalid duration must retain focus.');
  assert.equal(await start(a).isEnabled(), true, 'Invalid duration must not start.');
  assert.equal(await pause(a).isEnabled(), false);
  await minutes.fill('6');
  await minutes.press('Enter');
  await valueIs(a, '06:00');
  assert.equal(await start(a).isDisabled(), true, 'Valid duration starts from the field.');
  assert.equal(await focusIs(pause(a)), true, 'Enter from the duration field must focus Pause.');
  await a.keyboard.press('Space');
  assert.equal(await focusIs(which(a, 'Resume focus timer')), true);
  await a.clock.fastForward(30_000);
  await valueIs(a, '06:00');
  await reset(a).press('Enter');
  const preset = which(a, '5 min');
  await preset.press('Space');
  await valueIs(a, '05:00');
  assert.equal(await preset.getAttribute('aria-pressed'), 'true');
  await start(a).press('Enter');
  await a.clock.fastForward(30_000);
  await valueIs(a, '04:30');
  await receiptIs(a, 'Focus running · 04:30 left');
  assert.equal(await receipt(b).textContent(), '', 'An active timer must not appear in the other tab.');
  assert.equal(await preset.isDisabled(), true);
  assert.equal(await focusIs(pause(a)), true);
  await a.keyboard.press('Tab');
  assert.equal(await focusIs(add(a)), true);
  await a.keyboard.press('Space');
  await valueIs(a, '09:30');
  assert.equal(await field(a).inputValue(), '5');
  assert.equal(await preset.getAttribute('aria-pressed'), 'true');
  await a.clock.fastForward(30_000);
  await valueIs(a, '09:00');

  await a.evaluate(font => {
    document.documentElement.style.fontSize = '200%';
    if (font) document.documentElement.style.fontFamily = font;
  }, process.env.SYMIND_SMOKE_FOCUS_FONT);
  await pause(a).press('Enter');
  const resume = which(a, 'Resume focus timer');
  assert.equal(await focusIs(resume), true);
  await a.keyboard.press('Tab');
  assert.equal(await focusIs(add(a)), true);
  await add(a).evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
  assert.equal(await add(a).evaluate(e => {
    const r = e.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(e);
    return r.left >= 0 && r.right <= 320 &&
      document.elementFromPoint(r.left + 3, r.top + r.height / 2) === e &&
      [...range.getClientRects()].every(x => x.left >= r.left && x.right <= r.right);
  }), true);
  await a.keyboard.press('Enter');
  await valueIs(a, '14:00');
  await a.clock.fastForward(60_000);
  await valueIs(a, '14:00');
  assert.equal(await resume.isEnabled(), true);
  await a.getByRole('navigation', { name: 'Study desk', exact: true })
    .getByRole('link', { name: 'Today', exact: true }).press('Enter');
  await a.waitForURL(url => url.hash === '#planner');
  await receiptIs(a, 'Focus paused · 14:00 left');
  assert.equal(await receipt(a).getAttribute('aria-live'), 'off');
  assert.equal(await receipt(a).evaluate(node => {
    const box = node.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(node);
    return box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
      document.documentElement.scrollWidth === innerWidth &&
      [...text.getClientRects()].every(r => r.left >= box.left && r.right <= box.right);
  }), true, 'The active timer receipt must reflow at 320px and 200% text.');
  const returnLink = a.getByRole('navigation', { name: 'Local study tools', exact: true })
    .getByRole('link', { name: 'Focus timer', exact: true });
  await returnLink.press('Enter');
  await a.waitForURL(url => url.hash === '#focus-timer');
  assert.equal(await focusIs(scope(a)), true, 'The original native shortcut must still focus the timer.');
  assert.equal(await draft(a).inputValue(), 'Unsaved focus task');
  assert.equal(await field(a).inputValue(), '5');
  await resume.press('Enter');
  await a.clock.fastForward(45_000);
  await valueIs(a, '13:15');
  await reset(a).press('Enter');
  await valueIs(a, '05:00');
  assert.equal(await add(a).isVisible(), false);
  assert.equal(await receipt(a).isVisible(), false);
  assert.equal(await receipt(a).textContent(), '');

  await b.bringToFront();
  await valueIs(b, '25:00');
  assert.equal(await add(b).isVisible(), false);
  await start(b).press('Enter');
  await b.clock.fastForward(30_000);
  await valueIs(b, '24:30');
  // Playwright's simulated clock advances across the context. Pause this
  // independent session so later elapsed-time checks in A don't advance B.
  await pause(b).press('Enter');

  await a.bringToFront();
  await field(a).fill('115');
  await start(a).press('Enter');
  await add(a).click();
  await valueIs(a, '120:00');
  assert.equal(await focusIs(pause(a)), true);
  assert.equal(await add(a).isVisible(), false);
  await a.clock.fastForward(60_000);
  await valueIs(a, '119:00');
  assert.equal(await add(a).isVisible(), false, 'Elapsed time does not restore extension room.');
  await reset(a).press('Enter');
  await valueIs(a, '115:00');
  await start(a).press('Enter');
  await pause(a).press('Enter');
  await add(a).press('Enter');
  await valueIs(a, '120:00');
  assert.equal(await add(a).isVisible(), false);
  assert.equal(await focusIs(resume), true);
  await a.clock.fastForward(60_000);
  await valueIs(a, '120:00');
  await reset(a).press('Enter');

  const endFocus = which(a, 'End focus early');
  const anotherFocus = which(a, 'Start another focus session');
  const breakStart = which(a, 'Start break timer');
  await field(a).fill('15');
  assert.equal(await endFocus.isVisible(), false);
  await start(a).press('Enter');
  const retiredEnd = await endFocus.elementHandle();
  assert.ok(retiredEnd);
  await endFocus.evaluate(button => button.scrollIntoView({ block: 'center', inline: 'nearest' }));
  assert.equal(await endFocus.evaluate(button => {
    const box = button.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(button);
    return box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
      document.elementFromPoint(box.left + 3, box.top + box.height / 2) === button &&
      Array.from(text.getClientRects()).every(row => row.left >= box.left && row.right <= box.right);
  }), true, 'The early-end control must fit the 320px view at 200% text.');
  await endFocus.focus();
  await a.keyboard.down('Enter');
  await confirm(a, 'Focus ended early.');
  assert.equal(await focusIs(anotherFocus), true);
  await a.keyboard.down('Enter'); // Real repeated keydown, now focused on Start another focus session.
  await a.keyboard.up('Enter');
  await valueIs(a, '00:00');
  assert.equal(await time(a).getAttribute('aria-label'), 'Time remaining');
  assert.equal(await breakStart.isVisible(), true);
  assert.equal(await endFocus.isVisible(), false);
  await a.clock.fastForward(20_000);
  await valueIs(a, '00:00');
  await anotherFocus.press('Enter');
  await valueIs(a, '15:00');
  await retiredEnd.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await retiredEnd.dispose();
  assert.equal(await endFocus.isVisible(), true);
  await pause(a).press('Enter');
  await endFocus.press('Space');
  await confirm(a, 'Focus ended early.');
  assert.equal(await receipt(a).textContent(), 'Focus ended early');
  await breakStart.press('Enter');
  await valueIs(a, '05:00');
  assert.equal(await receipt(a).textContent(), 'Break running · 05:00 left');
  assert.equal(await time(a).getAttribute('aria-label'), 'Break time remaining');
  assert.equal(await endFocus.isVisible(), false);
  await which(a, 'Pause break timer').press('Enter');
  assert.equal(await endFocus.isVisible(), false);
  await which(a, 'Reset to focus timer').press('Enter');
  await valueIs(a, '15:00');

  await field(a).fill('1');
  await start(a).press('Enter');
  await valueIs(a, '01:00');
  await endFocus.focus();
  // Advance the real model's monotonic reading without letting the scheduled
  // repaint run, emulating a delayed display callback at the exact expiry.
  await a.evaluate(() => {
    const read = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => read() + 60_000 });
  });
  assert.equal(await add(a).isVisible(), true, 'The delayed repaint leaves old controls in the DOM.');
  assert.equal(await endFocus.isVisible(), true);
  await a.keyboard.press('Space');
  await valueIs(a, '00:00');
  await confirm(a, 'Focus session complete.');
  assert.equal(await receipt(a).textContent(), 'Focus complete');
  assert.equal(await endFocus.isVisible(), false);
  const another = which(a, 'Start another focus session');
  assert.equal(await focusIs(another), true);
  assert.equal(await add(a).isVisible(), false);
  await which(a, 'Start break timer').press('Enter');
  await valueIs(a, '05:00');
  assert.equal(await time(a).getAttribute('aria-label'), 'Break time remaining');
  assert.equal(await add(a).isVisible(), false);
  await which(a, 'Pause break timer').press('Enter');
  assert.equal(await add(a).isVisible(), false);
  await which(a, 'Resume break timer').press('Enter');
  await a.clock.fastForward(5 * 60_000);
  await confirm(a, 'Break complete.');
  assert.equal(await receipt(a).textContent(), 'Break complete');
  assert.equal(await add(a).isVisible(), false);
  await another.press('Enter');
  await valueIs(a, '01:00');
  assert.equal(await time(a).getAttribute('aria-label'), 'Time remaining');
  assert.equal(await add(a).isVisible(), true);
  assert.equal(await draft(a).inputValue(), 'Unsaved focus task');

  const endBeforeLock = await endFocus.elementHandle();
  assert.ok(endBeforeLock);
  await a.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
  await a.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await endBeforeLock.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await endBeforeLock.dispose();
  assert.equal(await endFocus.isVisible(), false);
  assert.equal(await add(a).isVisible(), false);
  const stale = a.locator('#focus-timer button').filter({ hasText: /^Add 5 minutes$/ });
  assert.equal(await stale.isDisabled(), true);
  await stale.dispatchEvent('click');
  await a.clock.fastForward(6 * 60_000);
  assert.equal(await time(a).textContent(), '25:00');
  assert.equal(await field(a).inputValue(), '25');
  assert.equal(await receipt(a).isVisible(), false);
  assert.equal(await receipt(a).textContent(), '');
  await b.bringToFront();
  await valueIs(b, '24:30');
  assert.equal(await receipt(b).textContent(), 'Focus paused · 24:30 left');
  assert.equal(await draft(b).inputValue(), 'Independent unsaved task');
  await which(b, 'Resume focus timer').press('Enter');
  await b.clock.fastForward(30_000);
  await valueIs(b, '24:00');
  assert.deepEqual(await storage(a), []);
  assert.deepEqual(await storage(b), []);
  assert.deepEqual(requests.toSorted(), requestBaseline);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  await context.close();
  console.log('Offline Focus extension: native 320px/200% keyboard, exactly five minutes, pause/cap/expiry/break/reset, independent tabs and lock, zero browser I/O.');
} finally {
  await browser.close();
}
