import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = 'http://127.0.0.1:8787';
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 20_000 });
try {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  const blocked = [];
  const canvasApi = '/api/owner/connections/canvas';
  const allowed = new Set(['/api/owner/session', '/api/owner/login', '/api/owner/logout', '/api/health', canvasApi]);
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname)) ||
      (request.postData() && !['/api/owner/login', canvasApi].includes(url.pathname))) {
      blocked.push(`${request.method()} ${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(new Date('2027-03-10T23:59:00Z'));
  await page.goto(origin);
  await page.getByText('Sign in with your deployment’s access token.').waitFor();
  assert.equal(await page.locator('#planner').isVisible(), false);
  assert.equal(await page.locator('#canvas-connection').isVisible(), false);
  assert.equal((await context.request.get(origin + canvasApi)).status(), 401);
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: origin }, data: { action: 'remove' },
  })).status(), 401);
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();

  const title = 'Synthetic maths practice';
  const submit = page.getByRole('button', { name: 'Add draft' });
  await page.locator('#draft-form').getByLabel('Title').fill(title);
  await page.locator('#draft-form').getByLabel('Subject (optional)').fill('Maths');
  await page.locator('#draft-form').getByLabel('Due date').fill('2024-08-11');
  await submit.click();
  await page.getByText('Due today or overdue').waitFor();

  await page.reload();
  await page.getByText(title, { exact: false }).first().waitFor();
  await page.getByLabel('Filter by subject').selectOption('Maths');
  // Leave the rendered button untouched across midnight.
  await page.clock.setFixedTime(new Date('2027-03-11T00:01:00Z'));
  await page.getByRole('button', { name: `Snooze until tomorrow: ${title}` }).click();
  await page.getByRole('heading', { name: 'Snoozed' }).waitFor();
  await page.getByText('Snoozed until 2027-03-12').waitFor();
  await page.clock.setFixedTime(new Date('2027-03-12T00:01:00Z'));
  // Exercise the handler used when the already-open document becomes visible.
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await page.getByText('Due today or overdue').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Snoozed' }).count(), 0);
  await page.getByRole('button', { name: `Mark done: ${title}` }).click();
  await page.getByRole('heading', { name: 'Completed' }).waitFor();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByText('Signed out.').waitFor();
  assert.equal(await page.locator('#planner').isVisible(), false);
  assert.equal(await page.locator('#draft-groups').textContent(), '');

  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Completed' }).waitFor();
  await page.getByRole('button', { name: `Reopen: ${title}` }).click();
  await page.getByText('Due today or overdue').waitFor();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: `Remove: ${title}` }).click();
  await page.getByText('Draft removed from this browser.').waitFor();
  await page.reload();
  await page.getByText('No drafts yet.').waitFor();
  await page.getByText('No private feed is saved.').waitFor();
  const syntheticFeed = 'https://symind-fixture.instructure.com/feeds/calendars/synthetic-only_123456.ics';
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: 'https://other.example.test' }, data: { action: 'save', url: syntheticFeed },
  })).status(), 403);
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: origin }, data: { action: 'save', url: syntheticFeed.replace('symind-fixture', 'other-fixture') },
  })).status(), 400);

  const feedInput = page.getByLabel('Private Canvas calendar feed URL');
  await feedInput.fill(syntheticFeed);
  await page.getByRole('button', { name: 'Save private feed' }).click();
  await page.getByText('Private feed saved. Sync is not enabled yet.').waitFor();
  assert.equal(await feedInput.inputValue(), '');
  const metadata = await context.request.get(origin + canvasApi);
  assert.equal(metadata.headers()['cache-control'], 'no-store');
  assert.deepEqual(await metadata.json(), { available: true, saved: true, ready: true });
  await page.reload();
  await page.getByText('Private feed saved. Sync is not enabled yet.').waitFor();
  await page.getByRole('button', { name: 'Disconnect Canvas' }).click();
  await page.getByText('Canvas disconnected.').waitFor();
  assert.deepEqual(await (await context.request.get(origin + canvasApi)).json(),
    { available: true, saved: false, ready: false });
  console.log('Browser Canvas: guarded local save, reload, status redaction and disconnect passed.');

  assert.deepEqual(blocked, [], 'The planner must not send draft data or call an external origin.');
  assert.deepEqual(errors, [], 'The compiled browser app must not throw.');
  console.log('Browser planner: sign-in, local persistence, filter, snooze, completion, reopening, and removal passed.');
} finally {
  await browser.close();
}
