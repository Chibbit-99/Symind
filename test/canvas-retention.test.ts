import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { SessionDb, Statement } from '../apps/worker/src/auth.ts';
import { pruneCanvasQuietHistory } from '../apps/worker/src/canvas-retention.ts';

const plan = Date.parse('2027-03-10T12:00:00Z');
const old = plan - 31 * 86_400_000;
const anchor = `canvas-school-day-${plan}`;

function fixture() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  for (const name of ['0001_foundation', '0008_canvas_quiet_history']) {
    raw.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  raw.exec("INSERT INTO goals (id, title, schedule_json, time_zone, status) VALUES ('canvas-school-day', 'Fixture', '{}', 'UTC', 'active'), ('other', 'Other', '{}', 'UTC', 'paused')");
  const make = (sql: string, args: (string | number)[] = []): Statement => {
    const stmt = raw.prepare(sql);
    return {
      bind: (...values) => make(sql, values),
      async all<T>() { return { results: stmt.all(...args) as T[] }; },
      async first<T>() { return (stmt.get(...args) as T | undefined) ?? null; },
      async run() { return stmt.run(...args); },
    };
  };
  const db: SessionDb = { prepare: sql => make(sql), async batch() { throw new Error('No separate commands'); } };
  const insert = raw.prepare(`INSERT INTO run_history
    (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary)
    VALUES (?, ?, 1, ?, ?, ?, ?, ?)`);
  const run = (id: string, at: number, status: string, summary: string, goal = 'canvas-school-day') =>
    insert.run(id, goal, at, status, at, at, summary);
  return { raw, db, run };
}

test('quiet-history pruning bounds batch size and preserves inbox, failure, active work and replay state', async t => {
  const { raw, db, run } = fixture();
  t.after(() => raw.close());
  for (let i = 0; i < 360; i++) run(`quiet-${i}`, old + i, 'completed', i % 2 ? 'no_change' : 'baseline');
  run('unread', old - 1, 'completed', 'no_change');
  run('read', old - 2, 'completed', 'baseline');
  raw.exec(`INSERT INTO inbox_items (id, run_id, change_id, title, created_at, read_at) VALUES
    ('one', 'unread', 'one', 'Keep unread', 1, NULL), ('two', 'read', 'two', 'Keep read', 1, 1)`);
  run('failed', old - 3, 'failed', 'unavailable');
  run('pending', old - 4, 'pending', 'no_change');
  run('moved', old - 5, 'completed', 'deadline_moved');
  run('other-goal', old - 6, 'completed', 'no_change', 'other');
  run('held-by-goal', old - 7, 'completed', 'no_change');
  raw.prepare("UPDATE goals SET next_run_at = ? WHERE id = 'canvas-school-day'").run(old - 7);
  run('within-window', plan - 5 * 86_400_000, 'completed', 'no_change');
  run(anchor, plan, 'completed', 'baseline');
  const has = (id: string) => Boolean(raw.prepare('SELECT id FROM run_history WHERE id = ?').get(id));
  assert.equal(await pruneCanvasQuietHistory(db, 'canvas-school-day-1', plan + 20), 0);
  assert.equal(await pruneCanvasQuietHistory(db, anchor, plan + 20), 16);
  assert.equal(await pruneCanvasQuietHistory(db, anchor, plan + 21), 16);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM run_history WHERE id LIKE 'quiet-%'").get()?.n, 328);
  for (const id of ['unread', 'read', 'failed', 'pending', 'moved', 'other-goal', 'held-by-goal', 'within-window', anchor]) assert(has(id), id);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox_items').get()?.n, 2);
});
