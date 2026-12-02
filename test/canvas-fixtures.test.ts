import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { previewCalendar } from '../packages/shared/src/calendar.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/canvas-${name}.ics`, import.meta.url));

test('Canvas-shaped fixtures keep assignment identity when the date and link change at SEQUENCE:0', () => {
  const before = previewCalendar(fixture('baseline'));
  const after = previewCalendar(fixture('moved'));
  assert.equal(before.skipped, 0);
  assert.equal(after.skipped, 0);
  const first = before.items.find(item => item.uid === 'event-assignment-41');
  const next = after.items.find(item => item.uid === 'event-assignment-41');
  assert.ok(first?.sourceUrl && next?.sourceUrl);
  assert.equal(first.sequence, 0);
  assert.equal(next.sequence, first.sequence);
  assert.equal(first.when.value, '2027-01-29T16:00:00.000Z');
  assert.equal(next.when.value, '2027-02-02T14:00:00.000Z');
  assert.equal(new URL(first.sourceUrl).searchParams.get('month'), '01');
  assert.equal(new URL(next.sourceUrl).searchParams.get('month'), '02');
  assert.deepEqual(before.items.slice(1), after.items.slice(1));
  assert.equal(after.items[1]?.uid, 'event-calendar-event-42');
  assert.equal(after.items[1]?.kind, 'event');
  assert.deepEqual(after.items[2]?.when, { kind: 'date', value: '2027-02-08' });
  assert.deepEqual(previewCalendar(fixture('moved')), after);
});
