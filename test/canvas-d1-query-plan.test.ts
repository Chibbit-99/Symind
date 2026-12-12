import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { SessionDb, Statement } from '../apps/worker/src/auth.ts';
import { canvasActivity } from '../apps/worker/src/canvas-activity.ts';
import { inboxPage } from '../apps/worker/src/inbox.ts';
import { SCHOOL_DAY_GOAL_ID } from '../apps/worker/src/school-day-goal.ts';

type Observation = { rows: number; plan: string[] };
const newest = Date.parse('2027-03-10T12:00:00Z');
const siblingGoal = 'synthetic-unrelated-goal';
const historySize = 1024;
const noticeID = (i: number) => `synthetic-notice-${String(i).padStart(4, '0')}`;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }

  const insertGoal = sqlite.prepare("INSERT INTO goals (id, title, schedule_json, time_zone, status) VALUES (?, ?, '{}', 'UTC', 'paused')");
  insertGoal.run(SCHOOL_DAY_GOAL_ID, 'Synthetic calendar goal');
  insertGoal.run(siblingGoal, 'Synthetic unrelated goal');
  const insertRun = sqlite.prepare(`
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary)
    VALUES (?, ?, 1, ?, 'completed', ?, ?, ?)
  `);
  const insertNotice = sqlite.prepare(`
    INSERT INTO inbox_items (id, run_id, change_id, title, created_at)
    VALUES (?, ?, ?, 'Synthetic notice', ?)
  `);
  for (let i = 0; i < historySize; i++) {
    const pilotTime = newest - i * 1000;
    const siblingTime = newest + i * 1000;
    const pilotRun = `synthetic-pilot-${i}`;
    insertRun.run(pilotRun, SCHOOL_DAY_GOAL_ID, pilotTime, pilotTime, pilotTime, 'no_change');
    insertRun.run(`synthetic-sibling-${i}`, siblingGoal, siblingTime, siblingTime, siblingTime, 'deadline_moved');
    // Deliberately put 48 IDs at one timestamp across the 30-entry page boundary.
    // An unrelated goal with a coincident instant must not acquire Canvas provenance.
    insertNotice.run(noticeID(i), i === 0 ? 'synthetic-sibling-0' : pilotRun,
      `synthetic-change-${i}`, i < 48 ? newest : pilotTime);
  }
  const runIndex = sqlite.prepare(`
    SELECT indexes.name FROM pragma_index_list('run_history') AS indexes
    WHERE (SELECT group_concat(info.name, ',' ORDER BY info.seqno) FROM pragma_index_info(indexes.name) AS info)
      = 'goal_id,scheduled_at'
  `).get()?.name;
  assert.equal(typeof runIndex, 'string');
  sqlite.exec('PRAGMA query_only = ON');

  const observed: Observation[] = [];
  const make = (sql: string, bindings: (string | number)[] = []): Statement => {
    assert.match(sql.trimStart(), /^SELECT\b/i, 'This recorder accepts only production reads.');
    const statement = sqlite.prepare(sql);
    const plan = () => sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings).map(row => String(row.detail));
    return {
      bind: (...values) => make(sql, values),
      async first<T>() {
        const rows = statement.get(...bindings);
        observed.push({ rows: rows === undefined ? 0 : 1, plan: plan() });
        return (rows as T | undefined) ?? null;
      },
      async all<T>() {
        const rows = statement.all(...bindings) as T[];
        observed.push({ rows: rows.length, plan: plan() });
        return { results: rows };
      },
      async run() { throw new Error('The query-plan fixture must not write through production code.'); },
    };
  };
  const db: SessionDb = {
    prepare: sql => make(sql),
    async batch() { throw new Error('The query-plan fixture must not execute a batch.'); },
  };
  return { db, observed, runIndex: String(runIndex), close: () => sqlite.close() };
}

const withoutSort = (plan: string[]) => assert(!plan.some(line => /TEMP B-TREE.*ORDER BY/i.test(line)),
  'An index should supply the order without a temporary sort.');

test('local Inbox reads use the recent index and keep pagination stable across a shared timestamp', async t => {
  const { db, observed, close } = fixture();
  t.after(close);

  const first = await inboxPage(db, {}, new URLSearchParams());
  assert(first !== 'invalid' && first.nextBefore !== null);
  assert.deepEqual(first.entries.map(item => item.id), Array.from({ length: 30 }, (_, i) => noticeID(i)));
  assert.equal(first.nextBefore, noticeID(29));
  assert.deepEqual(first.entries.map(item => item.canvasCheckScheduledAt),
    Array.from({ length: 30 }, (_, i) => i === 0 ? undefined : newest - i * 1000));
  const firstRead = observed.shift();
  assert(firstRead);
  assert.equal(firstRead.rows, 31); // page plus one lookahead
  assert.equal(observed.length, 0);
  assert(firstRead.plan.some(line => /(?:SCAN|SEARCH) inbox_items USING (?:COVERING )?INDEX inbox_recent_idx\b/i.test(line)));
  withoutSort(firstRead.plan);

  const next = await inboxPage(db, {}, new URLSearchParams({ before: first.nextBefore }));
  assert(next !== 'invalid');
  assert.deepEqual(next.entries.map(item => item.id), Array.from({ length: 30 }, (_, i) => noticeID(i + 30)));
  assert.equal(next.nextBefore, noticeID(59));
  assert.deepEqual(next.entries.map(item => item.canvasCheckScheduledAt),
    Array.from({ length: 30 }, (_, i) => newest - (i + 30) * 1000));
  assert.deepEqual(observed.map(read => read.rows), [1, 31]); // cursor lookup, page
  const [cursorRead, olderRead] = observed;
  assert(cursorRead && olderRead);
  assert(cursorRead.plan.some(line => /SEARCH inbox_items USING (?:COVERING )?INDEX .*id\s*=\s*\?/i.test(line)));
  assert(olderRead.plan.some(line => /SEARCH inbox_items USING (?:COVERING )?INDEX inbox_recent_idx\b.*created_at\s*<=?\s*\?/i.test(line)));
  for (const read of [firstRead, olderRead]) {
    assert(read.plan.some(line => /SEARCH run_history USING (?:COVERING )?INDEX .*\bid\s*=\s*\?/i.test(line)),
      'Each scheduled time must come from an indexed exact run ID lookup.');
  }
  withoutSort(olderRead.plan);
  t.diagnostic('Inbox: newest 1 statement → 31 rows, cursor page 2 statements → 1 + 31 rows; 30 delivered per page.');
});

test('local Canvas Activity is one goal-scoped index read and returns the most recent 20 checks', async t => {
  const { db, observed, runIndex, close } = fixture();
  t.after(close);

  const { entries } = await canvasActivity(db);
  assert.deepEqual(entries.map(item => item.scheduledAt), Array.from({ length: 20 }, (_, i) => newest - i * 1000));
  assert(entries.every(entry => entry.outcome === 'quiet')); // excludes newer unrelated goal
  assert.deepEqual(observed.map(read => read.rows), [20]);
  const [activityRead] = observed;
  assert(activityRead);
  assert(activityRead.plan.some(line => /SEARCH (?:r|run_history) USING (?:COVERING )?INDEX /i.test(line) &&
    line.includes(runIndex) && /goal_id\s*=\s*\?/i.test(line)));
  withoutSort(activityRead.plan);
  t.diagnostic('Canvas Activity: 1 indexed goal-scoped statement → 20 rows with no temporary sort.');
});
