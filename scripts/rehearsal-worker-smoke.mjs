import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';
import { REHEARSAL_FEED, REHEARSAL_ORIGIN } from '../apps/worker/src/synthetic-calendar.ts';

const [state, switchText] = process.argv.slice(2);
const token = process.env.SYMIND_SMOKE_TOKEN;
const origin = 'http://127.0.0.1:8791';
assert(state && switchText && token, 'Disposable local state, synthetic time and test token are required.');
const switchAt = Date.parse(switchText);
const quarter = 15 * 60_000;
const goalPath = '/api/owner/goals/school-day';
const todayPath = '/api/owner/today/canvas';
const inboxPath = '/api/owner/inbox';
const activityPath = '/api/owner/activity';
let cookie = '';
const privateDeadline = 'Synthetic browser-only canary cedar 4f2c';
const privateDate = '2027-03-14';
const noteTitle = 'Synthetic SQLite-only canary alder 9c83';
const noteBody = 'Synthetic SQLite-only body quartz 8a21.';
const localMarkers = new Set([privateDeadline, noteTitle, noteBody]);
let rejectedForLocalData = 0;

function hasLocalMarker(value) {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) return false;
  for (const marker of localMarkers) {
    if (typeof value === 'string' ? value.includes(marker) : Buffer.from(value).includes(marker)) return true;
  }
  return false;
}

function browserTriedLocalData(request) {
  const url = new URL(request.url());
  const found = [url.href, ...url.searchParams.values(), request.postDataBuffer(),
    ...Object.values(request.headers())].some(hasLocalMarker);
  if (found) rejectedForLocalData += 1;
  return found;
}

async function preparePrivateArchive() {
  const root = await mkdtemp(join(tmpdir(), 'symind-rehearsal-local-note-'));
  try {
    const file = join(root, 'archive.sqlite');
    const store = openStudyStore(file);
    let note;
    try { note = store.create({ title: noteTitle, body: noteBody }, Date.parse('2027-01-05T12:00:00Z')); }
    finally { store.close(); }
    localMarkers.add(note.id);
    const original = await readFile(file);
    return {
      async verify() {
        assert.ok((await readFile(file)).equals(original), 'The separate archive bytes must stay unchanged.');
        const reopened = openStudyStore(file, { readOnly: true });
        try {
          assert.deepEqual(reopened.read(note.id), note);
          assert.deepEqual(reopened.search('quartz').map(row => row.id), [note.id]);
        } finally { reopened.close(); }
      },
      close: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

function assertD1HasNoLocalMarker(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all();
  assert.ok(tables.length > 0 && tables.length <= 32);
  for (const { name } of tables) {
    assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/);
    const rows = db.prepare(`SELECT * FROM "${name}" LIMIT 257`).all();
    assert.ok(rows.length <= 256, 'Fixture table exceeded the bounded privacy scan; do not silently sample.');
    for (const row of rows) assert.ok(!Object.values(row).some(hasLocalMarker), 'A private-local canary reached D1.');
  }
}

function request(path, data) {
  const headers = new Headers(cookie ? { Cookie: cookie } : undefined);
  if (data) {
    headers.set('Origin', origin);
    headers.set('Content-Type', 'application/json');
  }
  const body = data ? JSON.stringify(data) : undefined;
  assert.ok(![path, body, ...headers.values()].some(hasLocalMarker), 'A local canary was about to leave the fixture.');
  return fetch(origin + path, { headers, method: data ? 'POST' : 'GET', body, redirect: 'error' });
}

async function json(path, data) {
  const response = await request(path, data);
  assert.equal(response.status, 200, `Expected success: ${path}`);
  assert.equal(response.headers.get('x-symind-mode'), 'synthetic-rehearsal');
  return response.json();
}

async function login() {
  const response = await request('/api/owner/login', { token });
  assert.equal(response.status, 200);
  cookie = response.headers.get('Set-Cookie').split(';')[0];
}

function nextUtcNoon(after) {
  const next = new Date(after);
  next.setUTCHours(12, 0, 0, 0);
  while (next.getTime() <= after || [0, 6].includes(next.getUTCDay())) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime();
}

function browserProcessExists(pid) {
  try {
    process.kill(pid, 0); // Ownership/liveness observation only; signal zero stops nothing.
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForBrowserExit(pid) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!browserProcessExists(pid)) return;
    await delay(20);
  }
  assert.fail('The exact rehearsal Chromium browser process did not exit.');
}

async function setupThroughOwnerUI(db) {
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const profile = await mkdtemp(join(tmpdir(), 'symind-rehearsal-owner-'));
  const connectionPath = '/api/owner/connections/canvas';
  const loginPath = '/api/owner/login';
  const logoutPath = '/api/owner/logout';
  const writes = [];
  let blocked = 0;
  let pageErrors = 0;
  let active = null;
  let setupPid = null;
  const allowedPost = new Set([loginPath, logoutPath, connectionPath, goalPath]);
  const allows = (url, method) => url.origin === origin && !url.username && !url.password &&
    (method === 'GET' || (method === 'POST' && !url.search && allowedPost.has(url.pathname)));
  assert.equal(allows(new URL(REHEARSAL_FEED), 'GET'), false);
  assert.equal(allows(new URL('http://127.0.0.1:8792/'), 'GET'), false);
  assert.equal(allows(new URL(origin + inboxPath), 'POST'), false);
  const launch = async () => {
    assert.equal(active, null, 'Only one scratch-profile launcher may be alive.');
    const context = await chromium.launchPersistentContext(profile, {
      ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
      headless: true, timeout: 20_000, serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 },
    });
    active = { context, pid: null };
    await context.route('**/*', route => {
      const request = route.request();
      if (browserTriedLocalData(request)) return route.abort();
      const url = new URL(request.url());
      const method = request.method();
      if (!allows(url, method)) {
        blocked++;
        return route.abort();
      }
      if (method === 'POST') writes.push(url.pathname);
      return route.continue();
    });
    const browser = context.browser();
    assert.ok(browser, 'Fresh persistent context lacks its private Chromium connection.');
    const report = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await report.send('SystemInfo.getProcessInfo');
      const browserProcesses = processInfo.filter(row => row.type === 'browser');
      const pid = browserProcesses[0]?.id;
      assert.ok(browserProcesses.length === 1 && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid &&
        browserProcessExists(pid), 'Expected one live Chrome browser PID on the private fixture connection.');
      active.pid = pid;
    } finally { await report.detach(); }
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', () => pageErrors++);
    const apiResponse = (path, method) => page.waitForResponse(response => response.url() === origin + path &&
      response.request().method() === method);
    return { context, page, apiResponse, post: (path) => apiResponse(path, 'POST'), pid: active.pid };
  };
  const stop = async () => {
    if (active === null) return;
    // For a persistent profile this closes the Playwright-owned browser, not
    // just a tab/window. The native PID must also be observed gone.
    await active.context.close();
    if (active.pid !== null) await waitForBrowserExit(active.pid);
    active = null;
  };
  const cleanup = async () => {
    await stop();
    await rm(profile, { recursive: true, force: true });
  };
  const assertStopped = () => {
    assert.ok(setupPid !== null && active === null && !browserProcessExists(setupPid),
      'Scheduling must not run while the initial owned browser is still alive.');
  };
  try {
    const { context, page, apiResponse, post, pid } = await launch();
    setupPid = pid;
    const goalLink = page.getByRole('link', { name: 'Review weekday schedule in Goals', exact: true });
    const todayLinks = page.locator('#today-canvas-links');
    await page.goto(origin);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await goalLink.isVisible(), false);
    await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
    const signedIn = post(loginPath);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    assert.equal((await signedIn).status(), 200);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    const manual = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const localRow = page.locator('[data-deadline-row]').filter({ hasText: privateDeadline });
    await manual.getByLabel('Title', { exact: true }).fill(privateDeadline);
    await manual.getByLabel('Due date', { exact: true }).fill(privateDate);
    await manual.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await localRow.waitFor();
    const localId = await localRow.getAttribute('data-deadline-row');
    assert.match(localId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    const localText = privateDeadline + ' · Due ' + privateDate;
    assert.equal(await localRow.textContent(), localText);
    localMarkers.add(localId);
    await nav.getByRole('link', { name: 'Connections', exact: true }).press('Enter');
    const saveFeed = page.getByRole('button', { name: 'Save private feed', exact: true });
    const feed = page.getByLabel('Private Canvas calendar feed URL', { exact: true });
    const wrongFeed = 'https://other-fixture.instructure.com/feeds/calendars/synthetic-only_123456.ics';
    await page.getByText('No private feed is saved.', { exact: true }).waitFor();
    await page.getByText('Save an approved Canvas feed first.', { exact: true }).waitFor();
    await page.getByText('No Canvas feed connected. Add one in Connections.', { exact: true }).waitFor();
    assert.equal(await goalLink.isVisible(), false);
    assert.equal(await todayLinks.isVisible(), false);
    const disconnectedLocation = page.url();
    await todayLinks.locator('a').first().evaluate(anchor => anchor.click());
    assert.equal(page.url(), disconnectedLocation);
    await feed.fill(wrongFeed);
    const rejected = post(connectionPath);
    await saveFeed.press('Enter');
    assert.equal((await rejected).status(), 400);
    await page.getByText('Use the HTTPS calendar feed link from this deployment’s approved Canvas school.', { exact: true }).waitFor();
    assert.equal(await goalLink.isVisible(), false);
    await feed.fill(REHEARSAL_FEED);
    const accepted = post(connectionPath);
    const readsAfterSave = Promise.all([connectionPath, goalPath, todayPath].map(path => apiResponse(path, 'GET')));
    await saveFeed.press('Enter');
    const feedResponse = await accepted;
    assert.equal(feedResponse.status(), 200);
    assert.equal(feedResponse.headers()['x-symind-mode'], 'synthetic-rehearsal');
    assert.deepEqual(feedResponse.request().postDataJSON(), { action: 'save', url: REHEARSAL_FEED });
    await page.getByText('Private feed saved. Manage automatic checks in Goals.', { exact: true }).waitFor();
    for (const response of await readsAfterSave) {
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    }
    await page.getByText('No weekday schedule is saved.', { exact: true }).waitFor();
    await todayLinks.waitFor();
    const dirty = page.locator('#draft-form input[name="title"]');
    await dirty.fill('Unsubmitted synthetic planner draft');
    const remove = page.getByRole('button', { name: 'Disconnect Canvas', exact: true });
    const handoffRequests = [];
    const observe = request => handoffRequests.push(request.method());
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    page.on('request', observe);
    await page.evaluate(() => {
      globalThis.canvasGoalHandoffIO = [];
      for (const [proto, methods] of [[IDBFactory.prototype, ['open']], [IDBDatabase.prototype, ['transaction']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem']]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) {
            globalThis.canvasGoalHandoffIO.push(method);
            return original.apply(this, args);
          };
        }
      }
    });
    for (const size of [100, 200]) {
      await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, size);
      await goalLink.evaluate(link => link.scrollIntoView({ block: 'center' }));
      assert.equal(await goalLink.evaluate(link => {
        const text = document.createRange();
        text.selectNodeContents(link);
        const lines = [...text.getClientRects()];
        return lines.length > 0 && lines.every(line => line.left >= 0 && line.right <= innerWidth &&
          link.contains(document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2)));
      }), true);
      await remove.focus();
      await page.keyboard.press('Tab');
      assert.equal(await goalLink.evaluate(link => link === document.activeElement && link.matches(':focus-visible')), true);
      await page.keyboard.press('Enter');
      await page.waitForURL(url => url.hash === '#school-goal');
      assert.equal(await page.locator('#school-goal').evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator('#goal-review').isVisible(), false);
      assert.equal(await dirty.inputValue(), 'Unsubmitted synthetic planner draft');
      if (size === 100) {
        await page.goBack();
        await page.waitForURL(url => url.hash === '#canvas-connection');
      }
    }
    assert.deepEqual(await page.evaluate(() => globalThis.canvasGoalHandoffIO), []);
    assert.deepEqual(handoffRequests, []);
    page.off('request', observe);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await context.setOffline(false);

    const goalRow = db.prepare("SELECT status, time_zone, schedule_json, revision, next_run_at FROM goals WHERE id = 'canvas-school-day'");
    const runs = db.prepare('SELECT count(*) AS n FROM run_history');
    const sessions = db.prepare('SELECT count(*) AS n FROM owner_sessions');
    assert.equal(goalRow.get(), undefined);
    assert.equal(runs.get().n, 0);
    assert.equal(sessions.get().n, 1);
    const change = { action: 'save', localTime: '12:00', timeZone: 'UTC' };
    await page.getByLabel('Check time', { exact: true }).fill(change.localTime);
    await page.getByLabel('Time zone (for example, Australia/Sydney)', { exact: true }).fill(change.timeZone);
    await page.getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    const review = page.getByRole('region', { name: 'Review weekday schedule', exact: true });
    await review.getByText('Monday to Friday at 12:00 in UTC. School holidays are not skipped.', { exact: true }).waitFor();
    await review.getByText('This deployment allows automatic checks. Saving the schedule does not run a check now.', { exact: true }).waitFor();
    const preview = Date.parse(await review.locator('time').getAttribute('datetime'));
    assert(Number.isSafeInteger(preview) && preview === nextUtcNoon(preview - 1));
    assert.equal(await review.getByRole('button', { name: 'Cancel review', exact: true })
      .evaluate(el => el === document.activeElement), true);
    assert.deepEqual(writes, [loginPath, connectionPath, connectionPath]);
    assert.equal(goalRow.get(), undefined);

    const before = Date.now();
    const armed = post(goalPath);
    await review.getByRole('button', { name: 'Arm weekday schedule', exact: true }).press('Enter');
    const response = await armed;
    const after = Date.now();
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['x-symind-mode'], 'synthetic-rehearsal');
    assert.deepEqual(response.request().postDataJSON(), change);
    const saved = await response.json();
    assert.equal(saved.dispatchEnabled, true);
    assert.equal(saved.sourceReady, true);
    assert.equal(saved.goal?.status, 'active');
    assert.equal(saved.goal.localTime, change.localTime);
    assert.equal(saved.goal.timeZone, change.timeZone);
    // Workerd and this test share the real host clock. The browser review remains a preview.
    assert([nextUtcNoon(before), nextUtcNoon(after)].includes(saved.goal.nextRunAt));
    const persisted = goalRow.get();
    assert.equal(persisted.status, 'active');
    assert.equal(persisted.time_zone, change.timeZone);
    assert.equal(JSON.parse(persisted.schedule_json).localTime, change.localTime);
    assert.equal(persisted.revision, 1);
    assert.equal(persisted.next_run_at, saved.goal.nextRunAt);
    assert.deepEqual(writes, [loginPath, connectionPath, connectionPath, goalPath]);
    assert.equal(runs.get().n, 0);
    await page.locator('#goal-status').getByText(/^Schedule armed\. Next planned check:/).waitFor();

    const signedOut = post(logoutPath);
    await page.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
    assert.equal((await signedOut).status(), 200);
    await page.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await nav.isVisible(), false);
    assert.equal(await goalLink.isVisible(), false);
    assert.equal(sessions.get().n, 0);
    assert.deepEqual(goalRow.get(), persisted);
    assert.equal(runs.get().n, 0);
    assert.deepEqual(writes, [loginPath, connectionPath, connectionPath, goalPath, logoutPath]);
    assert.equal(blocked, 0);
    assert.equal(pageErrors, 0);
    assert.equal(await localRow.count(), 0);
    assertD1HasNoLocalMarker(db);
    await stop();
    assertStopped();
    console.log('Real owner UI armed one synthetic schedule and revoked its session; the owned Chromium process exited before forced ticks.');
    return {
      close: cleanup,
      assertStopped,
      async verifyLocal() {
        assertStopped();
        const { page: reopened, post: reopenedPost, pid: reopenedPid } = await launch();
        try {
          assert.notEqual(reopenedPid, setupPid, 'Reopened archive must use a fresh Chromium process.');
          await reopened.goto(origin);
          await reopened.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
          await reopened.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
          const loginAgain = reopenedPost(loginPath);
          await reopened.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
          assert.equal((await loginAgain).status(), 200);
          await reopened.getByRole('navigation', { name: 'Study desk', exact: true })
            .getByRole('link', { name: 'Today', exact: true }).press('Enter');
          const reopenedRow = reopened.locator('[data-deadline-row]').filter({ hasText: privateDeadline });
          await reopenedRow.waitFor();
          assert.equal(await reopenedRow.getAttribute('data-deadline-row'), localId);
          assert.equal(await reopenedRow.textContent(), localText);
          const revokeAgain = reopenedPost(logoutPath);
          await reopened.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
          assert.equal((await revokeAgain).status(), 200);
          await reopened.getByText('Signed out.', { exact: true }).waitFor();
          assert.equal(await reopenedRow.count(), 0);
          assert.equal(sessions.get().n, 0);
          assert.deepEqual(writes, [loginPath, connectionPath, connectionPath, goalPath, logoutPath, loginPath, logoutPath]);
          assert.equal(blocked, 0);
          assert.equal(pageErrors, 0);
        } finally {
          await stop();
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const health = await json('/api/health');
assert.equal(health.service, 'symind');
assert.equal((await request(todayPath)).status, 401);
assert.equal((await request(inboxPath)).status, 401);
assert.equal((await request(activityPath)).status, 401);
const files = await readdir(state, { recursive: true });
const file = files.find(name => name.includes('d1/') && name.endsWith('.sqlite') && basename(name) !== 'metadata.sqlite');
assert(file, 'Disposable SQLite backing for D1 was not found.');
const db = new DatabaseSync(join(state, file));
db.exec('PRAGMA busy_timeout = 5000');
let localBrowser;
let localArchive;
async function closeFixtures() {
  try { await localBrowser?.close(); }
  finally {
    try { db.close(); }
    finally { await localArchive?.close(); }
  }
}
try {
  localArchive = await preparePrivateArchive();
  localBrowser = await setupThroughOwnerUI(db);
  // Use a fresh test session for the independent baseline and revoked-cookie assertions below.
  await login();
} catch (error) {
  await closeFixtures();
  throw error;
}
// The real weekday schedule is tested separately. On any CI weekday or
// weekend, move only the clock of this one local synthetic goal, not the Worker.
const setDue = at => assert.equal(db.prepare(
  "UPDATE goals SET next_run_at = ? WHERE id = 'canvas-school-day' AND status = 'active'",
).run(at).changes, 1);

async function trigger(at) {
  const query = new URLSearchParams({ format: 'json', cron: '*/15 * * * *', time: String(at) });
  assert.ok(!hasLocalMarker(query.toString()));
  const response = await fetch(`${origin}/cdn-cgi/local/scheduled?${query}`, { redirect: 'error' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.outcome, 'ok', JSON.stringify(result));
}

async function expectRunAt(at, expected) {
  await trigger(at);
  for (let attempt = 0; attempt < 125; attempt++) {
    const run = db.prepare('SELECT status, summary FROM run_history WHERE scheduled_at = ?').get(at);
    if (run?.status === 'completed') {
      assert.equal(run.summary, expected);
      return;
    }
    if (run?.status === 'failed') assert.fail(`Synthetic run failed: ${run.summary}`);
    await delay(150);
  }
  assert.fail('The exact rehearsal Workflow did not finish in local Workerd.');
}

async function runAt(at, expected) {
  setDue(at);
  await expectRunAt(at, expected);
}

async function witnessPausedOccurrence(db, missedAt, expectedSource) {
  const goalRow = db.prepare("SELECT status, time_zone, schedule_json, revision, next_run_at FROM goals WHERE id = 'canvas-school-day'");
  const sessions = db.prepare('SELECT count(*) AS n FROM owner_sessions');
  const committed = () => ({
    runs: db.prepare('SELECT * FROM run_history ORDER BY id').all(),
    inbox: db.prepare('SELECT * FROM inbox_items ORDER BY id').all(),
    cache: db.prepare('SELECT * FROM canvas_working_cache ORDER BY connection_id').all(),
  });
  const missed = db.prepare('SELECT id FROM run_history WHERE scheduled_at = ?');
  const before = committed();
  assert.equal(sessions.get().n, 0);
  assert.equal(before.runs.length, 3);
  assert.equal(before.inbox.length, 1);
  assert.equal(before.inbox[0].read_at, null);
  assert.equal(before.inbox[0].source_url, expectedSource);
  assert.equal(missed.get(missedAt), undefined);
  // Preset a due occurrence while the goal is still active using the existing
  // disposable test clock helper. Never write SQL to pause, resume, or make
  // the old slot due again after the real owner action.
  assert(missedAt <= Date.now() && missedAt === switchAt + 3 * quarter);
  setDue(missedAt);
  const active = goalRow.get();
  assert.equal(active.status, 'active');
  assert.equal(active.next_run_at, missedAt);
  assert.equal(active.time_zone, 'UTC');
  assert.equal(JSON.parse(active.schedule_json).localTime, '12:00');

  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
    headless: true, timeout: 20_000 });
  const loginPath = '/api/owner/login';
  const logoutPath = '/api/owner/logout';
  const allowedPost = [loginPath, logoutPath, goalPath];
  const posts = [];
  const blocked = [];
  const errors = [];
  let phase = 'first owner sign-in';
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: 320, height: 780 } });
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (browserTriedLocalData(request) || url.origin !== origin || url.username || url.password ||
          !(method === 'GET' || (method === 'POST' && !url.search && allowedPost.includes(url.pathname)))) {
        blocked.push(method);
        return route.abort();
      }
      if (method === 'POST') posts.push(url.pathname);
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.name));
    await page.goto(origin);
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const goals = page.getByRole('region', { name: 'School-day deadline check', exact: true });
    const inbox = page.locator('#inbox-items');
    const today = page.locator('#canvas-today');
    const responseFor = (path, method) => page.waitForResponse(response =>
      response.url() === origin + path && response.request().method() === method);
    const assertRehearsal = response => {
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['x-symind-mode'], 'synthetic-rehearsal');
    };
    const signIn = async () => {
      const opened = responseFor(loginPath, 'POST');
      const projections = [goalPath, todayPath, inboxPath, activityPath].map(path => responseFor(path, 'GET'));
      await page.getByLabel('Owner access token').evaluate((input, value) => { input.value = value; }, token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      assertRehearsal(await opened);
      for (const read of await Promise.all(projections)) assertRehearsal(read);
      await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
      assert.equal(sessions.get().n, 1);
    };
    const signOut = async () => {
      const closed = responseFor(logoutPath, 'POST');
      await page.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
      assertRehearsal(await closed);
      await page.getByText('Signed out.', { exact: true }).waitFor();
      assert.equal(await goals.isVisible(), false);
      assert.equal(await inbox.textContent(), '');
      assert.equal(sessions.get().n, 0);
    };
    await signIn();
    phase = 'open Goals';
    await nav.getByRole('link', { name: 'Goals', exact: true }).press('Enter');
    assert.equal(new URL(page.url()).hash, '#school-goal');
    await goals.getByText(/^Schedule armed\. Next planned check:/).waitFor();
    phase = 'Pause and retained source-linked receipt';
    const [pausedReply, pausedToday] = await Promise.all([
      responseFor(goalPath, 'POST'), responseFor(todayPath, 'GET'),
      goals.getByRole('button', { name: 'Pause schedule', exact: true }).press('Enter'),
    ]);
    assert.deepEqual(pausedReply.request().postDataJSON(), { action: 'pause' });
    assert.equal(pausedReply.request().headers()['x-symind-goal-review'], undefined);
    assertRehearsal(pausedReply);
    const persistedPaused = { ...active, status: 'paused', next_run_at: null, revision: active.revision + 1 };
    assert.deepEqual({ ...goalRow.get() }, persistedPaused);
    assertRehearsal(pausedToday);
    await goals.getByText(/^Schedule paused\./).waitFor();
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await today.getByText('Canvas schedule paused. No new automatic checks will start.', { exact: false }).waitFor();
    await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    const retained = inbox.getByRole('listitem');
    await retained.getByRole('heading', { name: before.inbox[0].title, exact: true }).waitFor();
    assert.equal(await retained.count(), 1);
    assert.equal(await retained.getByRole('link', { name: 'Open in Canvas', exact: true }).getAttribute('href'), expectedSource);
    assert.equal(await retained.getByText('Unread', { exact: true }).isVisible(), true);

    phase = 'sign out and tick while paused';
    await signOut();
    await trigger(missedAt);
    await trigger(missedAt);
    assert.equal(missed.get(missedAt), undefined);
    assert.deepEqual({ ...goalRow.get() }, persistedPaused);
    assert.deepEqual(committed(), before);

    phase = 'sign back in and explicitly review Resume';
    await signIn();
    await nav.getByRole('link', { name: 'Goals', exact: true }).press('Enter');
    await goals.getByText(/^Schedule paused\./).waitFor();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await goals.getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    const review = goals.getByRole('region', { name: 'Review weekday schedule', exact: true });
    await review.getByText('Monday to Friday at 12:00 in UTC. School holidays are not skipped.', { exact: true }).waitFor();
    const confirm = review.getByRole('button', { name: 'Resume weekday schedule', exact: true });
    await confirm.scrollIntoViewIfNeeded();
    assert.equal(await confirm.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && button.contains(document.elementFromPoint(
        (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2));
    }), true);
    assert.deepEqual(posts, [loginPath, goalPath, logoutPath, loginPath]);
    phase = 'Resume and replay the old tick';
    const resumeBefore = Date.now();
    const [resumeReply, resumedToday] = await Promise.all([
      responseFor(goalPath, 'POST'), responseFor(todayPath, 'GET'), confirm.press('Enter'),
    ]);
    const resumeAfter = Date.now();
    assert.deepEqual(resumeReply.request().postDataJSON(), { action: 'save', localTime: '12:00', timeZone: 'UTC' });
    assert.match(resumeReply.request().headers()['x-symind-goal-review'] ?? '', /^v1\./);
    assertRehearsal(resumeReply);
    const persistedResumed = { ...goalRow.get() };
    assert([nextUtcNoon(resumeBefore), nextUtcNoon(resumeAfter)].includes(persistedResumed.next_run_at));
    assert(persistedResumed.next_run_at > resumeBefore && persistedResumed.next_run_at > missedAt);
    assert.deepEqual(persistedResumed, { ...active, next_run_at: persistedResumed.next_run_at, revision: persistedPaused.revision + 1 });
    assertRehearsal(resumedToday);
    await goals.getByText(/^Schedule armed\. Next planned check:/).waitFor();
    await signOut();
    // A replay of the skipped old tick must not create backfill after resuming.
    await trigger(missedAt);
    assert.equal(missed.get(missedAt), undefined);
    assert.deepEqual({ ...goalRow.get() }, persistedResumed);
    assert.deepEqual(committed(), before);
    assert.deepEqual(posts, [loginPath, goalPath, logoutPath, loginPath, goalPath, logoutPath]);
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    console.log('Local scheduled Canvas: real Pause and server sign-out skipped the due slot; reviewed Resume booked only a future weekday. No replay, cache, history or Inbox change.');
  } catch (error) {
    console.error('Pause/Resume rehearsal stopped during ' + phase);
    throw error;
  } finally { await browser.close(); }
}

async function witnessScheduledPlanner(expected, movedDeadline) {
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
    headless: true, timeout: 20_000 });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
      locale: 'en-US', viewport: { width: 320, height: 780 } });
    const allowed = (url, method) => url.origin === origin && url.username === '' && url.password === '' &&
      (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login' && !url.search));
    const entry = expected.entries[0];
    assert.equal(allowed(new URL(origin), 'GET'), true);
    assert.equal(allowed(new URL(entry.sourceUrl), 'GET'), false, 'Do not visit the source link.');
    assert.equal(allowed(new URL('http://127.0.0.1:8792/'), 'GET'), false);
    assert.equal(allowed(new URL(origin + inboxPath), 'POST'), false);
    const requests = [];
    let blocked = 0;
    let failToday = false;
    await context.route('**/*', route => {
      const request = route.request();
      if (browserTriedLocalData(request)) return route.abort();
      const url = new URL(request.url());
      const method = request.method();
      if (!allowed(url, method)) {
        blocked++;
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) requests.push([method, url.pathname, url.search]);
      if (failToday && method === 'GET' && url.pathname === todayPath) return route.fulfill({ status: 503 });
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    let errors = 0;
    page.on('pageerror', () => errors++);
    await page.goto(origin);
    const panel = page.getByRole('region', { name: 'Inbox', exact: true });
    const items = page.locator('#inbox-items');
    const today = page.locator('#canvas-today');
    const deadlines = today.locator('#today-canvas-deadlines');
    const todayLinks = today.getByRole('navigation', { name: 'Canvas check links', exact: true });
    const todaySchedule = todayLinks.getByRole('link', { name: 'View Canvas schedule', exact: true });
    const todayHistory = todayLinks.getByRole('link', { name: 'View Canvas check history', exact: true });
    const activity = page.getByRole('region', { name: 'Activity', exact: true });
    const refreshActivity = activity.getByRole('button', { name: 'Refresh activity', exact: true });
    const canvasFilter = activity.getByLabel('Filter scheduled checks', { exact: true });
    const viewInbox = activity.getByRole('link', { name: 'View deadline updates in Inbox', exact: true });
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const goals = page.getByRole('region', { name: 'School-day deadline check', exact: true });
    const hashIs = hash => page.waitForURL(url => url.hash === hash);
    const focused = locator => locator.evaluate(e => e === document.activeElement);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await panel.isVisible(), false);
    assert.equal(await today.isVisible(), false);
    assert.equal(await todayLinks.count(), 0);
    assert.equal(await deadlines.textContent(), '');
    assert.equal(requests.some(([, path]) => path === todayPath), false);
    assert.equal(await viewInbox.isVisible(), false);
    assert.equal(await items.textContent(), '');
    assert.equal(requests.some(([, path]) => path === inboxPath), false);

    // Set only the synthetic password field without including it in Playwright fill diagnostics.
    await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
    const loaded = page.waitForResponse(response => response.url() === origin + inboxPath &&
      response.request().method() === 'GET');
    const snapshots = [];
    const startup = ['/api/owner/connections/canvas', goalPath, activityPath, todayPath].map(async path => {
      const result = await page.waitForResponse(reply => reply.url() === origin + path &&
        reply.request().method() === 'GET');
      assert.equal(result.status(), 200);
      assert.equal(await result.finished(), null);
      if (path === todayPath) snapshots.push(await result.json());
    });
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    const response = await loaded;
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['x-symind-mode'], 'synthetic-rehearsal');
    assert.deepEqual(await response.json(), expected);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await Promise.all(startup);

    // The real scheduled snapshot should reach Today, not only its API.
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await hashIs('#planner');
    assert.equal(await focused(page.locator('#planner')), true);
    const deadline = deadlines.getByRole('listitem').filter({
      has: page.getByText(movedDeadline.title, { exact: true }),
    });
    await deadline.waitFor();
    await todayLinks.waitFor();
    const [snapshot] = snapshots;
    assert.equal(snapshot.schedule, 'armed');
    const freshness = today.locator('#today-canvas-freshness');
    const synced = new Date(snapshot.lastSuccess).toISOString();
    await freshness.getByText('See Goals for the planned check and Activity for actual results.', { exact: false }).waitFor();
    assert.equal(await freshness.locator('time').getAttribute('datetime'), synced);
    assert.equal(await deadline.count(), 1);
    const due = deadline.locator('time');
    assert.equal(await due.getAttribute('datetime'), movedDeadline.due.value);
    const shownDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' })
      .format(Date.parse(movedDeadline.due.value));
    assert.equal(await due.innerText(), shownDate);
    const todayLink = deadline.getByRole('link', { name: 'Open in Canvas', exact: true });
    assert.equal(await todayLink.getAttribute('href'), entry.sourceUrl);
    assert.equal(await todayLink.getAttribute('target'), '_blank');
    assert.equal(await todayLink.getAttribute('rel'), 'noopener noreferrer');
    const copy = deadline.getByRole('button', { name: `Copy to manual draft: ${movedDeadline.title}`, exact: true });
    await copy.waitFor();
    const findInInbox = deadline.getByRole('button', { name: `Find in Inbox: ${movedDeadline.title}`, exact: true });
    await findInInbox.waitFor();
    const originalInboxJump = await findInInbox.elementHandle();
    assert.ok(originalInboxJump);
    const timed = deadlines.locator('li:has(time[datetime*="T"])');
    assert.ok(await timed.count(), 'Fixture has a timed deadline.');
    assert.equal(await timed.getByRole('button', { name: /^Copy to manual draft:/ }).count(), 0);
    const timedTitle = await timed.first().locator('strong').textContent();
    const timedInstant = await timed.first().locator(':scope > time').getAttribute('datetime');
    assert.ok(timedInstant);
    const timedDate = timedInstant.slice(0, 10); // This rehearsal explicitly uses UTC.
    const reviewTimed = timed.first().getByRole('button', { name: `Review date-only draft: ${timedTitle}`, exact: true });
    const timedReview = today.getByRole('region', { name: 'Review date-only draft', exact: true });
    const timedConfirm = timedReview.getByRole('button', { name: 'Copy date-only to draft', exact: true });
    const timedCancel = timedReview.getByRole('button', { name: 'Cancel review', exact: true });
    const draftForm = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const draftTitle = draftForm.getByLabel('Title', { exact: true });
    const draftDate = draftForm.getByLabel('Due date', { exact: true });
    const initialDraft = [await draftTitle.inputValue(), await draftDate.inputValue()];
    assert.equal(initialDraft[0], '');
    const previousCopy = await copy.elementHandle();
    assert.ok(previousCopy);
    const refreshToday = today.getByRole('button', { name: 'Refresh from Symind', exact: true });
    const refreshSnapshot = async status => {
      const response = page.waitForResponse(reply => reply.url() === origin + todayPath && reply.status() === status);
      await refreshToday.press('Enter');
      await response;
    };
    // Re-render the same real successful snapshot under synthetic held/paused
    // schedule responses. The SQLite test covers the authoritative projection.
    const scheduleRead = async (data, label) => {
      const before = requests.length;
      await page.route(origin + todayPath, async route => {
        const sent = route.request();
        requests.push([sent.method(), new URL(sent.url()).pathname, new URL(sent.url()).search]);
        await route.fulfill({ json: data });
      }, { times: 1 });
      await refreshSnapshot(200);
      await freshness.getByText(label, { exact: false }).waitFor();
      assert.deepEqual(requests.slice(before), [['GET', todayPath, '']]);
    };
    await scheduleRead({ ...snapshot, schedule: 'held' }, 'Canvas schedule saved. Automatic checks are disabled here.');
    assert.equal(await freshness.locator('time').getAttribute('datetime'), synced);
    assert.equal(await todayLink.getAttribute('href'), entry.sourceUrl);
    await scheduleRead({ ...snapshot, schedule: 'paused', state: 'paused', nextCheckAt: null },
      'Canvas schedule paused. No new automatic checks will start.');
    assert.equal(await freshness.locator('time').getAttribute('datetime'), synced);
    assert.equal(await todayLink.getAttribute('href'), entry.sourceUrl);
    assert.equal(await copy.count(), 0);
    assert.equal(await todayLinks.isVisible(), true);
    await scheduleRead({ ...snapshot, schedule: 'unscheduled', state: 'paused', nextCheckAt: null },
      'No next Canvas check is scheduled.');
    assert.equal(await freshness.locator('time').getAttribute('datetime'), synced);
    assert.equal(await todayLink.getAttribute('href'), entry.sourceUrl);
    assert.equal(await copy.count(), 0);
    await refreshSnapshot(200);
    await freshness.getByText('See Goals for the planned check and Activity for actual results.', { exact: false }).waitFor();

    await reviewTimed.press('Enter');
    assert.equal(await focused(timedCancel), true);
    const staleConfirm = await timedConfirm.elementHandle();
    assert.ok(staleConfirm);
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], initialDraft);
    failToday = true;
    await refreshSnapshot(503);
    await today.getByText('Could not refresh Canvas deadlines. The list may be out of date.', { exact: true }).waitFor();
    assert.equal(await copy.isDisabled(), true);
    assert.equal(await reviewTimed.isDisabled(), true);
    assert.equal(await findInInbox.isDisabled(), true);
    await originalInboxJump.dispatchEvent('click');
    await findInInbox.dispatchEvent('click');
    assert.equal(new URL(page.url()).hash, '#planner');
    assert.equal(await timedReview.isVisible(), false);
    await staleConfirm.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await staleConfirm.dispose();
    await previousCopy.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], initialDraft);
    failToday = false;
    await refreshSnapshot(200);
    await today.getByText('Deadlines from the last successful Canvas sync.', { exact: true }).waitFor();
    await previousCopy.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], initialDraft);
    const activeCopy = await copy.elementHandle();
    assert.ok(activeCopy);
    const activeInboxJump = await findInInbox.elementHandle();
    assert.ok(activeInboxJump);
    await originalInboxJump.dispatchEvent('click');
    assert.equal(new URL(page.url()).hash, '#planner');
    await previousCopy.dispose();
    await originalInboxJump.dispose();

    await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    assert.equal(new URL(page.url()).hash, '#inbox');
    assert.equal(await panel.evaluate(el => el === document.activeElement), true);
    const row = items.getByRole('listitem');
    await row.getByRole('heading', { name: entry.title, exact: true }).waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
    const recordedAt = row.locator('time:not([data-inbox-canvas-check])');
    assert.equal(await recordedAt.getAttribute('datetime'), new Date(entry.createdAt).toISOString());
    assert.match(await recordedAt.textContent(), /^Update recorded: /);
    const check = row.locator('time[data-inbox-canvas-check]');
    assert.equal(await check.getAttribute('datetime'), new Date(entry.canvasCheckScheduledAt).toISOString());
    assert.match(await check.textContent(), /^Scheduled Canvas check: /);
    assert.equal(await check.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return [...range.getClientRects()].every(box => box.left >= 0 && box.right <= innerWidth);
    }), true);
    const link = row.getByRole('link', { name: 'Open in Canvas', exact: true });
    assert.equal(await link.getAttribute('href'), entry.sourceUrl);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');

    await page.waitForFunction(() => {
      const enabled = selector => document.querySelector(selector)?.disabled === false;
      return enabled('#activity-filter') && enabled('#school-goal-form fieldset') &&
        enabled('#study-block-form fieldset') && enabled('#study-hours-form fieldset') &&
        enabled('#draft-form fieldset');
    });
    const history = page.locator('#activity-items');
    await history.getByText('Deadline update added to Inbox', { exact: true }).waitFor();
    const beforeRoutes = requests.slice();
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    const routeAttempts = [];
    page.on('request', request => routeAttempts.push(request.method()));
    await page.evaluate(() => {
      globalThis.activityRouteIO = [];
      for (const [proto, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) {
            globalThis.activityRouteIO.push(method);
            return original.apply(this, args);
          };
        }
      }
    });
    const findCheck = row.getByRole('button', { name: 'Find scheduled Canvas check in Activity: ' + entry.title });
    const exactActivityRow = history.getByRole('listitem').filter({
      has: page.locator(`time[datetime="${new Date(entry.canvasCheckScheduledAt).toISOString()}"]`),
    }).filter({ hasText: 'Deadline update added to Inbox' });
    const exactActivity = exactActivityRow.getByText('Deadline update added to Inbox', { exact: true });
    const findUpdate = exactActivityRow.getByRole('button', { name: /^Find update in Inbox for the Canvas check scheduled / });
    const activityFilter = page.getByLabel('Filter scheduled checks', { exact: true });
    await activityFilter.selectOption('problems');
    await findCheck.press('Enter');
    await row.getByText('This check is not uniquely visible in loaded Activity. Activity filters were not changed.',
      { exact: true }).waitFor();
    await hashIs('#inbox');
    assert.equal(await focused(findCheck), true);
    assert.equal(await activityFilter.inputValue(), 'problems');
    await activityFilter.selectOption('updated');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await row.getByRole('button', { name: 'Find current Canvas deadline: ' + entry.title, exact: true }).focus();
      await page.keyboard.press('Tab');
      assert.equal(await focused(findCheck), true);
      await findCheck.scrollIntoViewIfNeeded();
      assert.equal(await findCheck.evaluate(button => {
        const box = button.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
          button.matches(':focus-visible');
      }), true);
      await page.keyboard.press('Enter');
      await hashIs('#activity');
      assert.equal(await focused(exactActivity), true);
      assert.equal(await activityFilter.inputValue(), 'updated');
      await page.keyboard.press('Tab');
      assert.equal(await focused(findUpdate), true);
      await page.keyboard.press('Enter');
      await hashIs('#inbox');
      assert.equal(await focused(row.getByRole('heading', { name: entry.title, exact: true })), true);
      assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
      await page.goBack();
      await hashIs('#activity');
      assert.equal(await activityFilter.inputValue(), 'updated');
      await page.goBack();
      await hashIs('#inbox');
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await activityFilter.selectOption('all');
    assert.deepEqual(await page.evaluate(() => globalThis.activityRouteIO), []);
    assert.deepEqual(routeAttempts, []);
    assert.equal(await context.pages().length, 1);
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await hashIs('#planner');
    await reviewTimed.press('Enter');
    assert.equal(await focused(timedCancel), true);
    assert.equal(await reviewTimed.getAttribute('aria-expanded'), 'true');
    const timedDue = await timed.first().locator(':scope > time').innerText();
    await timedReview.getByText(`Canvas due time shown in UTC: ${timedDue}.`, { exact: true }).waitFor();
    assert.equal(await timedReview.locator('time').innerText(), timedInstant);
    assert.equal(await timedReview.locator('time').getAttribute('datetime'), timedInstant);
    await timedReview.getByText(`Use ${timedDate} as the manual due date. The due time, time zone and source link will not be copied. Nothing is saved until you choose Add draft.`, { exact: true }).waitFor();
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], initialDraft);
    await timedCancel.press('Enter');
    assert.equal(await focused(reviewTimed), true);
    assert.equal(await timedReview.isVisible(), false);
    assert.equal(await reviewTimed.getAttribute('aria-expanded'), 'false');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await draftTitle.fill('Other unsaved synthetic work');
    await draftDate.fill('2027-03-12');
    await reviewTimed.press('Enter');
    await timedConfirm.evaluate(button => button.scrollIntoView({ block: 'center' }));
    assert.equal(await timedConfirm.evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
        button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2));
    }), true);
    await timedConfirm.press('Enter');
    await timedReview.getByText('The manual draft has unsaved changes. Nothing was copied.', { exact: true }).waitFor();
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], ['Other unsaved synthetic work', '2027-03-12']);
    await draftTitle.fill('');
    await draftDate.fill(initialDraft[1]);
    await timedConfirm.press('Enter');
    assert.equal(await focused(draftTitle), true);
    assert.equal(await timedReview.isVisible(), false);
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], [timedTitle, timedDate]);

    await draftTitle.fill('Other unsaved synthetic work');
    await draftDate.fill('2027-03-12');
    await copy.press('Enter');
    await today.getByText('The manual draft has unsaved changes. Nothing was copied.', { exact: true }).waitFor();
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], ['Other unsaved synthetic work', '2027-03-12']);
    await draftTitle.fill('');
    await draftDate.fill(initialDraft[1]);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await copy.evaluate(button => button.scrollIntoView({ block: 'center' }));
    assert.equal(await copy.evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
        button.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2));
    }), true);
    await copy.press('Enter');
    await page.getByText('Review the copied title and date. Use Add draft to save it manually.', { exact: true }).waitFor();
    assert.equal(await focused(draftTitle), true);
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], [movedDeadline.title, movedDeadline.due.value]);
    assert.equal(await draftForm.getByLabel('Subject (optional)', { exact: true }).inputValue(), '');
    assert.deepEqual(await page.evaluate(() => globalThis.activityRouteIO), []);
    assert.deepEqual(routeAttempts, []);

    const selectedDraft = [await draftTitle.inputValue(), await draftDate.inputValue()];
    const matchedHeading = row.getByRole('heading', { name: entry.title, exact: true });
    assert.equal(await context.pages().length, 1);
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await copy.focus();
      await page.keyboard.press('Tab');
      assert.equal(await focused(findInInbox), true);
      await findInInbox.scrollIntoViewIfNeeded();
      assert.equal(await findInInbox.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth &&
          button.contains(document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)) &&
          button.matches(':focus-visible');
      }), true);
      await page.keyboard.press('Enter');
      await hashIs('#inbox');
      assert.equal(await focused(matchedHeading), true);
      assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
      assert.equal(await link.getAttribute('href'), entry.sourceUrl);
      await page.goBack();
      await hashIs('#planner');
      assert.equal(await findInInbox.isVisible(), true);
      assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], selectedDraft);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    assert.equal(await context.pages().length, 1, 'Looking up this source must never open Canvas.');
    await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    const inboxSearch = panel.getByRole('searchbox', { name: 'Find in loaded Inbox updates', exact: true });
    await inboxSearch.fill('Synthetic filter that excludes the receipt');
    assert.equal(await matchedHeading.count(), 0);
    await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await findInInbox.press('Enter');
    assert.equal(await focused(findInInbox), true);
    assert.equal(new URL(page.url()).hash, '#planner');
    await deadline.getByText('No unique visible Inbox update for this exact source link. Inbox filters were not changed.',
      { exact: true }).waitFor();
    assert.equal(await inboxSearch.inputValue(), 'Synthetic filter that excludes the receipt');
    await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    await panel.getByRole('button', { name: 'Clear Inbox search', exact: true }).press('Enter');
    assert.equal(await matchedHeading.isVisible(), true);
    assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
    assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], selectedDraft);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await nav.getByRole('link', { name: 'Goals', exact: true }).press('Enter');
    await hashIs('#school-goal');
    assert.equal(await focused(goals), true);
    const draftTime = goals.getByLabel('Check time', { exact: true });
    await draftTime.fill('13:15');
    await goals.getByRole('button', { name: 'Review weekday schedule', exact: true }).press('Enter');
    const review = goals.getByRole('region', { name: 'Review weekday schedule', exact: true });
    const schedule = review.locator('#goal-review-schedule');
    assert.match(await schedule.textContent(), /13:15/);
    const reviewed = await schedule.textContent();
    await goals.getByRole('link', { name: 'View Canvas check history', exact: true }).press('Enter');
    await hashIs('#activity');
    assert.equal(await focused(activity), true);
    assert.equal(await history.getByRole('listitem').count(), 3);
    await canvasFilter.press('Home');
    await canvasFilter.press('ArrowDown');
    assert.equal(await canvasFilter.inputValue(), 'updated');
    assert.equal(await history.getByRole('listitem').count(), 1);
    const filtered = await history.textContent();
    const recent = await page.locator('#desk-recent-checks-items').textContent();
    assert.equal(await viewInbox.getAttribute('href'), '#inbox');

    for (const zoom of [100, 200]) {
      await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, zoom);
      await viewInbox.evaluate(link => link.scrollIntoView({ block: 'center', inline: 'start' }));
      assert.equal(await viewInbox.evaluate(el => {
        const text = document.createRange();
        text.selectNodeContents(el);
        const boxes = [...text.getClientRects()];
        return boxes.length > 0 && boxes.every(box => box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
          el.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)));
      }), true, 'Each wrapped line of the real Activity link fits and is clickable');
      await refreshActivity.focus();
      await page.keyboard.press('Tab');
      assert.equal(await focused(canvasFilter), true, 'Tab from Refresh activity must reach the Canvas filter directly');
      await page.keyboard.press('Tab');
      assert.equal(await focused(viewInbox), true, 'Next Tab should reach the contextual Inbox link');
      await page.keyboard.press('Enter');
      await hashIs('#inbox');
      assert.equal(await focused(panel), true);
      assert.equal(await row.getByRole('heading', { name: entry.title, exact: true }).isVisible(), true);
      assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
      assert.equal(await link.getAttribute('href'), entry.sourceUrl);
      await page.goBack();
      await hashIs('#activity');
      assert.equal(await canvasFilter.inputValue(), 'updated');
      assert.equal(await history.textContent(), filtered);
    }
    await activity.getByRole('link', { name: 'Back to Canvas schedule', exact: true }).press('Enter');
    await hashIs('#school-goal');
    assert.equal(await focused(goals), true);
    assert.equal(await draftTime.inputValue(), '13:15');
    assert.equal(await review.isVisible(), true);
    assert.equal(await schedule.textContent(), reviewed);
    assert.equal(await page.locator('#desk-recent-checks-items').textContent(), recent);

    assert.equal(await todaySchedule.getAttribute('href'), '#school-goal');
    assert.equal(await todayHistory.getAttribute('href'), '#activity');
    const seenDraft = [await draftTitle.inputValue(), await draftDate.inputValue()];
    const openToday = async () => {
      await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
      await hashIs('#planner');
      await refreshToday.focus();
      await page.keyboard.press('Tab');
      assert.equal(await focused(todaySchedule), true);
    };
    const fits = anchor => anchor.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      const boxes = [...text.getClientRects()];
      return boxes.length > 0 && boxes.every(box => box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
        element.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2)));
    });
    try {
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await openToday();
        await todaySchedule.evaluate(anchor => anchor.scrollIntoView({ block: 'center' }));
        assert.equal(await fits(todaySchedule), true);
        assert.equal(await todaySchedule.evaluate(anchor => anchor.matches(':focus-visible')), true);
        await page.keyboard.press('Enter');
        await hashIs('#school-goal');
        assert.equal(await focused(goals), true);
        assert.equal(await review.isVisible(), true);
        assert.equal(await schedule.textContent(), reviewed);
        await openToday();
        await page.keyboard.press('Tab');
        assert.equal(await focused(todayHistory), true);
        await todayHistory.evaluate(anchor => anchor.scrollIntoView({ block: 'center' }));
        assert.equal(await fits(todayHistory), true);
        await page.keyboard.press('Enter');
        await hashIs('#activity');
        assert.equal(await focused(activity), true);
        assert.equal(await canvasFilter.inputValue(), 'updated');
        assert.equal(await history.textContent(), filtered);
        assert.equal(await page.locator('#desk-recent-checks-items').textContent(), recent);
        assert.deepEqual([await draftTitle.inputValue(), await draftDate.inputValue()], seenDraft);
        assert.equal(await todayLink.getAttribute('href'), entry.sourceUrl);
      }
    } finally {
      await page.emulateMedia({ colorScheme: 'light' });
      await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    }

    const staleTodayLink = await todaySchedule.elementHandle();
    assert.ok(staleTodayLink);
    const lockedLocation = page.url();
    const connectionHandoff = page.locator('#canvas-goal-next');
    assert.equal(await connectionHandoff.getAttribute('hidden'), null);
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await connectionHandoff.isVisible(), false);
    assert.notEqual(await connectionHandoff.getAttribute('hidden'), null);
    assert.equal(await panel.isVisible(), false);
    assert.equal(await viewInbox.isVisible(), false);
    assert.equal(await review.isVisible(), false);
    assert.equal(await today.isVisible(), false);
    assert.equal(await todayLinks.count(), 0);
    await staleTodayLink.evaluate(anchor => anchor.click());
    await staleTodayLink.dispose();
    assert.equal(page.url(), lockedLocation);
    assert.equal(await deadlines.textContent(), '');
    await activeCopy.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await activeCopy.dispose();
    await activeInboxJump.dispatchEvent('click');
    await activeInboxJump.dispose();
    assert.equal(page.url(), lockedLocation);
    assert.equal(await page.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await today.locator('#today-canvas-freshness').textContent(), '');
    assert.equal(await history.textContent(), '');
    assert.deepEqual(await page.evaluate(() => globalThis.activityRouteIO), []);
    assert.deepEqual(routeAttempts, []);
    assert.deepEqual(requests, beforeRoutes);
    assert.equal(await items.textContent(), '');
    assert.deepEqual(requests.filter(([, path]) => path === inboxPath), [['GET', inboxPath, '']]);
    assert.deepEqual(requests.filter(([method]) => method !== 'GET'), [['POST', '/api/owner/login', '']]);
    assert.equal(blocked, 0);
    assert.equal(errors, 0);
    await context.close();
    await witnessRefusedInboxJump(browser, expected, movedDeadline);
  } finally { await browser.close(); }
}

async function witnessRefusedInboxJump(browser, expected, movedDeadline) {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
    locale: 'en-US', viewport: { width: 320, height: 780 } });
  const entry = expected.entries[0];
  const differentSource = new URL(entry.sourceUrl);
  differentSource.hash = '#assignment_99999999999999999999';
  const sameDayOffset = entry.canvasCheckScheduledAt % 86_400_000 >= 60_000 ? -60_000 : 60_000;
  const adjacentAt = entry.canvasCheckScheduledAt + sameDayOffset;
  assert.equal(new Date(adjacentAt).toISOString().slice(0, 10),
    new Date(entry.canvasCheckScheduledAt).toISOString().slice(0, 10));
  const decoy = { ...entry, id: 'synthetic-same-title', sourceUrl: differentSource.href, canvasCheckScheduledAt: adjacentAt };
  const duplicate = { ...entry, id: 'synthetic-same-link', title: 'Synthetic other receipt from the same link' };
  let fixture = { entries: [decoy], nextBefore: null };
  let unavailable = false;
  let activityUnavailable = false;
  let measure = false;
  const activity = [];
  const blocked = [];
  try {
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (measure) activity.push(method);
      if (browserTriedLocalData(request) || url.origin !== origin ||
          !(method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login' && !url.search))) {
        blocked.push(method);
        return route.abort();
      }
      if (url.pathname === inboxPath) {
        assert.equal(url.search, '');
        return unavailable ? route.fulfill({ status: 503 }) : route.fulfill({ json: fixture });
      }
      if (url.pathname === activityPath && activityUnavailable) return route.fulfill({ status: 503 });
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(origin);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    const owner = page.getByLabel('Owner access token');
    await owner.evaluate((input, testToken) => { input.value = testToken; }, token);
    const startReads = ['/api/owner/connections/canvas', goalPath, activityPath, todayPath, inboxPath].map(async path => {
      const response = await page.waitForResponse(origin + path);
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startReads, page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter')]);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await page.getByText('No drafts yet. Add a deadline to get started.', { exact: true }).waitFor();
    await page.evaluate(() => {
      globalThis.refusedLookupTransactions = 0;
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        globalThis.refusedLookupTransactions++;
        return transaction.apply(this, args);
      };
    });
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const inbox = page.locator('#inbox');
    const refresh = inbox.getByRole('button', { name: 'Refresh inbox', exact: true });
    const find = page.getByRole('button', { name: `Find in Inbox: ${movedDeadline.title}`, exact: true });
    const exactHeading = inbox.getByRole('heading', { name: entry.title, exact: true });
    const caseLabel = 'No unique visible Inbox update for this exact source link. Inbox filters were not changed.';
    const activityPanel = page.locator('#activity');
    const findUpdate = activityPanel.getByRole('button', { name: /^Find update in Inbox for the Canvas check scheduled / });
    const activityFailure = 'No unique visible update in the loaded Inbox for this check. Inbox filters were not changed.';
    const exactNotice = inbox.getByRole('listitem').filter({
      has: page.locator(`time[data-inbox-canvas-check][datetime="${new Date(entry.canvasCheckScheduledAt).toISOString()}"]`),
    }).getByRole('heading', { name: entry.title, exact: true });
    async function openActivityOffline() {
      await nav.getByRole('link', { name: 'Activity', exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === '#activity');
      await context.setOffline(true);
      await page.getByText('Browser offline', { exact: true }).waitFor();
      measure = true;
    }
    async function finishActivityAttempt() {
      assert.deepEqual(activity, []);
      assert.equal(await page.evaluate(() => globalThis.refusedLookupTransactions), 0);
      assert.equal(await context.pages().length, 1);
      measure = false;
      await context.setOffline(false);
      await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    }
    async function refuseFromActivity() {
      const filter = activityPanel.getByLabel('Filter scheduled checks', { exact: true });
      await filter.selectOption('problems');
      await filter.selectOption('all'); // Retire prior feedback so each refusal is observed afresh.
      await openActivityOffline();
      await findUpdate.press('Enter');
      await activityPanel.getByText(activityFailure, { exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, '#activity');
      assert.equal(await findUpdate.evaluate(button => document.activeElement === button), true);
      await finishActivityAttempt();
    }
    async function refuse() {
      await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
      assert.equal(new URL(page.url()).hash, '#planner');
      await context.setOffline(true);
      await page.getByText('Browser offline', { exact: true }).waitFor();
      measure = true;
      await find.press('Enter');
      await page.locator('#canvas-today').getByText(caseLabel, { exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, '#planner');
      assert.equal(await find.evaluate(button => document.activeElement === button), true);
      assert.deepEqual(activity, []);
      assert.equal(await page.evaluate(() => globalThis.refusedLookupTransactions), 0);
      assert.equal(await context.pages().length, 1);
      measure = false;
      await context.setOffline(false);
      await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    }
    await exactHeading.waitFor();
    assert.equal(await inbox.getByRole('link', { name: 'Open in Canvas' }).getAttribute('href'), differentSource.href);
    await refuse(); // The title alone must not select the different assignment.
    await refuseFromActivity(); // Same title, same recorded time, and an adjacent check do not match.

    fixture = { entries: [decoy, entry], nextBefore: null };
    await refresh.press('Enter');
    await exactNotice.waitFor();
    await openActivityOffline();
    await findUpdate.press('Enter');
    await page.waitForURL(url => url.hash === '#inbox');
    assert.equal(await exactNotice.evaluate(heading => document.activeElement === heading), true);
    assert.equal(await inbox.getByText('Unread', { exact: true }).count(), 2);
    await finishActivityAttempt();

    const search = inbox.getByRole('searchbox', { name: 'Find in loaded Inbox updates', exact: true });
    await search.fill('synthetic unrelated search');
    assert.equal(await exactNotice.count(), 0);
    await refuseFromActivity();
    assert.equal(await search.inputValue(), 'synthetic unrelated search');
    await search.fill('');

    fixture = { entries: [entry, duplicate], nextBefore: null };
    await refresh.press('Enter');
    await inbox.getByRole('heading', { name: duplicate.title, exact: true }).waitFor();
    await search.fill(entry.title);
    assert.equal(await exactHeading.count(), 1);
    assert.equal(await inbox.getByRole('heading', { name: duplicate.title, exact: true }).count(), 0);
    await refuse(); // Even a filtered-out duplicate makes the exact source ambiguous.
    await refuseFromActivity(); // A filtered-out second notice for the same occurrence also makes the jump ambiguous.
    assert.equal(await search.inputValue(), entry.title);

    fixture = { entries: [entry], nextBefore: null };
    await refresh.press('Enter');
    await exactHeading.waitFor();
    await page.waitForFunction(() => !document.querySelector('#inbox-refresh').disabled);
    unavailable = true;
    await refresh.press('Enter');
    await inbox.getByText('Could not load updates. Try Refresh inbox.', { exact: true }).waitFor();
    assert.equal(await exactHeading.count(), 1);
    await refuse(); // A retained row after a failed refresh is not an available projection.
    await refuseFromActivity();
    assert.equal(await inbox.getByText('Unread', { exact: true }).isVisible(), true);

    unavailable = false;
    await refresh.press('Enter');
    await inbox.getByRole('button', { name: 'Refresh inbox', exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#inbox-refresh').disabled);
    activityUnavailable = true;
    await activityPanel.getByRole('button', { name: 'Refresh activity', exact: true }).press('Enter');
    await activityPanel.getByText('Could not refresh calendar checks. The last loaded results are still shown.',
      { exact: true }).waitFor();
    await refuseFromActivity(); // Source must be current even when the destination notice is current.
    assert.deepEqual(blocked, []);
  } finally { await context.close(); }
}

async function witnessScheduledReceiptReadState(db, receipt, movedDeadline, movedAt) {
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
    headless: true, timeout: 20_000 });
  const loginPath = '/api/owner/login';
  const logoutPath = '/api/owner/logout';
  const ownerReads = new Set(['/api/health', '/api/owner/session', '/api/owner/connections/canvas',
    goalPath, todayPath, inboxPath, activityPath]);
  const posts = [];
  const blocked = [];
  const errors = [];
  const inboxRows = db.prepare('SELECT id, run_id, title, source_url, created_at, read_at FROM inbox_items');
  const runs = db.prepare('SELECT id, scheduled_at, status, summary FROM run_history ORDER BY scheduled_at');
  const sessions = db.prepare('SELECT count(*) AS n FROM owner_sessions');
  const before = runs.all();
  const otherSessions = sessions.get().n;
  let expectedRead = true;
  let phase = 'opening disposable owner view';
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: 320, height: 780 } });
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const path = url.pathname;
      const allowed = method === 'GET' && (!path.startsWith('/api/') || ownerReads.has(path)) &&
        !path.startsWith('/cdn-cgi/') || method === 'POST' && [loginPath, logoutPath, inboxPath].includes(path);
      if (browserTriedLocalData(request) || url.origin !== origin || url.search || !allowed) {
        blocked.push(method);
        return route.abort();
      }
      if (method === 'POST') {
        if (path === inboxPath) {
          assert.deepEqual(request.postDataJSON(), { id: receipt.id, read: expectedRead });
        }
        posts.push(path);
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.name));
    const rows = page.locator('#inbox-items > li');
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const expectReply = (path, method) => page.waitForResponse(response =>
      response.url() === origin + path && response.request().method() === method);
    const assertRehearsal = response => {
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['x-symind-mode'], 'synthetic-rehearsal');
    };
    const jsonReply = async response => {
      assertRehearsal(response);
      return response.json();
    };
    const signIn = async (readAt) => {
      const signedIn = expectReply(loginPath, 'POST');
      const inbox = expectReply(inboxPath, 'GET');
      const today = expectReply(todayPath, 'GET');
      await page.getByLabel('Owner access token').evaluate((input, value) => { input.value = value; }, token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      phase = 'reading synthetic sign-in response';
      assertRehearsal(await signedIn);
      await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
      assert.equal(sessions.get().n, otherSessions + 1);
      phase = 'reading authorized Inbox and Today projections';
      const entries = (await jsonReply(await inbox)).entries;
      assert.deepEqual(entries, [{
        id: receipt.id, title: receipt.title, createdAt: receipt.created_at, sourceUrl: receipt.source_url, readAt,
        canvasCheckScheduledAt: movedAt,
      }]);
      const projection = await jsonReply(await today);
      assert.equal(projection.schedule, 'armed');
      assert.deepEqual(projection.deadlines.find(item => item.sourceUrl === receipt.source_url), movedDeadline);
      phase = 'opening the exact source-linked Inbox row';
      await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
      await rows.getByText(readAt === null ? 'Unread' : 'Read', { exact: true }).waitFor();
      assert.equal(await rows.count(), 1);
      assert.equal(await rows.getByRole('heading').textContent(), receipt.title);
      assert.equal(await rows.getByRole('link', { name: 'Open in Canvas', exact: true }).getAttribute('href'), receipt.source_url);
    };
    const signOut = async () => {
      phase = 'signing out of the receipt witness';
      const closed = expectReply(logoutPath, 'POST');
      await page.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
      assertRehearsal(await closed);
      await page.getByText('Signed out.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
      assert.equal(sessions.get().n, otherSessions);
    };
    const mark = async read => {
      phase = read ? 'marking the exact receipt read' : 'restoring the earlier unread fixture';
      expectedRead = read;
      const reply = expectReply(inboxPath, 'POST');
      await rows.getByRole('button', { name: read ? 'Mark read' : 'Mark unread', exact: true }).press('Enter');
      assertRehearsal(await reply);
      await page.getByText(read ? 'Update marked read.' : 'Update marked unread.', { exact: true }).waitFor();
      const entry = inboxRows.get();
      assert.equal(entry.id, receipt.id);
      return entry.read_at;
    };

    await page.goto(origin);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    await signIn(null);
    const readAt = await mark(true);
    assert(Number.isSafeInteger(readAt) && readAt >= receipt.created_at);
    const acknowledged = { ...receipt, read_at: readAt };
    assert.deepEqual(inboxRows.all().map(row => ({ ...row })), [acknowledged]);
    await signOut();

    // Only the existing disposable time helper changes the fixture's due slot.
    // Never write acknowledgement state or run receipts through direct SQLite.
    const quietAt = switchAt + 4 * quarter;
    assert(quietAt <= Date.now());
    phase = 'running the quiet scheduled update and replay';
    await trigger(movedAt);
    await runAt(quietAt, 'no_change');
    await trigger(quietAt);
    assert.equal(sessions.get().n, otherSessions);
    assert.deepEqual(inboxRows.all().map(row => ({ ...row })), [acknowledged]);

    await signIn(readAt);
    const after = runs.all();
    assert.deepEqual(after.slice(0, -1), before);
    assert.deepEqual({ ...after.at(-1) }, {
      id: 'canvas-school-day-' + quietAt, scheduled_at: quietAt, status: 'completed', summary: 'no_change',
    });
    assert.equal(await mark(false), null);
    assert.deepEqual(inboxRows.all(), [receipt]);
    await signOut();
    assert.deepEqual(posts, [loginPath, inboxPath, logoutPath, loginPath, inboxPath, logoutPath]);
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    console.log('Local scheduled Inbox: explicit read acknowledgement survived sign-out, a quiet check and replays; the same receipt, source and moved due date returned on sign-in.');
  } catch (error) {
    console.error('Scheduled Inbox acknowledgement stopped during ' + phase);
    throw error;
  } finally { await browser.close(); }
}

async function witnessDisconnectWithReceivedSnapshot(db, previous) {
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
    headless: true, timeout: 20_000 });
  const connection = '/api/owner/connections/canvas';
  const login = '/api/owner/login';
  const changes = [];
  const denied = [];
  const errors = [];
  const graph = () => ({
    connection: { ...db.prepare("SELECT enabled, config_revision, encrypted_config FROM connections WHERE id = 'canvas-pilot'").get() },
    goal: { ...db.prepare("SELECT status, next_run_at, revision FROM goals WHERE id = 'canvas-school-day'").get() },
    cache: db.prepare('SELECT count(*) AS n FROM canvas_working_cache').get().n,
    inbox: db.prepare('SELECT * FROM inbox_items ORDER BY id').all(),
    activity: db.prepare('SELECT * FROM run_history ORDER BY id').all(),
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: 320, height: 780 } });
    await context.route('**/*', route => {
      const request = route.request();
      if (browserTriedLocalData(request)) return route.abort();
      const url = new URL(request.url());
      if (url.origin === origin && (request.method() === 'GET' ||
          (request.method() === 'POST' && [login, connection].includes(url.pathname)))) return route.continue();
      denied.push(request.method());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.name));
    await page.addInitScript(path => {
      const original = window.fetch;
      const probe = { armed: false, release: null, returned: false, snapshot: null, storage: [] };
      globalThis.disconnectProbe = probe;
      window.fetch = async (...args) => {
        const hold = args[0] === path && probe.armed;
        if (hold) probe.armed = false;
        const response = await original(...args);
        if (hold) {
          // Chrome has already fetched the genuine Worker body. Pause only
          // its delivery to the old UI task, even if its controller is aborted.
          const json = response.json.bind(response);
          response.json = async () => {
            const received = await json();
            probe.snapshot = received;
            await new Promise(resolve => { probe.release = resolve; });
            probe.returned = true;
            return received;
          };
        }
        return response;
      };
    }, todayPath);
    await page.goto(origin);
    const bootstrap = [connection, goalPath, todayPath, inboxPath, activityPath].map(path => page.waitForResponse(origin + path));
    await page.getByLabel('Owner access token').evaluate((input, synthetic) => { input.value = synthetic; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    for (const response of await Promise.all(bootstrap)) {
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    }
    await page.locator('#draft-form fieldset:enabled').waitFor();
    const title = page.locator('#draft-form [name=title]');
    await title.fill('Synthetic unsent draft survives Disconnect');
    const today = page.getByRole('region', { name: 'Canvas deadlines', exact: true });
    const pageBody = page.locator('#today-canvas-deadlines');
    const original = pageBody.getByRole('link', { name: 'Open in Canvas', exact: true });
    assert.ok((await original.evaluateAll(nodes => nodes.map(node => node.href))).includes(previous.sourceUrl));
    const inbox = page.locator('#inbox-items');
    const activity = page.locator('#activity-items');
    const retained = [await inbox.innerHTML(), await activity.innerHTML()];
    assert.ok(retained[0].includes('Deadline moved:') && retained[1].includes('No deadline changes'));
    const before = graph();
    assert.equal(before.cache, 1);
    assert.equal(before.goal.status, 'active');
    assert.equal(before.inbox[0].read_at, null);

    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      changes.push(`${request.method()} ${path}`);
      if (request.method() === 'POST') assert.deepEqual(request.postDataJSON(), { action: 'remove' });
    });
    await page.evaluate(() => {
      const probe = globalThis.disconnectProbe;
      const transaction = IDBDatabase.prototype.transaction;
      const open = IDBFactory.prototype.open;
      IDBDatabase.prototype.transaction = function (...args) {
        probe.storage.push('transaction'); return transaction.apply(this, args);
      };
      IDBFactory.prototype.open = function (...args) {
        probe.storage.push('open'); return open.apply(this, args);
      };
      probe.armed = true;
    });
    await today.getByRole('button', { name: 'Refresh from Symind', exact: true }).press('Enter');
    await page.waitForFunction(() => typeof globalThis.disconnectProbe.release === 'function');
    const response = await page.evaluate(() => globalThis.disconnectProbe.snapshot);
    assert.deepEqual(response.deadlines.find(row => row.title === previous.title), previous);
    assert.ok(response.lastSuccess > 0);
    assert.deepEqual(changes, [`GET ${todayPath}`]);

    const disconnected = page.waitForResponse(res => res.url() === origin + todayPath && res.request().method() === 'GET');
    let prompt = '';
    page.once('dialog', dialog => { prompt = dialog.message(); return dialog.accept(); });
    await page.getByRole('button', { name: 'Disconnect Canvas', exact: true }).press('Enter');
    assert.match(prompt, /Disconnect Canvas from Symind\?/);
    const fresh = await disconnected;
    assert.equal(fresh.status(), 200);
    assert.equal(fresh.headers()['x-symind-mode'], 'synthetic-rehearsal');
    const snapshot = await fresh.json();
    assert.equal(snapshot.state, 'disconnected');
    assert.equal(snapshot.lastSuccess, null);
    assert.deepEqual(snapshot.deadlines, []);
    const cleared = today.getByText('No Canvas feed connected. Add one in Connections.', { exact: true });
    await cleared.waitFor();
    await page.getByText(/^Canvas disconnected\. Synced deadlines were cleared from Today/).waitFor();
    await page.evaluate(() => globalThis.disconnectProbe.release());
    await page.waitForFunction(() => globalThis.disconnectProbe.returned);

    // The stale result cannot add old affordances back to the still-signed-in tab.
    assert.equal(await cleared.isVisible(), true);
    assert.equal(await pageBody.textContent(), '');
    assert.equal(await today.locator('#today-canvas-freshness').textContent(), '');
    assert.equal(await today.locator('[data-canvas-draft]').count(), 0);
    assert.equal(await today.getByRole('link').count(), 0);
    assert.equal(await title.inputValue(), 'Synthetic unsent draft survives Disconnect');
    assert.deepEqual([await inbox.innerHTML(), await activity.innerHTML()], retained);
    assert.deepEqual(graph(), {
      ...before,
      connection: { enabled: 0, config_revision: before.connection.config_revision + 1, encrypted_config: null },
      goal: { status: 'paused', next_run_at: null, revision: before.goal.revision + 1 },
      cache: 0,
    });
    assert.deepEqual(changes.toSorted(), [`GET ${connection}`, `GET ${goalPath}`, `GET ${todayPath}`,
      `GET ${todayPath}`, `POST ${connection}`].toSorted());
    assert.deepEqual(await page.evaluate(() => globalThis.disconnectProbe.storage), []);
    assert.deepEqual(denied, []);
    assert.deepEqual(errors, []);
    console.log('Local scheduled Canvas: actual old Today body released after explicit Disconnect did not resurrect deadlines, links or copy actions; history, Inbox and unsent draft stayed intact.');
  } finally {
    await browser.close();
  }
}

const chemistryFrom = json => json.deadlines.find(row => row.title.startsWith('Synthetic chemistry notes'));
try {
  const expiredAt = switchAt - 40 * 86_400_000;
  db.prepare(`INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary)
    VALUES ('synthetic-expired-quiet', 'canvas-school-day', 1, ?, 'completed', ?, ?, 'no_change')`)
    .run(expiredAt, expiredAt, expiredAt);
  localBrowser.assertStopped();
  await runAt(switchAt - quarter, 'baseline');
  const expiredRow = db.prepare("SELECT id FROM run_history WHERE id = 'synthetic-expired-quiet'");
  for (let attempt = 0; attempt < 100 && expiredRow.get(); attempt++) await delay(100);
  assert.equal(expiredRow.get(), undefined, 'Real local Workflow must prune the expired quiet summary.');
  console.log('Local Canvas housekeeping pruned only expired quiet history through D1.');
  const before = await json(todayPath);
  assert.equal(before.deadlines.length, 48);
  assert.equal((await json(inboxPath)).entries.length, 0);
  const baseline = chemistryFrom(before);
  assert.equal(baseline.due.kind, 'date');

  const sessions = db.prepare('SELECT count(*) AS n FROM owner_sessions');
  assert.equal(sessions.get().n, 1);
  assert.deepEqual(await json('/api/owner/logout', {}), { authenticated: false });
  // Keep sending the old cookie only to prove that the server really revoked it.
  assert.equal((await request(todayPath)).status, 401);
  assert.equal((await request(inboxPath)).status, 401);
  cookie = '';
  assert.equal(sessions.get().n, 0);

  const movedAt = switchAt + quarter;
  setDue(movedAt);
  const goal = db.prepare("SELECT status, revision, next_run_at FROM goals WHERE id = 'canvas-school-day'");
  const beforeDue = () => ({
    goal: goal.get(),
    runs: db.prepare('SELECT * FROM run_history ORDER BY id').all(),
    inbox: db.prepare('SELECT * FROM inbox_items ORDER BY id').all(),
    cache: db.prepare('SELECT * FROM canvas_working_cache ORDER BY connection_id').all(),
    sessions: sessions.get().n,
  });
  const stillWaiting = beforeDue();
  assert.equal(stillWaiting.goal.status, 'active');
  assert.equal(stillWaiting.goal.next_run_at, movedAt);
  assert.equal(stillWaiting.sessions, 0);
  assert.equal(stillWaiting.runs.length, 1);
  assert.equal(stillWaiting.cache.length, 1);
  assert.deepEqual(stillWaiting.inbox, []);
  localBrowser.assertStopped();
  // The fixture changes at switchAt, but this Cron tick is one quarter early.
  // Even though CI's wall clock is later, the scheduled tick must govern eligibility.
  await trigger(switchAt);
  localBrowser.assertStopped();
  assert.deepEqual(beforeDue(), stillWaiting, 'An early local Cron must not claim, publish or change the due occurrence.');
  console.log('Local Workerd left the armed synthetic occurrence and prior snapshot unchanged one Cron tick before due.');
  // Do not reset next_run_at: the now-due Cron must consume the same occurrence.
  await expectRunAt(movedAt, 'deadline_moved');
  await trigger(movedAt);
  await runAt(switchAt + 2 * quarter, 'no_change');
  localBrowser.assertStopped();
  assert.equal(sessions.get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM run_history').get().n, 3);
  const expectedDate = new Date(Date.parse(baseline.due.value) + 86_400_000).toISOString().slice(0, 10);
  const expectedSource = new URL(baseline.sourceUrl);
  assert.equal(expectedSource.origin, REHEARSAL_ORIGIN);
  expectedSource.searchParams.set('month', expectedDate.slice(5, 7));
  expectedSource.searchParams.set('year', expectedDate.slice(0, 4));
  const items = db.prepare(`
    SELECT i.title, i.source_url, r.scheduled_at
    FROM inbox_items i JOIN run_history r ON r.id = i.run_id
  `).all();
  assert.deepEqual(items.map(row => ({ ...row })), [{
    title: 'Deadline moved: ' + baseline.title, source_url: expectedSource.href, scheduled_at: movedAt,
  }]);
  console.log('Local Workerd completed the synthetic Cron with the owner Chromium process exited and no owner session; one source-linked change survived replay and a quiet check.');
  assertD1HasNoLocalMarker(db);
  await localBrowser.verifyLocal();
  await localArchive.verify();
  await witnessPausedOccurrence(db, switchAt + 3 * quarter, expectedSource.href);

  await login();
  const after = chemistryFrom(await json(todayPath));
  assert.deepEqual(after.due, { kind: 'date', value: expectedDate });
  assert.equal(after.sourceUrl, expectedSource.href);
  const inbox = await json(inboxPath);
  assert.equal(inbox.entries.length, 1);
  assert.equal(inbox.entries[0].title, items[0].title);
  assert.equal(inbox.entries[0].sourceUrl, after.sourceUrl);
  assert.equal(inbox.entries[0].canvasCheckScheduledAt, movedAt);
  const activity = (await json(activityPath)).entries;
  assert.deepEqual(activity.map(row => row.outcome), ['quiet', 'updated', 'baseline']);
  assert.deepEqual(activity.map(row => row.scheduledAt),
    [switchAt + 2 * quarter, switchAt + quarter, switchAt - quarter]);
  assert(activity.every(row => Number.isSafeInteger(row.finishedAt)));
  console.log('Rehearsal Activity: baseline, deadline change and quiet check are visible in order.');
  const inboxState = db.prepare('SELECT id, run_id, title, source_url, created_at, read_at FROM inbox_items');
  const receipt = inboxState.get();
  assert.equal(inbox.entries[0].id, receipt.id);
  assert.equal(receipt.read_at, null);
  await witnessScheduledPlanner(inbox, after);
  assert.deepEqual(inboxState.all(), [receipt]);
  console.log('Offline Inbox lookup: exact scheduled source link, existing filters/unread/draft preserved, no I/O; same title, ambiguity, stale refresh and Lock refused.');
  console.log('Real browser Today and Inbox showed the moved date and one linked unread receipt. Date-only and confirmed timed-to-date drafts worked offline; stale and dirty copy attempts were refused, and locking cleared the draft without saving or changing the receipt.');
  await witnessScheduledReceiptReadState(db, receipt, after, movedAt);
  await witnessDisconnectWithReceivedSnapshot(db, after);
  assert.deepEqual(inboxState.all(), [receipt]);
  assert.equal(rejectedForLocalData, 0, 'The browser tried to send a private-local canary.');
  assertD1HasNoLocalMarker(db);
  console.log('Local storage boundary: the same scratch profile reopened the exact local deadline under a fresh Chromium process; the SQLite note also stayed readable, and neither canary reached rehearsal requests or D1.');
  console.log('Enabled synthetic rehearsal: real local Cron, Workflow and D1 produced exactly one linked deadline move.');
} finally { await closeFixtures(); }
