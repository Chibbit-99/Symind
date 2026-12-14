import { canvasCron, runCanvasStep, scheduleCanvas } from '../apps/worker/src/calendar-scheduler.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Statement } from '../apps/worker/src/auth.ts';
import { dispatchDueDeadline } from '../apps/worker/src/scheduled-dispatch.ts';

function setup() {
  const sql = new DatabaseSync(':memory:');
  for (const path of ['migrations/0001_foundation.sql', 'migrations/0003_canvas_config_revision.sql',
    'migrations/0006_run_source_revision.sql', 'migrations/0007_canvas_run_claim.sql', 'test/fixtures/scheduler-seed.sql']) {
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

const due = 1804855500000;
const plannedId = 'canvas-school-day-1804855500000';

test('a lost dispatch acknowledgement reuses the same pending identity and parameters', async () => {
  const { db, sql } = setup();
  try {
    const ids: string[] = [];
    assert.equal(await dispatchDueDeadline(db, {
      async create({ id, params }) {
        ids.push(id);
        assert.deepEqual(params, { id: plannedId });
        throw new Error('lost acknowledgement');
      },
      async get(id) {
        ids.push(id);
        return { async status() { return { status: 'queued' }; } };
      },
    }, due + 60_000, due + 61_000), 'dispatched');
    assert.deepEqual(ids, [plannedId, plannedId]);
    assert.deepEqual({ ...sql.prepare('SELECT scheduled_at, created_at, status FROM run_history').get() },
      { scheduled_at: due, created_at: due + 61_000, status: 'pending' });
  } finally { sql.close(); }
});

test('a replaced source skips its occupied slot without blocking the next weekday', async () => {
  const { db, sql } = setup();
  try {
    const ids: string[] = [];
    const binding = {
      async create({ id }: { id: string }) { ids.push(id); throw new Error('unavailable'); },
      async get() { throw new Error('not found'); },
    };
    assert.equal(await dispatchDueDeadline(db, binding, due - 1, due - 1), 'not_due');
    assert.equal(await dispatchDueDeadline(db, binding, due, due), 'retry');
    assert.equal(await dispatchDueDeadline(db, binding, due + 1000, due + 1000), 'retry');
    sql.exec("UPDATE connections SET config_revision = 2 WHERE id = 'canvas-pilot'");
    assert.equal(await dispatchDueDeadline(db, binding, due + 2000, due + 2000), 'superseded');
    assert.deepEqual(ids, [plannedId, plannedId]);
    const monday = 1805111100000;
    assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, monday);
    assert.deepEqual({ ...sql.prepare('SELECT status, source_revision FROM run_history').get() },
      { status: 'pending', source_revision: 1 });
    assert.equal(await dispatchDueDeadline(db, binding, due + 3000, due + 3000), 'not_due');
    const newIds: string[] = [];
    assert.equal(await dispatchDueDeadline(db, {
      async create({ id }) { newIds.push(id); },
      async get() { throw new Error('unexpected lookup'); },
    }, monday, monday), 'dispatched');
    assert.deepEqual(newIds, [`canvas-school-day-${monday}`]);
    assert.equal(sql.prepare('SELECT source_revision FROM run_history WHERE scheduled_at = ?').get(monday)?.source_revision, 2);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally { sql.close(); }
});

test('occupied-slot recovery does not override a concurrent pause or re-save', async () => {
  for (const edited of [
    { sql: "status = 'paused', next_run_at = NULL", next: null },
    { sql: 'next_run_at = 1805197500000', next: 1805197500000 },
  ]) {
    const { db, sql } = setup();
    try {
      const wf = { async create() { throw new Error('unavailable'); },
        async get() { throw new Error('not found'); } };
      assert.equal(await dispatchDueDeadline(db, wf, due, due), 'retry');
      sql.exec("UPDATE connections SET config_revision = 2 WHERE id = 'canvas-pilot'");
      let raced = false;
      const concurrent = {
        ...db,
        prepare(query: string) {
          if (query.includes('UPDATE goals AS g SET next_run_at')) {
            sql.exec(`UPDATE goals SET revision = revision + 1, ${edited.sql}`);
            raced = true;
          }
          return db.prepare(query);
        },
      };
      const noWorkflow = { async create() { assert.fail('unexpected dispatch'); },
        async get() { assert.fail('unexpected lookup'); } };
      assert.equal(await dispatchDueDeadline(concurrent, noWorkflow, due + 1000, due + 1000), 'superseded');
      assert.equal(raced, true);
      assert.deepEqual({ ...sql.prepare('SELECT revision, next_run_at FROM goals').get() },
        { revision: 2, next_run_at: edited.next });
      assert.equal(sql.prepare('SELECT count(*) AS n FROM run_history').get()?.n, 1);
    } finally { sql.close(); }
  }
});

test('terminal platform states do not block the next weekday, including complete without a commit', async () => {
  const monday = 1805111100000;
  for (const state of ['errored', 'terminated', 'complete']) {
    const { db, sql } = setup();
    try {
      assert.equal(await dispatchDueDeadline(db, {
        async create() { throw new Error('already exists'); },
        async get() { return { async status() { return { status: state }; } }; },
      }, due, due), 'terminal');
      const stopped = sql.prepare('SELECT status, summary FROM run_history').get();
      assert.equal(stopped?.status, 'failed');
      assert.equal(stopped?.summary, state === 'complete' ? 'workflow_completed_without_commit' : `workflow_${state}`);
      assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, monday);
      const proposed: string[] = [];
      const fresh = { async create({ id }: { id: string }) { proposed.push(id); },
        async get() { throw new Error('No instance'); } };
      assert.equal(await dispatchDueDeadline(db, fresh, due + 900_000, due + 900_000), 'not_due');
      assert.equal(await dispatchDueDeadline(db, fresh, monday, monday), 'dispatched');
      assert.deepEqual(proposed, [`canvas-school-day-${monday}`]);
      assert.equal(sql.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
    } finally { sql.close(); }
  }
});

test('terminal reconciliation does not overwrite an application completion or an edited goal', async () => {
  for (const change of ['UPDATE run_history SET status = \'completed\'', 'UPDATE goals SET revision = revision + 1']) {
    const { db, sql } = setup();
    try {
      await dispatchDueDeadline(db, {
        async create() { throw new Error('already exists'); },
        async get() { return { async status() { sql.exec(change); return { status: 'complete' }; } }; },
      }, due, due);
      assert.notEqual(sql.prepare('SELECT status FROM run_history').get()?.status, 'failed');
      assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, due);
    } finally { sql.close(); }
  }
});

test('scheduler is inert without explicit opt-in, binding or an exact matching Cron event', async () => {
  let work = 0;
  const db = { prepare() { work++; throw new Error('unexpected query'); },
    async batch() { work++; throw new Error('unexpected write'); } };
  const wf = { async create() { work++; }, async get() { work++; throw new Error('unexpected lookup'); } };
  const event = { cron: canvasCron, scheduledTime: 1804855500000 };
  assert.equal(await scheduleCanvas(event, { DB: db, CANVAS_DEADLINES: wf }), 'disabled');
  assert.equal(await scheduleCanvas(event, { DB: db, CANVAS_SCHEDULE_ENABLED: '1' }), 'disabled');
  assert.equal(await scheduleCanvas({ ...event, cron: '* * * * *' },
    { DB: db, CANVAS_SCHEDULE_ENABLED: '1', CANVAS_DEADLINES: wf }), 'disabled');
  assert.equal(await runCanvasStep({ DB: db, CANVAS_DEADLINES: wf }, { id: 'canvas-school-day-1804855500000' }), 'disabled');
  assert.equal(work, 0);
});

test('a stuck dispatch expires after an hour of retries, measured from first dispatch rather than planned time', async () => {
  const { db, sql } = setup();
  try {
    const late = Date.parse('2027-03-17T12:00:00Z');
    const next = Date.parse('2027-03-18T11:45:00Z');
    let calls = 0;
    const down = { async create() { calls++; throw new Error('unavailable'); }, async get() { throw new Error('unavailable'); } };
    for (const offset of [0, 15, 30, 45]) {
      const at = late + offset * 60_000;
      assert.equal(await dispatchDueDeadline(db, down, at, at), 'retry');
    }
    assert.equal(await dispatchDueDeadline(db, down, late + 60 * 60_000, late + 60 * 60_000), 'terminal');
    assert.equal(calls, 4);
    assert.deepEqual({ ...sql.prepare('SELECT id, status, summary FROM run_history').get() },
      { id: plannedId, status: 'failed', summary: 'workflow_dispatch_timeout' });
    assert.equal(sql.prepare('SELECT next_run_at FROM goals').get()?.next_run_at, next);
  } finally { sql.close(); }
});

test('dispatch timeout does not invalidate a still-held application lease', async () => {
  const { db, sql } = setup();
  try {
    const live = { async create() {}, async get() { return { async status() { return { status: 'running' }; } }; } };
    await dispatchDueDeadline(db, live, due, due);
    const expiredDispatch = due + 60 * 60_000;
    sql.prepare("UPDATE run_history SET status = 'running', lease_until = ? WHERE id = ?")
      .run(expiredDispatch + 100, plannedId);
    assert.equal(await dispatchDueDeadline(db, live, expiredDispatch, expiredDispatch), 'dispatched');
    assert.equal(sql.prepare('SELECT status FROM run_history').get()?.status, 'running');
    assert.equal(await dispatchDueDeadline(db, live, expiredDispatch + 100, expiredDispatch + 100), 'terminal');
  } finally { sql.close(); }
});
