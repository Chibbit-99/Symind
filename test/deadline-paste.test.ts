import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManualDeadlinePaste } from '../apps/web/src/deadline-paste.ts';

test('parses exact local spreadsheet rows with dates, Unicode and optional subjects', () => {
  assert.deepEqual(parseManualDeadlinePaste('\ufefftitle\tdue_date\tsubject\r\n <literal> café \t2028-02-29\tLab\r\n次\t2027-03-10\t\r\n'), {
    ok: true, rows: [
      { title: '<literal> café', dueDate: '2028-02-29', subject: 'Lab' },
      { title: '次', dueDate: '2027-03-10', subject: '' },
    ],
  });
  const five = parseManualDeadlinePaste('title\tdue_date\n' + Array.from({ length: 5 }, (_, i) => 'Title ' + i + '\t2027-03-10').join('\n'));
  assert.ok(five.ok);
  assert.equal(five.rows.length, 5);
});

test('refuses the whole batch on wrong shape, dates, controls, duplicate or over-limit rows without echoing it', () => {
  const head = 'title\tdue_date\n';
  for (const text of [
    '', 'title,date\nSensitive,2027-03-10', head + 'Sensitive\t10/03/27', head + 'Sensitive\t2027-02-29',
    head + 'Sensitive\t2027-03-10\textra', head + 'Sensitive\u0000\t2027-03-10',
    head + 'Sensitive\t2027-03-10\n\nAnother\t2027-03-12', head + 'Sensitive\t2027-03-10\nSensitive \t2027-03-10',
    head + 'Sensitive' + 'x'.repeat(161) + '\t2027-03-10',
    'title\tdue_date\tsubject\nSensitive\t2027-03-10\t' + 'x'.repeat(61),
    head + Array.from({ length: 6 }, (_, i) => 'Sensitive ' + i + '\t2027-03-10').join('\n'),
    head + 'Sensitive' + 'x'.repeat(1501),
  ]) {
    const parsed = parseManualDeadlinePaste(text);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.doesNotMatch(parsed.message, /Sensitive/);
  }
});
