import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const statePath = process.argv[2];
if (!statePath) throw new Error('Pass the disposable local scheduler state directory.');
const dateBefore = 1804855499999;
const friday = 1804855500000;
const monday = 1805111100000;
const tuesday = Date.parse('2027-03-16T11:45:00Z');
const wednesday = Date.parse('2027-03-17T11:45:00Z');
const files = await readdir(statePath, { recursive: true });
const d1 = files.find(name => name.includes('d1/') && name.endsWith('.sqlite') && !name.endsWith('metadata.sqlite'));
if (!d1) throw new Error('Local D1 fixture unavailable.');
const db = new DatabaseSync(join(statePath, d1), { readOnly: true });
async function trigger(time) {
  const url = new URL('http://127.0.0.1:8788/cdn-cgi/local/scheduled');
  url.search = new URLSearchParams({ format: 'json', cron: '*/15 * * * *', time: String(time) }).toString();
  const response = await fetch(url);
  const result = await response.json();
  assert.equal(response.ok, true, JSON.stringify(result));
  assert.equal(result.outcome, 'ok', JSON.stringify(result));
}
const countRuns = () => db.prepare('SELECT count(*) AS count FROM run_history').get().count;
async function waitForCompleted(at, next, expectedStatus = 'completed') {
  for (let n = 0; n < 100; n++) {
    const row = db.prepare('SELECT id, status, created_at, finished_at, source_revision FROM run_history WHERE scheduled_at = ?').get(at);
    const goal = db.prepare("SELECT next_run_at FROM goals WHERE id = 'canvas-school-day'").get();
    if (row?.status === expectedStatus && goal.next_run_at === next) {
      assert.equal(row.id, `canvas-school-day-${at}`);
      assert.equal(row.source_revision, 1);
      assert.ok(row.created_at > 0 && row.finished_at >= row.created_at);
      return;
    }
    await delay(200);
  }
  const last = db.prepare('SELECT status, summary FROM run_history WHERE scheduled_at = ?').get(at);
  throw new Error(`Timed out waiting for the local Workflow and next occurrence: ${JSON.stringify(last)}`);
}

const origin = 'http://127.0.0.1:8788';
const todayPath = '/api/owner/today/canvas';
async function ownerRequest(path, now, cookie = '', payload) {
  const headers = { 'X-Symind-Fixture-Time': String(now), Cookie: cookie };
  if (payload) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json' });
  return fetch(origin + path, { headers, method: payload ? 'POST' : 'GET',
    body: payload ? JSON.stringify(payload) : undefined });
}
let cookie = '';
async function today(now) {
  const response = await ownerRequest(todayPath, now, cookie);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  return response.json();
}

try {
  assert.equal((await ownerRequest(todayPath, friday)).status, 401);
  const login = await ownerRequest('/api/owner/login', friday, '', { token: 'VlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlY' });
  assert.equal(login.status, 200);
  cookie = login.headers.get('Set-Cookie').split(';')[0];
  // The fixture visits several days; renew its short session on each simulated day.
  async function signInAt(now) {
    const response = await ownerRequest('/api/owner/login', now, cookie, { token: 'VlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlY' });
    assert.equal(response.status, 200);
    cookie = response.headers.get('Set-Cookie').split(';')[0];
  }
  assert.equal((await today(friday)).state, 'waiting');
  const goal = await ownerRequest('/api/owner/goals/school-day', friday, cookie);
  assert.equal(goal.status, 200);
  assert.equal((await goal.json()).dispatchEnabled, true);
  await trigger(dateBefore);
  assert.equal(countRuns(), 0);
  await Promise.all([trigger(friday), trigger(friday)]);
  await waitForCompleted(friday, monday);
  const fridayView = await today(friday + 100);
  assert.equal(fridayView.state, 'current');
  assert.equal(fridayView.nextCheckAt, monday);
  assert.equal(fridayView.deadlines.some(row => row.title === 'Chemistry lab notes'), true);
  const sunday = monday - 24 * 60 * 60_000;
  await signInAt(sunday);
  assert.equal((await today(sunday)).state, 'current', 'A healthy weekday schedule stays current over the weekend.');
  await signInAt(monday);
  assert.equal((await today(monday + 14 * 60_000)).state, 'current', 'Leave one Cron interval after the eligible tick.');
  assert.equal((await today(monday + 15 * 60_000)).state, 'overdue', 'A missing weekday tick is visible.');
  await trigger(friday);
  assert.equal(countRuns(), 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM inbox_items').get().count, 0);
  // March 15 is in daylight saving time locally: 07:45 is 11:45 UTC.
  await trigger(monday);
  await waitForCompleted(monday, tuesday);
  assert.equal(countRuns(), 2);
  await Promise.all([trigger(monday), trigger(tuesday), trigger(monday)]);
  await waitForCompleted(tuesday, wednesday);
  assert.equal(countRuns(), 3);
  const notices = db.prepare('SELECT title, source_url FROM inbox_items').all();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, 'Deadline moved: Chemistry lab notes');
  assert.equal(notices[0].source_url,
    'https://symind-fixture.instructure.com/calendar?include_contexts=course_5&month=03&year=2027#assignment_41');
  await signInAt(tuesday + 100);
  const movedView = await today(tuesday + 100);
  const chemistry = movedView.deadlines.find(row => row.title === 'Chemistry lab notes');
  assert(chemistry);
  assert.notDeepEqual(chemistry.due, fridayView.deadlines.find(row => row.title === chemistry.title).due);
  assert.equal(chemistry.sourceUrl, notices[0].source_url);
  const thursday = Date.parse('2027-03-18T11:45:00Z');
  await trigger(wednesday);
  await waitForCompleted(wednesday, thursday, 'failed');
  await signInAt(wednesday + 100);
  const limited = await today(wednesday + 100);
  assert.equal(limited.state, 'capacity');
  assert.equal(limited.lastSuccess, movedView.lastSuccess);
  assert.equal(limited.nextCheckAt, thursday);
  assert.deepEqual(limited.deadlines.find(row => row.title === chemistry.title), chemistry);
  assert.equal(db.prepare('SELECT count(*) AS count FROM inbox_items').get().count, 1);
  console.log('Local Canvas pilot: over-budget feed preserved the prior snapshot and generated no partial notice.');
  const fridayAfter = Date.parse('2027-03-19T11:45:00Z');
  await trigger(thursday);
  await waitForCompleted(thursday, fridayAfter);
  const passed = db.prepare(`SELECT title, source_url FROM inbox_items
    WHERE change_id = 'passed:event-assignment-41'`).get();
  assert.equal(passed.title, 'Due date passed: Chemistry lab notes');
  assert.equal(passed.source_url, notices[0].source_url);
  await trigger(thursday);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inbox_items').get().n, 2);
  console.log('Local Canvas deadline crossing: one date-passed notice after a failed check; replay stayed quiet.');
  // May 3 is just beyond Thursday's +45 days and inside Friday's unchanged projection.
  const thursdayCache = db.prepare('SELECT records_json, seen_deadlines_json FROM canvas_working_cache').get();
  const storedRows = JSON.parse(thursdayCache.records_json);
  const knownIds = JSON.parse(thursdayCache.seen_deadlines_json);
  for (const uid of ['event-assignment-44', 'event-assignment-46']) {
    assert.equal(storedRows.some(row => row.uid === uid), false);
    assert.equal(knownIds.includes(uid), true);
  }
  const nextMonday = Date.parse('2027-03-22T11:45:00Z');
  await trigger(fridayAfter);
  await waitForCompleted(fridayAfter, nextMonday);
  const added = db.prepare("SELECT title, source_url FROM inbox_items WHERE change_id LIKE 'added:%'").all();
  assert.deepEqual(added.map(row => ({ ...row })), [{ title: 'New Canvas deadline: New synthetic project',
    source_url: 'https://symind-fixture.instructure.com/calendar#assignment_45' }]);
  const readInbox = () => db.prepare('SELECT change_id, title, source_url FROM inbox_items ORDER BY change_id')
    .all().map(row => ({ ...row }));
  const fridayNotices = readInbox();
  assert.deepEqual(fridayNotices, [
    { change_id: 'added:event-assignment-45', ...added[0] },
    { change_id: 'event-assignment-41', ...notices[0] },
    { change_id: 'event-assignment-44', title: 'Deadline moved: Known beyond the window',
      source_url: 'https://symind-fixture.instructure.com/calendar#assignment_44' },
    { change_id: 'passed:event-assignment-41', ...passed },
  ]);
  await trigger(fridayAfter);
  assert.deepEqual(readInbox(), fridayNotices);
  await signInAt(fridayAfter + 100);
  const activeToday = await today(fridayAfter + 100);
  assert.deepEqual(activeToday.deadlines.find(row => row.title === 'Known beyond the window'), {
    title: 'Known beyond the window', due: { kind: 'date', value: '2027-03-23' },
    sourceUrl: 'https://symind-fixture.instructure.com/calendar#assignment_44',
  });
  assert.deepEqual(activeToday.deadlines.find(row => row.title === 'Unchanged enters the window'), {
    title: 'Unchanged enters the window', due: { kind: 'date', value: '2027-05-03' },
    sourceUrl: 'https://symind-fixture.instructure.com/calendar#assignment_46',
  });
  console.log('Local Canvas window: one linked move, unchanged entrant stayed quiet; new notice and replay verified.');
  const afterOutage = Date.parse('2027-03-24T12:00:00Z');
  const nextAfterRecovery = Date.parse('2027-03-25T11:45:00Z');
  const beforeRecovery = countRuns();
  await trigger(afterOutage);
  await waitForCompleted(nextMonday, nextAfterRecovery);
  await trigger(afterOutage);
  assert.equal(countRuns(), beforeRecovery + 1, 'Missed weekdays take one catch-up refresh, not a backlog.');
  console.log('Local Canvas catch-up: one refresh after missed weekday ticks; no backlog or duplicate run.');
  await signInAt(afterOutage + 100);
  const removed = await ownerRequest('/api/owner/connections/canvas', afterOutage + 200, cookie, { action: 'remove' });
  assert.equal(removed.status, 200);
  const disconnected = await today(afterOutage + 201);
  assert.equal(disconnected.state, 'disconnected');
  assert.deepEqual(disconnected.deadlines, []);
  const inbox = await ownerRequest('/api/owner/inbox', afterOutage + 201, cookie);
  assert.equal(inbox.status, 200);
  assert.equal((await inbox.json()).entries.some(entry => entry.title === notices[0].title), true);
  console.log('Local scheduled Canvas: baseline, one linked inbox update, replay, and next weekday across DST passed.');
  console.log('Local Today: authenticated projection, weekend gap, overdue tick, moved deadline and disconnect retaining Inbox passed.');
} finally { db.close(); }
