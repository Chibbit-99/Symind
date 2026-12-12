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
const checks = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
const invalid = 'Choose distinct dates in the next seven local dates and shorter hours within your saved hours. ' +
  'Do not use a skipped date. Leave unused rows blank.';
const stale = 'The reviewed plan is no longer current. Nothing was added. Preview it again.';

try {
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme, timezoneId: 'America/Los_Angeles', locale: 'en-US',
      viewport: { width: 320, height: 850 }, serviceWorkers: 'block' });
    const blocked = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin.origin && (request.method() === 'GET' ||
          request.method() === 'POST' && url.pathname === '/api/owner/login')) return route.continue();
      blocked.push(request.method());
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    page.setDefaultTimeout(8_000);
    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await page.goto(origin.href);
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const ready = Promise.all(checks.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').evaluate((input, secret) => { input.value = secret; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await ready;
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();

    const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
    const usualStart = hours.getByLabel('Start time', { exact: true });
    const usualEnd = hours.getByLabel('End time', { exact: true });
    await usualStart.fill('09:00');
    await usualEnd.fill('11:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await page.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const block = page.getByRole('form', { name: 'Add a study block', exact: true });
    await block.getByLabel('Block title').fill('Synthetic appointment');
    await block.getByLabel('Block date').fill('2027-03-12');
    await block.getByLabel('Block start').fill('10:00');
    await block.getByLabel('Block end').fill('10:15');
    await block.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    const blocks = page.locator('#study-block-list');
    await blocks.getByText('Synthetic appointment · 2027-03-12 · 10:00–10:15', { exact: true }).waitFor();

    const draft = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const title = draft.getByLabel('Title', { exact: true });
    const week = page.getByRole('region', { name: 'Preview a manual study week', exact: true });
    for (const [name, due] of [['Synthetic Friday prep', '2027-03-13'], ['Synthetic next prep', '2027-03-14']]) {
      await title.fill(name);
      await draft.getByLabel('Due date', { exact: true }).fill(due);
      await draft.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await week.getByRole('checkbox', { name: new RegExp(name) }).press('Space');
    }
    await week.getByLabel('Minutes per deadline (5–120)', { exact: true }).fill('30');
    const disclosures = week.getByText('Use shorter hours on specific dates (optional)', { exact: true });
    const availability = week.locator('#manual-week-availability');
    const firstDate = week.getByLabel('Date 1', { exact: true });
    const firstStart = week.getByLabel('Start time 1', { exact: true });
    const firstEnd = week.getByLabel('End time 1', { exact: true });
    const secondDate = week.getByLabel('Date 2', { exact: true });
    const secondStart = week.getByLabel('Start time 2', { exact: true });
    const secondEnd = week.getByLabel('End time 2', { exact: true });
    const thirdDate = week.getByLabel('Date 3', { exact: true });
    const thirdStart = week.getByLabel('Start time 3', { exact: true });
    const refreshEstimates = page.getByRole('button', { name: 'Refresh preferred time estimates', exact: true });
    const preview = week.getByRole('button', { name: 'Preview manual week', exact: true });
    const review = week.getByRole('button', { name: 'Review adding these sessions', exact: true });
    const confirm = week.getByRole('button', { name: 'Add reviewed sessions', exact: true });
    const status = week.locator('#manual-week-status');
    const activity = page.getByRole('region', { name: 'Manual planner activity in this tab', exact: true });
    const activityRows = page.locator('#manual-deadline-activity-items > li');
    const deadlineReceipts = ['Add deadline', 'Add deadline'];
    const setupBlockReceipt = 'Add study block';
    const earlierActivity = await activityRows.allTextContents();
    assert.deepEqual(earlierActivity, [...deadlineReceipts, setupBlockReceipt]);
    const slots = week.getByRole('list', { name: 'Manual weekly suggestions', exact: true });
    const shown = (title, times) => slots.getByRole('listitem').filter({ hasText: title }).getByText(times, { exact: false });
    const io = () => page.evaluate(() => globalThis.availabilityIO);
    const requests = [];
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    page.on('request', request => requests.push(request.method()));
    await page.evaluate(() => {
      globalThis.availabilityIO = [];
      globalThis.abortNextWeeklySave = false;
      for (const [prototype, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['put', 'add', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = prototype[method];
          prototype[method] = function (...args) {
            globalThis.availabilityIO.push(method === 'transaction' ? `${method}:${args[1]}` : method);
            const result = original.apply(this, args);
            if (method === 'transaction' && this.name === 'symind-browser-drafts' && args[1] === 'readwrite' &&
                globalThis.abortNextWeeklySave) {
              globalThis.abortNextWeeklySave = false;
              queueMicrotask(() => result.abort());
            }
            return result;
          };
        }
      }
    });

    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 09:00–09:30').waitFor();
    await shown('Synthetic next prep', '2027-03-12 · 09:30–10:00').waitFor();
    const calendarFile = page.locator('#calendar-file');
    const clearCalendar = page.locator('#calendar-clear-preview');
    const selectEvent = page.getByRole('button', { name: 'Avoid in weekly preview: Synthetic local calendar event', exact: true });
    const compareSlot = page.getByRole('button', { name: 'Avoid in study slots: Synthetic local calendar event', exact: true });
    const secondEvent = page.getByRole('button', { name: 'Avoid in weekly preview: Synthetic Saturday calendar event', exact: true });
    const thirdEvent = page.getByRole('button', { name: 'Avoid in weekly preview: Synthetic third calendar event', exact: true });
    const clearFirst = week.getByRole('button', { name: /^Clear exclusion 1:/ });
    const clearSecond = week.getByRole('button', { name: /^Clear exclusion 2:/ });
    const clearExclusion = week.getByRole('button', { name: 'Clear weekly calendar exclusion', exact: true });
    const calendarText = 'Temporary calendar exclusion (not saved): 2027-03-12 · 09:00–09:40 local time.';
    const saturdayText = 'Temporary calendar exclusion (not saved): 2027-03-13 · 09:00–09:45 local time.';
    const fixture = name => ({ name, mimeType: 'text/calendar', buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-week-busy',
      'SUMMARY:Synthetic local calendar event', 'DTSTART:20270312T170000Z', 'DTEND:20270312T174000Z',
      'END:VEVENT', 'BEGIN:VEVENT', 'UID:synthetic-week-saturday',
      'SUMMARY:Synthetic Saturday calendar event', 'DTSTART:20270313T170000Z', 'DTEND:20270313T174500Z',
      'END:VEVENT', 'BEGIN:VEVENT', 'UID:synthetic-week-third',
      'SUMMARY:Synthetic third calendar event', 'DTSTART:20270313T180000Z', 'DTEND:20270313T183000Z',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n')) });
    await calendarFile.setInputFiles(fixture('weekly-synthetic.ics'));
    await compareSlot.waitFor();
    await selectEvent.press('Enter');
    const minutes = week.getByLabel('Minutes per deadline (5–120)', { exact: true });
    assert.equal(await minutes.evaluate(node => node === document.activeElement), true);
    const exclusion = week.getByText(calendarText, { exact: true });
    await exclusion.waitFor();
    assert.doesNotMatch(await exclusion.textContent(), /synthetic-week-busy|Synthetic local calendar event/);
    for (const zoom of [100, 200]) {
      await page.evaluate(size => {
        document.documentElement.style.fontSize = `${size}%`;
        document.documentElement.style.fontFamily = size === 200 ? 'DejaVu Sans' : '';
      }, zoom);
      for (const item of [selectEvent, exclusion, clearExclusion]) {
        assert.equal(await item.evaluate(el => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
            document.documentElement.scrollWidth === innerWidth;
        }), true, 'Calendar exclusion controls and preview wording fit at 320px.');
      }
      await preview.press('Enter');
      await shown('Synthetic Friday prep', '2027-03-12 · 10:15–10:45').waitFor();
      await shown('Synthetic next prep', '2027-03-13 · 09:00–09:30').waitFor();
    }
    // Reset the selected deadlines and old review in one step, not the rest of the plan.
    const search = week.getByRole('searchbox', { name: 'Find a deadline to plan', exact: true });
    const clearFilter = week.getByRole('button', { name: 'Clear deadline filter', exact: true });
    const clearSelected = week.getByRole('button', { name: 'Clear selected deadlines', exact: true });
    const skip = week.getByLabel('Skip a date', { exact: true });
    await disclosures.press('Enter');
    await firstDate.selectOption('2027-03-12');
    await firstStart.fill('10:00');
    await firstEnd.fill('11:00');
    await skip.selectOption('2027-03-18');
    await week.getByRole('spinbutton', { name: /^Minutes for Synthetic Friday prep/ }).fill('35');
    await search.fill('Friday');
    assert.equal(await week.getByRole('checkbox', { name: /^Synthetic next prep · Due/ }).isChecked(), true);
    await preview.press('Enter');
    await review.press('Enter');
    await confirm.waitFor();
    const oldConfirm = await confirm.elementHandle();
    assert.ok(oldConfirm);
    await clearSelected.dispatchEvent('click');
    assert.equal(await confirm.isVisible(), true);
    await clearFilter.focus();
    await page.keyboard.press('Tab');
    assert.equal(await clearSelected.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el === document.activeElement && el.matches(':focus-visible') && box.width > 0 &&
        box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
    }), true);
    await page.keyboard.press('Enter');
    await status.getByText('Deadline selection and its optional minutes cleared.', { exact: false }).waitFor();
    assert.equal(await clearSelected.isDisabled(), true);
    assert.equal(await search.evaluate(el => el === document.activeElement), true);
    assert.equal(await confirm.isVisible(), false);
    await oldConfirm.dispatchEvent('click');
    await oldConfirm.dispose();
    assert.equal(await slots.getByRole('listitem').count(), 0);
    assert.equal(await week.locator('#manual-week-choices input:checked').count(), 0);
    assert.equal(await week.locator('#manual-week-effort input').count(), 0);
    assert.equal(await search.inputValue(), 'Friday');
    assert.equal(await minutes.inputValue(), '30');
    assert.equal(await skip.inputValue(), '2027-03-18');
    assert.deepEqual(await Promise.all([firstDate.inputValue(), firstStart.inputValue(), firstEnd.inputValue()]),
      ['2027-03-12', '10:00', '11:00']);
    assert.equal(await availability.evaluate(el => el.open), true);
    assert.equal(await exclusion.isVisible(), true);
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);
    await clearFilter.press('Enter');
    for (const name of ['Synthetic Friday prep', 'Synthetic next prep']) {
      await week.getByRole('checkbox', { name: new RegExp('^' + name + ' · Due') }).press('Space');
    }
    assert.deepEqual(await week.locator('#manual-week-effort input').evaluateAll(inputs => inputs.map(input => input.value)), ['', '']);
    await firstDate.selectOption('');
    await firstStart.fill('');
    await firstEnd.fill('');
    await skip.selectOption('');
    await disclosures.press('Enter');
    await secondEvent.press('Enter');
    await selectEvent.press('Enter'); // Duplicate selection is a no-op, not a third exclusion.
    await thirdEvent.press('Enter');
    await page.locator('#calendar-status').getByText(/weekly preview keeps up to two exclusions/).waitFor();
    await assertOptionalWeeklyPlan();
    await clearSecond.press('Enter');
    await exclusion.waitFor();
    await clearExclusion.waitFor();
    await secondEvent.press('Enter');
    await clearFirst.press('Enter');
    await week.getByText(saturdayText, { exact: true }).waitFor();
    assert.equal(await exclusion.isVisible(), false);
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 09:00–09:30').waitFor();
    await selectEvent.press('Enter');
    await assertOptionalWeeklyPlan();
    await review.press('Enter');
    const bothScope = week.locator('#manual-week-review-scope');
    await bothScope.getByText(saturdayText, { exact: false }).waitFor();
    await bothScope.getByText(calendarText, { exact: false }).waitFor();
    assert.doesNotMatch(await bothScope.textContent(), /Synthetic|synthetic-week-/);
    // The second exclusion expires Friday; the first (Saturday) still applies.
    // Both fitted sessions are unchanged, so correlation must notice the source, not just recomputed times.
    await page.clock.setFixedTime(new Date('2027-03-12T17:41:00Z'));
    await confirm.press('Enter');
    await status.getByText(stale, { exact: true }).waitFor();
    assert.deepEqual(await io(), []);
    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await assertOptionalWeeklyPlan();
    await review.press('Enter');
    await calendarFile.setInputFiles(fixture('weekly-both-replaced.ics'));
    await confirm.waitFor({ state: 'hidden' });
    await clearFirst.waitFor({ state: 'hidden' });
    await clearSecond.waitFor({ state: 'hidden' });
    assert.equal(await week.getByText(saturdayText, { exact: true }).count(), 0);
    await selectEvent.press('Enter');

    async function assertOptionalWeeklyPlan() {
      await preview.press('Enter');
      await shown('Synthetic Friday prep', '2027-03-12 · 10:15–10:45').waitFor();
      await shown('Synthetic next prep', '2027-03-13 · 09:45–10:15').waitFor();
    }

    await preview.press('Enter');
    await review.press('Enter');
    await week.locator('#manual-week-review-scope').getByText(calendarText, { exact: false }).waitFor();
    // At 09:41 the exact recommendations are still the same, but the
    // original calendar interval no longer qualifies. The old Add must refuse.
    await page.clock.setFixedTime(new Date('2027-03-12T17:41:00Z'));
    await confirm.press('Enter');
    await status.getByText(stale, { exact: true }).waitFor();
    assert.deepEqual(await io(), []);

    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await selectEvent.press('Enter');
    await preview.press('Enter');
    await page.clock.setFixedTime(new Date('2027-03-12T17:41:00Z'));
    await review.press('Enter');
    await status.getByText(stale, { exact: true }).waitFor();
    assert.equal(await confirm.isHidden(), true);

    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await selectEvent.press('Enter');
    await clearExclusion.press('Enter');
    await status.getByText('Temporary calendar exclusion cleared. Preview the week again.', { exact: true }).waitFor();
    await selectEvent.press('Enter');
    await preview.press('Enter');
    await review.press('Enter');
    const retiredAdd = await confirm.elementHandle();
    assert.ok(retiredAdd);
    // The replacement has identical wall times but a different exact preview.
    await calendarFile.setInputFiles(fixture('weekly-replacement.ics'));
    await confirm.waitFor({ state: 'hidden' });
    await retiredAdd.evaluate(button => button.click());
    await retiredAdd.dispose();
    await clearExclusion.waitFor({ state: 'hidden' });
    await clearCalendar.press('Enter');
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 09:00–09:30').waitFor();
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);

    // Use both Thursday and Friday; Saturday is the exclusive DTEND and remains available.
    await page.clock.setFixedTime(new Date('2027-03-11T16:00:00Z'));
    const allDayTitle = 'Synthetic calendar closure';
    const allDayAction = page.getByRole('button', { name: `Avoid all-day dates in weekly preview: ${allDayTitle}`, exact: true });
    const dateScope = 'Temporary calendar exclusion (not saved): 2027-03-11 through 2027-03-12 (all day).';
    const allDayFile = name => ({ name, mimeType: 'text/calendar', buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-closure',
      `SUMMARY:${allDayTitle}`, 'DTSTART;VALUE=DATE:20270311', 'DTEND;VALUE=DATE:20270313', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:synthetic-transparent-span', 'SUMMARY:Synthetic transparent span',
      'DTSTART;VALUE=DATE:20270311', 'DTEND;VALUE=DATE:20270313', 'TRANSP:TRANSPARENT', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:synthetic-transparent-time', 'SUMMARY:Synthetic transparent time',
      'DTSTART:20270312T170000Z', 'DTEND:20270312T174000Z', 'TRANSP:TRANSPARENT', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:synthetic-marker', 'SUMMARY:Synthetic deadline marker',
      'DTSTART;VALUE=DATE:20270311', 'TRANSP:TRANSPARENT', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:synthetic-without-end', 'SUMMARY:Synthetic day without end',
      'DTSTART;VALUE=DATE:20270311', 'END:VEVENT', 'BEGIN:VTODO', 'UID:synthetic-date-deadline',
      'SUMMARY:Synthetic calendar due date', 'DUE;VALUE=DATE:20270311', 'END:VTODO',
      'BEGIN:VEVENT', 'UID:synthetic-week-busy',
      'SUMMARY:Synthetic local calendar event', 'DTSTART:20270312T170000Z', 'DTEND:20270312T174000Z',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n')) });
    await title.fill('Synthetic planner draft during all-day exclusion');
    await calendarFile.setInputFiles(allDayFile('weekly-all-day.ics'));
    await allDayAction.waitFor();
    assert.equal(await page.getByRole('button', { name: /Avoid.*calendar due date/ }).count(), 0);
    const oneDayAction = page.getByRole('button', { name: 'Avoid all-day date in weekly preview: Synthetic day without end', exact: true });
    await oneDayAction.waitFor();
    const fileRows = page.locator('#calendar-preview li');
    for (const title of ['Synthetic transparent span', 'Synthetic transparent time', 'Synthetic deadline marker']) {
      const item = fileRows.filter({ hasText: title });
      await item.waitFor();
      assert.match(await item.textContent(), /Not used to block study time\./);
      assert.equal(await item.getByRole('button', { name: /Avoid|Set aside|Copy to draft|Review date-only/ }).count(), 0);
    }
    assert.equal(await page.getByRole('button', { name: `Avoid in study slots: ${allDayTitle}`, exact: true }).count(), 0);
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-11 · 09:00–09:30').waitFor();
    await oneDayAction.press('Enter');
    assert.equal(await minutes.evaluate(node => node === document.activeElement), true);
    await week.getByText('Temporary calendar exclusion (not saved): 2027-03-11 (all day).', { exact: true }).waitFor();
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 09:00–09:30').waitFor();
    assert.equal(await title.inputValue(), 'Synthetic planner draft during all-day exclusion');
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);
    await clearExclusion.press('Enter');
    await allDayAction.press('Enter');
    assert.equal(await minutes.evaluate(node => node === document.activeElement), true);
    await week.getByText(dateScope, { exact: true }).waitFor();
    await preview.press('Enter');
    await status.getByText(/Suggested 1 of 2 sessions/).waitFor();
    await shown('Synthetic next prep', '2027-03-13 · 09:00–09:30').waitFor();
    await review.press('Enter');
    const oldAllDay = await allDayAction.elementHandle();
    const oldAdd = await confirm.elementHandle();
    assert.ok(oldAllDay && oldAdd);
    await calendarFile.setInputFiles(allDayFile('weekly-all-day-replacement.ics'));
    await confirm.waitFor({ state: 'hidden' });
    await oldAllDay.evaluate(button => button.click());
    await oldAdd.evaluate(button => button.click());
    await oldAllDay.dispose();
    await oldAdd.dispose();
    await clearExclusion.waitFor({ state: 'hidden' });
    assert.equal(await title.inputValue(), 'Synthetic planner draft during all-day exclusion');
    await title.fill('');
    await clearCalendar.press('Enter');
    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 09:00–09:30').waitFor();
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);
    const namedTitle = 'Synthetic New York calendar event';
    const namedAction = page.getByRole('button', { name: `Avoid in weekly preview: ${namedTitle}`, exact: true });
    await calendarFile.setInputFiles({
      name: 'weekly-named-zone.ics', mimeType: 'text/calendar', buffer: Buffer.from([
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-named-time',
        `SUMMARY:${namedTitle}`, 'DTSTART;TZID=America/New_York:20270312T120000',
        'DTEND;TZID=America/New_York:20270312T124000', 'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n')),
    });
    await namedAction.waitFor();
    const namedRow = page.locator('#calendar-items li').filter({ hasText: namedTitle });
    assert.equal(await namedRow.locator('time').getAttribute('datetime'), '2027-03-12T17:40:00.000Z');
    assert.equal(await page.getByRole('button', { name: `Avoid in study slots: ${namedTitle}`, exact: true }).count(), 0);
    await namedAction.press('Enter');
    await week.getByText(calendarText, { exact: true }).waitFor();
    await preview.press('Enter');
    await shown('Synthetic Friday prep', '2027-03-12 · 10:15–10:45').waitFor();
    await clearCalendar.press('Enter');
    await clearExclusion.waitFor({ state: 'hidden' });
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
      document.documentElement.style.fontFamily = '';
    });

    await disclosures.press('Enter');
    assert.equal(await availability.evaluate(el => el.open), true);
    await page.keyboard.press('Tab');
    assert.equal(await firstDate.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('ArrowDown');
    assert.equal(await firstDate.inputValue(), '2027-03-12');
    await page.keyboard.press('Tab');
    assert.equal(await firstStart.evaluate(el => el === document.activeElement), true);
    await firstStart.fill('10:00');
    await firstEnd.fill('10:45');

    for (const zoom of [100, 200]) {
      await page.evaluate(size => {
        document.documentElement.style.fontSize = `${size}%`;
        document.documentElement.style.fontFamily = size === 200 ? 'DejaVu Sans' : '';
      }, zoom);
      await preview.press('Enter');
      await shown('Synthetic Friday prep', '2027-03-12 · 10:15–10:45').waitFor();
      await shown('Synthetic next prep', '2027-03-13 · 09:00–09:30').waitFor();
      assert.equal(await availability.evaluate(section => {
        const viewWidth = document.documentElement.scrollWidth;
        return viewWidth === innerWidth && [...section.querySelectorAll('input, select')].every(control => {
          const box = control.getBoundingClientRect();
          return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
        });
      }), true, 'All native date/time controls fit 320px.');
    }

    // Only the date-bound row that fell out of this local week should
    // retire. Keep the next day's restriction and a genuinely unfinished row.
    await secondDate.selectOption('2027-03-13');
    await secondStart.fill('10:00');
    await secondEnd.fill('10:40');
    await thirdStart.fill('09:20');
    await page.clock.setFixedTime(new Date('2027-03-13T16:00:00Z'));
    await refreshEstimates.press('Enter');
    await status.getByText('Removed one shorter-hours choice outside the updated seven-day window.', { exact: true }).waitFor();
    assert.deepEqual(await Promise.all([firstDate.inputValue(), firstStart.inputValue(), firstEnd.inputValue()]), ['', '', '']);
    assert.deepEqual(await Promise.all([secondDate.inputValue(), secondStart.inputValue(), secondEnd.inputValue()]),
      ['2027-03-13', '10:00', '10:40']);
    assert.deepEqual(await Promise.all([thirdDate.inputValue(), thirdStart.inputValue()]), ['', '09:20']);
    await thirdStart.fill('');
    await preview.press('Enter');
    await shown('Synthetic next prep', '2027-03-13 · 10:00–10:30').waitFor();
    assert.equal(await slots.getByRole('listitem').count(), 1);
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);

    // Restore the original fixture week under the same local clock.
    await page.clock.setFixedTime(new Date('2027-03-12T16:00:00Z'));
    await refreshEstimates.press('Enter');
    await week.getByRole('checkbox', { name: 'Synthetic Friday prep · Due 2027-03-13', exact: true }).press('Space');
    await firstDate.selectOption('2027-03-12');
    await firstStart.fill('10:00');
    await firstEnd.fill('10:45');

    await secondDate.selectOption('2027-03-12');
    await secondStart.fill('09:00');
    await secondEnd.fill('09:30');
    await preview.press('Enter');
    await status.getByText(invalid, { exact: true }).waitFor();
    await secondDate.selectOption('');
    await secondStart.fill('');
    await secondEnd.fill('');
    await firstEnd.fill('09:59');
    await preview.press('Enter');
    await status.getByText(invalid, { exact: true }).waitFor();
    await firstStart.fill('10:15');
    await firstEnd.fill('10:35');
    await preview.press('Enter');
    await shown('Synthetic Friday prep', 'No session fit before the due date.').waitFor();
    await week.getByRole('button', { name: 'Explain sessions that didn’t fit', exact: true }).press('Enter');
    await week.getByText('A session would fit without the shorter hours for this preview.', { exact: false }).waitFor();

    await firstStart.fill('10:00');
    await firstEnd.fill('10:45');
    await preview.press('Enter');
    await review.press('Enter');
    await week.locator('#manual-week-review-scope').getByText('2027-03-12 · 10:00–10:45', { exact: false }).waitFor();
    // Change the exact raw reviewed window without firing input; the same
    // fitted slot would still fit, but the old Confirm must reject it.
    await firstStart.evaluate(input => { input.value = '09:59'; });
    await confirm.press('Enter');
    await status.getByText(stale, { exact: true }).waitFor();
    await firstStart.fill('10:00');
    await preview.press('Enter');
    await title.fill('Synthetic unsent draft retained');
    await review.press('Enter');
    await confirm.press('Enter');
    await status.getByText('Finish or cancel other planner edits, then review again. Nothing was added.', { exact: true }).waitFor();
    assert.equal(await title.inputValue(), 'Synthetic unsent draft retained');
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests, []);

    await title.fill('');
    // Setup left the last saved deadline date in the Add form; restore the
    // existing clean default without saving the draft.
    await draft.getByLabel('Due date', { exact: true }).fill('2027-03-12');
    await preview.press('Enter');
    await slots.getByRole('checkbox', { name: /Synthetic next prep/ }).press('Space');
    await review.press('Enter');
    assert.equal(await week.locator('#manual-week-review-rows > li').count(), 1);
    await week.getByRole('button', { name: 'Cancel adding sessions', exact: true }).press('Enter');
    assert.deepEqual(await io(), []);
    assert.deepEqual(await activityRows.allTextContents(), earlierActivity, 'Stale, blocked, and canceled actions leave no receipt.');

    await review.press('Enter');
    await page.evaluate(() => { globalThis.abortNextWeeklySave = true; });
    await confirm.press('Enter');
    await status.getByText('Could not save the reviewed sessions in this browser. Nothing was added.', { exact: true }).waitFor();
    assert.deepEqual(await activityRows.allTextContents(), earlierActivity, 'The aborted write leaves no receipt.');
    assert.equal(await blocks.getByText('Synthetic Friday prep', { exact: false }).count(), 0);
    assert.deepEqual(await io(), ['transaction:readwrite']);

    await preview.press('Enter');
    await slots.getByRole('checkbox', { name: /Synthetic next prep/ }).press('Space');
    await review.press('Enter');
    await confirm.press('Enter');
    await status.getByText('Added 1 manual study block(s) in this browser. No calendar was changed.', { exact: true }).waitFor();
    await blocks.getByText('Synthetic Friday prep · 2027-03-12 · 10:15–10:45', { exact: true }).waitFor();
    assert.equal(await blocks.getByText('Synthetic next prep', { exact: false }).count(), 0);
    assert.deepEqual(await io(), ['transaction:readwrite', 'transaction:readwrite', 'put']);
    assert.deepEqual(requests, []);
    assert.equal(await usualStart.inputValue(), '09:00');
    assert.equal(await usualEnd.inputValue(), '11:00');

    const weeklyReceipt = 'Add reviewed study sessions';
    assert.deepEqual(await activityRows.allTextContents(), [weeklyReceipt, ...earlierActivity]);
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    await nav.getByRole('link', { name: 'Activity', exact: true }).press('Enter');
    const activityFilter = activity.getByLabel('Filter local planner activity', { exact: true });
    await activityFilter.press('End');
    await activityFilter.press('ArrowUp');
    assert.equal(await activityFilter.inputValue(), 'study-blocks');
    assert.deepEqual(await activity.getByRole('listitem').allTextContents(), [weeklyReceipt, setupBlockReceipt]);
    await activityFilter.press('ArrowUp');
    assert.equal(await activityFilter.inputValue(), 'add-week');
    assert.deepEqual(await activity.getByRole('listitem').allTextContents(), [weeklyReceipt]);
    await activityFilter.press('Home');
    assert.equal(await activityFilter.inputValue(), 'all');
    await activityFilter.press('ArrowDown');
    assert.equal(await activityFilter.inputValue(), 'add');
    assert.deepEqual(await activity.getByRole('listitem').allTextContents(), deadlineReceipts);
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');

    await calendarFile.setInputFiles(allDayFile('weekly-all-day-before-lock.ics'));
    await allDayAction.press('Enter');
    await clearExclusion.waitFor();
    await selectEvent.press('Enter');
    await clearSecond.waitFor();
    const staleAllDay = await allDayAction.elementHandle();
    assert.ok(staleAllDay);
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await staleAllDay.evaluate(button => button.click());
    await staleAllDay.dispose();
    assert.equal(await week.getByText(dateScope, { exact: true }).count(), 0);
    assert.equal(await activityRows.count(), 0);
    const lockedFilter = page.locator('#manual-deadline-activity-filter');
    assert.equal(await lockedFilter.isVisible(), false);
    assert.equal(await lockedFilter.inputValue(), 'all');
    assert.equal(await week.isVisible(), false);
    assert.equal(await clearExclusion.isHidden(), true);
    assert.equal(await week.getByText(calendarText, { exact: true }).count(), 0);
    assert.equal(await page.locator('#manual-week-availability').evaluate(el => el.open), false);
    assert.deepEqual(await page.locator('#manual-week-availability input, #manual-week-availability select')
      .evaluateAll(inputs => inputs.map(input => input.value)), Array(9).fill(''));
    assert.deepEqual(await io(), ['transaction:readwrite', 'transaction:readwrite', 'put']);
    assert.deepEqual(requests, []);
    await context.setOffline(false);
    await page.reload();
    await blocks.getByText('Synthetic Friday prep · 2027-03-12 · 10:15–10:45', { exact: true }).waitFor();
    assert.equal(await activityRows.count(), 0, 'A committed local block survives reload, but its tab-local receipt does not.');
    assert.equal(await usualStart.inputValue(), '09:00');
    assert.equal(await usualEnd.inputValue(), '11:00');
    assert.deepEqual(await page.locator('#manual-week-availability input, #manual-week-availability select')
      .evaluateAll(inputs => inputs.map(input => input.value)), Array(9).fill(''));
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Offline weekly availability: native 320px/200%, bounded shorter hours, local rollover and Calendar Files exclusion, exact exclusions/review and one explicit write; preferences and draft protected.');
} finally {
  await browser.close();
}
