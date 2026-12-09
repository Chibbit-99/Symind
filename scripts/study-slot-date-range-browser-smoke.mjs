import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
const expectedReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
const focused = element => element.evaluate(e => document.activeElement === e);
const invalid = 'Choose a From date within the next seven local dates and not after the By date.';
const noFit = 'No slot fits your saved hours, study blocks and selected dates in the next seven days.';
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
    const clearResult = slot.getByRole('button', { name: 'Clear result', exact: true });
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
      await list.getByText(name + ' · ' + date + ' · 09:00–' + endAt, { exact: true }).waitFor();
    }
    const above = () => page.evaluate(() => globalThis.slotRangeIO);
    const requests = [];
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    page.on('request', request => requests.push(request.method()));
    await page.evaluate(() => {
      globalThis.slotRangeIO = [];
      for (const [proto, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'put', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) {
            globalThis.slotRangeIO.push(method === 'transaction' ? method + ':' + args[1] : method);
            return original.apply(this, args);
          };
        }
      }
    });
    const agenda = page.getByRole('region', { name: 'Next 7 days', exact: true });
    const agendaSlot = agenda.getByRole('button', { name: 'Set slot search date: 2027-03-16', exact: true });
    const navigationStatus = agenda.locator('#weekly-agenda-navigation-status');
    const retiredSlot = await agendaSlot.elementHandle();
    assert.ok(retiredSlot);
    await agenda.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
    await retiredSlot.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await retiredSlot.dispose();
    assert.equal(await from.inputValue(), '');
    assert.equal(await by.inputValue(), '');
    await page.clock.setFixedTime(new Date('2027-03-14T08:05:00Z'));
    await agendaSlot.press('Enter');
    await navigationStatus.getByText('The local date changed. Switch away and back to refresh the agenda.', { exact: true }).waitFor();
    assert.equal(await from.inputValue(), '');
    assert.equal(await by.inputValue(), '');
    await page.clock.setFixedTime(new Date('2027-03-13T17:08:10Z'));

    const refusedDates = 'Clear the current study slot dates first. Nothing was changed.';
    const refusedResult = 'Clear the current study slot result first. Nothing was changed.';
    const cleared = 'Result cleared. Search preferences were kept.';
    await by.fill('2027-03-19');
    await agendaSlot.press('Enter');
    await navigationStatus.getByText(refusedDates, { exact: true }).waitFor();
    assert.equal(await from.inputValue(), '');
    assert.equal(await by.inputValue(), '2027-03-19');
    await by.fill('');
    await from.fill('2027-03-16');
    await from.focus();
    for (let i = 0; i < 3 && !await from.evaluate(input => input.validity.badInput); i++) {
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('Backspace');
    }
    assert.deepEqual(await from.evaluate(input => [input.value, input.validity.badInput]), ['', true]);
    await agendaSlot.press('Enter');
    await navigationStatus.getByText(refusedDates, { exact: true }).waitFor();
    assert.deepEqual(await from.evaluate(input => [input.value, input.validity.badInput]), ['', true]);
    assert.equal(await by.inputValue(), '');
    await from.fill('2027-03-16');
    await from.fill('');

    const today = '2027-03-13 · 09:09–09:34 local time. Checked 2027-03-13 at 09:08. Nothing was added.';
    const later = '2027-03-16 · 09:30–09:55 local time. Checked 2027-03-13 at 09:08. Nothing was added.';
    for (const zoom of [100, 200]) {
      await page.evaluate(({ zoom, font }) => {
        document.documentElement.style.fontSize = zoom + '%';
        document.documentElement.style.fontFamily = zoom === 200 ? font : '';
      }, { zoom, font });
      await from.evaluate(e => e.scrollIntoView({ block: 'center' }));
      assert.equal(await from.evaluate(e => {
        const { left, right, top, height } = e.getBoundingClientRect();
        const region = e.closest('#study-slot').getBoundingClientRect();
        return left >= Math.max(0, region.left) && right <= Math.min(innerWidth, region.right) &&
          document.elementFromPoint((left + right) / 2, top + height / 2) === e && e.type === 'date';
      }), true, 'The native From date must fit the real card and accept pointer focus');
      const tabTo = async (previous, next) => {
        for (let i = 0; i < 5; i++) {
          await page.keyboard.press('Tab');
          if (await focused(next)) return;
          assert.equal(await focused(previous), true, 'Only native segments of the previous control may intervene');
        }
        assert.fail('Did not reach the next native control');
      };
      await duration.focus();
      await tabTo(duration, from);
      await tabTo(from, by);
      await tabTo(by, find);
      await page.keyboard.press('Enter');
      await status(today);
      await agendaSlot.press('Enter');
      await navigationStatus.getByText(refusedResult, { exact: true }).waitFor();
      await status(today); // A shown result with blank date fields must be preserved too.
      assert.equal(await from.inputValue(), '');
      assert.equal(await by.inputValue(), '');
      const retiredUse = await use.elementHandle();
      assert.ok(retiredUse);
      await clearResult.evaluate(button => button.scrollIntoView({ block: 'center', inline: 'nearest' }));
      assert.equal(await clearResult.evaluate(button => {
        const { left, right, top, height } = button.getBoundingClientRect();
        const region = button.closest('#study-slot').getBoundingClientRect();
        return left >= Math.max(0, region.left) && right <= Math.min(innerWidth, region.right) &&
          document.elementFromPoint((left + right) / 2, top + height / 2) === button;
      }), true, 'Clear result must fit and be usable at the current text size.');
      await clearResult.press('Enter');
      await status(cleared);
      assert.equal(await focused(find), true);
      assert.equal(await duration.inputValue(), '25');
      assert.equal(await from.inputValue(), '');
      assert.equal(await by.inputValue(), '');
      assert.equal(await clearResult.isVisible(), false);
      assert.equal(await use.isVisible(), false);
      await retiredUse.evaluate(button => button.click());
      await retiredUse.dispose();
      assert.equal(await start.inputValue(), '');
      assert.equal(await end.inputValue(), '');
      await status(cleared);
      await duration.fill('35');
      await agendaSlot.evaluate(button => button.scrollIntoView({ block: 'center', inline: 'nearest' }));
      assert.equal(await agendaSlot.evaluate(button => {
        const { left, right, top, height } = button.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(button);
        return left >= 0 && right <= innerWidth && document.elementFromPoint((left + right) / 2, top + height / 2) === button &&
          Array.from(text.getClientRects()).every(glyph => glyph.left >= left && glyph.right <= right);
      }), true, 'The exact agenda day action must fit and be hit-testable at the current text size.');
      await agendaSlot.press('Enter');
      await navigationStatus.getByText('Date copied to Study slot search. Nothing was searched or saved.', { exact: true }).waitFor();
      assert.equal(await focused(duration), true);
      assert.equal(await duration.inputValue(), '35');
      assert.equal(await from.inputValue(), '2027-03-16');
      assert.equal(await by.inputValue(), '2027-03-16');
      assert.equal(await use.isVisible(), false);
      await status('Dates filled. Use Find slot to search this date. Nothing was added.');
      assert.deepEqual(await above(), []);
      assert.deepEqual(requests, []);
      await find.press('Enter');
      await status('2027-03-16 · 09:30–10:05 local time. Checked 2027-03-13 at 09:08. Nothing was added.');
      await from.fill('');
      await by.fill('');
      await duration.fill('25');
    }

    await page.locator('#calendar-file').setInputFiles({ name: 'agenda-synthetic.ics', mimeType: 'text/calendar',
      buffer: Buffer.from(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-agenda-busy',
        'SUMMARY:Synthetic agenda exclusion', 'DTSTART:20270316T163000Z', 'DTEND:20270316T170000Z',
        'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')) });
    await page.getByRole('button', { name: 'Avoid in study slots: Synthetic agenda exclusion', exact: true }).press('Enter');
    const exclusion = slot.getByText('Temporarily avoiding 2027-03-16 · 09:30–10:00 local time.', { exact: true });
    await exclusion.waitFor();
    await agendaSlot.press('Enter');
    await exclusion.waitFor();
    assert.equal(await use.isVisible(), false);
    await find.press('Enter');
    const afterAvoidance = '2027-03-16 · 10:00–10:25 local time. Checked 2027-03-13 at 09:08. Nothing was added.';
    await status(afterAvoidance);
    await title.fill('Synthetic unsaved study block');
    await clearResult.press('Enter');
    await status(cleared);
    await exclusion.waitFor();
    assert.equal(await focused(find), true);
    assert.equal(await title.inputValue(), 'Synthetic unsaved study block');
    assert.equal(await from.inputValue(), '2027-03-16');
    assert.equal(await by.inputValue(), '2027-03-16');
    assert.equal(await duration.inputValue(), '25');
    await agendaSlot.press('Enter');
    await navigationStatus.getByText(refusedDates, { exact: true }).waitFor();
    await status(cleared);
    await find.press('Enter');
    await status(afterAvoidance);
    await title.fill('');
    await page.locator('#calendar-clear-preview').press('Enter');
    assert.equal(await exclusion.isVisible(), false);
    await from.fill('');
    await by.fill('');

    await by.fill('2027-03-12');
    await find.press('Enter');
    await status(noFit);
    assert.equal(await use.isVisible(), false);
    for (const bound of ['2027-03-12', '2027-03-20']) {
      await by.fill('');
      await from.fill(bound);
      await find.press('Enter');
      await status(invalid);
      assert.equal(await use.isVisible(), false);
    }
    await from.fill('2027-03-16');
    await by.fill('2027-03-15');
    await find.press('Enter');
    await status(invalid);
    await from.fill('2027-03-19');
    await by.fill('2027-03-20'); // Existing By may be later, but never extends the seven dates.
    await find.press('Enter');
    await status(noFit);
    await from.fill('2027-03-15');
    await by.fill('2027-03-15');
    await find.press('Enter');
    await status(noFit);
    await by.fill('2027-03-16');
    await find.press('Enter');
    await status(later);
    assert.equal(await list.getByRole('listitem').count(), 3);
    assert.deepEqual(await above(), []);

    // Move the raw start bound without input/change; the fitting slot happens to be identical.
    await from.evaluate(e => { e.value = '2027-03-16'; });
    await use.press('Enter');
    await status(stale);
    assert.equal(await use.isVisible(), false);
    assert.equal(await start.inputValue(), '');
    await find.press('Enter');
    await status(later);
    await page.clock.setFixedTime(new Date('2027-03-17T16:00:00Z'));
    await use.press('Enter');
    await status(stale);
    assert.equal(await start.inputValue(), '');
    await page.clock.setFixedTime(new Date('2027-03-13T17:08:10Z'));

    const edit = page.getByRole('form', { name: 'Edit a study block', exact: true });
    const editName = edit.getByLabel('Block title', { exact: true });
    await list.getByRole('button', {
      name: 'Edit study block: Partial synthetic day · 2027-03-16 · 09:00–09:30', exact: true,
    }).press('Enter');
    await editName.fill('Unsubmitted edit');
    await title.fill('Unsubmitted Add draft');
    await find.press('Enter');
    await status(later);
    await use.press('Enter');
    await status('Your manual form already has unsaved changes. Nothing was changed. Finish or clear it, then find a slot again.');
    assert.equal(await title.inputValue(), 'Unsubmitted Add draft');
    assert.equal(await editName.inputValue(), 'Unsubmitted edit');
    assert.equal(await edit.isVisible(), true);
    assert.equal(await start.inputValue(), '');
    assert.deepEqual(await above(), []);
    await edit.getByRole('button', { name: 'Cancel block edit', exact: true }).press('Enter');
    await title.fill('');
    await find.press('Enter');
    await status(later);
    await use.press('Enter');
    await status('Times copied to the manual form. Nothing was added.');
    assert.equal(await focused(title), true);
    assert.equal(await day.inputValue(), '2027-03-16');
    assert.equal(await start.inputValue(), '09:30');
    assert.equal(await end.inputValue(), '09:55');
    assert.equal(await list.getByRole('listitem').count(), 3);
    assert.deepEqual(await above(), []);

    await title.fill('Explicit synthetic saved block');
    await add.press('Enter');
    await list.getByText('Explicit synthetic saved block · 2027-03-16 · 09:30–09:55', { exact: true }).waitFor();
    const savedIO = await above();
    assert.deepEqual(savedIO, ['transaction:readwrite', 'put']);
    await find.press('Enter');
    await use.waitFor();
    const oldUse = await use.elementHandle();
    const oldAgendaSlot = await agendaSlot.elementHandle();
    const oldClear = await clearResult.elementHandle();
    assert.ok(oldUse && oldAgendaSlot && oldClear);
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await slot.isVisible(), false);
    assert.equal(await page.locator('#study-slot-form [name=from]').inputValue(), '');
    assert.equal(await page.locator('#study-slot-status').textContent(), '');
    await oldUse.evaluate(e => e.click());
    await oldUse.dispose();
    await oldClear.evaluate(button => button.click());
    await oldClear.dispose();
    assert.equal(await page.locator('#study-slot-clear-result').isVisible(), false);
    assert.equal(await page.locator('#study-slot-status').textContent(), '');
    await oldAgendaSlot.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await oldAgendaSlot.dispose();
    assert.equal(await page.locator('#study-slot-form [name=from]').inputValue(), '');
    assert.equal(await page.locator('#study-slot-form [name=by]').inputValue(), '');
    assert.equal(await page.locator('#study-block-form [name=start]').inputValue(), '');
    assert.deepEqual(await above(), savedIO);
    assert.deepEqual(requests, []);
    assert.deepEqual(denied, []);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Offline study slot From date: real keyboard at 320px/200% both themes, inclusive bounded saved-block search, stale/dirty/lock, no find/use I/O and separate explicit Add.');
} finally { await browser.close(); }
