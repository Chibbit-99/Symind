import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sealCanvasUrl } from '../apps/worker/src/canvas-config.ts';
import { movedDeadlines, readCanvasSnapshot } from '../apps/worker/src/canvas-snapshot.ts';
import { MAX_PILOT_CALENDAR_BYTES, MAX_PILOT_CALENDAR_ITEMS, MAX_PILOT_NAMED_DATES, MAX_SNAPSHOT_BYTES, previewCalendar } from '../packages/shared/src/calendar.ts';

const origin = 'https://symind-fixture.instructure.com';
const privateCode = 'synthetic-only_123456';
const url = `${origin}/feeds/calendars/${privateCode}.ics`;
const env = { CANVAS_ORIGIN: origin, CONNECTOR_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString('base64url') };
const encrypted = await sealCanvasUrl(url, env);
assert.ok(encrypted);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/canvas-${name}.ics`, import.meta.url), 'utf8')
  .replaceAll('https://school.example.test', origin);
const calendar = (value: string, type: string = 'text/calendar') =>
  new Response(value, { headers: { 'Content-Type': type } });

test('fetches only approved URL with no ambient credentials, cache, or redirects and sees a date move at SEQUENCE:0', async () => {
  const before = await readCanvasSnapshot(encrypted, env, async (destination, init) => {
    assert.equal(destination, url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, 'GET');
    assert.deepEqual(init.headers, { Accept: 'text/calendar' });
    return calendar(fixture('baseline'), 'text/plain; charset=utf-8');
  });
  const after = await readCanvasSnapshot(encrypted, env, async () => calendar(fixture('moved')));
  assert.ok(before.ok && after.ok);
  assert.equal(before.records[1]?.kind, 'event');
  assert.equal(after.records[2]?.kind, 'deadline');
  assert.deepEqual(after.records[2]?.when, { kind: 'date', value: '2027-02-08' });
  const moved = movedDeadlines(before.records, after.records);
  assert.equal(moved.length, 1);
  assert.equal(moved[0]?.uid, 'event-assignment-41');
  assert.ok(moved[0]?.sourceUrl?.endsWith('month=02&year=2027#assignment_41'));
  assert.deepEqual(movedDeadlines(after.records, after.records), []);
  assert.deepEqual(movedDeadlines(after.records, []), []);
});

test('keeps links on the school calendar and strips unrelated query data', async () => {
  const body = fixture('baseline').replace('month=01&year=2027#assignment_41',
    `month=01&year=2027&private=${privateCode}#assignment_41`)
    .replace(`${origin}/calendar?include_contexts=course_5&month=01&year=2027#calendar_event_42`,
      'https://other.example.test/calendar#calendar_event_42');
  const result = await readCanvasSnapshot(encrypted, env, async () => calendar(body));
  assert.ok(result.ok);
  assert.ok(result.records[0]?.sourceUrl?.endsWith('month=01&year=2027#assignment_41'));
  assert.equal(result.records[1]?.sourceUrl, null);
  assert.equal(JSON.stringify(result).includes(privateCode), false);
});

test('returns only redacted errors, never retries redirects, and will not fetch with a different origin', async () => {
  let calls = 0;
  const redirect = async () => { calls++; return Response.redirect('https://other.example.test/cal.ics'); };
  assert.deepEqual(await readCanvasSnapshot(encrypted, env, redirect), { ok: false, reason: 'rejected' });
  assert.deepEqual(await readCanvasSnapshot(encrypted, { ...env, CANVAS_ORIGIN: 'https://other.instructure.com' }, redirect),
    { ok: false, reason: 'configuration' });
  assert.equal(calls, 1);
  assert.deepEqual(await readCanvasSnapshot(encrypted, env, async () => new Response(null, { status: 429 })),
    { ok: false, reason: 'rate_limited' });
  assert.deepEqual(await readCanvasSnapshot(encrypted, env, async () => { throw new Error(url); }),
    { ok: false, reason: 'unavailable' });
});

test('rejects oversize decoded bodies, truncated calendars, HTML, or partial parse results', async () => {
  const tooBig = await readCanvasSnapshot(encrypted, env, async () =>
    new Response(new Uint8Array(MAX_SNAPSHOT_BYTES + 1), { headers: { 'Content-Type': 'text/calendar' } }));
  assert.deepEqual(tooBig, { ok: false, reason: 'too_large' });
  for (const value of [calendar(fixture('moved').split('END:VCALENDAR')[0]),
    calendar('<html>Sign in</html>', 'text/html'),
    calendar(fixture('moved').replace('20270208', '20270231')),
    calendar('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')]) {
    assert.deepEqual(await readCanvasSnapshot(encrypted, env, async () => value), { ok: false, reason: 'invalid_calendar' });
  }
});

test('times out a stalled response body without returning partial records', async () => {
  const result = await readCanvasSnapshot(encrypted, env, async (_, init) =>
    new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('BEGIN:VCALENDAR\r\n'));
        init.signal?.addEventListener('abort', () => controller.error(new Error('closed')), { once: true });
      },
    }), { headers: { 'Content-Type': 'text/calendar' } }), 20);
  assert.deepEqual(result, { ok: false, reason: 'unavailable' });
});

test('provider headroom supports 1,000 synthetic events without raising the preview limit', async () => {
  const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...Array.from({ length: 1000 }, (_, i) =>
    `BEGIN:VEVENT\r\nUID:event-calendar-event-${i}\r\nDTSTART:20270202T140000Z\r\nSUMMARY:Synthetic fixture\r\nEND:VEVENT`),
  'END:VCALENDAR', ''].join('\r\n');
  assert.throws(() => previewCalendar(new TextEncoder().encode(body)), /250/);
  const result = await readCanvasSnapshot(encrypted, env, async () => calendar(body));
  assert.ok(result.ok);
  assert.equal(result.records.length, 1000);
});

test('scheduled pilot applies decoded-byte, event and named-zone budgets without partial records', async () => {
  const pilot = (response: Response) => readCanvasSnapshot(encrypted, env, async () => response, undefined, 'pilot');
  const ceiling = { ok: false, reason: 'too_large' };
  assert.deepEqual(await pilot(new Response(new Uint8Array(MAX_PILOT_CALENDAR_BYTES + 1),
    { headers: { 'Content-Type': 'text/calendar' } })), ceiling);
  let read = false;
  const stream = new ReadableStream({ pull(controller) { read = true; controller.close(); } }, { highWaterMark: 0 });
  assert.deepEqual(await pilot(new Response(stream, { headers: {
    'Content-Type': 'text/calendar', 'Content-Length': String(MAX_PILOT_CALENDAR_BYTES + 1),
  } })), ceiling);
  assert.equal(read, false);
  const sample = (count: number, named: number) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
    ...Array.from({ length: count }, (_, i) => [
      'BEGIN:VEVENT', `UID:event-assignment-${i}`,
      i < named ? 'DTSTART;TZID=Australia/Sydney:20270312T233000' : 'DTSTART;VALUE=DATE:20270312',
      `URL:${origin}/calendar#assignment_${i}`, 'SUMMARY:Synthetic', 'END:VEVENT',
    ].join('\r\n')), 'END:VCALENDAR', ''].join('\r\n');
  const allowed = await pilot(calendar(sample(MAX_PILOT_CALENDAR_ITEMS, MAX_PILOT_NAMED_DATES)));
  assert.ok(allowed.ok);
  assert.equal(allowed.records.length, MAX_PILOT_CALENDAR_ITEMS);
  assert.deepEqual(allowed.records[0]?.when, { kind: 'instant', value: '2027-03-12T12:30:00.000Z', timeZone: 'Australia/Sydney' });
  assert.deepEqual(await pilot(calendar(sample(MAX_PILOT_CALENDAR_ITEMS + 1, 0))), ceiling);
  assert.deepEqual(await pilot(calendar(sample(MAX_PILOT_NAMED_DATES + 1, MAX_PILOT_NAMED_DATES + 1))), ceiling);
  const manyLines = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...Array.from({ length: 1024 }, () => 'X-A:x'), 'END:VCALENDAR', ''];
  assert.deepEqual(await pilot(calendar(manyLines.join('\r\n'))), ceiling);
});
