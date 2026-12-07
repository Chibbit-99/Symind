import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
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
  const requests = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin.origin &&
        (request.method() === 'GET' || (request.method() === 'POST' && url.pathname === '/api/owner/login'))) {
      requests.push([request.method(), url.pathname]);
      return route.continue();
    }
    blocked.push(request.method());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  let errors = 0;
  page.on('pageerror', () => errors++);
  await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
  const section = page.getByRole('region', { name: 'Subjects', exact: true });
  const find = section.getByRole('searchbox', { name: 'Find a subject', exact: true });
  const active = section.getByRole('checkbox', { name: 'Only show subjects with active deadlines', exact: true });
  const clear = section.getByRole('button', { name: 'Clear subject search', exact: true });
  const list = section.getByRole('list');
  const headings = () => list.getByRole('heading').allTextContents();
  const status = page.locator('#subjects-status');
  assert.equal(await section.isVisible(), false);
  await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await status.getByText('No manual deadlines saved in this browser.', { exact: true }).waitFor();
  assert.equal(await find.isVisible(), false);
  const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = form.getByLabel('Title', { exact: true });
  const subject = form.getByLabel('Subject (optional)', { exact: true });
  const add = form.getByRole('button', { name: 'Add draft', exact: true });
  for (const [name, group] of [
    ['Current notes', 'Café [lab]+'],
    ['Finished notes', 'CAFÉ archive'],
    ['Named notes', 'No subject assigned'],
    ['Unassigned notes', ''],
  ]) {
    await title.fill(name);
    await subject.fill(group);
    await form.getByLabel('Due date', { exact: true }).fill('2027-03-13');
    await add.press('Enter');
    await page.getByText('Draft saved in this browser.', { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Mark done: Finished notes', exact: true }).press('Enter');
  const completed = list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Subject: CAFÉ archive', exact: true }) });
  await completed.getByText('No active deadlines.', { exact: true }).waitFor();
  await title.fill('Unsaved synthetic draft');
  await subject.fill('Still editing');
  const original = await headings();
  assert.equal(original.length, 4);
  assert.ok(original.includes('Subject: No subject assigned'));
  assert.ok(original.includes('No subject assigned'));
  const stale = await list.getByRole('button', { name: 'Show deadlines for subject: CAFÉ archive', exact: true }).elementHandle();
  const plannerFilter = page.locator('#draft-subject-filter');

  // Wait for all five existing signed-in reads before the no-I/O phase.
  const bootstrap = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
    '/api/owner/activity', '/api/owner/today/canvas'];
  for (const path of bootstrap) {
    if (!requests.some(([, url]) => url === path)) await page.waitForResponse(origin.origin + path);
  }
  assert.deepEqual(requests.filter(([, url]) => url.startsWith('/api/')).toSorted(),
    [['GET', '/api/health'], ['GET', '/api/owner/session'], ['POST', '/api/owner/login'],
      ...bootstrap.map(path => ['GET', path])].toSorted());
  const prior = requests.length;
  await page.evaluate(() => {
    const calls = [];
    globalThis.subjectFindStorageCalls = calls;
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
  await page.getByRole('navigation', { name: 'Study desk', exact: true })
    .getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
  await page.waitForURL(url => url.hash === '#subjects');
  assert.equal(await section.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await active.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await find.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  assert.equal(await find.getAttribute('maxlength'), '60');
  await page.keyboard.insertText('[LAB]+');
  assert.deepEqual(await headings(), ['Subject: Café [lab]+']);
  assert.equal(await status.textContent(), 'Showing 1 of 4 subject groups that match your search.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await stale.dispatchEvent('click');
  assert.equal(await find.evaluate(el => el === document.activeElement), true);
  assert.equal(await plannerFilter.inputValue(), '');
  await find.fill('CAFE\u0301');
  assert.deepEqual(await headings(), original.filter(name => name === 'Subject: Café [lab]+' || name === 'Subject: CAFÉ archive'));
  await active.press('Space');
  assert.deepEqual(await headings(), ['Subject: Café [lab]+']);
  assert.equal(await status.textContent(), 'Showing 1 of 3 active subject groups that match your search.');

  await find.fill('Archive');
  assert.deepEqual(await headings(), []);
  assert.equal(await status.textContent(), 'No active subject groups match your search.');
  assert.equal(await section.getByRole('button', { name: 'Go to the new deadline form', exact: true }).isVisible(), false);
  await clear.press('Enter');
  assert.equal(await find.evaluate(el => el === document.activeElement), true);
  assert.equal(await find.inputValue(), '');
  assert.equal(await active.isChecked(), true);
  assert.deepEqual(await headings(), original.filter(name => name !== 'Subject: CAFÉ archive'));
  await active.press('Space');
  assert.deepEqual(await headings(), original);

  await find.fill('NO SUBJECT ASSIGNED');
  assert.deepEqual(await headings(), original.filter(name => name.toLowerCase().includes('no subject assigned')));
  const named = list.getByRole('button', { name: 'Show deadlines for subject: No subject assigned', exact: true });
  const unassigned = list.getByRole('button', { name: 'Show unassigned deadlines', exact: true });
  await named.press('Enter');
  assert.equal(await plannerFilter.evaluate(el => document.activeElement === el && !el.selectedOptions[0].hasAttribute('data-unassigned')), true);
  assert.equal(await plannerFilter.inputValue(), 'No subject assigned');
  await unassigned.press('Enter');
  assert.equal(await plannerFilter.evaluate(el => document.activeElement === el && el.selectedOptions[0].hasAttribute('data-unassigned')), true);
  assert.equal(await title.inputValue(), 'Unsaved synthetic draft');
  assert.equal(await subject.inputValue(), 'Still editing');

  await active.press('Space');
  const detached = await unassigned.elementHandle();
  assert.deepEqual(requests.slice(prior), []);
  assert.deepEqual(await page.evaluate(() => globalThis.subjectFindStorageCalls), []);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await section.isVisible(), false);
  assert.equal(await page.locator('#subjects-search').inputValue(), '');
  assert.equal(await page.locator('#subjects-active-only').isChecked(), false);
  assert.equal(await page.locator('#subjects-summary').textContent(), '');
  await detached.dispatchEvent('click');
  assert.deepEqual(requests.slice(prior), []);
  assert.deepEqual(await page.evaluate(() => globalThis.subjectFindStorageCalls), []);
  assert.deepEqual(blocked, []);
  assert.equal(errors, 0);
  console.log('Real Chromium Subjects search: literal Unicode, active intersection, same-name groups, 320px keyboard, preserved draft and zero search/lock I/O.');
} finally {
  await browser.close();
}
