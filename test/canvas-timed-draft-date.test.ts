import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvasTimedDraftDate } from '../apps/web/src/canvas-today.ts';

test('uses the Canvas display zone, including UTC and year-boundary differences', () => {
  const instant = '2027-01-01T00:30:00.000Z';
  assert.equal(canvasTimedDraftDate(instant, 'UTC'), '2027-01-01');
  assert.equal(canvasTimedDraftDate(instant, 'America/Los_Angeles'), '2026-12-31');
  assert.equal(canvasTimedDraftDate('2027-12-31T15:15:00Z', 'Pacific/Auckland'), '2028-01-01');
});

test('an already-exact instant is not ambiguous across a daylight-saving fold', () => {
  assert.equal(canvasTimedDraftDate('2027-11-07T08:30:00Z', 'America/Los_Angeles'), '2027-11-07');
  assert.equal(canvasTimedDraftDate('2027-11-07T09:30:00Z', 'America/Los_Angeles'), '2027-11-07');
});

test('unresolved zone, floating time or normalized and invalid calendar input does not become a draft date', () => {
  for (const invalid of ['2027-02-29T00:00:00Z', '2027-03-01T24:00:00Z', '2027-03-01T00:30:00',
    '2027-03-01T00:30:00-05:00', '2027-03-01', 'today', '10000-01-01T00:00:00Z']) {
    assert.equal(canvasTimedDraftDate(invalid, 'UTC'), null);
  }
  assert.equal(canvasTimedDraftDate('2027-03-01T00:00:00Z', 'Not/A_Timezone'), null);
});
