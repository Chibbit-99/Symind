import { canvasStep, runCanvasStep, scheduleCanvas, canvasCron } from '../apps/worker/src/calendar-scheduler.ts';
import { canvasToday } from '../apps/worker/src/canvas-today.ts';
import { canvasActivity } from '../apps/worker/src/canvas-activity.ts';
import { inboxPage } from '../apps/worker/src/inbox.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Statement } from '../apps/worker/src/auth.ts';
import { dispatchDueDeadline } from '../apps/worker/src/scheduled-dispatch.ts';

import { setCanvasConfig } from '../apps/worker/src/canvas-config.ts';
import { runCanvasOccurrence } from '../apps/worker/src/canvas-run.ts';
import { schoolDayGoalStatus, updateSchoolDayGoal } from '../apps/worker/src/school-day-goal.ts';

function setup() {
  const sql = new DatabaseSync(':memory:');
  for (const path of ['migrations/0001_foundation.sql', 'migrations/0003_canvas_config_revision.sql',
    'migrations/0004_canvas_working_cache.sql', 'migrations/0005_pause_goal_on_feed_change.sql',
    'migrations/0006_run_source_revision.sql', 'migrations/0007_canvas_run_claim.sql', 'migrations/0009_canvas_seen_deadlines.sql',
    'migrations/0010_canvas_previous_deadline_dues.sql']) {
    sql.exec(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(query: string) {
      const stmt = sql.prepare(query);
      let args: (string | number)[] = [];
      const handle: Statement = {
        bind: (...values) => { args = values; return handle; },
        first: async <T>() => (stmt.get(...args) ?? null) as T | null,
        all: async <T>() => ({ results: stmt.all(...args) as T[] }),
        run: async () => stmt.run(...args),
      };
      return handle;
    },
    batch: async (statements: Statement[]) => {
      sql.exec('BEGIN');
      try {
        for (const statement of statements) await statement.run();
        sql.exec('COMMIT');
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, sql };
}

const origin = 'https://symind-fixture.instructure.com';
const env = { CANVAS_ORIGIN: origin, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };
const link = `${origin}/feeds/calendars/synthetic-config_123456.ics`;
const friday = Date.parse('2027-01-29T12:45:00Z');
const monday = Date.parse('2027-02-01T12:45:00Z');
const tuesday = Date.parse('2027-02-02T12:45:00Z');
const idFor = (time: number) => `canvas-school-day-${time}`;
const workflow = { async create() {}, async get() { throw new Error('No instance'); } };
const body = (name: string) => new Response(
  readFileSync(new URL(`./fixtures/canvas-${name}.ics`, import.meta.url), 'utf8')
    .replaceAll('https://school.example.test', origin), { headers: { 'Content-Type': 'text/calendar' } },
);
async function reviewedVersion(db: ReturnType<typeof setup>['db']) {
  const { reviewVersion } = await schoolDayGoalStatus(db, env);
  assert.ok(reviewVersion);
  return reviewVersion;
}
async function arm(db: ReturnType<typeof setup>['db']) {
  await setCanvasConfig(db, env, { action: 'save', url: link });
  assert.equal(await updateSchoolDayGoal(db, env, {
    action: 'save', localTime: '07:45', timeZone: 'America/New_York',
  }, friday - 60_000, await reviewedVersion(db)), 'updated');
}

test('Canvas occurrence commits baseline, one source-linked move, and a quiet repeat', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    for (const [time, name] of [[friday, 'baseline'], [monday, 'moved'], [tuesday, 'moved']] as const) {
      assert.equal(await dispatchDueDeadline(db, workflow, time, time), 'dispatched');
      const get = { clock: () => time + 50, transport: async () => body(name) };
      assert.equal(await runCanvasOccurrence(db, env, idFor(time), get), 'completed');
      assert.equal(await runCanvasOccurrence(db, env, idFor(time), get), 'not_current');
    }
    const inbox = sql.prepare('SELECT title, source_url FROM inbox_items').all();
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0]?.title, 'Deadline moved: Chemistry lab notes');
    assert.equal(inbox[0]?.source_url, `${origin}/calendar?include_contexts=course_5&month=02&year=2027#assignment_41`);
    assert.deepEqual(sql.prepare('SELECT summary FROM run_history ORDER BY scheduled_at').all().map(x => x.summary),
      ['baseline', 'deadline_moved', 'no_change']);
  } finally { sql.close(); }
});

test('Today distinguishes a held and paused schedule without changing the last success or linked receipts', async () => {
  const { db, sql } = setup();
  let dispatches = 0;
  const armedEnv = { ...env, CANVAS_SCHEDULE_ENABLED: '1', CANVAS_DEADLINES: {
    async create() { dispatches++; }, async get() { dispatches++; throw new Error('Unexpected dispatch'); },
  } };
  try {
    await setCanvasConfig(db, env, { action: 'save', url: link });
    assert.deepEqual(await canvasToday(db, armedEnv, friday - 60_000), {
      state: 'waiting', schedule: 'unscheduled', timeZone: 'UTC', lastSuccess: null, nextCheckAt: null, deadlines: [],
    });
    await arm(db);
    for (const [time, name] of [[friday, 'baseline'], [monday, 'moved']] as const) {
      await dispatchDueDeadline(db, workflow, time, time);
      assert.equal(await runCanvasOccurrence(db, env, idFor(time), {
        clock: () => time + 50, transport: async () => body(name),
      }), 'completed');
    }
    const now = monday + 100;
    const completed = await canvasToday(db, armedEnv, now);
    assert.equal(completed.state, 'current');
    assert.equal(completed.schedule, 'armed');
    assert.equal(completed.lastSuccess, monday + 50);
    assert.deepEqual(Object.keys(completed).sort(), ['deadlines', 'lastSuccess', 'nextCheckAt', 'schedule', 'state', 'timeZone']);

    const receipts = () => [
      sql.prepare('SELECT * FROM inbox_items').all(),
      sql.prepare('SELECT * FROM run_history').all(),
      sql.prepare('SELECT * FROM canvas_working_cache').all(),
    ];
    const before = receipts();
    assert.equal(before[0]?.length, 1);
    assert.equal(before[0]?.[0]?.source_url, `${origin}/calendar?include_contexts=course_5&month=02&year=2027#assignment_41`);
    assert.deepEqual(await canvasToday(db, env, now), { ...completed, schedule: 'held' });
    assert.deepEqual(await canvasToday(db, { ...armedEnv, CANVAS_SCHEDULE_ENABLED: '0' }, now),
      { ...completed, schedule: 'held' });
    assert.deepEqual(receipts(), before);

    assert.equal(await updateSchoolDayGoal(db, env, { action: 'pause' }, now, null), 'updated');
    const paused = { ...completed, nextCheckAt: null, state: 'paused', schedule: 'paused' };
    assert.deepEqual(await canvasToday(db, armedEnv, now), paused);
    assert.deepEqual(await canvasToday(db, env, now), paused);
    assert.deepEqual(receipts(), before);
    assert.equal(dispatches, 0);
  } finally { sql.close(); }
});

test('a source-limited refresh preserves the working set and advances to the next weekday', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    await dispatchDueDeadline(db, workflow, friday, friday);
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => friday + 50, transport: async () => body('baseline'),
    }), 'completed');
    const before = sql.prepare('SELECT records_json FROM canvas_working_cache').get()?.records_json;
    const initial = await canvasToday(db, env, friday + 100);
    assert.equal(initial.state, 'current');
    assert.equal(initial.deadlines.some(row => row.due.kind === 'date'), true);
    await dispatchDueDeadline(db, workflow, monday, monday);
    assert.equal(await runCanvasOccurrence(db, env, idFor(monday), {
      clock: () => monday + 50, transport: async () => new Response(null, { status: 429 }),
    }), 'failed');
    const state = sql.prepare('SELECT diagnostic, records_json FROM canvas_working_cache').get();
    assert.equal(state?.diagnostic, 'rate_limited');
    assert.equal(state?.records_json, before);
    const afterFailure = await canvasToday(db, env, monday + 100);
    const ordered = (rows: typeof initial.deadlines) => rows.toSorted((a, b) => a.title.localeCompare(b.title));
    assert.deepEqual({ ...afterFailure, deadlines: ordered(afterFailure.deadlines) },
      { ...initial, state: 'source_limited', nextCheckAt: tuesday, deadlines: ordered(initial.deadlines) });
    assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, tuesday);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
    const insert = sql.prepare(`
      INSERT INTO run_history (id, goal_id, goal_revision, source_revision, scheduled_at, status, created_at, finished_at, summary)
      VALUES (?, (SELECT id FROM goals), 1, ?, ?, 'failed', ?, ?, 'workflow_failed')
    `);
    insert.run('synthetic-old-source', 2, tuesday, monday + 51, monday + 51);
    assert.deepEqual(await canvasToday(db, env, monday + 100), afterFailure);
    sql.prepare('DELETE FROM run_history WHERE id = ?').run('synthetic-old-source');
    insert.run('synthetic-newer-generic', 1, tuesday, monday + 50, monday + 50);
    // The newer scheduled failure can share a millisecond with the cached 429.
    // It must win even if sorting by completion alone would have kept the 429.
    assert.deepEqual(await canvasToday(db, env, monday + 100), { ...afterFailure, state: 'failed' });
    for (const changedClock of [monday + 49, monday + 51]) {
      sql.prepare('UPDATE run_history SET finished_at = ? WHERE id = ?').run(changedClock, 'synthetic-newer-generic');
      assert.deepEqual(await canvasToday(db, env, monday + 100), { ...afterFailure, state: 'failed' });
    }
    assert.equal(sql.prepare('SELECT records_json FROM canvas_working_cache').get()?.records_json, before);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('the next scheduled check publishes a move that a source-limited response could not establish', async () => {
  const { db, sql } = setup();
  const wednesday = Date.parse('2027-02-03T12:45:00Z');
  const thursday = Date.parse('2027-02-04T12:45:00Z');
  const dispatches: string[] = [];
  const reads: number[] = [];
  let responsePulls = 0;
  let responseCancels = 0;
  const runtime = { ...env, DB: db, CANVAS_SCHEDULE_ENABLED: '1', CANVAS_DEADLINES: {
    async create({ id, params }: { id: string; params: { id: string } }) {
      assert.equal(id, params.id);
      dispatches.push(id);
    },
    async get() { throw new Error('A fresh synthetic occurrence needs no Workflow reconciliation.'); },
  } };
  const inbox = () => inboxPage(db, runtime, new URLSearchParams());
  const cache = () => ({ ...sql.prepare('SELECT * FROM canvas_working_cache').get() });
  const mutations = () => sql.prepare('SELECT total_changes() AS count').get()?.count;
  const tick = (at: number) => scheduleCanvas({ cron: canvasCron, scheduledTime: at }, runtime, at);
  const options = (at: number, response: () => Response) => ({
    clock: () => at + 50,
    transport: async (url: string) => {
      assert.equal(url, link);
      reads.push(at);
      return response();
    },
  });
  const run = async (at: number, response: () => Response, expected: 'completed' | 'failed') => {
    assert.equal(await tick(at), 'dispatched');
    assert.equal(dispatches.at(-1), idFor(at));
    assert.equal(await runCanvasStep(runtime, { id: idFor(at) }, options(at, response)), expected);
  };
  const replay = async (at: number) => {
    const unchanged = mutations();
    const alreadyRead = reads.length;
    assert.equal(await tick(at), 'not_due');
    assert.equal(await runCanvasStep(runtime, { id: idFor(at) }, options(at, () => {
      throw new Error('A terminal occurrence must never contact the source again.');
    })), 'not_current');
    assert.equal(reads.length, alreadyRead);
    assert.equal(mutations(), unchanged, 'Replay must not write, even if the same values would result.');
  };
  try {
    await arm(db);
    await run(friday, () => body('baseline'), 'completed');
    const baseline = await canvasToday(db, runtime, friday + 100);
    const original = baseline.deadlines.find(row => row.title === 'Chemistry lab notes');
    assert.deepEqual(original?.due, { kind: 'instant', value: '2027-01-29T16:00:00.000Z' });
    const before = cache();
    // Keep the moved due instant after the independent quiet check. Otherwise
    // crossing that date could legitimately produce a second, different notice.
    const future = (await body('moved').text()).replaceAll('20270202T140000', '20270205T140000');
    const moved = new TextEncoder().encode(future);
    const limited = () => new Response(new ReadableStream({
      pull(controller) { responsePulls++; controller.enqueue(moved); controller.close(); },
      cancel() { responseCancels++; },
    }, { highWaterMark: 0 }), { status: 429, headers: { 'Content-Type': 'text/calendar', 'Retry-After': '300' } });
    await run(monday, limited, 'failed');
    assert.equal(responsePulls, 0, 'An unsuccessful response cannot supply calendar bytes.');
    assert.equal(responseCancels, 1);
    assert.deepEqual(cache(), { ...before, attempted_at: monday + 50, diagnostic: 'rate_limited' });
    const held = await canvasToday(db, runtime, monday + 100);
    assert.equal(held.state, 'source_limited');
    assert.equal(held.lastSuccess, friday + 50);
    assert.equal(held.nextCheckAt, tuesday);
    assert.deepEqual(held.deadlines.find(row => row.title === 'Chemistry lab notes'), original);
    assert.deepEqual(await inbox(), { entries: [], nextBefore: null });
    assert.deepEqual(await canvasActivity(db), { entries: [
      { scheduledAt: monday, finishedAt: monday + 50, outcome: 'source_failed' },
      { scheduledAt: friday, finishedAt: friday + 50, outcome: 'baseline' },
    ] });
    await replay(monday);

    const healthy = () => new Response(future, { headers: { 'Content-Type': 'text/calendar' } });
    await run(tuesday, healthy, 'completed');
    const recovered = await canvasToday(db, runtime, tuesday + 100);
    const sourceUrl = `${origin}/calendar?include_contexts=course_5&month=02&year=2027#assignment_41`;
    assert.equal(recovered.state, 'current');
    assert.equal(recovered.lastSuccess, tuesday + 50);
    assert.equal(recovered.nextCheckAt, wednesday);
    assert.deepEqual(recovered.deadlines.find(row => row.title === 'Chemistry lab notes'),
      { title: 'Chemistry lab notes', due: { kind: 'instant', value: '2027-02-05T14:00:00.000Z' }, sourceUrl });
    const receipt = { entries: [{
      id: `${idFor(tuesday)}:event-assignment-41`, title: 'Deadline moved: Chemistry lab notes',
      sourceUrl, canvasCheckScheduledAt: tuesday, createdAt: tuesday + 50, readAt: null,
    }], nextBefore: null };
    assert.deepEqual(await inbox(), receipt);
    assert.deepEqual(reads, [friday, monday, tuesday]);
    await replay(tuesday);

    await run(wednesday, healthy, 'completed');
    assert.deepEqual(reads, [friday, monday, tuesday, wednesday], 'The independent quiet check still reads once.');
    assert.deepEqual(dispatches, [friday, monday, tuesday, wednesday].map(idFor));
    assert.deepEqual(await inbox(), receipt);
    assert.deepEqual(await canvasToday(db, runtime, wednesday + 100),
      { ...recovered, lastSuccess: wednesday + 50, nextCheckAt: thursday });
    assert.deepEqual((await canvasActivity(db)).entries, [
      { scheduledAt: wednesday, finishedAt: wednesday + 50, outcome: 'quiet' },
      { scheduledAt: tuesday, finishedAt: tuesday + 50, outcome: 'updated' },
      { scheduledAt: monday, finishedAt: monday + 50, outcome: 'source_failed' },
      { scheduledAt: friday, finishedAt: friday + 50, outcome: 'baseline' },
    ]);
  } finally { sql.close(); }
});

test('a cold Canvas 429 yields an empty source-limited projection without exposing diagnostics or triggering a second request', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    await dispatchDueDeadline(db, workflow, friday, friday);
    let requests = 0;
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => friday + 50,
      transport: async () => {
        requests++;
        return new Response(null, { status: 429, headers: { 'Retry-After': '700123' } });
      },
    }), 'failed');
    const projected = await canvasToday(db, env, friday + 100);
    assert.deepEqual(projected, { state: 'source_limited', schedule: 'held', lastSuccess: null,
      nextCheckAt: monday, timeZone: 'America/New_York', deadlines: [] });
    assert.equal(requests, 1);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('pause during a read prevents cache, inbox, and next-run writes', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    await dispatchDueDeadline(db, workflow, friday, friday);
    const result = await runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => friday + 50,
      transport: async () => { await updateSchoolDayGoal(db, env, { action: 'pause' }, friday + 30, null); return body('baseline'); },
    });
    assert.equal(result, 'not_current');
    assert.equal(sql.prepare('SELECT status FROM goals').get()?.status, 'paused');
    assert.equal(sql.prepare('SELECT count(*) AS n FROM canvas_working_cache').get()?.n, 0);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('after a claim expires a replacement may finish and the old worker cannot commit', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    await dispatchDueDeadline(db, workflow, friday, friday);
    let now = friday + 1;
    let started = () => {};
    let release = () => {};
    const reading = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const stale = runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => now, transport: async () => { started(); await blocked; return body('moved'); },
    });
    await reading;
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), { clock: () => now }), 'busy');
    now += 90_001;
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => now, transport: async () => body('baseline'),
    }), 'completed');
    release();
    assert.equal(await stale, 'busy');
    assert.equal(sql.prepare('SELECT count(*) AS n FROM run_history WHERE status = \'completed\'').get()?.n, 1);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('replacing the approved feed fences an unexpired read even after the next source has a baseline', async () => {
  const { db, sql } = setup();
  const replacement = `${origin}/feeds/calendars/synthetic-replacement_654321.ics`;
  const oldSource = `${origin}/calendar?include_contexts=course_5&month=02&year=2027#assignment_41`;
  const newSource = `${origin}/calendar?include_contexts=course_6&month=02&year=2027#assignment_99`;
  const replacementAt = tuesday + 60_000;
  const retainedInbox = () => sql.prepare('SELECT id, run_id, title, source_url, created_at FROM inbox_items ORDER BY id').all();
  const lastCache = () => sql.prepare('SELECT * FROM canvas_working_cache').all();
  const goal = () => sql.prepare('SELECT status, revision, next_run_at FROM goals').get();
  const oldRun = () => sql.prepare(
    'SELECT status, goal_revision, source_revision, lease_until, finished_at, summary FROM run_history WHERE id = ?',
  ).get(idFor(tuesday));
  let release = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let stale: ReturnType<typeof runCanvasOccurrence> | undefined;
  try {
    await arm(db);
    for (const [time, name] of [[friday, 'baseline'], [monday, 'moved']] as const) {
      assert.equal(await dispatchDueDeadline(db, workflow, time, time), 'dispatched');
      assert.equal(await runCanvasOccurrence(db, env, idFor(time), {
        clock: () => time + 50,
        transport: async () => body(name),
      }), 'completed');
    }
    const priorInbox = retainedInbox();
    assert.equal(priorInbox.length, 1);
    assert.equal(priorInbox[0]?.run_id, idFor(monday));
    assert.equal(priorInbox[0]?.title, 'Deadline moved: Chemistry lab notes');
    assert.equal(priorInbox[0]?.source_url, oldSource);
    const priorRevision = lastCache()[0]?.config_revision;
    assert.equal(typeof priorRevision, 'number');

    assert.equal(await dispatchDueDeadline(db, workflow, tuesday, tuesday), 'dispatched');
    let now = tuesday + 5;
    let enter = () => {};
    const reading = new Promise<void>(resolve => { enter = resolve; });
    const oldMovedAgain = (await body('moved').text()).replaceAll('20270202T140000', '20270203T140000');
    const observed: string[] = [];
    stale = runCanvasOccurrence(db, env, idFor(tuesday), {
      clock: () => now,
      transport: async url => {
        observed.push(String(url));
        enter();
        await blocked;
        return new Response(oldMovedAgain, { headers: { 'Content-Type': 'text/calendar' } });
      },
    });
    await Promise.race([reading, stale.then(() => assert.fail('The old run did not reach its held synthetic read.'))]);
    assert.deepEqual(observed, [link]);
    const claimed = oldRun();
    assert.equal(claimed?.status, 'running');
    assert.equal(claimed?.source_revision, priorRevision);
    const lease = claimed?.lease_until;
    assert(typeof lease === 'number' && now < lease);

    assert.equal(await setCanvasConfig(db, env, { action: 'save', url: replacement }), 'saved');
    const revised = sql.prepare('SELECT enabled, config_revision FROM connections').get();
    assert.equal(revised?.enabled, 1);
    assert.equal(revised?.config_revision, Number(priorRevision) + 1);
    assert.deepEqual(lastCache(), []);
    assert.equal(goal()?.status, 'paused');
    assert.equal(goal()?.next_run_at, null);
    const waiting = await canvasToday(db, env, now);
    assert.equal(waiting.state, 'waiting');
    assert.deepEqual(waiting.deadlines, []);
    assert.deepEqual(retainedInbox(), priorInbox);

    assert.equal(await updateSchoolDayGoal(db, env, {
      action: 'save', localTime: '07:46', timeZone: 'America/New_York',
    }, now, await reviewedVersion(db)), 'updated');
    assert.equal(goal()?.next_run_at, replacementAt);
    assert.notEqual(goal()?.revision, claimed?.goal_revision);
    now = replacementAt + 5;
    assert(now < lease, 'The old claim must still be live; a lease timeout would not prove source-revision fencing.');
    assert.equal(await dispatchDueDeadline(db, workflow, replacementAt, now), 'dispatched');
    assert.equal(await runCanvasOccurrence(db, env, idFor(replacementAt), {
      clock: () => now,
      transport: async url => {
        observed.push(String(url));
        return new Response([
          'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:event-assignment-99',
          'DTSTART;VALUE=DATE:20270208', 'SUMMARY:Synthetic replacement deadline', `URL:${newSource}`,
          'END:VEVENT', 'END:VCALENDAR', '',
        ].join('\r\n'), { headers: { 'Content-Type': 'text/calendar' } });
      },
    }), 'completed');
    assert.deepEqual(observed, [link, replacement]);
    assert.equal(sql.prepare('SELECT summary FROM run_history WHERE id = ?').get(idFor(replacementAt))?.summary, 'baseline');
    const replacementCache = lastCache();
    assert.equal(replacementCache[0]?.config_revision, revised?.config_revision);
    const newBaseline = await canvasToday(db, env, now);
    assert.equal(newBaseline.state, 'current');
    assert.deepEqual(newBaseline.deadlines, [{
      title: 'Synthetic replacement deadline', due: { kind: 'date', value: '2027-02-08' }, sourceUrl: newSource,
    }]);
    const replacementGoal = goal();
    assert.equal(replacementGoal?.next_run_at, replacementAt + 86_400_000);
    assert.deepEqual(retainedInbox(), priorInbox);

    assert(now < lease);
    release();
    assert.equal(await stale, 'not_current');
    assert.deepEqual(oldRun(), claimed);
    assert.deepEqual(lastCache(), replacementCache);
    assert.deepEqual(goal(), replacementGoal);
    assert.deepEqual(await canvasToday(db, env, now), newBaseline);
    assert.deepEqual(retainedInbox(), priorInbox);
    let replayReads = 0;
    assert.equal(await runCanvasOccurrence(db, env, idFor(tuesday), {
      clock: () => now, transport: async () => { replayReads++; return body('moved'); },
    }), 'not_current');
    assert.equal(replayReads, 0);
  } finally {
    release();
    await stale?.catch(() => {});
    sql.close();
  }
});

test('prioritizes the closest moved deadlines and reports overflow within the inbox cap', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    const fixture = (moved: boolean) => {
      const items = Array.from({ length: 13 }, (_, i) => {
        // The earliest date is last in the feed, where a feed-order cap would drop it.
        const dueDay = i === 12 ? 3 : 5 + i;
        return ['BEGIN:VEVENT', `UID:event-assignment-${i}`, 'SEQUENCE:0',
          `DTSTART;VALUE=DATE:202702${String(dueDay + Number(moved)).padStart(2, '0')}`,
          `SUMMARY:Assignment ${i}`, `URL:${origin}/calendar#assignment_${i}`, 'END:VEVENT'].join('\r\n');
      });
      return new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', ...items, 'END:VCALENDAR', ''].join('\r\n'),
        { headers: { 'Content-Type': 'text/calendar' } });
    };
    for (const time of [friday, monday, tuesday]) {
      assert.equal(await dispatchDueDeadline(db, workflow, time, time), 'dispatched');
      assert.equal(await runCanvasOccurrence(db, env, idFor(time), {
        clock: () => time + 50, transport: async () => fixture(time !== friday),
      }), 'completed');
    }
    const rows = sql.prepare('SELECT change_id, title, source_url FROM inbox_items ORDER BY rowid').all();
    assert.equal(rows.length, 12);
    assert.equal(rows[0]?.change_id, 'event-assignment-12');
    assert.ok(rows[0]?.source_url);
    assert.equal(rows.at(-1)?.title, '2 other deadlines moved. Check your Canvas calendar for details.');
    assert.equal(rows.at(-1)?.source_url, null);
    assert.equal(sql.prepare('SELECT summary FROM run_history WHERE id = ?').get(idFor(tuesday))?.summary, 'no_change');
  } finally { sql.close(); }
});


test('an oversized scheduled feed keeps the last successful snapshot and does not publish partial changes', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    await dispatchDueDeadline(db, workflow, friday, friday);
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), {
      clock: () => friday + 50, transport: async () => body('baseline'),
    }), 'completed');
    const before = await canvasToday(db, env, friday + 100);
    await dispatchDueDeadline(db, workflow, monday, monday);
    const extras = Array.from({ length: 49 }, (_, i) => [
      'BEGIN:VEVENT', `UID:extra-${i}`, 'DTSTART;VALUE=DATE:20270201', 'END:VEVENT',
    ].join('\r\n'));
    const oversized = (await body('moved').text()).replace('END:VCALENDAR', [...extras, 'END:VCALENDAR'].join('\r\n'));
    assert.equal(await runCanvasOccurrence(db, env, idFor(monday), {
      clock: () => monday + 50,
      transport: async () => new Response(oversized, { headers: { 'Content-Type': 'text/calendar' } }),
    }), 'failed');
    const after = await canvasToday(db, env, monday + 100);
    assert.equal(after.state, 'capacity');
    assert.equal(after.lastSuccess, before.lastSuccess);
    assert.deepEqual(after.deadlines.map(row => row.title).sort(), before.deadlines.map(row => row.title).sort());
    assert.equal(after.nextCheckAt, tuesday);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('a Workflow lease conflict causes a safe retry and the replacement publishes at most once', async () => {
  const { db, sql } = setup();
  try {
    await arm(db);
    const runtime = { ...env, DB: db, CANVAS_SCHEDULE_ENABLED: '1', CANVAS_DEADLINES: workflow };
    const tick = { cron: canvasCron, scheduledTime: friday };
    assert.equal(await scheduleCanvas(tick, runtime, friday), 'dispatched');
    const id = idFor(friday);
    sql.prepare("UPDATE run_history SET status = 'running', started_at = ?, lease_until = ?, claim_token = 'older' WHERE id = ?")
      .run(friday, friday + 90_000, id);
    const advance = Number.parseInt(canvasStep.retries.delay, 10) * 1000;
    assert(advance > 90_000);
    await assert.rejects(runCanvasStep(runtime, { id }, {
      clock: () => friday + 1,
      transport: async () => { throw new Error('Must not fetch while another owner holds the lease.'); },
    }), /retry safely/);
    const options = { clock: () => friday + advance, transport: async () => body('baseline') };
    assert.equal(await runCanvasStep(runtime, { id }, options), 'completed');
    assert.equal(await runCanvasStep(runtime, { id }, options), 'not_current');
    assert.equal(sql.prepare('SELECT status FROM run_history WHERE id = ?').get(id)?.status, 'completed');
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('a late successful check catches up once rather than replaying missed weekdays', async () => {
  const { db, sql } = setup();
  try {
    const recovered = Date.parse('2027-02-04T13:00:00Z');
    const next = Date.parse('2027-02-05T12:45:00Z');
    await arm(db);
    assert.equal(await dispatchDueDeadline(db, workflow, recovered, recovered), 'dispatched');
    const options = { clock: () => recovered + 50, transport: async () => body('baseline') };
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), options), 'completed');
    assert.equal(await dispatchDueDeadline(db, workflow, recovered, recovered + 60), 'not_due');
    assert.equal(await runCanvasOccurrence(db, env, idFor(friday), options), 'not_current');
    assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, next);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM run_history').get()?.n, 1);
  } finally { sql.close(); }
});

test('only a real outside-window deadline move alerts when two known deadlines enter Today', async () => {
  const { db, sql } = setup();
  const first = Date.parse('2027-03-05T12:45:00Z');
  const second = Date.parse('2027-03-08T12:45:00Z');
  const third = Date.parse('2027-03-09T12:45:00Z');
  const fourth = Date.parse('2027-03-10T12:45:00Z');
  const sourceUrl = (id: number) => `${origin}/calendar?include_contexts=course_5#assignment_${id}`;
  const feed = (firstDue: string) => new Response([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Symind//Synthetic horizon test//EN',
    ...[[301, 'Synthetic changed deadline', firstDue], [302, 'Synthetic unchanged deadline', '20270421']].flatMap(
      ([id, title, due]) => [
        'BEGIN:VEVENT', `UID:event-assignment-${id}`, 'DTSTAMP:20270305T000000Z',
        `DTSTART;VALUE=DATE:${due}`, `SUMMARY:${title}`, `URL:${sourceUrl(Number(id))}`, 'END:VEVENT',
      ]),
    'END:VCALENDAR', '',
  ].join('\r\n'), { headers: { 'Content-Type': 'text/calendar' } });
  const cache = () => sql.prepare('SELECT succeeded_at, records_json, seen_deadlines_json, previous_deadline_dues_json FROM canvas_working_cache').get();
  const inbox = () => sql.prepare('SELECT change_id, title, source_url FROM inbox_items').all();
  let reads = 0;
  const run = async (time: number, reply: () => Response, expected = 'completed') => {
    assert.equal(await dispatchDueDeadline(db, workflow, time, time), 'dispatched');
    const options = { clock: () => time + 50, transport: async (url: string) => {
      assert.equal(url, link);
      reads++;
      return reply();
    } };
    assert.equal(await runCanvasOccurrence(db, env, idFor(time), options), expected);
    assert.equal(await runCanvasOccurrence(db, env, idFor(time), options), 'not_current');
  };
  try {
    await setCanvasConfig(db, env, { action: 'save', url: link });
    assert.equal(await updateSchoolDayGoal(db, env, {
      action: 'save', localTime: '07:45', timeZone: 'America/New_York',
    }, first - 60_000, await reviewedVersion(db)), 'updated');
    await run(first, () => feed('20270601'));
    assert.deepEqual((await canvasToday(db, env, first + 100)).deadlines, []);
    assert.deepEqual(inbox(), []);
    assert.equal(cache()?.records_json, '[]');
    assert.equal(cache()?.seen_deadlines_json, JSON.stringify(['event-assignment-301', 'event-assignment-302']));
    assert.equal(cache()?.previous_deadline_dues_json, JSON.stringify([first + 50, [
      ['event-assignment-301', 'date', '2027-06-01'], ['event-assignment-302', 'date', '2027-04-21'],
    ]]));

    await run(second, () => feed('20270320'));
    assert.deepEqual((await canvasToday(db, env, second + 100)).deadlines, [
      { title: 'Synthetic changed deadline', due: { kind: 'date', value: '2027-03-20' }, sourceUrl: sourceUrl(301) },
      { title: 'Synthetic unchanged deadline', due: { kind: 'date', value: '2027-04-21' }, sourceUrl: sourceUrl(302) },
    ]);
    const move = inbox();
    assert.deepEqual(move.map(item => ({ ...item })), [{
      change_id: 'event-assignment-301', title: 'Deadline moved: Synthetic changed deadline', source_url: sourceUrl(301),
    }]);
    const afterMove = cache();
    assert.equal(afterMove?.previous_deadline_dues_json, JSON.stringify([second + 50, [
      ['event-assignment-301', 'date', '2027-03-20'], ['event-assignment-302', 'date', '2027-04-21'],
    ]]));
    await run(third, () => new Response(null, { status: 429 }), 'failed');
    assert.deepEqual(cache(), afterMove);
    await run(fourth, () => feed('20270320'));
    assert.deepEqual(inbox(), move);
    assert.equal(reads, 4);
    assert.deepEqual(sql.prepare('SELECT summary FROM run_history ORDER BY scheduled_at').all().map(row => row.summary),
      ['baseline', 'deadline_moved', 'rate_limited', 'no_change']);
  } finally { sql.close(); }
});
