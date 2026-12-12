import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

// 19 and 18 share a Los Angeles scheduled date despite separate UTC dates;
// 19 finishes the next local day, so a finish-date filter would be wrong.
const scheduled = index => index === 19 ? Date.UTC(2027, 2, 20, 6, 59, 30) : Date.UTC(2027, 2, 1 + index, 12);
const sharedDay = '2027-03-19';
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
      const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles', locale: 'en-US', colorScheme,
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
        if (responseMode === 'without-selected-day') {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const data = await response.json();
          const entries = data.entries.filter(entry => ![scheduled(18), scheduled(19)].includes(entry.scheduledAt));
          assert.equal(entries.length, 18);
          return route.fulfill({ response, json: { entries } });
        }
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
      const lastRefresh = summary.locator('#activity-check-refresh');
      const problem = summary.locator('#activity-check-problem');
      const assertScheduled = async (line, label, index) => {
        const ms = scheduled(index);
        const local = await page.evaluate(ms => new Intl.DateTimeFormat(undefined, {
          dateStyle: 'medium', timeStyle: 'short',
        }).format(ms), ms);
        assert.equal(await line.textContent(), `${label} Scheduled: ${local}.`);
        assert.equal(await line.locator('time').getAttribute('datetime'), new Date(ms).toISOString());
      };
      const assertLatestChecks = async (refreshIndex = 18) => {
        await assertScheduled(lastRefresh, 'Latest scheduled check that refreshed Canvas: ' +
          (refreshIndex === 18 ? 'Deadline update added to Inbox.' : 'First snapshot saved.'), refreshIndex);
        await assertScheduled(problem, 'Latest scheduled check with a problem: Canvas refresh failed.', 20);
      };
      const filter = page.getByLabel('Filter scheduled checks', { exact: true });
      const date = page.getByLabel('Scheduled date', { exact: true });
      const dateStatus = page.locator('#activity-filter-status');
      const dateOptions = () => date.locator('option').evaluateAll(options => options.map(option => option.value));
      const refresh = page.getByRole('button', { name: 'Refresh activity', exact: true });
      const rows = page.locator('#activity-items > li');
      const reset = page.locator('#activity-reset-filters');
      const assertReset = async expectedRows => {
        await reset.press('Enter');
        assert.equal(await filter.inputValue(), 'all');
        assert.equal(await date.inputValue(), '');
        assert.equal(await filter.evaluate(element => element === document.activeElement), true);
        assert.equal(await reset.isVisible(), false);
        assert.equal(await rows.count(), expectedRows);
      };
      assert.equal(await summary.isVisible(), false);
      assert.equal(await date.isVisible(), false);
      assert.equal(await reset.isVisible(), false);
      assert.equal(await sample.textContent(), '');
      assert.equal(await lastRefresh.textContent(), '');
      assert.equal(await lastRefresh.isVisible(), false);
      const signIn = async () => {
        const auth = Promise.all(['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
          activityPath, '/api/owner/today/canvas'].map(path => page.waitForResponse(origin.origin + path)));
        await page.getByLabel('Owner access token').evaluate((input, value) => { input.value = value; }, token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
        await auth;
      };
      await signIn();
      await sample.getByText('Check history is unavailable.', { exact: true }).waitFor();
      assert.equal(await lastRefresh.isVisible(), false);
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
        await assertLatestChecks();
      } else {
        assert.equal(await lastRefresh.isVisible(), false);
        assert.equal(await outcomes.isVisible(), false);
        assert.equal(await problem.isVisible(), false);
      }
      assert.equal(await rows.count(), seeded ? 20 : 0);
      const loaded = await snapshot();
      if (seeded) {
        // Twenty rows, nineteen distinct local dates, plus All dates. Older
        // rows outside the real Worker sample never become selectable.
        const options = await dateOptions();
        assert.equal(options.length, 20);
        assert.equal(options[0], '');
        assert.equal(options.filter(day => day === sharedDay).length, 1);
        assert(!options.includes('2027-03-01') && !options.includes('2027-03-02'));
        await date.selectOption(sharedDay);
      } else assert.equal(await date.isVisible(), false);
      await refreshTo('temporary-failure', 503);
      await sample.getByText('Could not refresh; this is the last loaded sample.', { exact: false }).waitFor();
      if (seeded) {
        await assertLatestChecks();
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await rows.count(), 2);
      }
      await refreshTo('actual', 200);
      await sample.getByText(fresh, { exact: !seeded }).waitFor();
      if (seeded) {
        await refreshTo('without-selected-day', 200);
        await dateStatus.getByText('No matching last-loaded checks scheduled on ' + sharedDay + '.', { exact: true }).waitFor();
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await rows.count(), 0);
        await assertLatestChecks(17);
        await refreshTo('actual', 200);
        await sample.getByText(fresh).waitFor();
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await rows.count(), 2);
        await date.selectOption('');
      }
      assert.equal(await snapshot(), loaded);
      const expectedReads = seeded ? 5 : 3;
      assert.deepEqual(requests, Array(expectedReads).fill(`GET ${activityPath}`));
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
      if (seeded) {
        await page.keyboard.press('Tab');
        const inboxLink = page.getByRole('link', { name: 'View deadline updates in Inbox', exact: true });
        assert.equal(await inboxLink.evaluate(element => element === document.activeElement), true);
        await page.keyboard.press('Tab');
        const goalsLink = page.getByRole('link', { name: 'Back to Canvas schedule', exact: true });
        assert.equal(await goalsLink.evaluate(element => element === document.activeElement), true);
        await page.keyboard.press('Tab');
        assert.equal(await date.evaluate(element => element === document.activeElement && element.matches(':focus-visible')), true);
        await date.scrollIntoViewIfNeeded();
        assert.equal(await date.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
            element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) &&
            document.documentElement.scrollWidth === innerWidth;
        }), true);
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await filter.inputValue(), 'problems');
        assert.equal(await rows.count(), 1);
        assert.deepEqual(await rows.locator('time').evaluateAll(times => times.map(time => time.dateTime)),
          [new Date(scheduled(19)).toISOString(), new Date(scheduled(19) + 60000).toISOString()]);
        assert.equal(await dateStatus.textContent(), 'Showing 1 of 20 last-loaded checks scheduled on ' + sharedDay + '.');
        await page.keyboard.press('Tab');
        assert.equal(await reset.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return element === document.activeElement && element.matches(':focus-visible') &&
            rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
        }), true);
        await assertReset(20);
        await date.selectOption(sharedDay);
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await rows.count(), 2);
        assert.deepEqual(await rows.locator('time:first-of-type').evaluateAll(times => times.map(time => time.dateTime)),
          [new Date(scheduled(19)).toISOString(), new Date(scheduled(18)).toISOString()]);
      }
      assert.equal(await snapshot(), loaded);
      assert.equal(await draft.inputValue(), 'Synthetic unsent deadline');
      assert.deepEqual(requests, Array(expectedReads).fill(`GET ${activityPath}`));
      assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);

      await context.setOffline(false);
      let readsBeforeExpiry = expectedReads;
      if (seeded) {
        // A separate rollout keeps the recovery assertion above intact.
        // The stale option is still selected until the owner explicitly clears it.
        await refreshTo('without-selected-day', 200);
        readsBeforeExpiry++;
        await dateStatus.getByText('No matching last-loaded checks scheduled on ' + sharedDay + '.', { exact: true }).waitFor();
        assert.equal(await date.inputValue(), sharedDay);
        assert.equal(await rows.count(), 0);
        await assertReset(18);
        assert(!(await dateOptions()).includes(sharedDay));
        assert.deepEqual(requests, Array(readsBeforeExpiry).fill(`GET ${activityPath}`));
        assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);
      }
      await context.clearCookies();
      await refreshTo('actual', 401);
      await page.getByText('Sign in again to see calendar checks.', { exact: true }).waitFor();
      assert.equal(await summary.isVisible(), false);
      assert.deepEqual(await Promise.all([sample.textContent(), outcomes.textContent(), lastRefresh.textContent(),
        problem.textContent()]), ['', '', '', '']);
      assert.equal(await draft.inputValue(), 'Synthetic unsent deadline');
      assert.equal(await date.isVisible(), false);
      assert.equal(await reset.isVisible(), false);
      assert.deepEqual(await dateOptions(), ['']);
      assert.deepEqual(requests, Array(readsBeforeExpiry + 1).fill(`GET ${activityPath}`));
      assert.deepEqual(await page.evaluate(() => globalThis.canvasHistoryIO), []);

      // Leave the authorized renderer only through its real Lock action. A
      // pre-Lock successful response held by the browser must not redraw it.
      await page.reload();
      responseMode = 'actual';
      await signIn();
      await sample.getByText(fresh, { exact: !seeded }).waitFor();
      await draft.fill('Synthetic draft cleared on Lock');
      if (seeded) await date.selectOption(sharedDay);
      const oldReset = await reset.elementHandle();
      assert(oldReset);
      const seen = new Promise(resolve => { notice = resolve; });
      const done = new Promise(resolve => { settled = resolve; });
      responseMode = 'late';
      await refresh.press('Enter');
      await seen;
      const atLock = requests.length;
      try { await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter'); }
      finally { release(); }
      await done;
      await oldReset.dispatchEvent('click');
      assert.equal(await reset.isVisible(), false);
      assert.equal(requests.length, atLock);
      assert.equal(await summary.isVisible(), false);
      assert.deepEqual(await Promise.all([sample.textContent(), outcomes.textContent(), lastRefresh.textContent(),
        problem.textContent()]), ['', '', '', '']);
      assert.equal(await page.locator('#draft-form [name=title]').inputValue(), '');
      assert.equal(await date.isVisible(), false);
      assert.deepEqual(await dateOptions(), ['']);
      assert.deepEqual(outside, []);
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log(`Exact local Canvas history (${seeded ? 'bounded sample' : 'empty'}): native 320px/200% light and dark, scheduled-date/outcome intersection and keyboard reset, draft unchanged, 503/stale/recovery, 401 and late Lock. No additional requests or browser storage.`);
  } finally {
    await browser.close();
  }
}
