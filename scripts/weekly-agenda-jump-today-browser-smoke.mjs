import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');

const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
try {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles',
    colorScheme: process.env.SYMIND_SMOKE_AGENDA_DARK === '1' ? 'dark' : 'light', viewport: { width: 320, height: 780 } });
  const blocked = [];
  const requests = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin === origin.origin &&
        (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
      requests.push([method, url.pathname]);
      return route.continue();
    }
    blocked.push(method);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  let errors = 0;
  page.on('pageerror', () => errors++);
  await page.clock.setFixedTime(new Date('2027-03-12T07:58:00Z'));
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
  const agenda = page.getByRole('region', { name: 'Next 7 days', exact: true });
  const jump = agenda.getByRole('button', { name: 'Jump to today', exact: true });
  const dateChoice = agenda.getByRole('combobox', { name: 'Agenda date', exact: true });
  const dateSelect = page.locator('#weekly-agenda-jump-date');
  const jumpDate = agenda.getByRole('button', { name: 'Jump to date', exact: true });
  const hide = agenda.getByRole('checkbox', { name: 'Hide days with no visible items', exact: true });
  const subject = agenda.getByRole('combobox', { name: 'Manual deadlines by subject', exact: true });
  const status = page.locator('#weekly-agenda-navigation-status');
  const dateHeading = date => page.locator('#weekly-agenda-days h4').filter({
    has: page.locator('time[datetime="' + date + '"]'),
  });
  const yesterday = dateHeading('2027-03-11');
  const tomorrow = dateHeading('2027-03-12');
  assert.equal(await jump.isVisible(), false);
  assert.equal(await dateSelect.isVisible(), false);

  await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await jump.waitFor();
  const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = form.getByLabel('Title', { exact: true });
  const group = form.getByLabel('Subject (optional)', { exact: true });
  for (const [name, subjectName, date] of [
    ['Local Thursday notes', 'Thursday', '2027-03-11'],
    ['Local Friday notes', 'Friday', '2027-03-12'],
  ]) {
    await title.fill(name);
    await group.fill(subjectName);
    await form.getByLabel('Due date', { exact: true }).fill(date);
    await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await page.getByText('Draft saved in this browser.', { exact: true }).waitFor();
  }
  const bootstrap = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
    '/api/owner/activity', '/api/owner/today/canvas'];
  for (const path of bootstrap) {
    if (!requests.some(([, url]) => url === path)) await page.waitForResponse(origin.origin + path);
  }
  assert.deepEqual(requests.filter(([, url]) => url.startsWith('/api/')).toSorted(),
    [['GET', '/api/health'], ['GET', '/api/owner/session'], ['POST', '/api/owner/login'],
      ...bootstrap.map(path => ['GET', path])].toSorted());
  const before = requests.length;
  await page.evaluate(() => {
    const calls = [];
    globalThis.weekJumpStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) {
          calls.push(name);
          return original.apply(this, args);
        };
      }
    }
  });
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();

  // Choosing a date does not move focus; explicitly activate the adjacent button.
  assert.equal(await jumpDate.isDisabled(), true);
  assert.deepEqual(await dateChoice.locator('option').evaluateAll(options => options.map(option => option.value)),
    ['', '2027-03-11', '2027-03-12', '2027-03-13', '2027-03-14', '2027-03-15', '2027-03-16', '2027-03-17']);
  await dateChoice.focus();
  await dateChoice.selectOption('2027-03-12');
  assert.equal(await dateChoice.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await jumpDate.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  assert.equal(await tomorrow.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await agenda.getByRole('button', { name: 'Plan a study block for 2027-03-12', exact: true })
    .evaluate(el => el === document.activeElement), true);

  // A person using manual deadlines and blocks needs a fresh local date even without preferred hours.
  const noHours = agenda.getByRole('button', { name: 'Refresh agenda dates', exact: true });
  const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
  const start = hours.getByLabel('Start time', { exact: true });
  await start.fill('08:00');
  await title.fill('Unsaved synthetic deadline');
  await group.fill('Unsaved subject');
  await subject.selectOption({ label: 'Subject: Friday' });
  await hide.press('Space');
  await dateChoice.selectOption('2027-03-13');
  await jumpDate.press('Enter');
  assert.equal(await status.textContent(), 'That date is hidden by the empty-days filter. Clear it to show that date.');
  assert.equal(await hide.evaluate(el => el === document.activeElement), true);
  assert.equal(await hide.isChecked(), true);
  assert.equal(await subject.inputValue(), 'subject:Friday');
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const control of [dateChoice, jumpDate]) {
    assert.equal(await control.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    }), true);
  }
  await dateChoice.selectOption('2027-03-11');
  await page.clock.setFixedTime(new Date('2027-03-12T08:02:00Z'));
  await jumpDate.press('Enter');
  assert.equal(await status.textContent(), 'The local date changed. Refresh agenda dates to update this view.');
  await jump.press('Enter');
  assert.equal(await status.textContent(), 'The local date changed. Refresh agenda dates to update this view.');
  assert.equal(await yesterday.count(), 1);
  assert.equal(await noHours.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
  }), true);
  await noHours.press('Enter');
  assert.equal(await noHours.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  assert.equal(await yesterday.count(), 0);
  assert.equal(await dateChoice.inputValue(), '');
  assert.equal(await jumpDate.isDisabled(), true);
  assert.equal(await agenda.locator('h4 > time').first().getAttribute('datetime'), '2027-03-12');
  assert.equal(await agenda.locator('h4 > time').last().getAttribute('datetime'), '2027-03-18');
  assert.equal(await agenda.getByText('Save preferred study hours to see unallocated time.', { exact: true }).isVisible(), true);
  assert.equal(await subject.inputValue(), 'subject:Friday');
  assert.equal(await hide.isChecked(), true);
  assert.equal(await title.inputValue(), 'Unsaved synthetic deadline');
  assert.equal(await group.inputValue(), 'Unsaved subject');
  assert.equal(await start.inputValue(), '08:00');
  assert.deepEqual(requests.slice(before), []);
  assert.deepEqual(await page.evaluate(() => globalThis.weekJumpStorageCalls), []);
  await jump.press('Enter');
  assert.equal(await tomorrow.evaluate(el => el === document.activeElement), true);

  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.clock.setFixedTime(new Date('2027-03-12T07:58:00Z'));
  await noHours.press('Enter');
  await hide.press('Space');
  await subject.selectOption('all');
  await hours.getByLabel('End time', { exact: true }).fill('17:00');
  await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
  await page.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
  await page.evaluate(() => { globalThis.weekJumpStorageCalls.length = 0; });
  await start.fill('09:00');

  await hide.focus();
  await page.keyboard.press('Tab');
  assert.equal(await jump.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  assert.equal(await yesterday.evaluate(el => el === document.activeElement), true);
  assert.equal(await yesterday.getAttribute('tabindex'), '-1');
  await page.keyboard.press('Tab');
  assert.equal(await agenda.getByRole('button', { name: 'Plan a study block for 2027-03-11', exact: true })
    .evaluate(el => el === document.activeElement), true);
  await jump.click();
  assert.equal(await yesterday.evaluate(el => el === document.activeElement), true);

  await subject.selectOption({ label: 'Subject: Friday' });
  await hide.press('Space');
  assert.equal(await hide.isChecked(), true);
  assert.equal(await yesterday.isVisible(), false);
  await jump.press('Enter');
  assert.equal(await status.textContent(), 'Today is hidden by the empty-days filter. Clear it to show today.');
  assert.equal(await hide.evaluate(el => el === document.activeElement), true);
  assert.equal(await hide.isChecked(), true);
  assert.equal(await subject.inputValue(), 'subject:Friday');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // Both times are on March 12 in UTC. Only the named local zone crosses midnight.
  await page.clock.setFixedTime(new Date('2027-03-12T08:02:00Z'));
  await jump.press('Enter');
  assert.equal(await jump.evaluate(el => el === document.activeElement), true);
  assert.equal(await status.textContent(), 'The local date changed. Switch away and back to refresh the agenda.');
  assert.equal(await hide.isChecked(), true);
  await agenda.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
  await jump.click();
  assert.equal(await tomorrow.evaluate(el => el === document.activeElement), true);
  assert.equal(await yesterday.count(), 0);
  assert.equal(await subject.inputValue(), 'subject:Friday');
  assert.equal(await hide.isChecked(), true);
  assert.equal(await title.inputValue(), 'Unsaved synthetic deadline');
  assert.equal(await group.inputValue(), 'Unsaved subject');
  assert.equal(await start.inputValue(), '09:00');

  await dateChoice.selectOption('2027-03-12');
  const old = await jump.elementHandle();
  const oldDate = await jumpDate.elementHandle();
  assert(old && oldDate);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await jump.isVisible(), false);
  await old.dispatchEvent('click');
  await oldDate.dispatchEvent('click');
  assert.equal(await dateSelect.isVisible(), false);
  assert.equal(await dateSelect.locator('option').count(), 1);
  assert.equal(await status.textContent(), '');
  assert.equal(await page.locator('#weekly-agenda-days').textContent(), '');
  assert.equal(await page.locator('#weekly-agenda-hide-empty').isChecked(), false);
  assert.deepEqual(requests.slice(before), []);
  assert.deepEqual(await page.evaluate(() => globalThis.weekJumpStorageCalls), []);
  assert.deepEqual(blocked, []);
  assert.equal(errors, 0);
  console.log('Real Chromium agenda jump: native 320px keyboard/pointer, explicit date choice, hidden days, local-midnight refusal and fresh dates with or without saved hours, drafts/filters unchanged, lock clear and zero added I/O.');
} finally {
  await browser.close();
}
