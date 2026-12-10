import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../apps/worker/src/index.ts';
import type { SessionDb, Statement } from '../apps/worker/src/auth.ts';

const secret = () => randomBytes(32).toString('base64url');
const origin = 'https://symind.example.test';

function fixture() {
  const raw = new DatabaseSync(':memory:');
  for (const name of ['0001_foundation.sql', '0002_owner_sessions.sql',
    '0003_canvas_config_revision.sql', '0004_canvas_working_cache.sql', '0005_pause_goal_on_feed_change.sql',
    '0006_run_source_revision.sql', '0007_canvas_run_claim.sql']) {
    raw.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  raw.exec("INSERT INTO owner_settings(singleton, time_zone) VALUES (1, 'Australia/Sydney')");
  const ops = new WeakMap<Statement, () => unknown>();
  function statement(sql: string, values: (string | number)[] = []): Statement {
    const obj: Statement = {
      bind: (...next) => statement(sql, next),
      async first<T>() { return (raw.prepare(sql).get(...values) as T | undefined) ?? null; },
      async all<T>() { return { results: raw.prepare(sql).all(...values) as T[] }; },
      async run() { return raw.prepare(sql).run(...values); },
    };
    ops.set(obj, () => raw.prepare(sql).run(...values));
    return obj;
  }
  const DB: SessionDb = {
    prepare: sql => statement(sql),
    async batch(entries) {
      raw.exec('BEGIN');
      try { for (const entry of entries) ops.get(entry)?.(); raw.exec('COMMIT'); }
      catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
  };
  return { raw, env: { DB, OWNER_ACCESS_TOKEN: secret(), ASSETS: { async fetch() { return new Response('shell'); } } } };
}

test('login issues a bounded, HTTPS-only session with settings access and server-side logout', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  const send = (path: string, init?: RequestInit) => worker.fetch(new Request(origin + path, init), env);
  const login = () => send('/api/owner/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.OWNER_ACCESS_TOKEN }) });
  const sessions = () => raw.prepare('SELECT count(*) AS n FROM owner_sessions').get()?.n;
  assert.equal((await send('/api/owner/settings')).status, 401);
  const logged = await login();
  assert.equal(logged.status, 200);
  const rawCookie = logged.headers.get('Set-Cookie') ?? '';
  assert.match(rawCookie, /^__Host-symind=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Secure; Max-Age=43200$/);
  const cookie = rawCookie.split(';')[0] ?? '';
  assert.equal((await send('/api/owner/settings', { headers: { Cookie: `${cookie}; ${cookie}` } })).status, 401);
  assert.equal((await send('/api/owner/logout', { method: 'POST', headers: { Origin: 'https://elsewhere.example.test', Cookie: cookie } })).status, 403);
  const settings = await send('/api/owner/settings', { headers: { Cookie: cookie } });
  assert.deepEqual(await settings.json(), { timeZone: 'Australia/Sydney' });
  assert.equal(settings.headers.get('Cache-Control'), 'no-store');
  const { id } = raw.prepare('SELECT id FROM owner_sessions').get() ?? {};
  assert.match(String(id), /^[0-9a-f]{64}$/);
  assert(!cookie.includes(String(id)));
  const out = await send('/api/owner/logout', { method: 'POST', headers: { Origin: origin, Cookie: cookie } });
  assert.match(out.headers.get('Set-Cookie') ?? '', / Max-Age=0$/);
  assert.equal(sessions(), 0);
  assert.equal((await send('/api/owner/settings', { headers: { Cookie: cookie } })).status, 401);
  for (let i = 0; i < 10; i++) assert.equal((await login()).status, 200);
  assert.equal(sessions(), 8);
});

test('missing setup, cross-origin access, incorrect tokens and expired or rotated sessions fail closed', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  const post = (url: string, token = env.OWNER_ACCESS_TOKEN, from = new URL(url).origin) =>
    new Request(`${url}/api/owner/login`, { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }) });
  assert.equal((await worker.fetch(post(origin), { ...env, OWNER_ACCESS_TOKEN: '' })).status, 503);
  assert.equal((await worker.fetch(post('http://symind.example.test'), { ...env, ALLOW_LOCAL_HTTP: '1' })).status, 503);
  assert.equal((await worker.fetch(post(origin, secret()), env)).status, 401);
  assert.equal((await worker.fetch(post(origin, env.OWNER_ACCESS_TOKEN, 'https://elsewhere.example.test'), env)).status, 403);
  assert.equal((await worker.fetch(post(origin, 'x'.repeat(513)), env)).status, 401);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM owner_sessions').get()?.n, 0);
  const response = await worker.fetch(post(origin), env);
  const cookie = response.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  const access = () => new Request(`${origin}/api/owner/settings`, { headers: { Cookie: cookie } });
  assert.equal((await worker.fetch(access(), { ...env, OWNER_ACCESS_TOKEN: secret() })).status, 401);
  raw.exec('UPDATE owner_sessions SET expires_at = 0');
  assert.equal((await worker.fetch(access(), env)).status, 401);
  const local = await worker.fetch(post('http://127.0.0.1:8787'), { ...env, ALLOW_LOCAL_HTTP: '1' });
  assert.equal(local.status, 200);
  assert.match(local.headers.get('Set-Cookie') ?? '', /^symind_local=/);
  assert(!local.headers.get('Set-Cookie')?.includes('; Secure'));
});

test('current student-data routes deny anonymous reads and require owner and exact origin for writes', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  const canvas = 'https://symind-fixture.instructure.com';
  const local = { ...env, CANVAS_ORIGIN: canvas, CONNECTOR_ENCRYPTION_KEY: secret() };
  const connection = '/api/owner/connections/canvas';
  const goal = '/api/owner/goals/school-day';
  const inbox = '/api/owner/inbox';
  // Call the actual Worker directly; no bound scheduler, live feed or network.
  const send = (path: string, body: object, headers: Record<string, string>) =>
    worker.fetch(new Request(origin + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), local);
  const login = await send('/api/owner/login', { token: env.OWNER_ACCESS_TOKEN }, { Origin: origin });
  assert.equal(login.status, 200);
  const Cookie = login.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  assert.match(Cookie, /^__Host-symind=/);
  const owner = { Cookie, Origin: origin };
  const save = await send(connection, {
    action: 'save', url: `${canvas}/feeds/calendars/synthetic-disconnect_123456.ics`,
  }, owner);
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), { saved: true });
  const reviewHeader = 'X-Symind-Goal-Review';
  const readReview = async () => {
    const response = await worker.fetch(new Request(origin + goal, { headers: owner }), local);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const value = response.headers.get(reviewHeader);
    assert.ok(value);
    return value;
  };
  const reviewedAbsence = await readReview();
  const schedule = await send(goal, { action: 'save', localTime: '08:00', timeZone: 'UTC' },
    { ...owner, [reviewHeader]: reviewedAbsence });
  assert.equal(schedule.status, 200);
  assert.equal((await schedule.json()).goal.status, 'active');
  raw.exec(`
    UPDATE connections SET last_success_at = 42 WHERE id = 'canvas-pilot';
    INSERT INTO canvas_working_cache (connection_id, config_revision, attempted_at, succeeded_at, records_json)
      VALUES ('canvas-pilot', 1, 42, 42, '[{"title":"Synthetic cached deadline"}]');
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary, source_revision)
      VALUES ('fixture-run', 'canvas-school-day', 1, 40, 'completed', 40, 42, 'deadline_added', 1);
    INSERT INTO inbox_items (id, run_id, change_id, title, created_at, read_at) VALUES
      ('fixture-notice', 'fixture-run', 'fixture-change', 'Synthetic unread notice', 42, NULL),
      ('fixture-read', 'fixture-run', 'fixture-read-change', 'Synthetic read notice', 42, 43);
  `);
  const snapshot = () => ({
    settings: raw.prepare('SELECT * FROM owner_settings').all(),
    connection: { ...raw.prepare("SELECT * FROM connections WHERE id = 'canvas-pilot'").get() },
    goal: { ...raw.prepare("SELECT * FROM goals WHERE id = 'canvas-school-day'").get() },
    cache: raw.prepare('SELECT * FROM canvas_working_cache').all(),
    history: raw.prepare('SELECT * FROM run_history').all(),
    inbox: raw.prepare('SELECT * FROM inbox_items ORDER BY id').all(),
  });
  const before = snapshot();
  assert.equal(before.connection?.enabled, 1);
  assert.equal(before.goal?.status, 'active');
  assert.equal(before.cache.length, 1);
  assert.deepEqual(before.inbox.map(row => [row.id, row.read_at]), [['fixture-notice', null], ['fixture-read', 43]]);
  const reviewedSchedule = await readReview();
  assert.notEqual(reviewedSchedule, reviewedAbsence);
  const change = { action: 'save', localTime: '09:30', timeZone: 'UTC' };
  for (const version of [null, '*', reviewedSchedule + ', ' + reviewedSchedule, 'v1.9007199254740992.1']) {
    const response = await send(goal, change, version === null ? owner : { ...owner, [reviewHeader]: version });
    assert.equal(response.status, 428);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get(reviewHeader), null);
    assert.deepEqual(await response.json(), { error: 'schedule_review_required' });
    assert.deepEqual(snapshot(), before);
  }
  for (const version of [reviewedAbsence, 'v1.1.5', 'v1.5.1']) {
    const response = await send(goal, change, { ...owner, [reviewHeader]: version });
    assert.equal(response.status, 412);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get(reviewHeader), null);
    assert.deepEqual(await response.json(), { error: 'schedule_review_stale' });
    assert.deepEqual(snapshot(), before);
  }
  const reads = ['/api/owner/settings', connection, goal, inbox, '/api/owner/activity', '/api/owner/today/canvas'];
  for (const path of reads) {
    const response = await worker.fetch(new Request(origin + path), local);
    assert.equal(response.status, 401, `GET ${path} requires an owner session`);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
    assert.deepEqual(snapshot(), before);
  }
  const denied: [Record<string, string>, number, string][] = [
    [{ Origin: origin }, 401, 'unauthorized'],
    [{ Cookie }, 403, 'origin_not_allowed'],
    [{ Cookie, Origin: 'https://elsewhere.example.test' }, 403, 'origin_not_allowed'],
  ];
  const writes = [
    [connection, { action: 'save', url: `${canvas}/feeds/calendars/synthetic-replacement_123456.ics` }],
    [connection, { action: 'remove' }],
    [goal, { action: 'save', localTime: '09:30', timeZone: 'UTC' }],
    [goal, { action: 'pause' }],
    [inbox, { id: 'fixture-notice', read: true }],
    [inbox, { id: 'fixture-read', read: false }],
  ] as const;
  for (const [path, body] of writes) {
    const operation = 'action' in body ? body.action : body.read ? 'mark read' : 'mark unread';
    for (const [headers, status, error] of denied) {
      const response = await send(path, body, path === goal && operation === 'save' ?
        { ...headers, [reviewHeader]: reviewedSchedule } : headers);
      assert.equal(response.status, status, `POST ${path} (${operation}) must return ${error}`);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(await response.json(), { error });
      assert.deepEqual(snapshot(), before, `Denied ${operation} must leave every stored row unchanged`);
    }
  }

  // Contrast with the ordinary authorized behavior on precisely these rows.
  const removed = await send(connection, { action: 'remove' }, owner);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { saved: false });
  assert.deepEqual(snapshot(), {
    ...before,
    connection: { ...before.connection, enabled: 0, encrypted_config: null, last_success_at: null, config_revision: 2 },
    goal: { ...before.goal, status: 'paused', next_run_at: null, revision: 2 },
    cache: [],
  });
  const disconnected = snapshot();
  const refused = await send(goal, change, { ...owner, [reviewHeader]: reviewedSchedule });
  assert.equal(refused.status, 412);
  assert.deepEqual(await refused.json(), { error: 'schedule_review_stale' });
  assert.deepEqual(snapshot(), disconnected);
});

test('Canvas Today keeps its private bounded DTO and one cache read through the shared observation', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  const canvas = 'https://symind-fixture.instructure.com';
  const observed = Date.now() - 60_000;
  const due = new Date(observed + 86_400_000).toISOString().slice(0, 10);
  raw.exec(`
    INSERT INTO connections (id, kind, label, encrypted_config)
    VALUES ('canvas-pilot', 'ical', 'Synthetic Canvas', 'synthetic-not-a-credential');
  `);
  raw.prepare(`
    INSERT INTO canvas_working_cache (connection_id, config_revision, attempted_at, succeeded_at, records_json)
    VALUES ('canvas-pilot', 1, ?, ?, ?)
  `).run(observed, observed, JSON.stringify([
    {
      uid: 'lesson-a', title: 'Synthetic calendar review', kind: 'deadline',
      when: { kind: 'date', value: due }, sourceUrl: `${canvas}/calendar?month=03&extra=omit#assignment_31`,
    },
    {
      uid: 'lesson-b', title: 'Synthetic private link removed', kind: 'deadline',
      when: { kind: 'date', value: due }, sourceUrl: `${canvas}/feeds/calendars/synthetic-private.ics`,
    },
    {
      uid: 'lesson-c', title: 'Synthetic event excluded', kind: 'event',
      when: { kind: 'date', value: due }, sourceUrl: null,
    },
  ]));
  let cacheQueries = 0;
  const db = {
    ...env.DB,
    prepare(sql: string) {
      if (sql.includes('canvas_working_cache')) cacheQueries++;
      return env.DB.prepare(sql);
    },
  };
  const routeEnv = { ...env, DB: db, CANVAS_ORIGIN: canvas };
  const path = `${origin}/api/owner/today/canvas`;
  assert.equal((await worker.fetch(new Request(path), routeEnv)).status, 401);
  assert.equal(cacheQueries, 0);

  const logged = await worker.fetch(new Request(`${origin}/api/owner/login`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.OWNER_ACCESS_TOKEN }),
  }), routeEnv);
  assert.equal(logged.status, 200);
  const cookie = logged.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  async function read() {
    const response = await worker.fetch(new Request(path, { headers: { Cookie: cookie } }), routeEnv);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return response.json();
  }
  const unscheduled = { state: 'paused', schedule: 'unscheduled', lastSuccess: observed, nextCheckAt: null, timeZone: 'UTC', deadlines: [
    { title: 'Synthetic calendar review', due: { kind: 'date', value: due }, sourceUrl: `${canvas}/calendar?month=03#assignment_31` },
    { title: 'Synthetic private link removed', due: { kind: 'date', value: due }, sourceUrl: null },
  ] };
  assert.deepEqual(await read(), unscheduled);
  assert.equal(cacheQueries, 1);
  raw.prepare("UPDATE canvas_working_cache SET attempted_at = ?, diagnostic = 'too_large'").run(observed + 1);
  assert.deepEqual(await read(), { ...unscheduled, state: 'capacity' });
  assert.equal(cacheQueries, 2);
  raw.exec("UPDATE connections SET enabled = 0 WHERE id = 'canvas-pilot'");
  assert.deepEqual(await read(), {
    state: 'disconnected', schedule: 'unscheduled', timeZone: 'UTC', nextCheckAt: null, lastSuccess: null, deadlines: [],
  });
  assert.equal(cacheQueries, 3);
});

test('inbox is private, bounded, safely linked and keeps read state across repeated updates', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  const canvas = 'https://symind-fixture.instructure.com';
  raw.exec(`
    INSERT INTO goals (id, title, schedule_json, time_zone, status) VALUES ('fixture', 'Fixture', '{}', 'UTC', 'paused');
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at)
    VALUES ('run', 'fixture', 1, 42, 'completed', 42);
  `);
  const insert = raw.prepare(`
    INSERT INTO inbox_items (id, run_id, change_id, title, source_url, created_at) VALUES (?, 'run', ?, ?, ?, ?)
  `);
  for (let n = 0; n < 33; n++) {
    const id = `run:fixture_${String(n).padStart(2, '0')}`;
    insert.run(id, id, n === 0 ? '<b>Fixture</b>' : 'Synthetic deadline', n === 0 ?
      `${canvas}/calendar?month=02&private=redacted#assignment_41` :
      n === 1 ? `${canvas}/feeds/calendars/not-a-source.ics` : n === 2 ? 'bad:link' : null, n < 32 ? 44 : 43);
  }
  const signedIn = await worker.fetch(new Request(`${origin}/api/owner/login`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.OWNER_ACCESS_TOKEN }),
  }), env);
  const cookie = signedIn.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  const send = (query = '', init?: RequestInit) =>
    worker.fetch(new Request(`${origin}/api/owner/inbox${query}`, init), { ...env, CANVAS_ORIGIN: canvas });
  const read = (query = '') => send(query, { headers: { Cookie: cookie } });
  const post = (id: string, state: unknown, from: string, auth = cookie) => send('', {
    method: 'POST', headers: { Origin: from, Cookie: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, read: state }),
  });
  const id = 'run:fixture_00';
  assert.equal((await send()).status, 401);
  assert.equal((await post(id, true, origin, '')).status, 401);
  assert.equal((await post(id, true, 'https://elsewhere.example.test')).status, 403);
  assert.equal((await post(id, 'true', origin)).status, 400);
  assert.equal((await post('run:missing', true, origin)).status, 404);
  assert.equal((await read('?before=missing')).status, 400);
  assert.equal((await read('?before=a&before=b')).status, 400);
  const response = await read();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const first = await response.json();
  assert.equal(first.entries.length, 30);
  assert.equal(first.nextBefore, 'run:fixture_29');
  assert.deepEqual(first.entries[0], { id, title: '<b>Fixture</b>', createdAt: 44, readAt: null,
    sourceUrl: `${canvas}/calendar?month=02#assignment_41` });
  assert.equal(first.entries[1].sourceUrl, null);
  assert.equal(first.entries[2].sourceUrl, null);
  const second = await (await read(`?before=${encodeURIComponent(first.nextBefore)}`)).json();
  assert.deepEqual(second.entries.map((row: { id: string }) => row.id), ['run:fixture_30', 'run:fixture_31', 'run:fixture_32']);
  assert.equal(second.nextBefore, null);
  const marked = await (await post(id, true, origin)).json();
  assert.equal(marked.id, id);
  assert.equal(typeof marked.readAt, 'number');
  assert.deepEqual(await (await post(id, true, origin)).json(), marked);
  assert.equal((await (await read()).json()).entries[0].readAt, marked.readAt);
  assert.deepEqual(await (await post(id, false, origin)).json(), { id, readAt: null });
});

test('calendar activity is private, indexed by goal, bounded, and redacts raw run details', async t => {
  const { raw, env } = fixture();
  t.after(() => raw.close());
  raw.exec(`
    INSERT INTO connections (id, kind, label, config_revision) VALUES ('canvas', 'ical', 'Not exposed', 2);
    INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status, revision, next_run_at)
      VALUES ('canvas-school-day', 'canvas', 'Not exposed', '{}', 'UTC', 'active', 3, 25),
        ('another-goal', NULL, 'Unrelated goal', '{}', 'UTC', 'paused', 1, NULL);
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at)
      VALUES ('other', 'another-goal', 1, 26, 'completed', 26);
  `);
  const insert = raw.prepare(`
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, finished_at, summary, source_revision, claim_token)
      VALUES (?, 'canvas-school-day', 3, ?, ?, 1, ?, ?, ?, 'synthetic-private-claim')
  `);
  for (let n = 1; n <= 20; n++) insert.run(`quiet-${n}`, n, 'completed', n + 1, 'no_change', 2);
  insert.run('notice', 21, 'completed', 22, 'deadline_updates', 2);
  insert.run('failed', 22, 'failed', 23, 'synthetic-private-diagnostic', 2);
  insert.run('capacity', 23, 'failed', 24, 'too_large', 2);
  insert.run('orphan', 24, 'running', null, null, 1);
  insert.run('current', 25, 'pending', null, null, 2);
  const send = (path: string, init?: RequestInit) => worker.fetch(new Request(origin + path, init), env);
  const path = '/api/owner/activity';
  assert.equal((await send(path)).status, 401);
  const login = await send('/api/owner/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.OWNER_ACCESS_TOKEN }) });
  assert.equal(login.status, 200);
  const Cookie = login.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  const headers = { Cookie, Origin: origin };
  const write = await send(path, { method: 'POST', headers });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('Allow'), 'GET');
  const response = await send(`${path}?limit=1000`, { headers });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const { entries } = await response.json();
  assert.equal(entries.length, 20);
  assert.equal(entries.at(-1)?.scheduledAt, 6);
  assert.deepEqual(entries.slice(0, 6), [
    { scheduledAt: 25, finishedAt: null, outcome: 'queued' },
    { scheduledAt: 24, finishedAt: null, outcome: 'superseded' },
    { scheduledAt: 23, finishedAt: 24, outcome: 'capacity' },
    { scheduledAt: 22, finishedAt: 23, outcome: 'workflow_failed' },
    { scheduledAt: 21, finishedAt: 22, outcome: 'updated' },
    { scheduledAt: 20, finishedAt: 21, outcome: 'quiet' },
  ]);
  assert(!JSON.stringify(entries).includes('synthetic-private'));
  await send('/api/owner/logout', { method: 'POST', headers });
  assert.equal((await send(path, { headers })).status, 401);
});
