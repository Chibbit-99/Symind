import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, `http://127.0.0.1:${origin.port}`);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
const expectedReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
const focused = element => element.evaluate(e => document.activeElement === e);
const stale = 'This suggestion is no longer current. Find a slot again. Nothing was added.';

try {
  for (const [colorScheme, font] of [['light', ''], ['dark', 'DejaVu Sans']]) {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles',
      locale: 'en-US', viewport: { width: 320, height: 800 }, colorScheme });
    const denied = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin.origin &&
          (request.method() === 'GET' || request.method() === 'POST' && url.pathname === '/api/owner/login')) {
        return route.continue();
      }
      denied.push(request.method());
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    page.setDefaultTimeout(8_000);
    await page.clock.setFixedTime(new Date('2027-03-13T17:08:10Z'));
    await page.goto(origin.href);
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const slot = page.getByRole('region', { name: 'Find a study slot', exact: true });
    const from = slot.getByLabel('From date (optional)', { exact: true });
    const by = slot.getByLabel('By date (optional)', { exact: true });
    const duration = slot.getByLabel('Duration (minutes)', { exact: true });
    const find = slot.getByRole('button', { name: 'Find slot', exact: true });
    const use = slot.getByRole('button', { name: 'Use these times', exact: true });
    const slotStatus = slot.locator('#study-slot-status');
    const status = message => slotStatus.getByText(message, { exact: true }).waitFor();
    const ready = Promise.all(expectedReads.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await ready;
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('09:00');
    await hours.getByLabel('End time', { exact: true }).fill('11:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await page.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const addBlock = page.getByRole('form', { name: 'Add a study block', exact: true });
    const title = addBlock.getByLabel('Block title', { exact: true });
    const day = addBlock.getByLabel('Block date', { exact: true });
    const start = addBlock.getByLabel('Block start', { exact: true });
    const end = addBlock.getByLabel('Block end', { exact: true });
    const add = addBlock.getByRole('button', { name: 'Add study block', exact: true });
    const list = page.locator('#study-block-list');
    for (const [name, date, endAt] of [['Occupied synthetic day', '2027-03-15', '11:00'],
      ['Partial synthetic day', '2027-03-16', '09:30'], ['Occupied last date', '2027-03-19', '11:00']]) {
      await title.fill(name);
      await day.fill(date);
      await start.fill('09:00');
      await end.fill(endAt);
      await add.press('Enter');
      await list.getByText(`${name} · ${date} · 09:00–${endAt}`, { exact: true }).waitFor();
    }
    const untouchedDay = await day.inputValue(); // Add carries forward the last explicitly saved date.
    assert.equal(untouchedDay, '2027-03-19');
    const above = () => page.evaluate(() => globalThis.slotComparisonIO);
    const requests = [];
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    page.on('request', request => requests.push(request.method()));
    await page.evaluate(() => {
      globalThis.slotComparisonIO = [];
      for (const [proto, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'put', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) {
            globalThis.slotComparisonIO.push(method === 'transaction' ? `${method}:${args[1]}` : method);
            return original.apply(this, args);
          };
        }
      }
    });
    const group = slot.getByRole('group', { name: 'Compare study slots', exact: true });
    const options = group.getByRole('radio');
    const labels = ['2027-03-16 · 09:30–09:55 local time', '2027-03-16 · 09:55–10:20 local time',
      '2027-03-16 · 10:20–10:45 local time'];
    const receipt = label => `${label}. Checked 2027-03-13 at 09:08. Nothing was added.`;
    await duration.fill('25');
    await from.fill('2027-03-15');
    await by.fill('2027-03-16');

    for (const zoom of [100, 200]) {
      await page.evaluate(({ zoom, font }) => {
        document.documentElement.style.fontSize = `${zoom}%`;
        document.documentElement.style.fontFamily = zoom === 200 ? font : '';
      }, { zoom, font });
      await find.press('Enter');
      await status(receipt(labels[0]));
      assert.equal(await options.count(), 3);
      for (const label of labels) assert.equal(await group.getByRole('radio', { name: label, exact: true }).count(), 1);
      assert.equal(await options.first().isChecked(), true);
      await page.keyboard.press('Tab');
      assert.equal(await focused(options.first()), true);
      await page.keyboard.press('ArrowDown');
      await status(receipt(labels[1]));
      assert.equal(await options.nth(1).isChecked(), true);
      assert.equal(await focused(options.nth(1)), true);
      assert.equal(await options.nth(1).evaluate(input => input.matches(':focus-visible')), true);
      await page.keyboard.press('ArrowDown');
      await status(receipt(labels[2]));
      await page.keyboard.press('ArrowUp');
      await status(receipt(labels[1]));
      const fit = await group.evaluate(element => {
        const root = element.getBoundingClientRect();
        const boxes = [...element.querySelectorAll('input, label')].flatMap(item => [...item.getClientRects()]);
        return root.left >= 0 && root.right <= innerWidth && document.documentElement.scrollWidth === innerWidth &&
          boxes.every(r => r.left >= 0 && r.right <= innerWidth);
      });
      assert.equal(fit, true, 'Visible native choices and all label fragments must fit at 320px.');
      assert.deepEqual(await Promise.all([title.inputValue(), day.inputValue(), start.inputValue(), end.inputValue()]),
        ['', untouchedDay, '', '']);
      assert.deepEqual(await above(), []);
      assert.deepEqual(requests, []);
    }

    // Calendar avoidance uses a disposable in-memory file. No save/replace
    // button is invoked, and the request/storage instrumentation stays active.
    const file = page.locator('#calendar-file');
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:avoid-study-synthetic', 'DTSTART:20270316T163500Z',
      'DTEND:20270316T172000Z', 'SUMMARY:Fixture appointment', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:avoid-overnight-active', 'DTSTART:20270313T073000Z',
      'DTEND:20270313T182000Z', 'SUMMARY:Already started overnight appointment', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:avoid-overnight', 'DTSTART:20270316T060000Z',
      'DTEND:20270316T172000Z', 'SUMMARY:Overnight fixture appointment', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:avoid-offset-change', 'DTSTART:20270314T070000Z',
      'DTEND:20270314T110000Z', 'SUMMARY:Overnight with a clock change', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:avoid-multiple-days', 'DTSTART:20270316T060000Z',
      'DTEND:20270318T172000Z', 'SUMMARY:Multiple local dates', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:not-timed-enough', 'DTSTART:20270316T182500Z',
      'SUMMARY:No explicit end', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    await file.setInputFiles({ name: 'synthetic-calendar.ics', mimeType: 'text/calendar', buffer: Buffer.from(ics) });
    const avoid = page.getByRole('button', { name: 'Avoid in study slots: Fixture appointment', exact: true });
    const avoidOvernight = page.getByRole('button', { name: 'Avoid in study slots: Overnight fixture appointment', exact: true });
    const overnightTime = 'Temporarily avoiding 2027-03-15 23:00 through 2027-03-16 10:20 local time.';
    const avoided = slot.locator('#study-slot-avoidance');
    const undo = avoided.getByRole('button', { name: 'Stop avoiding this time', exact: true });
    // The fixed page clock is already inside this event. Avoid only future
    // free minutes and keep the same clock for both comparisons.
    const avoidActive = page.getByRole('button', { name: 'Avoid in study slots: Already started overnight appointment', exact: true });
    await from.fill('2027-03-13');
    await by.fill('2027-03-13');
    await find.press('Enter');
    await status(receipt('2027-03-13 · 09:09–09:34 local time'));
    await avoidActive.press('Enter');
    assert.equal(await focused(duration), true);
    await avoided.getByText('Temporarily avoiding 2027-03-12 23:30 through 2027-03-13 10:20 local time.', { exact: true }).waitFor();
    await find.press('Enter');
    await status(receipt('2027-03-13 · 10:20–10:45 local time'));
    await undo.press('Enter');
    await find.press('Enter');
    await status(receipt('2027-03-13 · 09:09–09:34 local time'));
    assert.deepEqual(await above(), []);
    assert.deepEqual(requests, []);
    await from.fill('2027-03-15');
    await by.fill('2027-03-16');

    await avoid.press('Enter');
    assert.equal(await focused(duration), true);
    const temporaryTime = 'Temporarily avoiding 2027-03-16 · 09:35–10:20 local time.';
    await avoided.getByText(temporaryTime, { exact: true }).waitFor();
    assert.equal(await avoided.evaluate(element => [element, ...element.children].every(child => {
      const rect = child.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
    })), true, 'The temporary interval and its clear button fit at narrow width.');
    assert.equal(await page.getByRole('button', { name: 'Avoid in study slots: No explicit end', exact: true }).count(), 0);
    await from.fill('2027-03-16');
    await by.fill('2027-03-16');
    await duration.fill('25');
    await find.press('Enter');
    await status(receipt('2027-03-16 · 10:20–10:45 local time'));
    await undo.press('Enter');
    assert.equal(await focused(duration), true);
    await find.press('Enter');
    await status(receipt(labels[0]));
    await avoidOvernight.press('Enter');
    assert.equal(await focused(duration), true);
    const description = avoided.getByText(overnightTime, { exact: true });
    await description.waitFor();
    assert.equal(await description.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return [...range.getClientRects()].every(box => box.left >= 0 && box.right <= innerWidth);
    }), true);
    for (const ineligible of ['Overnight with a clock change', 'Multiple local dates']) {
      await page.locator('#calendar-items').getByText(ineligible, { exact: false }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Avoid in study slots: ' + ineligible, exact: true }).count(), 0);
    }
    await find.press('Enter');
    await status(receipt('2027-03-16 · 10:20–10:45 local time'));
    await undo.press('Enter');
    assert.equal(await focused(duration), true);
    await find.press('Enter');
    await status(receipt(labels[0]));
    await avoidOvernight.press('Enter');
    await description.waitFor();
    const oldEvent = await avoidOvernight.elementHandle();
    assert.ok(oldEvent);
    await page.locator('#calendar-clear-preview').press('Enter');
    await avoided.waitFor({ state: 'hidden' });
    await oldEvent.evaluate(button => button.click());
    assert.equal(await avoided.isVisible(), false);
    await oldEvent.dispose();
    await find.press('Enter');
    await status(receipt(labels[0]));
    assert.deepEqual(await above(), []);
    assert.deepEqual(requests, []);

    await title.fill('Unsent synthetic draft');
    await use.press('Enter');
    await status('Your manual form already has unsaved changes. Nothing was changed. Finish or clear it, then find a slot again.');
    assert.equal(await title.inputValue(), 'Unsent synthetic draft');
    assert.deepEqual(await Promise.all([day.inputValue(), start.inputValue(), end.inputValue()]), [untouchedDay, '', '']);
    assert.equal(await group.count(), 0);
    assert.deepEqual(await above(), []);
    await title.fill('');

    await find.press('Enter');
    await status(receipt(labels[0]));
    const oldRadio = await options.nth(1).elementHandle();
    assert.ok(oldRadio);
    // Same fitting set, different raw boundary. The old selected option cannot be used.
    await by.evaluate(input => { input.value = '2027-03-17'; });
    await options.first().focus();
    await page.keyboard.press('ArrowDown');
    await status(stale);
    const jump = slot.getByRole('link', { name: 'Go to manual study blocks', exact: true });
    assert.equal(await focused(jump), true);
    await oldRadio.evaluate(input => { input.checked = true; input.dispatchEvent(new Event('change')); });
    await status(stale);
    await oldRadio.dispose();

    await from.fill('2027-03-13');
    await by.fill('2027-03-13');
    await find.press('Enter');
    await status(receipt('2027-03-13 · 09:09–09:34 local time'));
    await options.first().focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await options.nth(1).isChecked(), true);
    await page.clock.setFixedTime(new Date('2027-03-13T18:07:00Z'));
    await use.press('Enter');
    await status(stale);
    assert.deepEqual(await Promise.all([title.inputValue(), day.inputValue(), start.inputValue(), end.inputValue()]),
      ['', untouchedDay, '', '']);
    await page.clock.setFixedTime(new Date('2027-03-13T17:08:10Z'));

    await from.fill('2027-03-16');
    await by.fill('2027-03-16');
    await duration.fill('90');
    await find.press('Enter');
    await status(receipt('2027-03-16 · 09:30–11:00 local time'));
    assert.equal(await group.count(), 0);
    await page.keyboard.press('Tab');
    assert.equal(await focused(use), true, 'A single fit keeps the direct Tab from Find to Use.');
    await duration.fill('25');
    await find.press('Enter');
    await status(receipt(labels[0]));
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    await status(receipt(labels[1]));
    await page.keyboard.press('Tab');
    assert.equal(await focused(use), true);
    await page.keyboard.press('Enter');
    await status('Times copied to the manual form. Nothing was added.');
    assert.equal(await focused(title), true);
    assert.deepEqual(await Promise.all([title.inputValue(), day.inputValue(), start.inputValue(), end.inputValue()]),
      ['', '2027-03-16', '09:55', '10:20']);
    assert.equal(await group.count(), 0);
    assert.deepEqual(await above(), []);
    assert.deepEqual(requests, []);

    await title.fill('Only explicitly added synthetic block');
    await add.press('Enter');
    await list.getByText('Only explicitly added synthetic block · 2027-03-16 · 09:55–10:20', { exact: true }).waitFor();
    assert.deepEqual(await above(), ['transaction:readwrite', 'put']);
    await find.press('Enter');
    await group.getByRole('radio', { name: labels[0], exact: true }).waitFor();
    const retained = await options.first().elementHandle();
    assert.ok(retained);
    await file.setInputFiles({ name: 'synthetic-calendar.ics', mimeType: 'text/calendar', buffer: Buffer.from(ics) });
    await avoidOvernight.press('Enter');
    await avoided.getByText(overnightTime, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await page.locator('#study-slot-avoided-time').textContent(), '');
    assert.equal(await slot.isVisible(), false);
    await retained.evaluate(input => { input.checked = true; input.dispatchEvent(new Event('change')); });
    assert.equal(await page.locator('#study-slot-options input').count(), 0);
    assert.equal(await page.locator('#study-slot-status').textContent(), '');
    assert.deepEqual(await above(), ['transaction:readwrite', 'put']);
    assert.deepEqual(requests, []);
    assert.deepEqual(denied, []);
    assert.deepEqual(errors, []);
    await context.close();
  }
} finally {
  await browser.close();
}
console.log('Verified three distinct real offline slot choices, native 320px keyboard and 200% reflow in both themes, stale/draft/lock refusal, same-day and exact overnight calendar avoidance without I/O, and one chosen block saved only by Add.');
