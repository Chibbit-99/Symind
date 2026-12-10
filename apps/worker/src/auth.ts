import { canvasActivity } from './canvas-activity.ts';
import { canvasToday } from './canvas-today.ts';
import { inboxPage, inboxReadState } from './inbox.ts';
import { goalReviewHeader, schoolDayGoalStatus, updateSchoolDayGoal } from './school-day-goal.ts';
import { canvasStatus, setCanvasConfig } from './canvas-config.ts';
import type { CanvasEnv } from './canvas-config.ts';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const ttl = 12 * 60 * 60;
const utf8 = new TextEncoder();

export interface Statement {
  bind(...values: (string | number)[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface SessionDb {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<unknown>;
}
export interface OwnerEnv {
  DB?: SessionDb;
  OWNER_ACCESS_TOKEN?: string;
  ALLOW_LOCAL_HTTP?: string;
}

function cookieTarget(url: URL, env: OwnerEnv) {
  if (url.protocol === 'https:') return { name: '__Host-symind', secure: '; Secure' };
  if (env.ALLOW_LOCAL_HTTP === '1' && url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return { name: 'symind_local', secure: '' };
  }
  return null;
}

const hmac = (token: string, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', utf8.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

function sessionToken() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sessionId(secret: string, token: string) {
  const bytes = await crypto.subtle.sign('HMAC', await hmac(secret, 'sign'), utf8.encode(`session:${token}`));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function requestToken(request: Request, name: string) {
  const prefix = `${name}=`;
  const text = request.headers.get('Cookie') ?? '';
  if (text.length > 8192) return null;
  const matches = text.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  const token = matches.length === 1 ? matches[0]?.slice(prefix.length) : null;
  return token && tokenPattern.test(token) ? token : null;
}

function json(body: object, status = 200, extra: Record<string, string> = {}) {
  return Response.json(body, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}

async function smallJson(request: Request): Promise<unknown> {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(512);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
  } catch { return null; }
  finally { reader.releaseLock(); }
}

export async function ownerRoute(request: Request, env: CanvasEnv, url: URL, nowMs = Date.now()) {
  const path = url.pathname;
  const canvas = path === '/api/owner/connections/canvas';
  const schoolDayGoal = path === '/api/owner/goals/school-day';
  const inbox = path === '/api/owner/inbox';
  const settingsRoute = canvas || schoolDayGoal || inbox;
  const activity = path === '/api/owner/activity';
  const readRoute = activity || path === '/api/owner/session' || path === '/api/owner/settings' || path === '/api/owner/today/canvas';
  const method = settingsRoute ? (request.method === 'POST' ? 'POST' : 'GET') : readRoute ? 'GET' :
    path === '/api/owner/login' || path === '/api/owner/logout' ? 'POST' : null;
  if (!method) return json({ error: 'not_found' }, 404);
  if (request.method !== method) return json({ error: 'method_not_allowed' }, 405, { Allow: settingsRoute ? 'GET, POST' : method });
  const target = cookieTarget(url, env);
  const { DB: db, OWNER_ACCESS_TOKEN: secret } = env;
  if (!target || !db || !secret || !tokenPattern.test(secret)) return json({ error: 'owner_setup_required' }, 503);
  if (method === 'POST' && request.headers.get('Origin') !== url.origin) return json({ error: 'origin_not_allowed' }, 403);
  const now = Math.floor(nowMs / 1000);
  const cookie = (value: string, age: number) => `${target.name}=${value}; Path=/; HttpOnly; SameSite=Strict${target.secure}; Max-Age=${age}`;

  try {
    if (path === '/api/owner/login') {
      const input = await smallJson(request);
      const value = typeof input === 'object' && input && 'token' in input ? input.token : null;
      if (typeof value !== 'string' || !tokenPattern.test(value)) return json({ error: 'invalid_credential' }, 401);
      // Compare through Web Crypto verification rather than a JS string comparison.
      const signature = await crypto.subtle.sign('HMAC', await hmac(value, 'sign'), utf8.encode('owner-login-v1'));
      const valid = await crypto.subtle.verify('HMAC', await hmac(secret, 'verify'), signature, utf8.encode('owner-login-v1'));
      if (!valid) return json({ error: 'invalid_credential' }, 401);
      const token = sessionToken();
      const previous = requestToken(request, target.name);
      const expiry = now + ttl;
      const statements = [db.prepare('DELETE FROM owner_sessions WHERE expires_at <= ?').bind(now)];
      if (previous) statements.push(db.prepare('DELETE FROM owner_sessions WHERE id = ?').bind(await sessionId(secret, previous)));
      statements.push(db.prepare('INSERT INTO owner_sessions (id, expires_at) VALUES (?, ?)').bind(await sessionId(secret, token), expiry));
      // Keep a short bounded set per single-owner deployment.
      statements.push(db.prepare('DELETE FROM owner_sessions WHERE id IN (SELECT id FROM owner_sessions ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET 8)'));
      await db.batch(statements);
      return json({ authenticated: true, expiresAt: expiry }, 200, { 'Set-Cookie': cookie(token, ttl) });
    }

    const token = requestToken(request, target.name);
    const id = token ? await sessionId(secret, token) : null;
    if (path === '/api/owner/logout') {
      if (id) await db.prepare('DELETE FROM owner_sessions WHERE id = ?').bind(id).run();
      return json({ authenticated: false }, 200, { 'Set-Cookie': cookie('', 0) });
    }
    const session = id ? await db.prepare(
      'SELECT expires_at FROM owner_sessions WHERE id = ? AND expires_at > ?',
    ).bind(id, now).first<{ expires_at: number }>() : null;
    if (path === '/api/owner/session') {
      return json(session ? { authenticated: true, expiresAt: session.expires_at } : { authenticated: false });
    }
    if (!session) return json({ error: 'unauthorized' }, 401);
    if (path === '/api/owner/today/canvas') return json(await canvasToday(db, env, nowMs));
    if (activity) return json(await canvasActivity(db));
    if (inbox) {
      if (method === 'POST') {
        const result = await inboxReadState(db, await smallJson(request), nowMs);
        if (result === 'invalid') return json({ error: 'invalid_inbox_update' }, 400);
        if (result === null) return json({ error: 'not_found' }, 404);
        return json(result);
      }
      const result = await inboxPage(db, env, url.searchParams);
      if (result === 'invalid') return json({ error: 'invalid_inbox_cursor' }, 400);
      return json(result);
    }
    if (canvas) {
      if (method === 'GET') return json(await canvasStatus(db, env));
      const result = await setCanvasConfig(db, env, await smallJson(request));
      if (result === 'setup') return json({ error: 'canvas_setup_required' }, 503);
      if (result === 'invalid') return json({ error: 'invalid_canvas_feed' }, 400);
      return json({ saved: result === 'saved' });
    }
    if (schoolDayGoal) {
      if (method === 'POST') {
        const result = await updateSchoolDayGoal(db, env, await smallJson(request), nowMs, request.headers.get(goalReviewHeader));
        if (result === 'review_required') return json({ error: 'schedule_review_required' }, 428);
        if (result === 'review_stale') return json({ error: 'schedule_review_stale' }, 412);
        if (result === 'invalid') return json({ error: 'invalid_school_day_schedule' }, 400);
        if (result === 'source_needed') return json({ error: 'canvas_feed_required' }, 409);
      }
      const { projection, reviewVersion } = await schoolDayGoalStatus(db, env);
      return json(projection, 200, reviewVersion ? { [goalReviewHeader]: reviewVersion } : {});
    }
    const settings = await db.prepare('SELECT time_zone FROM owner_settings WHERE singleton = 1').first<{ time_zone: string }>();
    return json({ timeZone: settings?.time_zone ?? null });
  } catch {
    return json({ error: 'owner_access_unavailable' }, 503);
  }
}
