import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../apps/worker/src/index.ts';
import { isHealth } from '../packages/shared/src/contracts.ts';

const origin = 'https://symind.example.test';
const env = { ASSETS: { async fetch() { return new Response('simulated public shell'); } } };

test('health contract and static asset delegation', async () => {
  const response = await worker.fetch(new Request(`${origin}/api/health`), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert(isHealth(await response.json()));
  assert(!isHealth({ service: 'symind', status: 'ok' }));
  assert.equal(await (await worker.fetch(new Request(origin), env)).text(), 'simulated public shell');
});

test('unknown student routes do not expose data or static assets', async () => {
  for (const path of ['/api', '/api/goals', '/api/owner', '/api/connections']) {
    for (const method of ['GET', 'POST']) {
      const response = await worker.fetch(new Request(origin + path, { method }), env);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: 'not_found' });
    }
  }
  const unsupported = await worker.fetch(new Request(`${origin}/api/health`, { method: 'POST' }), env);
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get('Allow'), 'GET');
});

test('initial schema enforces one owner and deduplicates occurrences and inbox changes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('../migrations/0001_foundation.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO owner_settings (singleton, time_zone) VALUES (1, 'Australia/Sydney')");
    assert.throws(() => db.exec("INSERT INTO owner_settings (singleton, time_zone) VALUES (2, 'Australia/Sydney')"));
    db.exec("INSERT INTO goals (id, title, schedule_json, time_zone, status, next_run_at) VALUES ('fixture', 'Deadline check', '{}', 'Australia/Sydney', 'active', 100)");
    const run = db.prepare("INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at) VALUES (?, 'fixture', 1, 100, 'pending', 100)");
    run.run('first');
    assert.throws(() => run.run('duplicate'));
    const inbox = db.prepare("INSERT INTO inbox_items (id, run_id, change_id, title, created_at) VALUES (?, 'first', 'fixture-change', 'Fixture', 100)");
    inbox.run('item');
    assert.throws(() => inbox.run('duplicate'));
    const steps = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM goals WHERE status='active' AND next_run_at <= ? ORDER BY next_run_at, id").all(100);
    assert(steps.some(step => String(step.detail).includes('goals_due_idx')));
    db.exec("DELETE FROM goals WHERE id='fixture'");
    assert.equal(db.prepare('SELECT count(*) AS n FROM inbox_items').get()?.n, 0);
  } finally {
    db.close();
  }
});
