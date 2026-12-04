import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Statement } from '../apps/worker/src/auth.ts';
import { projectCanvasObservation, readCanvasWorkingSet, saveCanvasObservation } from '../apps/worker/src/canvas-cache.ts';
import { setCanvasConfig } from '../apps/worker/src/canvas-config.ts';
import type { CanvasRecord } from '../apps/worker/src/canvas-snapshot.ts';

const time = Date.parse('2027-01-28T10:00:00Z');
const origin = 'https://symind-fixture.instructure.com';
const env = { CANVAS_ORIGIN: origin, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };
const link = `${origin}/feeds/calendars/synthetic-config_123456.ics`;
const item = (uid: string, value = '2027-01-29', kind: CanvasRecord['kind'] = 'deadline'): CanvasRecord => ({
  uid, title: 'Synthetic assignment', kind, when: { kind: 'date', value }, sourceUrl: null,
});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  for (const name of ['0001_foundation', '0002_owner_sessions', '0003_canvas_config_revision', '0004_canvas_working_cache']) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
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
    batch: async () => { throw new Error('Not expected'); },
  };
  return { sql, db };
}

test('shared Canvas observation keeps bounded source data, not connector diagnostics or authority', () => {
  const now = Date.parse('2027-03-10T12:00:00Z');
  const source = {
    attempted_at: null,
    succeeded_at: null,
    diagnostic: null,
    records_json: null,
    encrypted_config: 'synthetic-config-not-copied',
    permissions: ['synthetic-field-not-copied'],
  };
  const waiting = {
    sourceId: 'canvas-pilot', attemptedAt: null, lastSuccess: null, outcome: 'waiting', records: [],
  };
  assert.deepEqual(projectCanvasObservation(source, now, 'UTC'), waiting);
  const record = (index: number): CanvasRecord => ({
    uid: `fixture-${index}`, title: `Synthetic record ${index}`, kind: 'deadline',
    when: { kind: 'date', value: '2027-03-11' }, sourceUrl: null,
  });
  const projected = projectCanvasObservation({
    ...source, attempted_at: now, succeeded_at: now,
    records_json: JSON.stringify(Array.from({ length: 67 }, (_, i) => record(i))),
  }, now, 'UTC');
  assert.deepEqual(Object.keys(projected).sort(), ['attemptedAt', 'lastSuccess', 'outcome', 'records', 'sourceId']);
  assert.equal(projected.outcome, 'available');
  assert.equal(projected.lastSuccess, now);
  assert.equal(projected.records.length, 64);
  for (const [diagnostic, outcome] of [['rate_limited', 'failed'], ['too_large', 'capacity']] as const) {
    assert.deepEqual(projectCanvasObservation({
      ...source, attempted_at: now + 1, succeeded_at: now, diagnostic, records_json: JSON.stringify([record(0)]),
    }, now + 1, 'UTC'), {
      ...waiting, attemptedAt: now + 1, lastSuccess: now, outcome, records: [record(0)],
    });
  }
  assert.deepEqual(projectCanvasObservation({
    ...source, attempted_at: now + 2, diagnostic: 'unavailable',
  }, now + 2, 'UTC'), { ...waiting, attemptedAt: now + 2, outcome: 'failed' });
});

test('keeps the last good normalized records when a refresh fails, marks them stale and recovers', async () => {
  const { db, sql } = fixture();
  try {
    await setCanvasConfig(db, env, { action: 'save', url: link });
    assert.equal(await readCanvasWorkingSet(db, time, 'UTC'), null);
    assert.equal(await saveCanvasObservation(db, 1, time, 'UTC', { ok: true, records: [item('first')] }), true);
    assert.equal((await readCanvasWorkingSet(db, time, 'UTC'))?.stale, false);
    await saveCanvasObservation(db, 1, time + 1, 'UTC', { ok: false, reason: 'rate_limited' });
    assert.deepEqual(await readCanvasWorkingSet(db, time + 1, 'UTC'), {
      attemptedAt: time + 1, lastSuccess: time, diagnostic: 'rate_limited', stale: true, records: [item('first')],
    });
    assert.equal(await saveCanvasObservation(db, 1, time + 2, 'UTC', { ok: true, records: [item('second')] }), true);
    assert.equal((await readCanvasWorkingSet(db, time + 2, 'UTC'))?.stale, false);
    assert.equal((await readCanvasWorkingSet(db, time + 2, 'UTC'))?.records[0]?.uid, 'second');
    assert.equal((await readCanvasWorkingSet(db, time + 36 * 3_600_000 + 2, 'UTC'))?.stale, true);
  } finally { sql.close(); }
});

test('rejects old and duplicate attempts, purges data on revision changes and refuses disconnected writes', async () => {
  const { db, sql } = fixture();
  try {
    await setCanvasConfig(db, env, { action: 'save', url: link });
    assert.equal(await saveCanvasObservation(db, 1, time, 'UTC', { ok: false, reason: 'invalid_calendar' }), true);
    assert.equal((await readCanvasWorkingSet(db, time, 'UTC'))?.lastSuccess, null);
    assert.equal(await saveCanvasObservation(db, 1, time, 'UTC', { ok: true, records: [item('duplicate')] }), false);
    assert.equal(await saveCanvasObservation(db, 1, time - 1, 'UTC', { ok: true, records: [item('late')] }), false);
    await setCanvasConfig(db, env, { action: 'save', url: link });
    assert.equal(await readCanvasWorkingSet(db, time, 'UTC'), null);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM canvas_working_cache').get()?.n, 0);
    assert.equal(await saveCanvasObservation(db, 1, time + 5, 'UTC', { ok: true, records: [item('superseded')] }), false);
    assert.equal(await saveCanvasObservation(db, 2, time + 4, 'UTC', { ok: true, records: [item('current')] }), true);
    await setCanvasConfig(db, env, { action: 'remove' });
    assert.equal(await readCanvasWorkingSet(db, time + 5, 'UTC'), null);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM canvas_working_cache').get()?.n, 0);
    assert.equal(await saveCanvasObservation(db, 3, time + 6, 'UTC', { ok: true, records: [item('disconnected')] }), false);
  } finally { sql.close(); }
});

test('caps the near-term projection and gives deadlines priority without keeping a raw feed', async () => {
  const { db, sql } = fixture();
  try {
    await setCanvasConfig(db, env, { action: 'save', url: link });
    const events = Array.from({ length: 100 }, (_, i) => item(`meeting-${i}`, '2027-01-28', 'event'));
    const subset = [item('too-old', '2026-10-03'), item('too-far', '2027-12-31'), ...events, item('priority')];
    assert.equal(await saveCanvasObservation(db, 1, time, 'UTC', { ok: true, records: subset }), true);
    const view = await readCanvasWorkingSet(db, time, 'UTC');
    assert.equal(view?.records.length, 64);
    assert.equal(view?.records[0]?.uid, 'priority');
    assert.equal(view?.records.some(x => x.uid === 'too-old' || x.uid === 'too-far'), false);
    const row = sql.prepare('SELECT records_json FROM canvas_working_cache').get();
    assert.equal(String(row?.records_json).includes('synthetic-config'), false);
    assert.equal((await readCanvasWorkingSet(db, time + 45 * 86_400_000, 'UTC'))?.records.length, 0);
  } finally { sql.close(); }
});

test('prioritizes Sydney civil-day deadlines at the UTC day boundary and compares timed deadlines to now', async () => {
  const { db, sql } = fixture();
  try {
    const observed = Date.parse('2026-12-01T21:00:00Z');
    const zone = 'Australia/Sydney';
    await setCanvasConfig(db, env, { action: 'save', url: link });
    const yesterday = Array.from({ length: 64 }, (_, i) => item(`yesterday-${i}`, '2026-12-01'));
    const earlierToday: CanvasRecord = { ...item('earlier-today'), when: {
      kind: 'instant', timeZone: 'UTC', value: '2026-12-01T20:00:00.000Z',
    } };
    const upcoming = item('future', '2026-12-03');
    const today = item('all-day-today', '2026-12-02');
    assert.equal(await saveCanvasObservation(db, 1, observed, zone, {
      ok: true, records: [...yesterday, earlierToday, upcoming, today],
    }), true);
    const stored = await readCanvasWorkingSet(db, observed, zone);
    assert.equal(stored?.records.length, 64);
    assert.deepEqual(stored?.records.slice(0, 3).map(record => record.uid),
      ['all-day-today', 'future', 'earlier-today']);
  } finally { sql.close(); }
});
