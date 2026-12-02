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
async function waitForCompleted(at, next) {
  for (let n = 0; n < 100; n++) {
    const row = db.prepare('SELECT id, status, created_at, finished_at, source_revision FROM run_history WHERE scheduled_at = ?').get(at);
    const goal = db.prepare("SELECT next_run_at FROM goals WHERE id = 'canvas-school-day'").get();
    if (row?.status === 'completed' && goal.next_run_at === next) {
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

try {
  await trigger(dateBefore);
  assert.equal(countRuns(), 0);
  await Promise.all([trigger(friday), trigger(friday)]);
  await waitForCompleted(friday, monday);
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
  console.log('Local scheduled Canvas: baseline, one linked inbox update, replay, and next weekday across DST passed.');
} finally { db.close(); }
