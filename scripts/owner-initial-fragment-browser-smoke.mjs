import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const rawPort = process.env.SYMIND_FRAGMENT_SMOKE_PORT ?? '8787';
if (!/^\d{4,5}$/.test(rawPort) || Number(rawPort) > 65_535 || Number(rawPort) < 1024) {
  throw new Error('Provide a disposable loopback fixture port.');
}
const origin = `http://127.0.0.1:${rawPort}`;
const session = '/api/owner/session';
const login = '/api/owner/login';
const now = Date.parse('2027-03-12T12:00:00Z');
const ownerReads = {
  '/api/owner/connections/canvas': { available: true, saved: true, ready: true },
  '/api/owner/goals/school-day': {
    sourceReady: true, dispatchEnabled: false,
    goal: { status: 'paused', localTime: '07:45', timeZone: 'America/New_York', nextRunAt: null, revision: 1 },
  },
  '/api/owner/inbox': { entries: [], nextBefore: null },
  '/api/owner/activity': { entries: [{ outcome: 'quiet', scheduledAt: now, finishedAt: now + 300_000 }] },
  '/api/owner/today/canvas': { state: 'waiting', schedule: 'unscheduled', timeZone: 'UTC', lastSuccess: null, nextCheckAt: null, deadlines: [] },
};
const baselineReads = [['GET', '/api/health'], ['GET', session]];
const authenticatedReads = [...baselineReads, ...Object.keys(ownerReads).map(path => ['GET', path])];
const accepted = { status: 200, json: { authenticated: true } };
const guest = { status: 200, json: { authenticated: false } };
const attached = async page => {
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await page.locator('#goal-status').getByText(/^Schedule paused\./).waitFor();
  await page.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
    { exact: true }).waitFor();
  await page.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
    { exact: true }).waitFor();
  await page.locator('#study-hours-form fieldset:enabled').waitFor();
};
const normalFocus = page => page.evaluate(() =>
  document.activeElement === document.body || document.activeElement === document.documentElement);
const hashAndLength = page => page.evaluate(() => ({ href: location.href, history: history.length }));
const trace = page => page.evaluate(() => ({
  calls: window.fragmentProbe.calls, db: window.fragmentProbe.db, writes: window.fragmentProbe.writes,
}));
const activity = page => page.getByRole('region', { name: 'Activity', exact: true });
const goals = page => page.getByRole('region', { name: 'School-day deadline check', exact: true });
// Keep the browser-side predicate self-contained for serialization.
function assertFocus(el) { return document.activeElement === el; }
const follow = async (page, link, hash, target) => {
  await link.press('Enter');
  await page.waitForURL(url => url.hash === hash);
  assert.equal(await target.evaluate(assertFocus), true);
};
const assertApi = (reads, expected) => assert.deepEqual(reads.toSorted(), expected.toSorted());

const executablePath = process.env.SYMIND_FRAGMENT_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
try {
  const withFresh = async (hash, action, height = 900, width = 1360) => {
    const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: 'UTC', serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    const cdp = await ctx.newCDPSession(page);
    // Ordinary automation evaluation can set transient user activation.
    // Observe the unresolved fixture without pretending a human already interacted.
    const readPassively = async expression => {
      const result = await cdp.send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: false,
      });
      assert.equal(result.exceptionDetails, undefined);
      return result.result.value;
    };
    const waitForPassiveOwner = () => readPassively(`new Promise(resolve => {
      const status = document.getElementById('owner-status');
      const done = ok => { observer.disconnect(); clearTimeout(timer); resolve(ok); };
      const check = () => { if (status.textContent === 'Signed in as the owner.') done(true); };
      const observer = new MutationObserver(check);
      const timer = setTimeout(() => done(false), 7500);
      observer.observe(status, { childList: true, subtree: true, characterData: true });
      check();
    })`);
    const reads = [], blocked = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let release, settled;
    let initialPending = false;
    let reviewableGoal = false;
    const gate = new Promise(resolve => { release = resolve; });
    const initialFinished = new Promise(resolve => { settled = resolve; });
    let checks = 0;
    await ctx.addInitScript(() => {
      const probe = { calls: [], landings: [], db: 0, writes: 0, wheel: 0, key: 0 };
      window.fragmentProbe = probe;
      const scroll = Element.prototype.scrollIntoView;
      const open = IDBFactory.prototype.open;
      const transact = IDBDatabase.prototype.transaction;
      Element.prototype.scrollIntoView = function (...args) {
        probe.calls.push([this.id, ...args]);
        const result = scroll.apply(this, args);
        probe.landings.push({
          y: this.getBoundingClientRect().top,
          margin: parseFloat(getComputedStyle(this).scrollMarginBlockStart),
          viewport: innerHeight,
        });
        return result;
      };
      IDBFactory.prototype.open = function (...args) { probe.db++; return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (...args) { probe.db++; return transact.apply(this, args); };
      for (const name of ['setItem', 'removeItem', 'clear']) {
        const original = Storage.prototype[name];
        Storage.prototype[name] = function (...args) { probe.writes++; return original.apply(this, args); };
      }
      window.addEventListener('wheel', event => { if (event.isTrusted) probe.wheel++; }, { capture: true, passive: true });
      window.addEventListener('keydown', event => { if (event.isTrusted) probe.key++; }, true);
    });
    await ctx.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), method = req.method();
      if (url.origin !== origin || (method !== 'GET' && !(method === 'POST' && url.pathname === login))) {
        blocked.push([method, url.pathname]);
        return route.abort();
      }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      reads.push([method, url.pathname]);
      if (url.pathname === '/api/health') return route.fulfill({ json: { service: 'symind', status: 'ok', phase: 'foundation' } });
      if (url.pathname === session) {
        if (++checks !== 1) return route.fulfill(accepted);
        initialPending = true;
        const response = await gate;
        try { await route.fulfill(response); }
        finally { settled(); }
        return;
      }
      if (url.pathname === login) return route.fulfill(accepted);
      if (Object.hasOwn(ownerReads, url.pathname)) {
        const headers = reviewableGoal && url.pathname === '/api/owner/goals/school-day'
          ? { 'X-Symind-Goal-Review': 'v1.1.1' } : {};
        return route.fulfill({ headers, json: ownerReads[url.pathname] });
      }
      blocked.push([method, url.pathname]);
      return route.abort();
    });
    try {
      await Promise.all([
        page.waitForRequest(req => req.url() === origin + session && req.method() === 'GET'),
        page.waitForResponse(reply => reply.url() === origin + '/api/health'),
        page.goto(origin + '/' + hash, { waitUntil: 'domcontentloaded' }),
      ]);
      const pending = await readPassively(`({
        hidden: document.getElementById('school-goal').hidden, scroll: window.scrollY,
        calls: window.fragmentProbe.calls, db: window.fragmentProbe.db, writes: window.fragmentProbe.writes,
        activated: navigator.userActivation.hasBeenActive,
      })`);
      assert.deepEqual(pending, { hidden: true, scroll: 0, calls: [], db: 0, writes: 0, activated: false });
      const complete = async (response, { goalReview = false } = {}) => {
        reviewableGoal = goalReview;
        release(response);
        await initialFinished;
        if (response.json.authenticated === true) assert.equal(await waitForPassiveOwner(), true);
      };
      const result = await action({ page, complete, reads, readPassively });
      assert.deepEqual(blocked, []);
      assert.deepEqual(errors, []);
      return result;
    } finally {
      release(guest);
      if (initialPending) await initialFinished;
      await ctx.close();
    }
  };

  // A non-eligible nested button remains untouched even when exactly that hash is present.
  const ordinaryDb = await withFresh('#goal-review-confirm', async ({ page, complete, reads }) => {
    await complete(accepted);
    await attached(page);
    assert.equal(await goals(page).getByLabel('Check time', { exact: true }).isDisabled(), true);
    const result = await trace(page);
    assert.deepEqual(result.calls, []);
    assert.equal(result.writes, 0);
    assertApi(reads, authenticatedReads);
    return result.db;
  });

  await withFresh('#school-goal', async ({ page, complete, reads, readPassively }) => {
    const before = await readPassively('({ href: location.href, history: history.length })');
    await complete(accepted, { goalReview: true });
    await attached(page);
    await page.waitForFunction(() => window.fragmentProbe.calls.length === 1);
    const state = await trace(page);
    const calls = [['school-goal', { behavior: 'instant', block: 'start', inline: 'nearest' }]];
    assert.deepEqual(state, { calls, db: ordinaryDb, writes: 0 });
    assert.deepEqual(await hashAndLength(page), before);
    assert.equal(await normalFocus(page), true);
    const [landing] = await page.evaluate(() => window.fragmentProbe.landings);
    assert.ok(Math.abs(landing.y - landing.margin) <= 1 && landing.y < landing.viewport, JSON.stringify(landing));
    // Late layout from already-existing planner/source reads can change the exact top.
    // This fixture must still leave the requested heading within the viewport after those reads.
    const settled = await goals(page).evaluate(el => ({
      y: el.querySelector('.desk-feed-heading').getBoundingClientRect().top, viewport: innerHeight,
    }));
    assert.ok(settled.y >= 0 && settled.y < settled.viewport, JSON.stringify(settled));
    console.log('Cold owner fragment native landing and hydrated heading:', JSON.stringify({ landing, settled }));

    const review = goals(page).getByRole('region', { name: 'Review weekday schedule', exact: true });
    const time = goals(page).getByLabel('Check time', { exact: true });
    await time.fill('06:50');
    await goals(page).getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    await review.waitFor();
    assert.equal(await review.getByRole('button', { name: 'Cancel review' }).evaluate(assertFocus), true);
    await follow(page, goals(page).getByRole('link', { name: 'View Canvas check history' }), '#activity', activity(page));
    await page.goBack();
    await page.waitForURL(url => url.hash === '#school-goal');
    assert.equal(await review.isVisible(), true);
    assert.equal(await time.inputValue(), '06:50');
    assert.deepEqual((await trace(page)).calls, calls);

    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await goals(page).isVisible(), false);
    assert.equal(await page.locator('#goal-review-schedule').textContent(), '');
    assert.deepEqual((await trace(page)).calls, calls);
    assertApi(reads, authenticatedReads);
  });

  // A short pane near the bottom can be clamped by the browser's scroll range.
  // Its title must still enter the viewport without moving focus or changing history.
  await withFresh('#activity', async ({ page, complete, reads, readPassively }) => {
    const before = await readPassively(`({
      href: location.href, history: history.length, hidden: document.getElementById('activity').hidden,
    })`);
    assert.equal(before.hidden, true);
    await complete(accepted);
    await attached(page);
    await page.waitForFunction(() => window.fragmentProbe.calls.length === 1);
    await activity(page).getByText('No deadline changes', { exact: true }).waitFor();
    assert.deepEqual(await trace(page), {
      calls: [['activity', { behavior: 'instant', block: 'start', inline: 'nearest' }]], db: ordinaryDb, writes: 0,
    });
    assert.deepEqual(await hashAndLength(page), { href: before.href, history: before.history });
    assert.equal(await normalFocus(page), true);
    const [landing] = await page.evaluate(() => window.fragmentProbe.landings);
    const settled = await activity(page).evaluate(el => ({
      y: el.querySelector('.desk-feed-heading').getBoundingClientRect().top, viewport: innerHeight,
    }));
    assert.ok(landing.y >= 0 && landing.y < landing.viewport && settled.y >= 0 &&
      settled.y < settled.viewport, JSON.stringify({ landing, settled }));
    assertApi(reads, authenticatedReads);
    console.log('Late-document Activity native landing and hydrated heading:', JSON.stringify({ landing, settled }));
  });

  // Calendar files has a real nav destination, but stays hidden until verified owner access.
  await withFresh('#calendar-preview', async ({ page, complete, reads, readPassively }) => {
    const before = await readPassively(`({
      href: location.href, history: history.length, hidden: document.getElementById('calendar-preview').hidden,
    })`);
    assert.equal(before.hidden, true);
    await complete(accepted);
    await attached(page);
    await page.locator('#calendar-preview').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    const settled = await page.locator('#calendar-heading').evaluate(el => ({
      y: el.getBoundingClientRect().top, viewport: innerHeight, scroll: window.scrollY,
    }));
    assert.ok(settled.y >= 0 && settled.y < settled.viewport,
      'The restored Calendar files heading is not on screen: ' + JSON.stringify(settled));
    assert.deepEqual(await trace(page), {
      calls: [['calendar-preview', { behavior: 'instant', block: 'start', inline: 'nearest' }]], db: ordinaryDb, writes: 0,
    });
    assert.deepEqual(await hashAndLength(page), { href: before.href, history: before.history });
    assert.equal(await normalFocus(page), true);
    assertApi(reads, authenticatedReads);

    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await page.locator('#calendar-preview').isVisible(), false);
    assert.equal((await trace(page)).calls.length, 1);
    assertApi(reads, authenticatedReads);
  }, 780, 320);

  // A nested calendar control/region is not promoted to an owner destination.
  await withFresh('#calendar-storage-status', async ({ page, complete, reads }) => {
    await complete(accepted);
    await attached(page);
    assert.deepEqual((await trace(page)).calls, []);
    assertApi(reads, authenticatedReads);
  });

  await withFresh('#calendar-preview', async ({ page, complete, reads }) => {
    await complete(guest);
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await page.locator('#calendar-preview').isVisible(), false);
    assert.deepEqual(await trace(page), { calls: [], db: 0, writes: 0 });
    assertApi(reads, baselineReads);
    await page.getByLabel('Owner access token').fill('synthetic-fragment-fixture');
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await attached(page);
    assert.deepEqual((await trace(page)).calls, []);
    assertApi(reads, [...authenticatedReads, ['POST', login]]);
  });

  for (const [name, interact] of [
    ['wheel', async page => {
      await page.mouse.move(300, 120);
      await page.mouse.wheel(0, 159);
      await page.waitForFunction(() => window.fragmentProbe.wheel > 0);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForFunction(() => window.scrollY === 0);
    }],
    ['key', async page => {
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => window.fragmentProbe.key > 0);
    }],
    ['changed hash', async page => {
      await page.evaluate(() => { location.hash = '#activity'; });
      await page.waitForURL(url => url.hash === '#activity');
    }],
  ]) {
    await withFresh('#school-goal', async ({ page, complete, reads }) => {
      await interact(page);
      await complete(accepted);
      await attached(page);
      assert.deepEqual((await trace(page)).calls, [], name);
      assertApi(reads, authenticatedReads);
    }, 340);
  }

  await withFresh('#school-goal', async ({ page, complete, reads }) => {
    await complete({ status: 401, json: {} });
    await page.getByText('Owner sign-in is not configured or is unavailable.', { exact: true }).waitFor();
    assert.equal(await page.locator('#school-goal').isVisible(), false);
    assert.deepEqual(await trace(page), { calls: [], db: 0, writes: 0 });
    assertApi(reads, baselineReads);
  });

  await withFresh('#school-goal', async ({ page, complete, reads }) => {
    await complete(guest);
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await page.locator('#school-goal').isVisible(), false);
    assert.deepEqual(await trace(page), { calls: [], db: 0, writes: 0 });
    await page.getByLabel('Owner access token').fill('synthetic-fragment-fixture');
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await attached(page);
    assert.deepEqual((await trace(page)).calls, []);
    assertApi(reads, [...authenticatedReads, ['POST', login]]);
  });

  await withFresh('#school-goal', async ({ page, complete, reads }) => {
    await complete({ status: 503, json: { error: 'synthetic_temporarily_unavailable' } });
    await page.getByRole('button', { name: 'Retry session check', exact: true }).press('Enter');
    await attached(page);
    assert.deepEqual((await trace(page)).calls, []);
    assertApi(reads, [...authenticatedReads, ['GET', session]]);
  });

  console.log('Browser cold owner fragment: native one-shot scroll only after untouched verified restore; wrong target, user activity, denial, explicit sign-in, retry and lock checked.');
} finally {
  await browser.close();
}
