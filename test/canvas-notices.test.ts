import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasDeadlineNotices } from '../apps/worker/src/canvas-deadline-notices.ts';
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
