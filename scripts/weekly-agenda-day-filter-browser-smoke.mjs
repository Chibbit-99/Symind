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
  await page.clock.setFixedTime(new Date('2027-03-10T10:00:00Z'));
  await page.goto(origin.href);
  const signIn = async () => {
    await page.getByLabel('Owner access token').fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  };
  await signIn();

  const agenda = page.locator('#weekly-agenda');
  const dateRows = () => agenda.locator('#weekly-agenda-days > section:not([hidden]) time').evaluateAll(times =>
    times.map(time => time.getAttribute('datetime')));
  const week = ['10', '11', '12', '13', '14', '15', '16'].map(day => `2027-03-${day}`);
  const filter = agenda.getByRole('checkbox', { name: 'Hide days with no visible items', exact: true });
  const status = agenda.locator('#weekly-agenda-hide-empty-status');
  await filter.waitFor();
  assert.equal(await filter.isChecked(), false);
  assert.deepEqual(await dateRows(), week);
  await filter.press('Space');
  await status.getByText('No days have visible agenda items.', { exact: true }).waitFor();
  assert.deepEqual(await dateRows(), []);
  await filter.press('Space');

  const form = page.getByRole('form', { name: 'Add a manual deadline' });
  const createDraft = async (title, subject, day) => {
    await form.getByLabel('Title', { exact: true }).fill(title);
    await form.getByLabel('Subject (optional)', { exact: true }).fill(subject);
    await form.getByLabel('Due date', { exact: true }).fill(day);
    await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await agenda.getByRole('button', { name: new RegExp(`Manual deadline: ${title}`) }).waitFor();
  };
  await createDraft('Practice sheet', 'Math', '2027-03-11');
  await createDraft('Lab checklist', 'Science', '2027-03-15');

  const blocks = page.getByRole('form', { name: 'Add a study block' });
  await blocks.getByLabel('Block title', { exact: true }).fill('Example block');
  await blocks.getByLabel('Block date', { exact: true }).fill('2027-03-12');
  await blocks.getByLabel('Block start', { exact: true }).fill('16:00');
  await blocks.getByLabel('Block end', { exact: true }).fill('16:20');
  await blocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
  await agenda.getByText('Study block: 16:00–16:20 · Example block', { exact: true }).waitFor();

  const calendar = page.locator('#calendar-preview');
  await calendar.getByLabel('Choose a calendar export', { exact: true }).setInputFiles({
    name: 'synthetic.ics', mimeType: 'text/calendar',
    buffer: Buffer.from(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:agenda-filter-test',
      'DUE;VALUE=DATE:20270313', 'SUMMARY:Synthetic calendar deadline', 'END:VTODO',
      'BEGIN:VEVENT', 'UID:agenda-filter-ignored-event', 'DTSTART;VALUE=DATE:20270314',
      'SUMMARY:Synthetic calendar event', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')),
  });
  await calendar.locator('#calendar-items').getByText('Synthetic calendar deadline', { exact: false }).waitFor();
  await calendar.getByRole('button', { name: 'Save calendar on this browser', exact: true }).press('Enter');
  await agenda.locator('[data-saved-file-day="2027-03-13"]').getByText('Saved-file deadlines: 1.', { exact: true }).waitFor();

  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const storageCalls = [];
    globalThis.agendaFilterStorageCalls = storageCalls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { storageCalls.push(name); return original.apply(this, args); };
      }
    }
  });

  await filter.press('Space');
  await status.getByText('Showing 4 of 7 days.', { exact: false }).waitFor();
  assert.equal(await filter.evaluate(input => input === document.activeElement), true);
  assert.deepEqual(await dateRows(), ['2027-03-11', '2027-03-12', '2027-03-13', '2027-03-15']);
  const chooseSubject = agenda.getByLabel('Manual deadlines by subject', { exact: true });
  await chooseSubject.selectOption({ label: 'Subject: Math' });
  await status.getByText('Showing 3 of 7 days.', { exact: false }).waitFor();
  assert.deepEqual(await dateRows(), ['2027-03-11', '2027-03-12', '2027-03-13']);
  const hiddenDayAction = agenda.locator('[aria-label="Plan a study block for 2027-03-14"]');
  const savedFormDay = await blocks.getByLabel('Block date', { exact: true }).inputValue();
  assert.equal(await hiddenDayAction.isVisible(), false);
  await hiddenDayAction.dispatchEvent('click');
  assert.equal(await blocks.getByLabel('Block date', { exact: true }).inputValue(), savedFormDay);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await filter.press('Space');
  assert.deepEqual(await dateRows(), week);
  assert.equal(await chooseSubject.inputValue(), 'subject:Math');
  assert.equal(await status.textContent(), '');
  await filter.press('Space');
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await page.locator('#weekly-agenda-hide-empty').isChecked(), false);
  assert.equal(await filter.isVisible(), false);
  assert.equal(await status.textContent(), '');
  assert.equal(await agenda.locator('#weekly-agenda-days').textContent(), '');
  assert.deepEqual(await page.evaluate(() => globalThis.agendaFilterStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chrome agenda day filter: default seven dates, no-item state, keyboard focus, subject, block and saved-file isolation, hidden-action refusal, 320px reflow, lock reset, zero network/storage.');
} finally {
  await browser.close();
}
