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
async function witness(colorScheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', colorScheme,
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
  const hasFocus = control => control.evaluate(el => el === document.activeElement && el.matches(':focus-visible'));
  await page.evaluate(scheme => {
    document.documentElement.style.fontSize = '200%';
    if (scheme === 'dark') document.documentElement.style.fontFamily = 'DejaVu Sans';
  }, colorScheme);
  const measure = () => focus.evaluate(section => {
    const form = section.querySelector('form');
    const controls = [...form.querySelectorAll('button:not([hidden])')];
    // Turn only the mobile timer block off briefly to measure the identical
    // accessible controls with their previous styling in this viewport.
    const stylesheet = [...document.styleSheets].find(sheet => sheet.href?.endsWith('/style.css'));
    const media = [...stylesheet.cssRules].find(rule => rule instanceof CSSMediaRule &&
      [...rule.cssRules].some(child => child.selectorText === '#focus-timer button'));
    const query = media.media.mediaText;
    const scope = section.getBoundingClientRect();
    const capture = () => controls.map(el => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const text = document.createRange();
      text.selectNodeContents(el);
      const contained = box.left >= scope.left && box.right <= scope.right &&
        [...text.getClientRects()].every(r => r.left >= box.left && r.right <= box.right);
      return { h: box.height, w: box.width, x: box.left, y: box.top - scope.top, r: style.borderRadius,
        foreground: style.color, background: style.backgroundColor, contained };
    });
    const actual = capture();
    media.media.mediaText = 'not all';
    try { return { actual, previous: capture() }; }
    finally { media.media.mediaText = query; }
  });
  const luminance = value => {
    const srgb = value.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(v => Number(v) / 255);
    const [r, g, b] = srgb.map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const checkContrast = (foreground, background) => {
    const a = luminance(foreground);
    const b = luminance(background);
    assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5);
  };
  const { actual, previous } = await measure();
  assert.deepEqual(actual.map(x => x.contained), Array(actual.length).fill(true));
  assert.ok(actual.every(x => x.h >= 39 && x.r === '6px'));
  assert.ok(actual.at(-3).h + actual.at(-2).h + actual.at(-1).h <
    (previous.at(-3).h + previous.at(-2).h + previous.at(-1).h) * 0.7);
  checkContrast(actual[0].foreground, actual[0].background);
  checkContrast(actual[2].foreground, actual[2].background);
  checkContrast(actual.at(-3).foreground, actual.at(-3).background);
  assert.notEqual(actual[0].background, actual[2].background, 'The chosen duration has a visible pressed style.');
  assert.notEqual(actual.at(-3).background, actual.at(-2).background, 'Start and disabled Pause must read differently.');
  console.log('320px/200%% %s focus controls (before → after heights): %s', colorScheme,
    previous.slice(-3).map((row, i) => `${Math.round(row.h)}→${Math.round(actual.at(i - 3).h)}px`).join(', '));
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => {
    document.documentElement.style.removeProperty('font-size');
    document.documentElement.style.removeProperty('font-family');
  });
  const desktop = await measure();
  assert.deepEqual(desktop.actual, desktop.previous, 'Mobile timer styling must not change the desktop layout.');
  await page.setViewportSize({ width: 320, height: 780 });
  await page.evaluate(scheme => {
    document.documentElement.style.fontSize = '200%';
    if (scheme === 'dark') document.documentElement.style.fontFamily = 'DejaVu Sans';
  }, colorScheme);
  const startHandle = await start.elementHandle();
  const pauseHandle = await pause.elementHandle();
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
  assert.equal(await hasFocus(pause), true);
  const pauseContrast = await pause.evaluate(el => {
    const css = getComputedStyle(el);
    return [css.color, css.backgroundColor, css.outlineColor, css.outlineStyle];
  });
  checkContrast(pauseContrast[0], pauseContrast[1]);
  assert.equal(pauseContrast[3], 'solid');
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
  const resume = focus.getByRole('button', { name: 'Resume focus timer', exact: true });
  assert.equal(await hasFocus(resume), true);
  await page.keyboard.press('Enter');
  assert.equal(await hasFocus(pause), true);
  await page.clock.fastForward(15_000);
  assert.equal(await time.textContent(), '04:15');
  await page.keyboard.press('Enter');
  assert.equal(await hasFocus(resume), true);
  assert.equal(await startHandle.evaluate(el => el.textContent), 'Resume focus timer');
  assert.equal(await pauseHandle.isDisabled(), true);
  await reset.press('Enter');
  assert.equal(await hasFocus(reset), true);
  assert.equal(await time.textContent(), '05:00');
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
  await context.close();
}
try {
  for (const theme of ['light', 'dark']) await witness(theme);
  console.log('Offline Chromium Focus timer: Lab mobile controls, both themes at 320px/200%, unchanged desktop geometry, exact keyboard start/pause/resume/reset/break/lock and zero network or storage calls.');
} finally {
  await browser.close();
}
