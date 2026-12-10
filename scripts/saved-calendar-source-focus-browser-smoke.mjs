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
  const agenda = page.getByRole('region', { name: 'Saved calendar deadlines · next 7 days' });
  assert.equal(await agenda.isVisible(), false);
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();

  const calendar = page.getByRole('region', { name: 'Calendar files', exact: true });
  const input = calendar.getByLabel('Choose a calendar export');
  const manual = page.getByRole('form', { name: 'Add a manual deadline' });
  const title = manual.getByLabel('Title', { exact: true });
  const subject = manual.getByLabel('Subject (optional)', { exact: true });
  const due = manual.getByLabel('Due date', { exact: true });
  const saved = calendar.locator('#calendar-saved-items');
  const agendaList = agenda.locator('#saved-calendar-agenda-items');
  const events = page.locator('#saved-calendar-events');
  const eventSummary = events.locator('summary');
  const eventList = events.locator('#saved-calendar-events-items');
  assert.equal(await events.isVisible(), false);
  const recheck = agenda.getByRole('button', { name: 'Recheck date window', exact: true });
  const keyTitle = 'Synthetic duplicate <fixture>';
  const first = 'https://example.test/synthetic-source-one';
  const second = 'https://example.test/synthetic-source-two';
  const task = (uid, day, name, linked) => [
    'BEGIN:VTODO', `UID:${uid}`, `DUE;VALUE=DATE:${day}`, `SUMMARY:${name}`,
    ...(linked ? [`URL:${linked}`] : []), 'END:VTODO',
  ];
  const eventHref = 'https://example.test/synthetic-event-source';
  const event = (uid, time, name, linked) => [
    'BEGIN:VEVENT', `UID:${uid}`, `DTSTART${time}`, `SUMMARY:${name}`,
    ...(linked ? [`URL:${linked}`] : []), 'END:VEVENT',
  ];
  const choose = (name, rows) => input.setInputFiles({
    name, mimeType: 'text/calendar', buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', ...rows, 'END:VCALENDAR', '',
    ].join('\r\n')),
  });
  await choose('synthetic-saved.ics', [
    ...task('second', '20270312', keyTitle, second),
    ...task('malformed', '20270311', 'Synthetic no secure source', 'https://user:password@example.test/synthetic'),
    ...task('first', '20270311', keyTitle, first),
    ...task('unlinked', '20270311', 'Synthetic no source'),
    ...task('outside', '20270318', 'Synthetic outside window', 'https://example.test/outside'),
    ...event('event-floating', ':20270312T133000', 'Synthetic event <literal>', eventHref),
    ...event('event-last', ';VALUE=DATE:20270316', 'Synthetic all-day event'),
    ...event('event-outside', ':20270317T121500Z', 'Synthetic outside event'),
  ]);
  await calendar.locator('#calendar-items').getByText(keyTitle, { exact: false }).first().waitFor();
  assert.equal(await agendaList.getByRole('button', { name: /Find calendar source/ }).count(), 0);
  await calendar.getByRole('button', { name: 'Save calendar on this browser', exact: true }).press('Enter');
  const source = day => agendaList.getByRole('button', {
    name: `Find calendar source: ${keyTitle}, due ${day} (all day)`, exact: true,
  });
  await source('2027-03-12').waitFor();
  assert.equal(await agendaList.getByRole('button', { name: /Find calendar source/ }).count(), 2);
  assert.equal(await agendaList.locator('a, fixture').count(), 0);
  assert.equal((await agendaList.textContent()).includes('https://'), false);
  assert.equal(await saved.getByRole('link', { name: 'Open calendar item source' }).count(), 4);
  await eventSummary.waitFor();
  assert.equal(await events.evaluate(details => details.open), false);
  assert.equal(await eventList.locator('li').count(), 0);

  await choose('synthetic-unsaved-preview.ics', [
    ...task('pending', '20270312', 'Synthetic unsaved preview', 'https://example.test/unsaved'),
    ...event('unsaved-event', ';VALUE=DATE:20270312', 'Synthetic unsaved event'),
  ]);
  await calendar.locator('#calendar-items').getByText('Synthetic unsaved preview', { exact: false }).waitFor();
  assert.equal(await agendaList.getByRole('button', { name: /unsaved/i }).count(), 0);
  await title.fill('Synthetic unsaved manual title');
  await subject.fill('Synthetic unsaved subject');
  await due.fill('2027-03-13');
  await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.savedSourceStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  const destination = url => saved.getByRole('listitem').filter({ has: page.locator(`a[href="${url}"]`) });
  const selected = source('2027-03-12');
  await selected.focus();
  await page.keyboard.press('Enter');
  const exact = destination(second);
  assert.equal(await exact.evaluate(row => document.activeElement === row), true);
  assert.equal(await exact.getAttribute('tabindex'), '-1');
  assert.equal(await destination(first).evaluate(row => document.activeElement === row), false);
  await page.keyboard.press('Tab');
  const exactLink = exact.getByRole('link', { name: 'Open calendar item source', exact: true });
  assert.equal(await exactLink.evaluate(node => document.activeElement === node), true);
  assert.equal(await exactLink.getAttribute('href'), second);
  assert.equal(await exactLink.getAttribute('target'), '_blank');
  assert.equal(await exactLink.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(context.pages().length, 1, 'Find must not navigate to the source.');
  assert.equal(new URL(page.url()).hash, '');

  const other = source('2027-03-11');
  await other.press('Space');
  assert.equal(await destination(first).evaluate(row => document.activeElement === row), true);
  const bounds = await other.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320);
  await selected.dispatchEvent('click');
  assert.equal(await destination(first).evaluate(row => document.activeElement === row), true,
    'A programmatic click must not move focus.');
  await calendar.getByRole('button', { name: 'Remove saved calendar', exact: true }).press('Enter');
  const review = calendar.locator('#calendar-remove-review');
  assert.equal(await review.isVisible(), true);
  await selected.press('Enter');
  assert.equal(await exact.evaluate(row => document.activeElement === row), false);
  assert.equal(await review.isVisible(), true, 'Find must not alter an open removal review.');
  await review.getByRole('button', { name: /Cancel/ }).press('Enter');

  const disconnected = await selected.elementHandle();
  await recheck.press('Enter');
  assert.equal(await disconnected.evaluate(button => button.isConnected), false);
  await disconnected.evaluate(button => button.click());
  assert.equal(await recheck.evaluate(button => document.activeElement === button), true);
  assert.deepEqual(await Promise.all([title.inputValue(), subject.inputValue(), due.inputValue()]),
    ['Synthetic unsaved manual title', 'Synthetic unsaved subject', '2027-03-13']);
  assert.deepEqual(await input.evaluate(node => [...node.files].map(file => file.name)),
    ['synthetic-unsaved-preview.ics']);
  assert.equal(await calendar.getByRole('button', { name: 'Replace saved calendar', exact: true }).isEnabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  const expectedEventRows = [
    'Synthetic event <literal> · Starts 2027-03-12 13:30 (no time zone in file) · Find calendar source',
    'Synthetic all-day event · Starts 2027-03-16 (all day)',
  ];
  const deadlineRows = await agendaList.locator('li').allTextContents();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await eventSummary.press('Enter');
    await events.getByText('Showing 2 saved calendar event starts from 2027-03-10 through 2027-03-16.', { exact: true }).waitFor();
    assert.equal(await eventSummary.evaluate(summary => document.activeElement === summary && summary.matches(':focus-visible')), true);
    assert.deepEqual(await eventList.locator('li').allTextContents(), expectedEventRows);
    assert.deepEqual(await agendaList.locator('li').allTextContents(), deadlineRows);
    assert.equal((await eventList.textContent()).includes('https://'), false);
    assert.equal(await eventList.locator('a, literal').count(), 0);
    const eventFind = eventList.getByRole('button', { name: /Find calendar source: Synthetic event/ });
    await page.keyboard.press('Tab');
    assert.equal(await eventFind.evaluate(button => document.activeElement === button), true);
    await page.keyboard.press('Enter');
    assert.equal(await destination(eventHref).evaluate(row => document.activeElement === row), true);
    assert.equal(context.pages().length, 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await eventSummary.press('Enter');
    await page.waitForFunction(() => document.querySelector('#saved-calendar-events-items').children.length === 0);
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await eventSummary.press('Enter');
  await eventList.locator('li').first().waitFor();
  assert.deepEqual(await Promise.all([title.inputValue(), subject.inputValue(), due.inputValue()]),
    ['Synthetic unsaved manual title', 'Synthetic unsaved subject', '2027-03-13']);
  const beforeLock = await selected.elementHandle();
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  await beforeLock.evaluate(button => button.click());
  assert.equal(await agenda.isVisible(), false);
  assert.equal(await agendaList.locator('button').count(), 0);
  assert.equal(await events.evaluate(details => details.open), false);
  assert.equal(await eventList.locator('li').count(), 0);
  assert.equal(await eventSummary.evaluate(summary =>
    summary.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))), false);
  assert.equal(await events.evaluate(details => details.open), false);
  assert.equal(await saved.locator('a').count(), 0);
  assert.deepEqual(await page.evaluate(() => globalThis.savedSourceStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium saved-file agenda source focus: exact duplicate rows, keyboard, review/refresh/lock guards, draft preservation, separately disclosed event starts, no source links in Today or extra I/O.');
} finally {
  await browser.close();
}
