import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasDeadlineNotices, rememberCanvasDeadlines } from '../apps/worker/src/canvas-deadline-notices.ts';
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
