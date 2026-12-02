import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Statement } from '../apps/worker/src/auth.ts';
import { dispatchDueDeadline } from '../apps/worker/src/scheduled-dispatch.ts';

function setup() {
  const sql = new DatabaseSync(':memory:');
  for (const path of ['migrations/0001_foundation.sql', 'migrations/0003_canvas_config_revision.sql',
    'migrations/0006_run_source_revision.sql', 'test/fixtures/scheduler-seed.sql']) {
    sql.exec(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(query: string) {
      const stmt = sql.prepare(query);
      let args: (string | number)[] = [];
      const handle: Statement = {
        bind: (...values) => { args = values; return handle; },
        first: async <T>() => (stmt.get(...args) ?? null) as T | null,
        run: async () => stmt.run(...args),
      };
      return handle;
    },
    batch: async () => { throw new Error('Unexpected batch'); },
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

test('dispatch retries without inserting another row and stops when the source revision changes', async () => {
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
    assert.equal(sql.prepare('SELECT count(*) AS n FROM run_history').get()?.n, 1);
  } finally { sql.close(); }
});
