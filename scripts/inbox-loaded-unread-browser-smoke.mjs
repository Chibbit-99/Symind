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
  const inboxEndpoint = origin.origin + '/api/owner/inbox';
  const base = new Date('2027-03-10T12:00:00Z').getTime();
  const entry = (id, title, index, readAt, sourceUrl = null) => ({ id, title, createdAt: base - index, readAt, sourceUrl });
  const fresh = entry('synthetic-fresh', 'Synthetic unread <label>', 0, null, 'https://example.test/synthetic-source');
  const pages = new Map([
    [null, { entries: [fresh, entry('read-page-1', 'Synthetic read notice', 1, base)], nextBefore: 'read-page-1' }],
    ['read-page-1', {
      entries: [entry('older-unread', 'Synthetic older unread', 2, null), entry('read-page-2', 'Synthetic older read', 3, base)],
      nextBefore: 'read-page-2',
    }],
    ['read-page-2', { entries: [entry('last-read', 'Synthetic last read', 4, base)], nextBefore: null }],
  ]);
  const inboxCalls = [];
  let nextReadExpired = false;
  // Browser owner authentication and assets come from the real loopback Worker.
  // Only this dedicated Inbox fixture resolves two explicit page boundaries deterministically.
  await context.route(url => url.origin === origin.origin && url.pathname === '/api/owner/inbox', route => {
    const request = route.request();
    assert.equal(new URL(request.url()).origin, origin.origin);
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      assert.deepEqual(body, { id: fresh.id, read: true });
      inboxCalls.push(['mark', body.id, body.read]);
      fresh.readAt = base;
      return route.fulfill({ json: { id: fresh.id, readAt: fresh.readAt } });
    }
    assert.equal(request.method(), 'GET');
    const before = new URL(request.url()).searchParams.get('before');
    inboxCalls.push(['get', before]);
    if (nextReadExpired) return route.fulfill({ status: 401 });
    assert.ok(pages.has(before));
    return route.fulfill({ json: pages.get(before) });
  });

  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  const inbox = page.locator('#inbox');
  const filter = page.locator('#inbox-unread-only');
  const counter = page.locator('#inbox-unread-status');
  const list = inbox.locator('#inbox-items');
  const refresh = inbox.getByRole('button', { name: 'Refresh inbox', exact: true });
  const more = inbox.getByRole('button', { name: 'Show older updates', exact: true });
  const notice = text => list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: text, exact: true }) });
  assert.equal(await filter.isVisible(), false);
  assert.equal(await filter.isDisabled(), true);
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await inbox.getByRole('heading', { name: 'Synthetic unread <label>', exact: true }).waitFor();
  await page.locator('#desk-nav').getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
  assert.equal(new URL(page.url()).hash, '#inbox');
  assert.deepEqual(inboxCalls, [['get', null]]);
  assert.equal(await list.locator('label').count(), 0);
  const detachedRead = await notice('Synthetic read notice').getByRole('button', { name: 'Mark unread', exact: true }).elementHandle();

  await page.evaluate(() => {
    const calls = [];
    globalThis.inboxFilterStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const offlineRequests = [];
  const observeOffline = request => offlineRequests.push(request.method());
  page.on('request', observeOffline);
  await refresh.focus();
  await page.keyboard.press('Tab');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Space');
  assert.equal(await filter.getAttribute('aria-pressed'), 'true');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);
  assert.equal(await counter.textContent(), 'Showing 1 unread of 2 loaded updates. Older updates are not included until loaded.');
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic unread <label>']);
  assert.equal(await more.isEnabled(), true);
  const source = notice('Synthetic unread <label>').getByRole('link', { name: 'Open in Canvas', exact: true });
  assert.equal(await source.getAttribute('href'), 'https://example.test/synthetic-source');
  assert.equal(await source.getAttribute('target'), '_blank');
  assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
  await detachedRead.evaluate(button => button.click());
  assert.deepEqual(inboxCalls, [['get', null]]);
  assert.deepEqual(offlineRequests, []);
  page.off('request', observeOffline);
  await context.setOffline(false);

  await notice('Synthetic unread <label>').getByRole('button', { name: 'Mark read', exact: true }).press('Enter');
  await inbox.getByText('Update marked read.', { exact: true }).waitFor();
  assert.equal(await counter.textContent(), 'Showing 0 unread of 2 loaded updates. Older updates are not included until loaded.');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);
  assert.equal(await list.getByRole('listitem').count(), 0);
  await more.press('Enter');
  const older = list.getByRole('heading', { name: 'Synthetic older unread', exact: true });
  await older.waitFor();
  assert.equal(await older.evaluate(node => node === document.activeElement), true);
  assert.equal(await counter.textContent(), 'Showing 1 unread of 4 loaded updates. Older updates are not included until loaded.');
  await more.press('Enter');
  await more.waitFor({ state: 'hidden' });
  assert.equal(await counter.textContent(), 'Showing 1 unread of 5 loaded updates.');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);

  await refresh.press('Enter');
  await more.waitFor();
  assert.equal(await filter.getAttribute('aria-pressed'), 'true');
  assert.equal(await counter.textContent(), 'Showing 0 unread of 2 loaded updates. Older updates are not included until loaded.');
  await filter.press('Enter');
  assert.equal(await counter.isVisible(), false);
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic unread <label>', 'Synthetic read notice']);
  assert.equal(await notice('Synthetic unread <label>').getByRole('button', { name: 'Mark unread', exact: true }).isVisible(), true);
  assert.deepEqual(inboxCalls, [['get', null], ['mark', fresh.id, true], ['get', 'read-page-1'], ['get', 'read-page-2'], ['get', null]]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await filter.press('Enter');
  nextReadExpired = true;
  await refresh.press('Enter');
  await inbox.getByText('Your session has ended. Reload and sign in to see updates.', { exact: true }).waitFor();
  assert.equal(await filter.isDisabled(), true);
  assert.equal(await filter.getAttribute('aria-pressed'), 'false');
  assert.equal(await counter.textContent(), '');
  assert.equal(await list.getByRole('listitem').count(), 0);
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  await filter.dispatchEvent('click');
  assert.equal(await filter.isVisible(), false);
  assert.equal(await counter.textContent(), '');
  assert.deepEqual(await page.evaluate(() => globalThis.inboxFilterStorageCalls), []);
  assert.deepEqual(inboxCalls.at(-1), ['get', null]);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Chromium loaded Inbox unread filter: offline keyboard, exact loaded-only count, guarded stale action, explicit mark, paging/refresh/focus, expiry and lock.');
} finally {
  await browser.close();
}
