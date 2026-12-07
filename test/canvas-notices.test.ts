import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasDeadlineNotices, previousCanvasDuePayload, readPreviousCanvasDues, rememberCanvasDeadlines } from '../apps/worker/src/canvas-deadline-notices.ts';
import type { CanvasRecord } from '../apps/worker/src/canvas-snapshot.ts';

const origin = 'https://symind-fixture.instructure.com';
const row = (uid: string, when: CanvasRecord['when'], kind: CanvasRecord['kind'] = 'deadline'): CanvasRecord =>
  ({ uid, when, title: uid, kind, sourceUrl: `${origin}/calendar#assignment_41` });

test('deadline crossing distinguishes date-only at local midnight from an exact timed due', () => {
  const date = row('day', { kind: 'date', value: '2027-03-14' });
  const instant = row('instant', { kind: 'instant', value: '2027-03-14T13:05:00.000Z', timeZone: 'UTC' });
  const unchanged = [date, instant];
  const beforeMidnight = Date.parse('2027-03-14T12:59:00Z');
  const afterMidnight = Date.parse('2027-03-14T13:01:00Z');
  const afterInstant = Date.parse('2027-03-14T13:06:00Z');
  const reset = canvasDeadlineNotices(unchanged, unchanged, beforeMidnight, afterInstant, 'Australia/Sydney', false);
  assert.deepEqual(reset.notices.map(notice => notice.key), ['passed:instant']);
  const first = canvasDeadlineNotices(unchanged, unchanged, beforeMidnight, afterMidnight, 'Australia/Sydney');
  assert.deepEqual(first, { summary: 'deadline_passed',
    notices: [{ key: 'passed:day', title: 'Due date passed: day', url: date.sourceUrl }] });
  const second = canvasDeadlineNotices(unchanged, unchanged, afterMidnight, afterInstant, 'Australia/Sydney');
  assert.deepEqual(second, { summary: 'deadline_passed',
    notices: [{ key: 'passed:instant', title: 'Due date passed: instant', url: instant.sourceUrl }] });
  assert.equal(canvasDeadlineNotices(unchanged, unchanged, afterInstant, afterInstant + 86_400_000, 'Australia/Sydney').summary, 'no_change');
});

test('one move wins over a crossed deadline; absence, meetings, unknown history and unsafe links stay quiet', () => {
  const baseline = Date.parse('2027-03-13T00:00:00Z');
  const observed = Date.parse('2027-03-16T00:00:00Z');
  const when = { kind: 'date', value: '2027-03-14' } as const;
  const previous = [row('moved', when), row('gone', when), row('meeting', when, 'event'),
    { ...row('unsafe', when), sourceUrl: null }, row('older', { kind: 'date', value: '2027-03-12' })];
  const latest: CanvasRecord[] = [row('moved', { kind: 'date', value: '2027-03-15' }), row('new', when),
    row('meeting', when, 'event'), { ...row('unsafe', when), sourceUrl: null }, row('older', { kind: 'date', value: '2027-03-12' })];
  const result = canvasDeadlineNotices(previous, latest, baseline, observed, 'UTC');
  assert.deepEqual(result.notices.map(notice => notice.title), ['Deadline moved: moved']);
  assert.equal(result.summary, 'deadline_moved');
});

test('new notices do not confuse the near-term projection with previously seen IDs', () => {
  const previous = Date.parse('2027-03-06T00:00:00Z');
  const observed = Date.parse('2027-03-10T00:00:00Z');
  const due = { kind: 'date', value: '2027-03-20' } as const;
  const seenEarlier = row('known-far-before', { kind: 'date', value: '2027-06-01' });
  const known = new Set(rememberCanvasDeadlines([seenEarlier], new Set(['temporarily-absent'])));
  const latest = [row('known-far-before', due), row('new', due), row('temporarily-absent', due),
    row('already-past', { kind: 'date', value: '2027-03-08' }), row('still-far', { kind: 'date', value: '2027-06-01' })];
  assert.equal(canvasDeadlineNotices([], latest, previous, observed, 'UTC').summary, 'no_change');
  const result = canvasDeadlineNotices([], latest, previous, observed, 'UTC', true, known);
  assert.deepEqual(result, { summary: 'deadline_added',
    notices: [{ key: 'added:new', title: 'New Canvas deadline: new', url: row('new', due).sourceUrl }] });
  const onRepeat = new Set(rememberCanvasDeadlines(latest, known));
  assert.equal(canvasDeadlineNotices([], latest, previous, observed, 'UTC', true, onRepeat).summary, 'no_change');
  assert.equal(rememberCanvasDeadlines(latest, new Set(Array.from({ length: 200 }, (_, i) => `old-${i}`))).length, 192);
});

test('only current bounded canonical due metadata can establish a known prior due', () => {
  const stamp = 1_800_000_000_000;
  const uid = 'event-assignment-108';
  const other = 'event-sub-assignment-112';
  const first = row(uid, { kind: 'date', value: '2028-02-29' });
  const second = row(other, { kind: 'instant', value: '2028-09-04T12:34:56.000Z', timeZone: 'UTC' });
  const payload = previousCanvasDuePayload([first, second, row('meeting', first.when, 'event')], stamp);
  assert.equal(payload, JSON.stringify([stamp, [
    [uid, 'date', '2028-02-29'], [other, 'instant', '2028-09-04T12:34:56.000Z'],
  ]]));
  const dueById = readPreviousCanvasDues(payload, stamp);
  assert.deepEqual(dueById?.get(other), { kind: 'instant', value: '2028-09-04T12:34:56.000Z' });
  assert.equal(readPreviousCanvasDues(payload, stamp + 1), null);
  assert.equal(readPreviousCanvasDues(null, stamp), null);
  assert.equal(readPreviousCanvasDues('["event-assignment-108"]', stamp), null);
  assert.equal(readPreviousCanvasDues('not-json', stamp), null);
  for (const bad of [
    [[uid, 'date', '2027-02-29']],
    [[uid, 'instant', '2028-02-29T24:00:00.000Z']],
    [[uid, 'instant', '2028-02-29T12:00:00+00:00']],
    [[uid, 'floating', '2028-02-29']],
    [[uid, 'date', '2028-02-29', 'unexpected']],
    [['event-calendar-event-41', 'date', '2028-02-29']],
    [[uid, 'date', '2028-02-29'], [uid, 'date', '2028-03-01']],
  ]) assert.equal(readPreviousCanvasDues(JSON.stringify([stamp, bad]), stamp), null);
  const wide = Array.from({ length: 49 }, (_, i) => row(
    `event-assignment-override-${String(i + 1).padStart(20, '9')}`, second.when));
  assert.equal(previousCanvasDuePayload(wide, stamp), null);
  const full = previousCanvasDuePayload(wide.slice(0, 48), stamp);
  assert.equal(readPreviousCanvasDues(full, stamp)?.size, 48);
  assert.equal(readPreviousCanvasDues(JSON.stringify([stamp, wide.map(item => [item.uid, item.when.kind, item.when.value])]), stamp), null);
  assert.equal(readPreviousCanvasDues(JSON.stringify([stamp, [['界'.repeat(1600), 'date', '2028-03-01']]]), stamp), null);
  assert.ok(dueById);
  const moved = row(uid, { kind: 'date', value: '2028-03-01' });
  const known = new Set([uid]);
  const observed = Date.parse('2028-02-28T12:00:00Z');
  const last = observed - 86_400_000;
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', true, known).summary, 'no_change');
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', true, known,
    { dueById, projectedIds: new Set() }).summary, 'no_change');
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', true, null,
    { dueById, projectedIds: known }).summary, 'no_change');
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', true, new Set(),
    { dueById, projectedIds: known }).summary, 'deadline_added');
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', false, known,
    { dueById, projectedIds: known }).summary, 'no_change');
  assert.equal(canvasDeadlineNotices([], [moved], last, observed, 'UTC', true, known,
    { dueById, projectedIds: known }).summary, 'deadline_moved');
});
