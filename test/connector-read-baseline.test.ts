import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCalendarSnapshot } from '../packages/shared/src/calendar.ts';
import { advanceConnectorDayBaseline } from '../packages/shared/src/connector-read-baseline.mts';
import type { ConnectorReadScope } from '../packages/shared/src/connector-read.ts';

const first: ConnectorReadScope = { version: 1, sourceId: 'synthetic-first', read: 'assignment-deadlines',
  startDay: '2028-02-01', endDay: '2028-02-29', referenceOrigin: 'https://first.example' };
const second: ConnectorReadScope = { ...first, sourceId: 'synthetic-second', referenceOrigin: 'https://second.example' };
const title = 'Same synthetic study deadline';
const uid = 'same-provider-uid';

function parsedFixture(scope: ConnectorReadScope, date: string, time: number) {
  const link = `${scope.referenceOrigin}/items/1`;
  // Fixture mapping only. No generic feed enablement, URL-to-scope inference,
  // date/time policy, or scheduling behavior is introduced by the test.
  const snapshot = parseCalendarSnapshot(new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic scope fixture//EN',
    'BEGIN:VTODO', 'UID:' + uid, 'SUMMARY:' + title, 'DUE;VALUE=DATE:' + date,
    'URL:' + link, 'END:VTODO', 'END:VCALENDAR', '',
  ].join('\r\n')), 'pilot');
  assert.equal(snapshot.skipped, 0);
  assert.equal(snapshot.items.length, 1);
  const [item] = snapshot.items;
  assert.ok(item && item.kind === 'deadline' && item.when.kind === 'date');
  assert.equal(item.uid, uid);
  assert.equal(item.title, title);
  assert.equal(item.sourceUrl, link);
  return { version: 1, sourceId: scope.sourceId, read: scope.read, outcome: 'available', error: null,
    attemptedAt: time, lastSuccess: time, records: [{
      title: item.title, day: item.when.value, source: { sourceId: scope.sourceId, itemId: item.uid, link: item.sourceUrl },
    }] };
}

test('equal title and provider UID in two genuine synthetic iCalendar feeds do not share a comparison baseline or key', () => {
  const a0 = advanceConnectorDayBaseline(first, null, parsedFixture(first, '20280220', 1000));
  const b0 = advanceConnectorDayBaseline(second, null, parsedFixture(second, '20280220', 1000));
  assert.equal(a0.kind, 'advanced');
  assert.equal(b0.kind, 'advanced');
  assert.deepEqual(a0.changes, []);
  assert.deepEqual(b0.changes, []);
  const b1Receipt = parsedFixture(second, '20280221', 2000);
  const wrongReceipt = advanceConnectorDayBaseline(first, a0.baseline, b1Receipt);
  assert.deepEqual(wrongReceipt, { kind: 'rejected', baseline: a0.baseline, changes: [] });
  assert.equal(wrongReceipt.baseline, a0.baseline);
  const wrongBaseline = advanceConnectorDayBaseline(second, a0.baseline, b1Receipt);
  assert.deepEqual(wrongBaseline, { kind: 'rejected', baseline: a0.baseline, changes: [] });
  assert.equal(wrongBaseline.baseline, a0.baseline);
  const b1 = advanceConnectorDayBaseline(second, b0.baseline, b1Receipt);
  assert.equal(b1.kind, 'advanced');
  assert.deepEqual(b1.changes, [{
    key: 'synthetic-second/assignment-deadlines/same-provider-uid/2000', read: 'assignment-deadlines',
    source: { sourceId: 'synthetic-second', itemId: uid, link: 'https://second.example/items/1' },
    fromDay: '2028-02-20', toDay: '2028-02-21',
  }]);
  assert.deepEqual(advanceConnectorDayBaseline(second, b0.baseline, b1Receipt), b1, 'a same-input retry has the same key');
  const a1 = advanceConnectorDayBaseline(first, a0.baseline, parsedFixture(first, '20280220', 2000));
  assert.equal(a1.kind, 'advanced');
  assert.deepEqual(a1.changes, []);
  assert.deepEqual(a1.baseline.days, [{ itemId: uid, day: '2028-02-20' }]);
  assert.deepEqual(a1.baseline.scope, first);
  assert.equal(a0.baseline.observedAt, 1000);
  assert.equal(Object.isFrozen(a0.baseline.days[0]), true);
  const independentMove = advanceConnectorDayBaseline(first, a0.baseline, parsedFixture(first, '20280221', 2000));
  assert.equal(independentMove.changes.length, 1);
  assert.notEqual(independentMove.changes[0]?.key, b1.changes[0]?.key);
  assert.equal(independentMove.changes[0]?.source.link, 'https://first.example/items/1');
  assert.equal(JSON.stringify(b1.baseline).includes(title), false);
  assert.equal(JSON.stringify(b1.baseline).includes('/items/1'), false);
});

test('failed or capacity-limited second feed, same-time replay, older observations, and scope changes cannot advance or relabel either lane', () => {
  const a0 = advanceConnectorDayBaseline(first, null, parsedFixture(first, '20280220', 1000));
  const b0 = advanceConnectorDayBaseline(second, null, parsedFixture(second, '20280221', 2000));
  assert.equal(a0.kind, 'advanced');
  assert.equal(b0.kind, 'advanced');
  const moved = parsedFixture(second, '20280224', 3000);
  const retained = { ...moved, lastSuccess: 2000 };
  for (const notNew of [
    { ...retained, outcome: 'failed', error: 'temporarily-unavailable' },
    { ...retained, outcome: 'capacity', error: 'resource-limit' },
    parsedFixture(second, '20280221', 2000),
    parsedFixture(second, '20280224', 2000),
    parsedFixture(second, '20280224', 1999),
  ]) {
    const result = advanceConnectorDayBaseline(second, b0.baseline, notNew);
    assert.deepEqual(result, { kind: 'unchanged', baseline: b0.baseline, changes: [] });
    assert.equal(result.baseline, b0.baseline);
    const wrong = advanceConnectorDayBaseline(first, a0.baseline, notNew);
    assert.deepEqual(wrong, { kind: 'rejected', baseline: a0.baseline, changes: [] });
    assert.equal(wrong.baseline, a0.baseline);
  }
  const recovery = advanceConnectorDayBaseline(second, b0.baseline, moved);
  assert.equal(recovery.changes[0]?.fromDay, '2028-02-21');
  assert.equal(recovery.changes[0]?.toDay, '2028-02-24');
  assert.deepEqual(a0.baseline.days, [{ itemId: uid, day: '2028-02-20' }]);
  for (const changed of [{ ...second, startDay: '2028-02-02' }, { ...second, endDay: '2028-02-28' },
    { ...second, referenceOrigin: null }, { ...second, read: 'calendar-events' }, first]) {
    assert.deepEqual(advanceConnectorDayBaseline(changed, b0.baseline, moved),
      { kind: 'rejected', baseline: b0.baseline, changes: [] });
  }
  const [row] = moved.records;
  assert.ok(row);
  for (const records of [
    [{ ...row, source: { ...row.source, sourceId: first.sourceId } }],
    [{ ...row, source: { ...row.source, link: 'https://first.example/items/1' } }],
    [row, row],
  ]) {
    assert.deepEqual(advanceConnectorDayBaseline(second, b0.baseline, { ...moved, records }),
      { kind: 'rejected', baseline: b0.baseline, changes: [] });
  }
});

test('metadata-only changes and nonmatching items do not create date-change records', () => {
  const original = advanceConnectorDayBaseline(first, null, parsedFixture(first, '20280220', 1000));
  assert.equal(original.kind, 'advanced');
  const receipt = parsedFixture(first, '20280220', 2000);
  const [row] = receipt.records;
  assert.ok(row);
  const metadata = { ...row, title: 'New synthetic label', source: { ...row.source, link: 'https://first.example/renamed' } };
  const notAMove = advanceConnectorDayBaseline(first, original.baseline, { ...receipt, records: [
    metadata, { ...metadata, source: { ...metadata.source, itemId: 'unmatched' } },
  ] });
  assert.equal(notAMove.kind, 'advanced');
  assert.deepEqual(notAMove.changes, []);
  const empty = advanceConnectorDayBaseline(first, notAMove.baseline, {
    ...receipt, records: [], attemptedAt: 3000, lastSuccess: 3000,
  });
  assert.equal(empty.kind, 'advanced');
  assert.deepEqual(empty.baseline.days, []);
  assert.deepEqual(empty.changes, []);
  const reappeared = advanceConnectorDayBaseline(first, empty.baseline, parsedFixture(first, '20280221', 4000));
  assert.equal(reappeared.kind, 'advanced');
  assert.deepEqual(reappeared.changes, [], 'a missing baseline day is not evidence of a move');
});
