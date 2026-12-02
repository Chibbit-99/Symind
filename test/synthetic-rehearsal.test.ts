import assert from 'node:assert/strict';
import test from 'node:test';
import { sealCanvasUrl } from '../apps/worker/src/canvas-config.ts';
import { movedDeadlines, readCanvasSnapshot } from '../apps/worker/src/canvas-snapshot.ts';
import { REHEARSAL_FEED, REHEARSAL_ORIGIN, rehearsalEnv, rehearsalWindow, syntheticTransport } from '../apps/worker/src/synthetic-calendar.ts';

test('synthetic rehearsal expires and never uses a school origin from configuration', () => {
  const at = '2027-03-09T12:30:00Z';
  const window = rehearsalWindow(at);
  assert.ok(window);
  for (const invalid of ['2027-02-31T12:30:00Z', '2027-03-09T12:30:01Z', '2027-03-09T12:30:00+00:00', '', undefined]) {
    assert.equal(rehearsalWindow(invalid), null);
  }
  const env = { CANVAS_SCHEDULE_ENABLED: '1', CANVAS_ORIGIN: 'https://a-real-school.instructure.com',
    SYMIND_SYNTHETIC_SWITCH_AT: at };
  assert.equal(rehearsalEnv(env, window.startsAt - 1).CANVAS_SCHEDULE_ENABLED, '0');
  assert.equal(rehearsalEnv(env, window.startsAt).CANVAS_SCHEDULE_ENABLED, '1');
  assert.equal(rehearsalEnv(env, window.endsAt - 1).CANVAS_ORIGIN, REHEARSAL_ORIGIN);
  assert.equal(rehearsalEnv(env, window.endsAt).CANVAS_SCHEDULE_ENABLED, '0');
  assert.equal(rehearsalEnv({ ...env, CANVAS_SCHEDULE_ENABLED: '0' }, window.switchAt).CANVAS_SCHEDULE_ENABLED, '0');
});

test('synthetic pilot reads 48 bundled assignments, then detects exactly one safe move twice identically', async () => {
  const window = rehearsalWindow('2027-03-09T12:30:00Z');
  assert.ok(window);
  const { switchAt } = window;
  const env = { CANVAS_ORIGIN: REHEARSAL_ORIGIN, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };
  const config = await sealCanvasUrl(REHEARSAL_FEED, env);
  assert.ok(config);
  const before = syntheticTransport(switchAt, switchAt - 1);
  const after = syntheticTransport(switchAt, switchAt);
  assert.equal((await before('https://a-real-school.instructure.com/calendar')).status, 404);
  const load = (transport: typeof before) => readCanvasSnapshot(config, env, transport, undefined, 'pilot');
  const baseline = await load(before);
  const moved = await load(after);
  assert.ok(baseline.ok && moved.ok);
  assert.equal(baseline.records.length, 48);
  assert.equal(moved.records.length, 48);
  const notices = movedDeadlines(baseline.records, moved.records);
  assert.deepEqual(notices.map(record => record.uid), ['event-assignment-41']);
  assert.deepEqual(notices[0]?.when, { kind: 'date', value: '2027-03-12' });
  assert.equal(new URL(notices[0]?.sourceUrl ?? '').origin, REHEARSAL_ORIGIN);
  assert.deepEqual(await load(after), moved);
  assert.deepEqual(movedDeadlines(moved.records, moved.records), []);
});
