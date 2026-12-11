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
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
try {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
    colorScheme: process.env.SYMIND_SMOKE_INBOX_DARK === '1' ? 'dark' : 'light',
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
  const due = { kind: 'date', value: '2027-03-14' };
  const exactDeadline = { title: 'Current exact Canvas assignment', due, sourceUrl: fresh.sourceUrl };
  const similarDeadline = { ...exactDeadline, title: 'Different exact link', sourceUrl: fresh.sourceUrl + '?other=1' };
  const canvasPath = '/api/owner/today/canvas';
  const canvasSnapshot = { state: 'current', schedule: 'armed', timeZone: 'UTC', lastSuccess: base,
    nextCheckAt: null, deadlines: [similarDeadline, exactDeadline] };
  let canvasResponse = canvasSnapshot;
  const todayCalls = [];
  await context.route(url => url.origin === origin.origin && url.pathname === canvasPath, route => {
    todayCalls.push(route.request().method());
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ json: canvasResponse });
  });
  const pages = new Map([
    [null, { entries: [fresh, entry('read-page-1', 'Synthetic read notice', 1, base)], nextBefore: 'read-page-1' }],
    ['read-page-1', {
      entries: [entry('older-unread', 'Synthetic older unread', 2, null), entry('read-page-2', 'Synthetic older read', 3, base)],
      nextBefore: 'read-page-2',
    }],
    ['read-page-2', { entries: [entry('last-read', 'Synthetic last read', 4, base)], nextBefore: null }],
  ]);
  const inboxCalls = [];
  let nextReadStatus = 0;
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
    if (nextReadStatus) return route.fulfill({ status: nextReadStatus });
    assert.ok(pages.has(before));
    return route.fulfill({ json: pages.get(before) });
  });

  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  const inbox = page.locator('#inbox');
  const inboxLink = page.locator('#desk-nav').getByRole('link', { name: 'Inbox', exact: true });
  const badge = page.locator('#desk-nav-inbox-unread');
  const description = page.locator('#desk-nav-inbox-description');
  const readBadge = async (older = false) => {
    assert.equal(await badge.getAttribute('hidden'), null);
    assert.equal(await badge.textContent(), '1');
    assert.equal(await badge.getAttribute('aria-hidden'), 'true');
    assert.equal(await inboxLink.getAttribute('aria-describedby'), 'desk-nav-inbox-description');
    assert.equal(await description.textContent(), older ?
      '1 unread in loaded updates. Older updates are not included.' : '1 unread in loaded updates.');
  };
  const noBadge = async () => {
    assert.notEqual(await badge.getAttribute('hidden'), null);
    assert.equal(await badge.textContent(), '');
    assert.equal(await page.locator('#desk-nav-inbox').getAttribute('aria-describedby'), null);
    assert.equal(await description.textContent(), '');
  };
  const mobileDot = () => inboxLink.locator('.desk-nav-inbox-icon').evaluate(icon => {
    const dot = getComputedStyle(icon, '::after');
    return dot.content !== 'none' && dot.width === '8px' && dot.pointerEvents === 'none';
  });
  const filter = page.locator('#inbox-unread-only');
  const counter = page.locator('#inbox-unread-status');
  const search = inbox.getByRole('searchbox', { name: 'Find in loaded Inbox updates', exact: true });
  const clearSearch = inbox.getByRole('button', { name: 'Clear Inbox search', exact: true });
  const list = inbox.locator('#inbox-items');
  const refresh = inbox.getByRole('button', { name: 'Refresh inbox', exact: true });
  const more = inbox.getByRole('button', { name: 'Show older updates', exact: true });
  const notice = text => list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: text, exact: true }) });
  assert.equal(await filter.isVisible(), false);
  assert.equal(await filter.isDisabled(), true);
  assert.equal(await search.isVisible(), false);
  await noBadge();
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await inbox.getByRole('heading', { name: 'Synthetic unread <label>', exact: true }).waitFor();
  await inboxLink.press('Enter');
  await readBadge(true);
  assert.equal(await badge.isVisible(), false);
  assert.equal(await mobileDot(), true);
  for (const zoom of [100, 200]) {
    await page.evaluate(value => { document.documentElement.style.fontSize = value + '%'; }, zoom);
    assert.equal(await inboxLink.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
    }), true);
    assert.equal(await mobileDot(), true);
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.setViewportSize({ width: 1440, height: 850 });
  assert.equal(await badge.isVisible(), true);
  assert.equal(await mobileDot(), false);
  await readBadge(true);
  await page.setViewportSize({ width: 320, height: 780 });
  assert.equal(new URL(page.url()).hash, '#inbox');
  assert.deepEqual(inboxCalls, [['get', null]]);
  assert.equal(await list.locator('label').count(), 0);
  const detachedRead = await notice('Synthetic read notice').getByRole('button', { name: 'Mark unread', exact: true }).elementHandle();

  const focusOn = locator => locator.evaluate(el => el === document.activeElement);
  const waitForHeldPage = () => page.waitForFunction(() => typeof window.heldInboxPage.release === 'function');
  const holdNextPage = () => page.evaluate(() => {
    Object.assign(window.heldInboxPage, { armed: true, release: undefined, returned: false });
  });
  const releasePage = async () => {
    await page.evaluate(() => window.heldInboxPage.release());
    await page.waitForFunction(() => window.heldInboxPage.returned);
  };
  await page.evaluate(() => {
    const hold = { armed: false, release: undefined, returned: false };
    window.heldInboxPage = hold;
    const fetchOriginal = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetchOriginal(...args);
      if (hold.armed && typeof args[0] === 'string' && args[0].startsWith('/api/owner/inbox?before=')) {
        hold.armed = false;
        const json = response.json.bind(response);
        response.json = async () => {
          const body = await json();
          // The real local response body is received before the fixture delays it.
          await new Promise(resolve => { hold.release = resolve; });
          hold.returned = true;
          return body;
        };
      }
      return response;
    };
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
  const canvasPanel = page.getByRole('region', { name: 'Canvas deadlines', exact: true });
  const exactTarget = canvasPanel.locator('strong').filter({ hasText: exactDeadline.title });
  await exactTarget.waitFor();
  assert.deepEqual(todayCalls, ['GET']);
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
  await readBadge(true);
  await page.keyboard.press('Tab');
  assert.equal(await focusOn(search), true);
  await page.keyboard.insertText('<LABEL>');
  assert.equal(await counter.textContent(),
    'Showing 1 matching unread of 2 loaded updates. Older updates are not included until loaded.');
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic unread <label>']);
  await search.fill('example.test');
  assert.equal(await counter.textContent(), 'No matching unread loaded updates. Older updates are not included until loaded.');
  assert.deepEqual(await list.getByRole('heading').allTextContents(), []);
  await readBadge(true);
  await search.fill('older unread');
  assert.equal(await list.getByRole('listitem').count(), 0, 'Do not search an unloaded page.');
  await search.fill('read notice');
  assert.equal(await list.getByRole('listitem').count(), 0);
  await filter.press('Enter');
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic read notice']);
  await filter.press('Enter');
  assert.equal(await list.getByRole('listitem').count(), 0);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const target of [search, clearSearch]) {
    assert.equal(await target.evaluate(el => {
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), true);
  }
  await search.focus();
  await page.keyboard.press('Tab');
  assert.equal(await focusOn(clearSearch), true);
  await page.keyboard.press('Enter');
  assert.equal(await focusOn(search), true);
  assert.equal(await search.inputValue(), '');
  assert.equal(await counter.textContent(), 'Showing 1 unread of 2 loaded updates. Older updates are not included until loaded.');
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  const source = notice('Synthetic unread <label>').getByRole('link', { name: 'Open in Canvas', exact: true });
  assert.equal(await source.getAttribute('href'), 'https://example.test/synthetic-source');
  assert.equal(await source.getAttribute('target'), '_blank');
  assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
  const mark = notice('Synthetic unread <label>').getByRole('button', { name: 'Mark read', exact: true });
  const findDeadline = notice(fresh.title).getByRole('button', { name: 'Find current Canvas deadline: ' + fresh.title, exact: true });
  await mark.focus();
  await page.keyboard.press('Tab');
  assert.equal(await findDeadline.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  await page.waitForURL(url => url.hash === '#canvas-today');
  assert.equal(await exactTarget.evaluate(el => el === document.activeElement), true);
  assert.equal(await exactTarget.getAttribute('tabindex'), '-1');
  await page.goBack();
  await page.waitForURL(url => url.hash === '#inbox');
  assert.equal(await filter.getAttribute('aria-pressed'), 'true');
  assert.equal(await search.inputValue(), '');
  await readBadge(true);
  assert.equal(await mark.isVisible(), true);
  assert.deepEqual(todayCalls, ['GET']);
  for (const width of [320, 430]) {
    await page.setViewportSize({ width, height: 780 });
    for (const zoom of [100, 200]) {
      await page.evaluate(value => { document.documentElement.style.fontSize = value + '%'; }, zoom);
      for (const action of [source, mark, findDeadline]) {
        assert.equal(await action.evaluate(el => {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          const box = el.getBoundingClientRect();
          const x = box.left + box.width / 2;
          return box.width >= 43 && box.height >= 43 && box.left >= 0 && box.right <= innerWidth &&
            document.documentElement.scrollWidth <= innerWidth &&
            [box.top + 4, box.bottom - 4].every(y => el.contains(document.elementFromPoint(x, y)));
        }), true, `Inbox target is contained and hit-testable at ${width}px and ${zoom}% text.`);
      }
      await mark.focus();
      await page.keyboard.press('Shift+Tab');
      assert.equal(await source.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
      await page.keyboard.press('Tab');
      assert.equal(await mark.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
    }
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.setViewportSize({ width: 320, height: 780 });
  await filter.focus();
  await detachedRead.evaluate(button => button.click());
  assert.deepEqual(inboxCalls, [['get', null]]);
  assert.deepEqual(offlineRequests, []);
  page.off('request', observeOffline);
  await context.setOffline(false);

  const refreshCanvas = canvasPanel.getByRole('button', { name: 'Refresh from Symind', exact: true });
  const refreshTo = async (snapshot, statusText) => {
    canvasResponse = snapshot;
    await refreshCanvas.press('Enter');
    await canvasPanel.getByText(statusText, { exact: true }).waitFor();
  };
  const noUnique = notice(fresh.title).getByRole('status');
  const assessRefusal = async () => {
    await findDeadline.press('Enter');
    assert.equal(await noUnique.textContent(),
      'No unique current Canvas deadline for this exact source link. This update was not changed.');
    assert.equal(new URL(page.url()).hash, '#inbox');
    assert.equal(await findDeadline.evaluate(el => el === document.activeElement), true);
    await readBadge(true);
  };
  const duplicate = { ...exactDeadline, title: 'Other current row with same exact link' };
  await refreshTo({ ...canvasSnapshot, deadlines: [exactDeadline, duplicate] }, 'Deadlines from the last successful Canvas sync.');
  await canvasPanel.getByText(duplicate.title, { exact: true }).waitFor();
  await assessRefusal();
  await refreshTo({ ...canvasSnapshot, deadlines: [similarDeadline] }, 'Deadlines from the last successful Canvas sync.');
  await canvasPanel.getByText(similarDeadline.title, { exact: true }).waitFor();
  await assessRefusal();
  await refreshTo({ ...canvasSnapshot, state: 'overdue', deadlines: [exactDeadline] },
    'The saved Canvas schedule time has passed. Showing the last successful snapshot.');
  await exactTarget.waitFor();
  await assessRefusal();
  assert.deepEqual(todayCalls, ['GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(inboxCalls, [['get', null]]);
  assert.deepEqual(await page.evaluate(() => globalThis.inboxFilterStorageCalls), []);

  await notice('Synthetic unread <label>').getByRole('button', { name: 'Mark read', exact: true }).press('Enter');
  await inbox.getByText('Update marked read.', { exact: true }).waitFor();
  assert.equal(await counter.textContent(), 'Showing 0 unread of 2 loaded updates. Older updates are not included until loaded.');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);
  assert.equal(await list.getByRole('listitem').count(), 0);
  await noBadge();
  assert.equal(await mobileDot(), false);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await holdNextPage();
  await more.press('Enter');
  await waitForHeldPage();
  assert.equal(await more.getAttribute('aria-disabled'), 'true');
  assert.equal(await more.evaluate(el => el.disabled), false);
  assert.equal(await focusOn(more), true);
  assert.equal(await more.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth;
  }), true);
  const heldCalls = [...inboxCalls];
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await more.click({ force: true });
  assert.deepEqual(inboxCalls, heldCalls, 'Repeat keyboard and pointer activation cannot load the cursor twice.');
  assert.equal(await focusOn(more), true);
  await releasePage();
  const older = list.getByRole('heading', { name: 'Synthetic older unread', exact: true });
  await older.waitFor();
  assert.equal(await focusOn(older), true);
  assert.equal(await more.getAttribute('aria-disabled'), null);
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  assert.equal(await counter.textContent(), 'Showing 1 unread of 4 loaded updates. Older updates are not included until loaded.');
  await readBadge(true);
  await more.press('Enter');
  await more.waitFor({ state: 'hidden' });
  assert.equal(await counter.textContent(), 'Showing 1 unread of 5 loaded updates.');
  assert.equal(await filter.evaluate(node => node === document.activeElement), true);
  await readBadge();

  nextReadStatus = 503;
  await refresh.press('Enter');
  await inbox.getByText('Could not load updates. Try Refresh inbox.', { exact: true }).waitFor();
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic older unread']);
  await noBadge();
  assert.equal(await mobileDot(), false);
  nextReadStatus = 0;
  await refresh.press('Enter');
  await more.waitFor();
  assert.equal(await filter.getAttribute('aria-pressed'), 'true');
  assert.equal(await counter.textContent(), 'Showing 0 unread of 2 loaded updates. Older updates are not included until loaded.');
  await filter.press('Enter');
  assert.equal(await counter.isVisible(), false);
  assert.deepEqual(await list.getByRole('heading').allTextContents(), ['Synthetic unread <label>', 'Synthetic read notice']);
  assert.equal(await notice('Synthetic unread <label>').getByRole('button', { name: 'Mark unread', exact: true }).isVisible(), true);
  assert.deepEqual(inboxCalls, [['get', null], ['mark', fresh.id, true], ['get', 'read-page-1'], ['get', 'read-page-2'],
    ['get', null], ['get', null]]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await filter.press('Enter');
  await holdNextPage();
  await more.press('Enter');
  await waitForHeldPage();
  assert.equal(await focusOn(more), true);
  await page.keyboard.press('Tab');
  const moved = await page.evaluateHandle(() => document.activeElement);
  assert.equal(await moved.evaluate(el => el !== document.body && el.id !== 'inbox-more'), true);
  assert.equal(new URL(page.url()).hash, '#inbox');
  await releasePage();
  await older.waitFor();
  assert.equal(await moved.evaluate(el => el === document.activeElement), true, 'Late older rows must not steal Tab focus.');
  await moved.dispose();
  await readBadge(true);
  await search.fill('older unread');
  nextReadStatus = 401;
  await refresh.press('Enter');
  await inbox.getByText('Your session has ended. Reload and sign in to see updates.', { exact: true }).waitFor();
  assert.equal(await filter.isDisabled(), true);
  assert.equal(await search.isVisible(), false);
  assert.equal(await inbox.locator('#inbox-search').inputValue(), '');
  assert.equal(await filter.getAttribute('aria-pressed'), 'false');
  assert.equal(await counter.textContent(), '');
  assert.equal(await list.getByRole('listitem').count(), 0);
  await noBadge();
  assert.equal(await mobileDot(), false);
  nextReadStatus = 0;
  await refresh.press('Enter');
  await more.waitFor();
  await search.fill('<label>');
  await holdNextPage();
  await more.press('Enter');
  await waitForHeldPage();
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  const lockedFocus = page.getByLabel('Owner access token', { exact: true });
  assert.equal(await focusOn(lockedFocus), true);
  await releasePage();
  assert.equal(await focusOn(lockedFocus), true);
  await filter.dispatchEvent('click');
  const hiddenMore = page.locator('#inbox-more');
  await hiddenMore.dispatchEvent('click');
  assert.equal(await filter.isVisible(), false);
  assert.equal(await search.isVisible(), false);
  assert.equal(await inbox.locator('#inbox-search').inputValue(), '');
  assert.equal(await list.getByRole('listitem').count(), 0, 'A received body may not restore older rows after Lock.');
  assert.equal(await hiddenMore.getAttribute('aria-disabled'), null);
  assert.equal(await counter.textContent(), '');
  await noBadge();
  assert.deepEqual(await page.evaluate(() => globalThis.inboxFilterStorageCalls), []);
  assert.deepEqual(inboxCalls.slice(-4), [['get', 'read-page-1'], ['get', null], ['get', null], ['get', 'read-page-1']]);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Chromium loaded Inbox filtering: literal title lookup, unread conjunction, mobile dot and desktop badge, 200% text, unchanged offline keyboard and zero filter I/O, exact loaded count, mark, delayed pagination with guarded keyboard focus, failed refresh, expiry and late Lock.');
} finally {
  await browser.close();
}
