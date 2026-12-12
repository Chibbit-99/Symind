import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseCalendarSnapshot } from '../packages/shared/src/calendar.ts';
import { advanceConnectorDayBaseline } from '../packages/shared/src/connector-read-baseline.mts';
import { observeAllDayCalendarBytes } from '../packages/shared/src/connector-read.ts';
import type { ConnectorReadScope } from '../packages/shared/src/connector-read.ts';

const first: ConnectorReadScope = { version: 2, sourceId: 'synthetic-first', sourceRevision: 1, read: 'assignment-deadlines',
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
  return { version: 2, sourceId: scope.sourceId, sourceRevision: scope.sourceRevision, read: scope.read, outcome: 'available', error: null,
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
    key: 'synthetic-second/1/assignment-deadlines/same-provider-uid/2000', read: 'assignment-deadlines', sourceRevision: 1,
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

test('a separately approved second lane cannot reuse its old baseline or receipt after a SQLite configuration revision change', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const migration of ['0001_foundation.sql', '0003_canvas_config_revision.sql']) {
      db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
    }
    const insert = db.prepare("INSERT INTO connections (id, kind, label) VALUES (?, 'ical', 'Synthetic only')");
    insert.run(first.sourceId);
    insert.run(second.sourceId);
    const enabledRevision = db.prepare("SELECT config_revision FROM connections WHERE id = ? AND kind = 'ical' AND enabled = 1");
    // The fixture supplies approval independently. This SQL only checks the
    // same revision metadata used by production; it is not an approval issuer.
    const current = (approved: ConnectorReadScope) =>
      enabledRevision.get(approved.sourceId)?.config_revision === approved.sourceRevision ? approved : null;
    assert.equal(current(first), first);
    assert.equal(current(second), second);
    const a0 = advanceConnectorDayBaseline(first, null, parsedFixture(first, '20280220', 1000));
    const b0 = advanceConnectorDayBaseline(second, null, parsedFixture(second, '20280220', 1000));
    assert.equal(a0.kind, 'advanced');
    assert.equal(b0.kind, 'advanced');
    const waitingFromOldRevision = parsedFixture(second, '20280221', 2000);
    const oldMove = advanceConnectorDayBaseline(second, b0.baseline, waitingFromOldRevision);
    assert.equal(oldMove.kind, 'advanced');
    assert.equal(oldMove.changes.length, 1);

    db.prepare('UPDATE connections SET config_revision = config_revision + 1 WHERE id = ?').run(second.sourceId);
    assert.equal(current(first), first);
    assert.equal(current(second), null);
    const replacement = { ...second, sourceRevision: 2 };
    assert.equal(current(replacement), replacement);
    const newRead = parsedFixture(replacement, '20280222', 1000);
    assert.equal(advanceConnectorDayBaseline(replacement, b0.baseline, newRead).kind, 'rejected');
    assert.deepEqual(advanceConnectorDayBaseline(replacement, null, waitingFromOldRevision),
      { kind: 'rejected', baseline: null, changes: [] });
    const baseline = advanceConnectorDayBaseline(replacement, null, newRead);
    assert.equal(baseline.kind, 'advanced');
    assert.deepEqual(baseline.changes, []);
    const wrongRevision = advanceConnectorDayBaseline(replacement, baseline.baseline, waitingFromOldRevision);
    assert.equal(wrongRevision.kind, 'rejected');
    assert.equal(wrongRevision.baseline, baseline.baseline);
    const newMove = advanceConnectorDayBaseline(replacement, baseline.baseline, parsedFixture(replacement, '20280224', 2000));
    assert.equal(newMove.changes.length, 1);
    assert.equal(newMove.changes[0]?.sourceRevision, 2);
    assert.equal(newMove.changes[0]?.source.sourceId, second.sourceId);
    assert.equal(newMove.changes[0]?.source.link, 'https://second.example/items/1');
    assert.notEqual(newMove.changes[0]?.key, oldMove.changes[0]?.key);
    assert.deepEqual(a0.baseline.days, [{ itemId: uid, day: '2028-02-20' }]);
    assert.equal(a0.baseline.scope.sourceRevision, 1);
    db.prepare('UPDATE connections SET enabled = 0, config_revision = config_revision + 1 WHERE id = ?').run(second.sourceId);
    assert.equal(current(replacement), null);
    assert.equal(current({ ...second, sourceRevision: 3 }), null, 'matching revision is not enough for a disabled source');
    assert.equal(current(first), first);
  } finally { db.close(); }
});

const calendarBytes = (...properties: string[]) => new TextEncoder().encode([
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic local observer fixture//EN',
  ...properties, 'END:VCALENDAR', '',
].join('\r\n'));

function genericTask(date: string, ...fields: string[]): string[] {
  return ['BEGIN:VTODO', 'UID:local-private-uid@synthetic.example', 'SUMMARY:Same synthetic deadline', date,
    'URL:https://synthetic.example/private?key=fixture-only', ...fields, 'END:VTODO'];
}

test('local iCalendar bytes produce stable opaque dates only within the reviewed source and revision', async () => {
  const a = { ...first, referenceOrigin: null };
  const b = { ...second, referenceOrigin: null };
  const initial = calendarBytes(...genericTask('DUE;VALUE=DATE:20280220'));
  const moved = calendarBytes(...genericTask('DUE;VALUE=DATE:20280221'),
    'BEGIN:VTODO', 'UID:out-of-range', 'SUMMARY:Not requested', 'DUE;VALUE=DATE:20280301', 'END:VTODO',
    'BEGIN:VEVENT', 'UID:out-of-kind', 'SUMMARY:Not requested', 'DTSTART;VALUE=DATE:20280222', 'END:VEVENT');
  const [aRead, bRead, moveRead, replacement] = await Promise.all([
    observeAllDayCalendarBytes(a, initial, 1000), observeAllDayCalendarBytes(b, initial, 1000),
    observeAllDayCalendarBytes(b, moved, 2000), observeAllDayCalendarBytes({ ...b, sourceRevision: 2 }, initial, 1000),
  ]);
  assert(aRead && bRead && moveRead && replacement);
  const bItem = bRead.records[0];
  assert.ok(bItem);
  assert.match(bItem.source.itemId, /^[a-f0-9]{64}$/);
  assert.notEqual(aRead.records[0]?.source.itemId, bItem.source.itemId);
  assert.notEqual(replacement.records[0]?.source.itemId, bItem.source.itemId);
  assert.equal(JSON.stringify(moveRead).includes('synthetic.example'), false);
  assert.deepEqual(moveRead.records, [{ ...bItem, day: '2028-02-21' }]);
  assert.equal(bItem.source.link, null);

  const a0 = advanceConnectorDayBaseline(a, null, aRead);
  const b0 = advanceConnectorDayBaseline(b, null, bRead);
  assert.equal(a0.kind, 'advanced');
  assert.equal(b0.kind, 'advanced');
  assert.deepEqual(b0.changes, []);
  assert.equal(advanceConnectorDayBaseline(a, a0.baseline, moveRead).kind, 'rejected');
  assert.equal(advanceConnectorDayBaseline(b, b0.baseline, replacement).kind, 'rejected');
  const b1 = advanceConnectorDayBaseline(b, b0.baseline, moveRead);
  assert.equal(b1.changes.length, 1);
  assert.deepEqual(b1.changes[0], { key: `${b.sourceId}/1/assignment-deadlines/${bItem.source.itemId}/2000`,
    read: 'assignment-deadlines', sourceRevision: 1, source: bItem.source,
    fromDay: '2028-02-20', toDay: '2028-02-21' });
  assert.deepEqual(advanceConnectorDayBaseline(b, b1.baseline, moveRead).changes, []);
  const events = await observeAllDayCalendarBytes({ ...b, read: 'calendar-events' }, moved, 2000);
  assert.deepEqual(events?.records.map(row => [row.day, row.title]), [['2028-02-22', 'Not requested']]);
});

test('a malformed, unsupported or over-cap local calendar cannot retire the last complete baseline', async () => {
  const scope = { ...second, referenceOrigin: null };
  const initial = calendarBytes(...genericTask('DUE;VALUE=DATE:20280220'));
  const complete = await observeAllDayCalendarBytes(scope, initial, 1000);
  const good = advanceConnectorDayBaseline(scope, null, complete);
  assert.equal(good.kind, 'advanced');
  const cases = [
    [calendarBytes(...genericTask('DUE;TZID=America/New_York:20280220T120000')), 'failed', 'bad-source-data'],
    [calendarBytes(...genericTask('DUE;VALUE=DATE:20280220', 'RRULE:FREQ=WEEKLY')), 'failed', 'bad-source-data'],
    [calendarBytes(...genericTask('DUE;VALUE=DATE:20280230')), 'failed', 'bad-source-data'],
    [new Uint8Array(24 * 1024 + 1), 'capacity', 'resource-limit'],
  ] as const;
  for (const [bytes, outcome, error] of cases) {
    const report = await observeAllDayCalendarBytes(scope, bytes, 2000);
    assert.deepEqual(report, { version: 2, sourceId: scope.sourceId, sourceRevision: 1, read: scope.read,
      attemptedAt: 2000, lastSuccess: null, outcome, error, records: [] });
    assert.deepEqual(advanceConnectorDayBaseline(scope, good.baseline, report),
      { kind: 'unchanged', baseline: good.baseline, changes: [] });
  }
  assert.equal(await observeAllDayCalendarBytes(second, initial, 2000), null, 'Never promote feed URLs to references.');
  assert.equal(await observeAllDayCalendarBytes(scope, initial, -1), null);
});
