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
  for (const name of ['0001_foundation.sql', '0002_owner_sessions.sql']) {
    raw.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  raw.exec("INSERT INTO owner_settings(singleton, time_zone) VALUES (1, 'Australia/Sydney')");
  const ops = new WeakMap<Statement, () => unknown>();
  function statement(sql: string, values: (string | number)[] = []): Statement {
    const obj: Statement = {
      bind: (...next) => statement(sql, next),
      async first<T>() { return (raw.prepare(sql).get(...values) as T | undefined) ?? null; },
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
