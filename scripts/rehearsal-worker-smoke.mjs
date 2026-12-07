import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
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

function request(path, data) {
  const headers = new Headers(cookie ? { Cookie: cookie } : undefined);
  if (data) {
    headers.set('Origin', origin);
    headers.set('Content-Type', 'application/json');
  }
  return fetch(origin + path, { headers, method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined });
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

const health = await json('/api/health');
assert.equal(health.service, 'symind');
assert.equal((await request(todayPath)).status, 401);
assert.equal((await request(inboxPath)).status, 401);
assert.equal((await request(activityPath)).status, 401);
await login();
assert.equal((await request('/api/owner/connections/canvas', {
  action: 'save', url: 'https://other-fixture.instructure.com/feeds/calendars/synthetic-only_123456.ics',
})).status, 400);
assert.deepEqual(await json('/api/owner/connections/canvas', { action: 'save', url: REHEARSAL_FEED }), { saved: true });
assert.equal((await json(goalPath, { action: 'save', localTime: '12:00', timeZone: 'UTC' })).dispatchEnabled, true);

const files = await readdir(state, { recursive: true });
const file = files.find(name => name.includes('d1/') && name.endsWith('.sqlite') && basename(name) !== 'metadata.sqlite');
assert(file, 'Disposable SQLite backing for D1 was not found.');
const db = new DatabaseSync(join(state, file));
db.exec('PRAGMA busy_timeout = 5000');
// The real weekday schedule is tested separately. On any CI weekday or
// weekend, move only the clock of this one local synthetic goal, not the Worker.
const setDue = at => assert.equal(db.prepare(
  "UPDATE goals SET next_run_at = ? WHERE id = 'canvas-school-day' AND status = 'active'",
).run(at).changes, 1);

const expiredAt = switchAt - 40 * 86_400_000;
db.prepare(`INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary)
  VALUES ('synthetic-expired-quiet', 'canvas-school-day', 1, ?, 'completed', ?, ?, 'no_change')`)
  .run(expiredAt, expiredAt, expiredAt);

async function trigger(at) {
  const query = new URLSearchParams({ format: 'json', cron: '*/15 * * * *', time: String(at) });
  const response = await fetch(`${origin}/cdn-cgi/local/scheduled?${query}`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.outcome, 'ok', JSON.stringify(result));
}

async function runAt(at, expected) {
  setDue(at);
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

async function witnessScheduledInbox(expected) {
  const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chrome' }),
    headless: true, timeout: 20_000 });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: 320, height: 780 } });
    const allowed = (url, method) => url.origin === origin && url.username === '' && url.password === '' &&
      (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login' && !url.search));
    const entry = expected.entries[0];
    assert.equal(allowed(new URL(origin), 'GET'), true);
    assert.equal(allowed(new URL(entry.sourceUrl), 'GET'), false, 'Do not visit the source link.');
    assert.equal(allowed(new URL('http://127.0.0.1:8792/'), 'GET'), false);
    assert.equal(allowed(new URL(origin + inboxPath), 'POST'), false);
    const requests = [];
    let blocked = 0;
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (!allowed(url, method)) {
        blocked++;
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) requests.push([method, url.pathname, url.search]);
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    let errors = 0;
    page.on('pageerror', () => errors++);
    await page.goto(origin);
    const panel = page.getByRole('region', { name: 'Inbox', exact: true });
    const items = page.locator('#inbox-items');
    await page.getByText('Worker connected', { exact: true }).waitFor();
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await panel.isVisible(), false);
    assert.equal(await items.textContent(), '');
    assert.equal(requests.some(([, path]) => path === inboxPath), false);

    // Set only the synthetic password field without including it in Playwright fill diagnostics.
    await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
    const loaded = page.waitForResponse(response => response.url() === origin + inboxPath &&
      response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    const response = await loaded;
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['x-symind-mode'], 'synthetic-rehearsal');
    assert.deepEqual(await response.json(), expected);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await page.getByRole('navigation', { name: 'Study desk', exact: true })
      .getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    assert.equal(new URL(page.url()).hash, '#inbox');
    assert.equal(await panel.evaluate(el => el === document.activeElement), true);
    const row = items.getByRole('listitem');
    await row.getByRole('heading', { name: entry.title, exact: true }).waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.getByText('Unread', { exact: true }).isVisible(), true);
    assert.equal(await row.locator('time').getAttribute('datetime'), new Date(entry.createdAt).toISOString());
    const link = row.getByRole('link', { name: 'Open in Canvas', exact: true });
    assert.equal(await link.getAttribute('href'), entry.sourceUrl);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');

    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await panel.isVisible(), false);
    assert.equal(await items.textContent(), '');
    assert.deepEqual(requests.filter(([, path]) => path === inboxPath), [['GET', inboxPath, '']]);
    assert.deepEqual(requests.filter(([method]) => method !== 'GET'), [['POST', '/api/owner/login', '']]);
    assert.equal(blocked, 0);
    assert.equal(errors, 0);
  } finally { await browser.close(); }
}

const chemistryFrom = json => json.deadlines.find(row => row.title.startsWith('Synthetic chemistry notes'));
try {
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
  await runAt(movedAt, 'deadline_moved');
  await trigger(movedAt);
  await runAt(switchAt + 2 * quarter, 'no_change');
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
  console.log('Local synthetic Cron completed with no owner session; exactly one source-linked change survived replay and a quiet check.');

  await login();
  const after = chemistryFrom(await json(todayPath));
  assert.deepEqual(after.due, { kind: 'date', value: expectedDate });
  assert.equal(after.sourceUrl, expectedSource.href);
  const inbox = await json(inboxPath);
  assert.equal(inbox.entries.length, 1);
  assert.equal(inbox.entries[0].title, items[0].title);
  assert.equal(inbox.entries[0].sourceUrl, after.sourceUrl);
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
  await witnessScheduledInbox(inbox);
  assert.deepEqual(inboxState.all(), [receipt]);
  console.log('Real browser Inbox rendered the one scheduled D1 receipt with its original source link; viewing and locking left it unread and unchanged.');
  console.log('Enabled synthetic rehearsal: real local Cron, Workflow and D1 produced exactly one linked deadline move.');
} finally { db.close(); }
