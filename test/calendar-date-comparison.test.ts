import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareCalendarDeadlineDates } from '../apps/web/src/calendar-date-comparison.ts';

const encode = (lines: string[]) => new TextEncoder().encode(
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR', ''].join('\r\n'),
);
const assignment = (id: string, title: string, due: string, timed = false) => [
  'BEGIN:VTODO', 'UID:' + id, 'SUMMARY:' + title, (timed ? 'DUE:' : 'DUE;VALUE=DATE:') + due,
  'URL:https://calendar.example/synthetic-private-path', 'END:VTODO',
];

test('two local exports compare exact assignment identities instead of titles or file order', async () => {
  const older = encode([
    ...assignment('private-id-1@example', 'Same synthetic title', '20280403'),
    ...assignment('private-id-2@example', 'Same synthetic title', '20280403'),
    ...assignment('removed', 'No longer in file', '20280409'),
  ]);
  const newer = encode([
    ...assignment('added', 'Same synthetic title', '20280408'),
    ...assignment('private-id-2@example', 'Same synthetic title', '20280403'),
    ...assignment('private-id-1@example', 'Edited synthetic title', '20280405'),
  ]);
  const result = await compareCalendarDeadlineDates(older, newer, '2028-04-03', '2028-04-05');
  assert.deepEqual(result, { kind: 'compared', matched: 2, moves: [
    { title: 'Edited synthetic title', from: '2028-04-03', to: '2028-04-05' },
  ] });
  assert.doesNotMatch(JSON.stringify(result), /private-id|synthetic-private-path|https/);
  assert.deepEqual(await compareCalendarDeadlineDates(older, newer, '2028-04-03', '2028-04-04'),
    { kind: 'compared', matched: 1, moves: [] });
  assert.deepEqual(await compareCalendarDeadlineDates(newer, newer, '2028-04-01', '2028-04-30'),
    { kind: 'compared', matched: 3, moves: [] });
});

test('the local comparison refuses ambiguous, timed and oversized snapshots rather than showing partial moves', async () => {
  const old = encode(assignment('one', 'Synthetic deadline', '20280403'));
  const timed = encode([...assignment('one', 'Synthetic deadline', '20280405'),
    ...assignment('timed', 'Timed assignment', '20280405T090000Z', true)]);
  assert.deepEqual(await compareCalendarDeadlineDates(old, timed, '2028-04-01', '2028-04-30'), { kind: 'incomplete' });
  assert.deepEqual(await compareCalendarDeadlineDates(old, new Uint8Array(24 * 1024 + 1), '2028-04-01', '2028-04-30'),
    { kind: 'capacity' });
  assert.deepEqual(await compareCalendarDeadlineDates(old, old, '2028-04-01', '2028-05-02'), { kind: 'range' });
  const unreadable = encode([...assignment('one', 'Synthetic deadline', '20280405'),
    'BEGIN:VTODO', 'UID:bad', 'END:VTODO']);
  assert.deepEqual(await compareCalendarDeadlineDates(old, unreadable, '2028-04-01', '2028-04-30'), { kind: 'incomplete' });
});
