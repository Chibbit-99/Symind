import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const scheduled = index => Date.UTC(2027, 2, 1 + index, 12);
const [mode] = process.argv.slice(2);

if (mode === '--fixture-sql') {
  // Apply only to a fresh, migrated, disposable local database with scheduling off.
  console.log(`INSERT INTO connections (id, kind, label) VALUES ('canvas-pilot', 'ical', 'Synthetic history');
INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status, next_run_at)
VALUES ('canvas-school-day', 'canvas-pilot', 'Synthetic history', '{"localTime":"12:00"}', 'UTC', 'active', ${scheduled(21)});`);
  const special = new Map([
    [21, ['pending', null]], [20, ['failed', 'rate_limited']], [19, ['failed', 'too_large']],
    [18, ['completed', 'deadline_moved']], [17, ['completed', 'baseline']], [16, ['skipped', null]],
    [15, ['failed', 'workflow_dispatch_timeout']], [14, ['running', null]],
  ]);
  for (let index = 0; index < 22; index++) {
    const [status, summary] = special.get(index) ?? (index < 2 ? ['failed', 'synthetic_unexposed_marker'] : ['completed', 'no_change']);
    const time = scheduled(index);
    const finished = status === 'pending' || status === 'running' ? 'NULL' : time + 60_000;
    console.log(`INSERT INTO run_history (id, goal_id, source_revision, goal_revision, scheduled_at, status, created_at, finished_at, summary)
VALUES ('synthetic-summary-${index}', 'canvas-school-day', 1, 1, ${time}, '${status}', ${time}, ${finished}, ${summary ? `'${summary}'` : 'NULL'});`);
  }
} else {
  assert.ok(mode === 'empty' || mode === 'seeded', 'Use empty, seeded, or --fixture-sql.');
  await checkBrowser(mode === 'seeded');
}

async function checkBrowser(seeded) {
  const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
  assert.equal(origin.origin, `http://127.0.0.1:${origin.port}`);
  assert.equal(origin.pathname, '/');
  assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
  const token = process.env.SYMIND_SMOKE_TOKEN;
  if (!token) throw new Error('A synthetic local test token is required.');
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
  const activityPath = '/api/owner/activity';
  const pathUrl = origin.origin + activityPath;

  try {
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', locale: 'en-US', colorScheme,
        viewport: { width: 320, height: 820 } });
      const outside = [];
      let responseMode = 'temporary-failure';
      let release;
      let captured;
      let notice;
      let settled;
      await context.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin.origin || (req.method() !== 'GET' &&
          !(req.method() === 'POST' && url.pathname === '/api/owner/login'))) {
          outside.push(req.method());
          return route.abort();
        }
        if (url.pathname !== activityPath) return route.continue();
        if (responseMode === 'temporary-failure') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        if (responseMode === 'late') {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          captured = new Promise(resolve => { release = resolve; });
          notice();
          await captured;
          try { await route.fulfill({ response }); } catch { /* The real Lock may abort this fetch. */ }
          finally { settled(); }
          return;
        }
        return route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.name));
      await page.goto(origin.href);
      const summary = page.locator('#activity-check-summary');
      const sample = summary.locator('#activity-check-sample');
      const outcomes = summary.locator('#activity-check-outcomes');
      const problem = summary.locator('#activity-check-problem');
      const filter = page.getByLabel('Filter scheduled checks', { exact: true });
      const refresh = page.getByRole('button', { name: 'Refresh activity', exact: true });
      const rows = page.locator('#activity-items > li');
      assert.equal(await summary.isVisible(), false);
      assert.equal(await sample.textContent(), '');
      const signIn = async () => {
        const auth = Promise.all(['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
          activityPath, '/api/owner/today/canvas'].map(path => page.waitForResponse(origin.origin + path)));
        await page.getByLabel('Owner access token').evaluate((input, value) => { input.value = value; }, token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
        await auth;
      };
      await signIn();
      await sample.getByText('Check history is unavailable.', { exact: true }).waitFor();
      assert.equal(await outcomes.isVisible(), false);
      assert.equal(await problem.isVisible(), false);
      const snapshot = () => summary.textContent();
      const draft = page.getByRole('form', { name: 'Add a manual deadline', exact: true }).getByLabel('Title', { exact: true });
      await draft.fill('Synthetic unsent deadline');

      const requests = [];
      page.on('request', req => requests.push(`${req.method()} ${new URL(req.url()).pathname}`));
      await page.evaluate(() => {
        globalThis.canvasHistoryIO = [];
        for (const [prototype, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
          [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'delete', 'put', 'clear']],
          [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
          for (const method of methods) {
            const original = prototype[method];
            prototype[method] = function (...args) {
              globalThis.canvasHistoryIO.push(method);
              return original.apply(this, args);
            };
          }
        }
      });
      const refreshTo = async (nextMode, status) => {
        responseMode = nextMode;
        const response = page.waitForResponse(pathUrl);
        await refresh.press('Enter');
        const actual = await response;
        assert.equal(actual.status(), status);
        return actual;
      };

      const success = await refreshTo('actual', 200);
      const data = await success.json();
      assert.equal(data.entries.length, seeded ? 20 : 0);
      assert.equal(JSON.stringify(data).includes('rate_limited'), false);
      assert.equal(JSON.stringify(data).includes('synthetic_unexposed_marker'), false);
      const fresh = seeded ? 'Last loaded sample: 20 scheduled checks.' : 'Last loaded sample: no scheduled Canvas checks.';
      await sample.getByText(fresh, { exact: !seeded }).waitFor();
      if (seeded) {
        const times = sample.locator('time');
        assert.equal(await times.count(), 2);
        assert.equal(await times.first().getAttribute('datetime'), new Date(scheduled(2)).toISOString());
        assert.equal(await times.last().getAttribute('datetime'), new Date(scheduled(21)).toISOString());
        assert.equal(await outcomes.textContent(), 'Queued: 1 · Canvas refresh failed: 1 · Calendar exceeds the pilot limit: 1 · Deadline update added to Inbox: 1 · First snapshot saved: 1 · Skipped: 1 · Check could not start or finish in time: 1 · Superseded by a schedule or connection change: 1 · No deadline changes: 12');
        assert.equal(await problem.textContent(), 'Most recent recorded problem: Canvas refresh failed.');
      } else {
        assert.equal(await outcomes.isVisible(), false);
        assert.equal(await problem.isVisible(), false);
      }
      assert.equal(await rows.count(), seeded ? 20 : 0);
      const loaded = await snapshot();
      await refreshTo('temporary-failure', 503);
      await sample.getByText('Could not refresh; this is the last loaded sample.', { exact: false }).waitFor();
      if (seeded) assert.equal(await problem.textContent(), 'Most recent recorded problem: Canvas refresh failed.');
      await refreshTo('actual', 200);
      await sample.getByText(fresh, { exact: !seeded }).waitFor();
      assert.equal(await snapshot(), loaded);
      assert.deepEqual(requests, Array(3).fill(`GET ${activityPath}`));
      assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);

      for (const zoom of [100, 200]) {
        await page.evaluate(
          size => { document.documentElement.style.fontSize = `${size}%`; }, zoom,
        );
        assert.equal(await summary.evaluate(section => {
          const box = section.getBoundingClientRect();
          const fragments = [...section.querySelectorAll('p:not([hidden]), h4')].flatMap(element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return [...range.getClientRects()];
          });
          return document.documentElement.scrollWidth === innerWidth && box.left >= 0 && box.right <= innerWidth &&
            fragments.every(fragment => fragment.left >= 0 && fragment.right <= innerWidth);
        }), true);
      }
      await context.setOffline(true);
      await page.getByText('Browser offline', { exact: true }).waitFor();
      await refresh.focus();
      await page.keyboard.press('Tab');
      assert.equal(await filter.evaluate(element => element === document.activeElement), true);
      await page.keyboard.press('End');
      assert.equal(await filter.inputValue(), 'problems');
      assert.equal(await rows.count(), seeded ? 3 : 0);
      assert.equal(await snapshot(), loaded);
      assert.equal(await draft.inputValue(), 'Synthetic unsent deadline');
      assert.deepEqual(requests, Array(3).fill(`GET ${activityPath}`));
      assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);

      await context.setOffline(false);
      await context.clearCookies();
      await refreshTo('actual', 401);
      await page.getByText('Sign in again to see calendar checks.', { exact: true }).waitFor();
      assert.equal(await summary.isVisible(), false);
      assert.deepEqual(await Promise.all([sample.textContent(), outcomes.textContent(), problem.textContent()]), ['', '', '']);
      assert.equal(await draft.inputValue(), 'Synthetic unsent deadline');
      assert.deepEqual(requests, Array(4).fill(`GET ${activityPath}`));
      assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);

      // Leave the authorized renderer only through its real Lock action. A
      // pre-Lock successful response held by the browser must not redraw it.
      await page.reload();
      responseMode = 'actual';
      await signIn();
      await sample.getByText(fresh, { exact: !seeded }).waitFor();
      await draft.fill('Synthetic draft cleared on Lock');
      const seen = new Promise(resolve => { notice = resolve; });
      const done = new Promise(resolve => { settled = resolve; });
      responseMode = 'late';
      await refresh.press('Enter');
      await seen;
      const atLock = requests.length;
      try { await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter'); }
      finally { release(); }
      await done;
      assert.equal(requests.length, atLock);
      assert.equal(await summary.isVisible(), false);
      assert.deepEqual(await Promise.all([sample.textContent(), outcomes.textContent(), problem.textContent()]), ['', '', '']);
      assert.equal(await page.locator('#draft-form [name=title]').inputValue(), '');
      assert.deepEqual(outside, []);
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log(`Exact local Canvas history (${seeded ? 'bounded sample' : 'empty'}): native 320px/200% light and dark, filter/draft unchanged, 503/stale/recovery, 401 and late Lock. No additional requests or browser storage.`);
  } finally {
    await browser.close();
  }
}
