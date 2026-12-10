import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath
  ? { executablePath, chromiumSandbox: true }
  : { channel: 'chrome' });
const font = process.env.SYMIND_SMOKE_CALENDAR_FONT;
const dark = process.env.SYMIND_SMOKE_CALENDAR_DARK === '1';
const requests = [];
const blocked = [];
const time = new Date('2027-03-11T11:00:00Z');
const authReads = [
  '/api/owner/connections/canvas', '/api/owner/goals/school-day',
  '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas',
];
const dates = ['2027-03-12', '2027-03-13', '2027-03-14'];
const titles = ['Café [Lab]+', 'Café [Lab]+', '"quoted" materials'];
function fixture(name, rows) {
  const content = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic Fixture//EN'];
  for (const { title, day, due, key, withLink, event = false, zone } of rows) {
    const component = event ? 'VEVENT' : 'VTODO';
    const timeField = event ? 'DTSTART' : 'DUE';
    content.push('BEGIN:' + component, 'UID:synthetic-' + key, 'DTSTAMP:20270310T100000Z',
      due ? timeField + (zone ? ';TZID=' + zone : '') + ':' + due : timeField + ';VALUE=DATE:' + day.replaceAll('-', ''), 'SUMMARY:' + title);
    if (withLink) content.push('URL:https://calendar.example/' + key);
    content.push('END:' + component);
  }
  return { name, mimeType: 'text/calendar', buffer: Buffer.from([...content, 'END:VCALENDAR', ''].join('\r\n')) };
}
const old = fixture(`synthetic-saved-${'x'.repeat(96)}.ics`, titles.map((title, i) =>
  ({ title, day: dates[i], key: 'original-' + i, withLink: true })));
const newFile = fixture('synthetic-replacement.ics', [
  { title: 'Replacement materials', day: dates[0], key: 'replacement', withLink: true },
  { title: 'Other saved item', day: dates[1], key: 'other', withLink: false },
]);
const comparisonFile = fixture('synthetic-comparison.ics', [
  { title: titles[0], day: dates[0], key: 'original-0', withLink: true },
  { title: titles[1], day: dates[1], key: 'changed-only-source', withLink: true },
  { title: '<b>literal synthetic entry</b>', day: dates[2], key: 'literal', withLink: false },
]);
const preview = fixture('synthetic-preview-only.ics', [
  { title: 'Preview only', day: dates[0], key: 'preview', withLink: false },
  { title: 'Résumé lab', day: dates[1], key: 'preview-match-1', withLink: true },
  { title: 'Résumé lab', day: dates[2], key: 'preview-match-2', withLink: true },
]);
const rows = page => page.locator('#calendar-saved-items > li');
const shown = page => page.locator('#calendar-saved-items > li:visible');
const search = page => page.getByRole('searchbox', { name: 'Find in saved calendar', exact: true });
const previewItems = page => page.locator('#calendar-items');
const planner = page => page.getByRole('form', { name: 'Add a manual deadline', exact: true });
const searchRun = async (page, value) => {
  await search(page).fill(value);
  await search(page).press('Enter');
};
const selectedCopy = page => page.locator('#calendar-saved-meta time').getAttribute('datetime');
const route = page => page.locator('#desk-nav').getByRole('link', { name: 'Calendar files', exact: true });
const visibleReceipt = (page, message) => page.getByText(message, { exact: true }).waitFor();
const choose = async (page, file) => {
  const chooser = page.waitForEvent('filechooser');
  await page.getByLabel('Choose a calendar export', { exact: true }).press('Space');
  await (await chooser).setFiles(file);
  await page.getByRole('button', { name: 'Clear preview', exact: true }).waitFor();
  // Clear is already available while file.arrayBuffer() is pending; Save is not.
  await page.locator('#calendar-save:enabled').waitFor();
};
const assertFits = async (control, width) => {
  await control.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
  assert.equal(await control.evaluate((e, viewport) => {
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + 3, r.top + r.height / 2);
    return r.left >= 0 && r.right <= viewport && r.width > 0 && r.height > 0 && (hit === e || e.contains(hit));
  }, width), true);
};
async function observeStorage(page) {
  await page.evaluate(() => {
    globalThis.calendarSearchProbe = [];
    for (const [proto, methods] of [
      [IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']],
      [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']],
    ]) {
      for (const method of methods) {
        const original = proto[method];
        proto[method] = function (...args) {
          globalThis.calendarSearchProbe.push(method === 'transaction' ? [method, this.name, args[1]] : [method, args[0]]);
          return original.apply(this, args);
        };
      }
    }
  });
}
const storage = page => page.evaluate(() => globalThis.calendarSearchProbe);

try {
  const context = await browser.newContext({ viewport: { width: 320, height: 800 },
    colorScheme: dark ? 'dark' : 'light', timezoneId: 'America/Los_Angeles', serviceWorkers: 'block' });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin === origin.origin &&
        (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
      requests.push([method, url.pathname]);
      return route.continue();
    }
    blocked.push(method);
    return route.abort();
  });
  const a = await context.newPage();
  const b = await context.newPage();
  const waitForOwnerReads = page => Promise.all(authReads.map(path => page.waitForResponse(origin.origin + path)));
  for (const page of [a, b]) {
    page.setDefaultTimeout(8_000);
    await page.clock.setFixedTime(time);
  }
  await a.goto(origin.href);
  assert.equal(await search(a).isVisible(), false);
  await visibleReceipt(a, 'Sign in with your deployment’s access token.');
  const aReads = waitForOwnerReads(a);
  await a.getByLabel('Owner access token').evaluate((el, value) => { el.value = value; }, token);
  await a.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await aReads;
  await route(a).press('Enter');
  await visibleReceipt(a, 'No calendar saved in this browser.');
  assert.equal(await search(a).isVisible(), false);
  const previewCard = a.getByRole('region', { name: 'Preview an export', exact: true });
  const savedCard = a.getByRole('region', { name: 'Saved calendar', exact: true });
  const picker = previewCard.getByLabel('Choose a calendar export', { exact: true });
  await savedCard.getByText('No calendar saved in this browser.', { exact: true }).waitFor();
  assert.equal(await previewCard.getByText(/eligible timed event, you can choose to avoid/).isVisible(), true);
  const layout = () => a.evaluate(() => {
    const [preview, saved] = [...document.querySelectorAll('.desk-calendar-card')];
    const styles = getComputedStyle(preview);
    const reference = getComputedStyle(document.querySelector('#canvas-connection .desk-feed-card'));
    const first = preview.getBoundingClientRect();
    const second = saved.getBoundingClientRect();
    return {
      matchedSurface: styles.backgroundColor === reference.backgroundColor &&
        styles.borderColor === reference.borderColor && styles.borderRadius === reference.borderRadius,
      stacked: first.bottom <= second.top && first.left === second.left,
      sideBySide: first.right <= second.left && first.top === second.top,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  assert.deepEqual(await layout(), { matchedSurface: true, stacked: true, sideBySide: false, overflow: false });
  await a.setViewportSize({ width: 1440, height: 850 });
  assert.deepEqual(await layout(), { matchedSurface: true, stacked: false, sideBySide: true, overflow: false });
  await a.setViewportSize({ width: 320, height: 800 });
  await choose(a, old);
  const compare = a.getByRole('button', { name: 'Review replacement changes', exact: true });
  const comparison = a.getByRole('region', { name: 'Replacement changes', exact: true });
  assert.equal(await compare.isVisible(), false, 'No loaded saved copy to compare');
  await assertFits(picker, 320);
  assert.equal(await picker.evaluate(input => input.files?.[0]?.name.length > 100), true);
  assert.equal(await search(a).isVisible(), false, 'The saved-card search stays hidden without a saved copy');
  await previewCard.getByRole('searchbox', { name: 'Find in file preview', exact: true }).waitFor();
  const save = a.getByRole('button', { name: 'Save calendar on this browser', exact: true });
  await save.press('Enter');
  await visibleReceipt(a, 'Calendar saved on this browser.');
  const importedAt = await selectedCopy(a);
  const bReads = waitForOwnerReads(b);
  await b.goto(origin.href);
  await bReads;
  await route(b).press('Enter');
  await search(b).waitFor();
  assert.equal(await selectedCopy(b), importedAt);

  await a.bringToFront();
  await choose(a, preview);
  await previewItems(a).getByText(/Preview only/).waitFor();
  const deadline = planner(a).getByLabel('Title', { exact: true });
  const due = planner(a).getByLabel('Due date', { exact: true });
  const originalDefaultDue = await due.inputValue();
  assert.equal(originalDefaultDue, '2027-03-11');
  await deadline.fill('Unsubmitted synthetic draft');
  await due.fill('2027-03-15');
  const draftValues = async () => [await deadline.inputValue(), await due.inputValue()];
  const originalDraft = await draftValues();
  const today = a.getByRole('region', { name: 'Saved calendar deadlines · next 7 days', exact: true });
  const week = a.getByRole('region', { name: 'Next 7 days', exact: true });
  const agendaText = await week.textContent();
  const todayText = await today.textContent();
  const all = await rows(a).allTextContents();
  assert.equal(all.length, 3);
  assert.equal(await search(a).getAttribute('maxlength'), '240');
  await observeStorage(a);
  const before = requests.toSorted();
  await context.setOffline(true);
  assert.equal(await a.evaluate(() => navigator.onLine), false);
  const clear = a.getByRole('button', { name: 'Clear calendar search', exact: true });
  const remove = a.getByRole('button', { name: 'Remove saved calendar', exact: true });

  await choose(a, comparisonFile);
  for (const zoom of [100, 200]) {
    await a.evaluate(({ zoom, font }) => {
      document.documentElement.style.fontSize = zoom + '%';
      if (font) document.documentElement.style.fontFamily = font;
    }, { zoom, font });
    assert.deepEqual(await layout(), { matchedSurface: true, stacked: true, sideBySide: false, overflow: false });
    await assertFits(picker, 320);
    await assertFits(previewCard.getByRole('button', { name: 'Replace saved calendar', exact: true }), 320);
    await assertFits(previewCard.getByRole('button', { name: 'Clear preview', exact: true }), 320);
    await assertFits(compare, 320);
    await compare.dispatchEvent('click');
    assert.equal(await comparison.isVisible(), false);
    await compare.press('Enter');
    await comparison.getByText('2 added · 2 removed · 1 unchanged.', { exact: true }).waitFor();
    assert.equal(await compare.getAttribute('aria-expanded'), 'true');
    assert.equal(await compare.evaluate(button => document.activeElement === button), true);
    assert.equal(await comparison.getByText(/<b>literal synthetic entry<\/b>/).isVisible(), true);
    assert.equal(await comparison.locator('b, a').count(), 0, 'No pasted markup or source links in the comparison');
    assert.equal(await comparison.getByText('Deadline: Café [Lab]+ · 2027-03-13 (all day)', { exact: true }).count(), 2);
    assert.deepEqual(await layout(), { matchedSurface: true, stacked: true, sideBySide: false, overflow: false });
    await a.keyboard.press('Tab');
    assert.equal(await a.locator('#calendar-save').evaluate(button => document.activeElement === button), true);
    if (zoom === 100) {
      await a.keyboard.press('Shift+Tab');
      await a.keyboard.press('Enter');
      assert.equal(await comparison.isVisible(), false);
      assert.equal(await a.locator('#calendar-comparison').textContent(), '');
    }
    await assertFits(search(a), 320);
    await searchRun(a, 'CAFE\u0301 [LAB]+');
    await visibleReceipt(a, 'Showing 2 of 3 saved calendar items.');
    assert.deepEqual(await shown(a).allTextContents(), all.slice(0, 2), 'keep exact date, action, identity and order');
    await assertFits(clear, 320);
    await a.keyboard.press('Tab');
    assert.equal(await clear.evaluate(e => document.activeElement === e), true);
    await a.keyboard.press('Enter');
    assert.equal(await search(a).evaluate(e => document.activeElement === e && !e.value), true);
  }

  await choose(a, preview);
  assert.equal(await comparison.isVisible(), false);
  assert.equal(await a.locator('#calendar-comparison').textContent(), '');
  assert.deepEqual(await draftValues(), originalDraft);
  assert.deepEqual(await storage(a), []);
  assert.deepEqual(requests.toSorted(), before);
  const previewSearch = previewCard.getByRole('searchbox', { name: 'Find in file preview', exact: true });
  const previewNext = previewCard.getByRole('button', { name: 'Go to match', exact: true });
  const previewClear = previewCard.getByRole('button', { name: 'Clear title search', exact: true });
  const previewRows = a.locator('#calendar-items > li');
  const focusedPreview = a.locator('#calendar-items > li:focus');
  const currentRows = await previewRows.elementHandles();
  const duplicateRow = previewRows.filter({ hasText: dates[2] });
  const previewCopy = duplicateRow.getByRole('button', { name: 'Copy to draft: Résumé lab', exact: true });
  await assertFits(previewCopy, 320);
  await previewCopy.press('Enter');
  await previewCard.getByText('Your manual planner already has unfinished input. Nothing was changed.', { exact: true }).waitFor();
  assert.deepEqual(await draftValues(), originalDraft);
  await deadline.fill('');
  await due.fill(originalDefaultDue);
  await previewCopy.dispatchEvent('click');
  assert.deepEqual(await draftValues(), ['', originalDefaultDue], 'Scripted clicks must not copy an unsaved preview');
  await previewCopy.press('Enter');
  await visibleReceipt(a, 'Title and date copied from the preview. No draft has been saved.');
  assert.deepEqual(await draftValues(), ['Résumé lab', dates[2]], 'Use the selected duplicate title’s exact date');
  assert.equal(await planner(a).getByLabel('Subject (optional)', { exact: true }).inputValue(), '');
  assert.equal(await deadline.evaluate(input => input === document.activeElement), true);
  assert.equal(await previewRows.count(), 3);
  assert.deepEqual(await storage(a), [], 'No storage is read or written by the preview-to-draft handoff');
  assert.deepEqual(requests.toSorted(), before);
  assert.equal(await selectedCopy(a), importedAt);
  await deadline.fill(originalDraft[0]);
  await due.fill(originalDraft[1]);
  await assertFits(previewSearch, 320);
  await previewSearch.fill('preview-match-1');
  await visibleReceipt(a, 'No preview titles match. All items remain in the preview.');
  assert.equal(await previewNext.isDisabled(), true, 'File preview search does not match source URLs');
  await previewSearch.fill('RE\u0301SUME\u0301 LAB');
  await visibleReceipt(a, '2 of 3 preview titles match. All items remain in the preview.');
  await assertFits(previewNext, 320);
  await previewSearch.press('Enter');
  await visibleReceipt(a, 'Preview match 1 of 2.');
  assert.match(await focusedPreview.textContent(), /2027-03-13/);
  assert.equal(await focusedPreview.getByRole('link').getAttribute('href'), 'https://calendar.example/preview-match-1');
  await a.keyboard.press('Escape');
  assert.equal(await previewSearch.evaluate(e => e === document.activeElement), true);
  await previewNext.press('Enter');
  await visibleReceipt(a, 'Preview match 2 of 2.');
  assert.match(await focusedPreview.textContent(), /2027-03-14/);
  assert.equal(await focusedPreview.getByRole('link').getAttribute('href'), 'https://calendar.example/preview-match-2');
  assert.equal(await previewRows.count(), 3);
  for (const [i, row] of currentRows.entries()) {
    assert.equal(await row.evaluate((el, index) =>
      el.isConnected && !el.hidden && el === document.querySelector('#calendar-items').children[index], i), true,
      'Review keeps each exact original row mounted and visible');
  }
  await previewClear.press('Enter');
  assert.equal(await previewSearch.evaluate(e => e === document.activeElement && !e.value), true);
  assert.equal(await previewNext.isDisabled(), true);
  await previewSearch.fill('Résumé lab');
  const retiredNext = await previewNext.elementHandle();
  const retiredCopy = await previewCopy.elementHandle();
  await choose(a, newFile);
  assert.equal(await previewSearch.inputValue(), '');
  assert.equal(await retiredNext.evaluate(el => el.isConnected), false);
  assert.equal(await retiredCopy.evaluate(el => el.isConnected), false);
  await retiredNext.dispatchEvent('click');
  await retiredCopy.dispatchEvent('click');
  assert.equal(await focusedPreview.count(), 0, 'An old match cannot focus a row in the replacement file');
  await choose(a, preview);
  assert.equal(await previewSearch.inputValue(), '');
  assert.equal(await search(a).inputValue(), '');
  assert.equal(await selectedCopy(a), importedAt);
  assert.deepEqual(await draftValues(), originalDraft);
  assert.deepEqual(await storage(a), []);
  assert.deepEqual(requests.toSorted(), before);
  assert.deepEqual(await layout(), { matchedSurface: true, stacked: true, sideBySide: false, overflow: false });

  await searchRun(a, ' "quoted"');
  await visibleReceipt(a, 'No saved calendar titles match your search.');
  assert.equal(await shown(a).count(), 0);
  await searchRun(a, '"QUOTED"');
  await visibleReceipt(a, 'Showing 1 of 3 saved calendar items.');
  assert.deepEqual(await shown(a).allTextContents(), all.slice(2));
  await searchRun(a, '2027-03-14');
  await visibleReceipt(a, 'No saved calendar titles match your search.');
  await searchRun(a, 'original-0');
  await visibleReceipt(a, 'No saved calendar titles match your search.');
  await searchRun(a, 'Preview only');
  await visibleReceipt(a, 'No saved calendar titles match your search.');
  assert.equal(await today.textContent(), todayText);
  assert.equal(await week.textContent(), agendaText);
  const hiddenUse = rows(a).nth(0).locator('button');
  await hiddenUse.dispatchEvent('click');
  assert.deepEqual(await storage(a), []);

  const secondTarget = today.getByRole('button', { name: 'Find calendar source: Café [Lab]+, due 2027-03-13 (all day)', exact: true });
  await secondTarget.press('Enter');
  const focused = a.locator('#calendar-saved-items > li:focus');
  assert.equal(await focused.textContent(), all[1]);
  assert.equal(await focused.getByRole('link', { name: 'Open calendar item source' }).getAttribute('href'),
    'https://calendar.example/original-1');
  assert.equal(await search(a).inputValue(), 'Preview only');
  await visibleReceipt(a, 'No saved calendar titles match your search. Also showing the item opened from Today.');
  assert.deepEqual(await shown(a).allTextContents(), [all[1]]);
  await remove.press('Enter');
  const cancel = a.getByRole('button', { name: 'Cancel removal', exact: true });
  assert.equal(await cancel.evaluate(e => document.activeElement === e), true);
  await assertFits(cancel, 320);
  await assertFits(savedCard.getByRole('button', { name: 'Confirm removal', exact: true }), 320);
  assert.equal(await search(a).isDisabled(), true);
  await visibleReceipt(a, 'Showing the entire saved copy for removal, regardless of your search.');
  assert.deepEqual(await shown(a).allTextContents(), all);
  await cancel.press('Enter');
  assert.equal(await remove.evaluate(e => document.activeElement === e), true);
  assert.deepEqual(await shown(a).allTextContents(), [all[1]]);
  assert.equal(await search(a).inputValue(), 'Preview only');
  assert.deepEqual(await draftValues(), originalDraft);
  await previewItems(a).getByText(/Preview only/).waitFor();
  assert.deepEqual(await storage(a), []);
  assert.deepEqual(requests.toSorted(), before);

  await b.bringToFront();
  await choose(b, newFile);
  await observeStorage(b);
  await b.getByRole('button', { name: 'Review replacement changes', exact: true }).press('Enter');
  assert.deepEqual(await storage(b), []);
  await b.getByRole('button', { name: 'Replace saved calendar', exact: true }).press('Enter');
  await visibleReceipt(b, 'Calendar saved on this browser.');
  assert.deepEqual(await storage(b), [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readwrite']]);
  assert.equal(await b.locator('#calendar-comparison').textContent(), '');
  assert.equal(await selectedCopy(b), importedAt, 'same import timestamp is not proof of matching snapshot');
  await a.bringToFront();
  await compare.press('Enter');
  await comparison.getByText('3 added · 3 removed · 0 unchanged.', { exact: true }).waitFor();
  const shownUse = shown(a).getByRole('button', { name: 'Use in manual planner: Café [Lab]+', exact: true });
  await shownUse.press('Enter');
  await visibleReceipt(a, 'The saved calendar changed. Review it again before copying a deadline. Nothing was copied.');
  assert.equal(await search(a).isVisible(), false);
  assert.equal(await compare.isVisible(), false);
  assert.equal(await a.locator('#calendar-comparison').textContent(), '');
  assert.deepEqual(await draftValues(), originalDraft);
  const read = [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readonly']];
  assert.deepEqual(await storage(a), read);
  const review = a.getByRole('button', { name: 'Review saved calendar again', exact: true });
  await review.press('Enter');
  await visibleReceipt(a, 'Saved calendar reviewed. Nothing was copied or changed.');
  assert.equal(await shown(a).count(), 2);
  await shown(a).getByText(/Replacement materials/).waitFor();
  await compare.press('Enter');
  await comparison.getByText('3 added · 2 removed · 0 unchanged.', { exact: true }).waitFor();
  await compare.press('Enter');
  assert.equal(await search(a).inputValue(), '');
  await searchRun(a, 'replacement');
  assert.deepEqual(await storage(a), [...read, ...read]);
  await previewItems(a).getByText(/Preview only/).waitFor();
  assert.deepEqual(await draftValues(), originalDraft);
  await deadline.fill('');
  await due.fill(originalDefaultDue);
  await shown(a).getByRole('button', { name: 'Use in manual planner: Replacement materials', exact: true }).press('Enter');
  await visibleReceipt(a, 'Title and date copied. No draft has been saved.');
  assert.deepEqual(await draftValues(), ['Replacement materials', dates[0]]);
  assert.equal(await deadline.evaluate(e => document.activeElement === e), true);
  assert.deepEqual(await storage(a), [...read, ...read, ...read]);
  await previewSearch.fill('Résumé lab');
  await compare.press('Enter');
  await comparison.waitFor();
  const lockedComparison = await compare.elementHandle();
  const lockedPreviewNext = await previewNext.elementHandle();
  const lockedPreviewCopy = await previewCopy.elementHandle();
  await a.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
  await a.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  assert.equal(await previewSearch.count(), 0);
  await lockedComparison.dispatchEvent('click');
  assert.equal(await comparison.isVisible(), false);
  assert.equal(await a.locator('#calendar-comparison').textContent(), '');
  assert.equal(await lockedPreviewNext.evaluate(el => el.isConnected), false);
  assert.equal(await lockedPreviewCopy.evaluate(el => el.isConnected), false);
  await lockedPreviewNext.dispatchEvent('click');
  await lockedPreviewCopy.dispatchEvent('click');
  assert.equal(await previewRows.count(), 0);
  const lockedDraft = a.locator('#draft-form');
  assert.equal(await lockedDraft.isHidden(), true);
  assert.equal(await lockedDraft.locator('input[name="title"]').isDisabled(), true);
  assert.equal(await lockedDraft.locator('input[name="title"]').inputValue(), '');
  assert.equal(await lockedDraft.locator('input[name="due"]').inputValue(), '');
  assert.equal(await search(a).isVisible(), false);
  assert.equal(await a.locator('#calendar-saved-search').inputValue(), '');
  assert.equal(await rows(a).count(), 0);
  assert.deepEqual(await storage(a), [...read, ...read, ...read]);
  await b.bringToFront();
  await b.evaluate(() => { globalThis.calendarSearchProbe.length = 0; });
  await searchRun(b, 'replacement');
  assert.equal(await shown(b).count(), 1);
  await b.getByRole('button', { name: 'Remove saved calendar', exact: true }).press('Enter');
  assert.equal(await shown(b).count(), 2);
  await b.getByRole('button', { name: 'Confirm removal', exact: true }).press('Enter');
  await visibleReceipt(b, 'Saved calendar removed.');
  await visibleReceipt(b, 'No calendar saved in this browser.');
  assert.equal(await search(b).isVisible(), false);
  assert.deepEqual(await storage(b), [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readwrite']]);

  const rangeFile = fixture('synthetic-range.ics', [
    { title: 'Named evening', due: '20270313T233000', zone: 'America/Los_Angeles', key: 'range-named', withLink: true },
    { title: 'UTC same instant', due: '20270314T073000Z', key: 'range-utc', withLink: false },
    { title: 'Written floating date', due: '20270313T233000', key: 'range-floating', withLink: false },
    { title: 'Earlier event', day: '2027-03-12', event: true, key: 'range-event', withLink: false },
  ]);
  const scoped = b.getByRole('checkbox', { name: 'Keep only a date range', exact: true });
  const from = b.getByLabel('Keep from', { exact: true });
  const through = b.getByLabel('Keep through', { exact: true });
  const reviewRange = b.getByRole('button', { name: 'Review date range', exact: true });
  const rangeStatus = b.locator('#calendar-retention-status');
  const rangeSave = b.locator('#calendar-save');
  const compareRange = b.getByRole('button', { name: 'Review replacement changes', exact: true });
  const comparisonRange = b.getByRole('region', { name: 'Replacement changes', exact: true });
  const kept = () => b.locator('#calendar-items li', { has: b.getByText('· Keep', { exact: true }) });
  await b.evaluate(({ font }) => {
    document.documentElement.style.fontSize = '200%';
    if (font) document.documentElement.style.fontFamily = font;
    window.calendarSearchProbe.length = 0;
  }, { font });
  await choose(b, rangeFile);
  assert.equal(await scoped.isChecked(), false);
  assert.equal(await rangeSave.isEnabled(), true, 'Whole preview by default');
  await scoped.press('Space');
  assert.equal(await rangeSave.isDisabled(), true);
  await assertFits(from, 320);
  await assertFits(through, 320);
  await assertFits(reviewRange, 320);
  assert.equal(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await from.fill('2027-03-14');
  await through.fill('2027-03-13');
  await reviewRange.press('Enter');
  await rangeStatus.getByText('Choose a valid first and last date in order. Nothing was saved.', { exact: true }).waitFor();
  assert.equal(await rangeSave.isDisabled(), true);
  await from.fill('2027-03-13');
  await reviewRange.press('Enter');
  await rangeStatus.getByText('Keep 2 · Omit 2 · 2027-03-13 through 2027-03-13. Nothing was saved.', { exact: true }).waitFor();
  assert.deepEqual(await kept().count(), 2);
  assert.equal(await kept().getByText(/Named evening/).count(), 1);
  assert.equal(await kept().getByText(/Written floating date/).count(), 1);
  assert.equal(await kept().getByText(/UTC same instant/).count(), 0);
  await through.fill('2027-03-14');
  assert.equal(await rangeSave.isDisabled(), true);
  assert.equal(await kept().count(), 0);
  await through.fill('2027-03-13');
  await reviewRange.press('Enter');
  await rangeStatus.getByText(/^Keep 2/).waitFor();
  assert.deepEqual(await storage(b), []);
  await rangeSave.press('Enter');
  await visibleReceipt(b, 'Calendar saved on this browser.');
  assert.equal(await scoped.isVisible(), false);
  assert.equal(await rows(b).count(), 2);
  assert.equal(await rows(b).getByText(/Named evening/).count(), 1);
  assert.equal(await rows(b).getByText(/Written floating date/).count(), 1);
  const onlyScopedSave = [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readwrite']];
  assert.deepEqual(await storage(b), onlyScopedSave);
  await choose(b, rangeFile);
  await scoped.press('Space');
  await from.fill('2027-03-14');
  await through.fill('2027-03-14');
  await reviewRange.press('Enter');
  await compareRange.press('Enter');
  await comparisonRange.getByText('1 added · 2 removed · 0 unchanged.', { exact: true }).waitFor();
  assert.equal(await comparisonRange.getByText(/UTC same instant/).count(), 1);
  await scoped.press('Space');
  assert.equal(await comparisonRange.isVisible(), false);
  assert.equal(await kept().count(), 0);
  assert.equal(await rangeSave.isEnabled(), true);
  await compareRange.press('Enter');
  await comparisonRange.getByText('2 added · 0 removed · 2 unchanged.', { exact: true }).waitFor();
  await b.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  assert.equal(await b.locator('#calendar-range-start').inputValue(), '');
  assert.equal(await b.locator('#calendar-range-end').inputValue(), '');
  assert.equal(await rangeStatus.textContent(), '');
  assert.equal(await scoped.isVisible(), false);
  assert.deepEqual(await storage(b), onlyScopedSave, 'Review and Lock do not write');
  console.log('Calendar retention range: exact named/UTC/floating dates, review revalidation and comparison, one deliberate local save, no transport.');
  assert.deepEqual(requests.toSorted(), before);
  assert.deepEqual(blocked, []);
  await context.close();
  console.log('Calendar file cards match the Lab surface; saved title search: 320px normal/200% native keyboard, exact duplicate source and date, zero search I/O, removal Cancel, same-time replacement refusal and lock cleared.');
  const timedContext = await browser.newContext({
    viewport: { width: 320, height: 800 }, timezoneId: 'America/Los_Angeles', serviceWorkers: 'block',
  });
  try {
    const timedRequests = [];
    const timedBlocked = [];
    await timedContext.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin === origin.origin && (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
        timedRequests.push([method, url.pathname]);
        return route.continue();
      }
      timedBlocked.push(method);
      return route.abort();
    });
    const timed = await timedContext.newPage();
    const peer = await timedContext.newPage();
    for (const page of [timed, peer]) {
      page.setDefaultTimeout(8_000);
      await page.clock.setFixedTime(time);
    }
    const standardTitle = 'Synthetic before daylight shift';
    const daylightTitle = 'Synthetic after daylight shift';
    const floatingTitle = 'Synthetic floating deadline';
    const namedTitle = 'Synthetic named-zone deadline';
    const eventTitle = 'Synthetic UTC event';
    const timedFile = key => fixture('synthetic-timed-calendar.ics', [
      { title: standardTitle, due: '20270313T073000Z', key, withLink: true },
      { title: daylightTitle, due: '20270315T073000Z', key: 'daylight', withLink: false },
      { title: floatingTitle, due: '20270315T073000', key: 'floating', withLink: false },
      { title: namedTitle, due: '20271107T013000', zone: 'America/Los_Angeles', key: 'overlap', withLink: false },
      { title: eventTitle, due: '20270315T073000Z', event: true, key: 'event', withLink: true },
    ]);
    await timed.goto(origin.href);
    await visibleReceipt(timed, 'Sign in with your deployment’s access token.');
    const reads = waitForOwnerReads(timed);
    await timed.getByLabel('Owner access token').evaluate((el, value) => { el.value = value; }, token);
    await timed.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await reads;
    await route(timed).press('Enter');
    const title = planner(timed).getByLabel('Title', { exact: true });
    const due = planner(timed).getByLabel('Due date', { exact: true });
    const initialDue = await due.inputValue();
    await timed.bringToFront();
    await choose(timed, timedFile('initial-standard'));
    await timedContext.setOffline(true);
    await timed.getByText('Browser offline', { exact: true }).waitFor();
    const previewRequests = timedRequests.slice();
    await observeStorage(timed);
    const previewTrigger = name => previewItems(timed).getByRole('button', { name: `Review date-only calendar draft: ${name}`, exact: true });
    const previewReview = previewItems(timed).getByRole('region', { name: 'Review date-only calendar draft', exact: true });
    const previewCancel = previewReview.getByRole('button', { name: 'Cancel calendar draft review', exact: true });
    const previewConfirm = previewReview.getByRole('button', { name: 'Copy date-only calendar draft', exact: true });
    assert.equal(await previewItems(timed).getByRole('button', { name: /Copy to draft/ }).count(), 0);
    assert.equal(await previewItems(timed).getByRole('button', { name: /^Review date-only calendar draft:/ }).count(), 2);
    for (const name of [floatingTitle, namedTitle, eventTitle]) {
      assert.equal(await previewTrigger(name).isVisible(), false, 'No raw review for floating, named-zone or ordinary event rows');
    }
    await timed.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    for (const colorScheme of ['light', 'dark']) {
      await timed.emulateMedia({ colorScheme });
      await previewTrigger(standardTitle).press('Enter');
      await assertFits(previewCancel, 320);
      await assertFits(previewConfirm, 320);
      assert.equal(await previewCancel.evaluate(button => document.activeElement === button), true);
      assert.equal(await previewReview.locator('time').getAttribute('datetime'), '2027-03-13T07:30:00.000Z');
      await previewReview.getByText(/Use 2027-03-12 \(this browser: America\/Los_Angeles\)/).waitFor();
      assert.equal(await timed.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await title.inputValue(), '');
      assert.equal(await due.inputValue(), initialDue);
      assert.deepEqual(await storage(timed), []);
      await timed.keyboard.press('Tab');
      assert.equal(await previewConfirm.evaluate(button => document.activeElement === button), true);
      await previewCancel.press('Enter');
      assert.equal(await previewTrigger(standardTitle).evaluate(button => document.activeElement === button), true);
      assert.equal(await previewReview.isVisible(), false);
    }

    await previewTrigger(standardTitle).press('Enter');
    await title.fill('Already typed in the manual draft');
    await previewConfirm.press('Enter');
    await visibleReceipt(timed, 'Your manual planner already has unfinished input. Nothing was changed.');
    assert.equal(await title.inputValue(), 'Already typed in the manual draft');
    assert.equal(await due.inputValue(), initialDue);
    await previewCancel.press('Enter');
    await title.fill('');
    await previewTrigger(standardTitle).press('Enter');
    const replacedConfirm = await previewConfirm.elementHandle();
    assert.ok(replacedConfirm);
    await choose(timed, timedFile('replacement-before-save'));
    assert.equal(await previewReview.isVisible(), false);
    await replacedConfirm.evaluate(button => button.click());
    await replacedConfirm.dispose();
    assert.equal(await title.inputValue(), '');
    assert.equal(await due.inputValue(), initialDue);
    await previewTrigger(standardTitle).press('Enter');
    await previewConfirm.dispatchEvent('click');
    assert.equal(await title.inputValue(), '', 'A scripted confirmation cannot copy the current preview.');
    assert.equal(await due.inputValue(), initialDue);
    await previewConfirm.press('Enter');
    await visibleReceipt(timed, 'Title and date copied from the preview. No draft has been saved.');
    assert.equal(await title.inputValue(), standardTitle);
    assert.equal(await due.inputValue(), '2027-03-12');
    assert.equal(await planner(timed).getByLabel('Subject (optional)', { exact: true }).inputValue(), '');
    assert.equal(await title.evaluate(input => document.activeElement === input), true);
    assert.equal(await timed.locator('#draft-groups').getByText(standardTitle, { exact: false }).count(), 0);
    await visibleReceipt(timed, 'No calendar saved in this browser.');
    assert.deepEqual(await storage(timed), []);
    assert.deepEqual(timedRequests, previewRequests);
    await title.fill('');
    await due.fill(initialDue);
    await previewTrigger(standardTitle).press('Enter');
    const lockedPreviewConfirm = await previewConfirm.elementHandle();
    assert.ok(lockedPreviewConfirm);
    await timed.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await lockedPreviewConfirm.evaluate(button => button.click());
    await lockedPreviewConfirm.dispose();
    assert.equal(await previewReview.isVisible(), false);
    assert.equal(await timed.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await previewItems(timed).textContent(), '');
    assert.deepEqual(await storage(timed), []);
    assert.deepEqual(timedRequests, previewRequests);
    console.log('Unsaved timed UTC deadline: explicit date-only review, exact distinct local date, no direct copy/no storage or HTTP, mobile light/dark, dirty/Cancel/replacement/Lock guards.');

    await timed.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await timedContext.setOffline(false);
    const reopened = waitForOwnerReads(timed);
    await timed.getByLabel('Owner access token').evaluate((el, value) => { el.value = value; }, token);
    await timed.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await reopened;
    await route(timed).press('Enter');
    await choose(timed, timedFile('initial-standard'));
    await timed.getByRole('button', { name: 'Save calendar on this browser', exact: true }).press('Enter');
    await visibleReceipt(timed, 'Calendar saved on this browser.');
    const receipt = await selectedCopy(timed);
    const peerReads = waitForOwnerReads(peer);
    await peer.goto(origin.href);
    await peerReads;
    await route(peer).press('Enter');
    await search(peer).waitFor();
    assert.equal(await selectedCopy(peer), receipt);
    await timed.bringToFront();
    await timedContext.setOffline(true);
    await timed.getByText('Browser offline', { exact: true }).waitFor();
    assert.equal(await timed.evaluate(() => navigator.onLine), false);
    const before = timedRequests.slice();
    await timed.evaluate(() => { globalThis.calendarSearchProbe.length = 0; });

    const trigger = name => shown(timed).getByRole('button', { name: `Review date-only calendar draft: ${name}`, exact: true });
    const review = timed.getByRole('region', { name: 'Review date-only calendar draft', exact: true });
    const cancel = review.getByRole('button', { name: 'Cancel calendar draft review', exact: true });
    const confirm = review.getByRole('button', { name: 'Copy date-only calendar draft', exact: true });
    const readonly = ['open', 'symind-calendar-import'];
    const transaction = ['transaction', 'symind-calendar-import', 'readonly'];
    assert.equal(await trigger(floatingTitle).count(), 0);
    await timed.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    for (const colorScheme of ['light', 'dark']) {
      await timed.emulateMedia({ colorScheme });
      await trigger(standardTitle).press('Enter');
      await assertFits(cancel, 320);
      await assertFits(confirm, 320);
      assert.equal(await cancel.evaluate(button => document.activeElement === button), true);
      assert.equal(await review.locator('time').getAttribute('datetime'), '2027-03-13T07:30:00.000Z');
      await review.getByText(/Use 2027-03-12 \(this browser: America\/Los_Angeles\)/).waitFor();
      assert.equal(await timed.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const staleButton = await confirm.elementHandle();
      await cancel.press('Enter');
      assert.equal(await trigger(standardTitle).evaluate(button => document.activeElement === button), true);
      assert.ok(staleButton);
      await staleButton.evaluate(button => button.click());
      await staleButton.dispose();
      assert.equal(await title.inputValue(), '');
      assert.equal(await due.inputValue(), initialDue);
      assert.deepEqual(await storage(timed), []);
    }

    await title.fill('Synthetic unsaved draft');
    await trigger(standardTitle).press('Enter');
    await confirm.press('Enter');
    await visibleReceipt(timed, 'Your manual planner already has unfinished input. Nothing was changed.');
    assert.equal(await title.inputValue(), 'Synthetic unsaved draft');
    assert.equal(await due.inputValue(), initialDue);
    assert.deepEqual(await storage(timed), [readonly, transaction]);
    await cancel.press('Enter');
    await title.fill('');

    await trigger(daylightTitle).press('Enter');
    assert.equal(await review.locator('time').getAttribute('datetime'), '2027-03-15T07:30:00.000Z');
    await review.getByText(/Use 2027-03-15 \(this browser: America\/Los_Angeles\)/).waitFor();
    await confirm.press('Enter');
    await visibleReceipt(timed, 'Title and date copied. No draft has been saved.');
    assert.equal(await title.inputValue(), daylightTitle);
    assert.equal(await due.inputValue(), '2027-03-15');
    assert.equal(await title.evaluate(input => document.activeElement === input), true);
    assert.equal(await timed.locator('#draft-groups').getByText(daylightTitle, { exact: false }).count(), 0);
    assert.deepEqual(await storage(timed), [readonly, transaction, readonly, transaction]);
    await planner(timed).getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await timed.locator('#draft-groups').getByText(daylightTitle, { exact: false }).waitFor();
    const add = ['transaction', 'symind-browser-drafts', 'readwrite'];
    assert.deepEqual(await storage(timed), [readonly, transaction, readonly, transaction, add]);

    await trigger(standardTitle).press('Enter');
    const peerFile = timedFile('replacement-standard');
    await peer.getByLabel('Choose a calendar export', { exact: true }).setInputFiles(peerFile);
    const save = peer.locator('#calendar-save:enabled');
    await save.waitFor();
    // The peer changes only the URL with the same timestamp while the reviewing
    // tab stays visible, as with a concurrent update from another window.
    await save.evaluate(button => button.click());
    await visibleReceipt(peer, 'Calendar saved on this browser.');
    assert.equal(await selectedCopy(peer), receipt);
    assert.equal(await timed.evaluate(() => document.visibilityState), 'visible');
    await confirm.press('Enter');
    await visibleReceipt(timed, 'The saved calendar changed. Review it again before copying a deadline. Nothing was copied.');
    assert.equal(await review.isVisible(), false);
    assert.equal(await title.inputValue(), '');
    assert.equal(await due.inputValue(), initialDue);
    assert.deepEqual(await storage(timed), [readonly, transaction, readonly, transaction, add, readonly, transaction]);
    await timed.getByRole('button', { name: 'Review saved calendar again', exact: true }).press('Enter');
    await visibleReceipt(timed, 'Saved calendar reviewed. Nothing was copied or changed.');
    await trigger(standardTitle).press('Enter');
    await timed.evaluate(() => {
      const start = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (names, mode, options) {
        const tx = start.call(this, names, mode, options);
        if (this.name !== 'symind-calendar-import' || mode !== 'readonly') return tx;
        IDBDatabase.prototype.transaction = start;
        const held = { objectStore: tx.objectStore.bind(tx) };
        tx.oncomplete = () => { window.releaseTimedCalendar = () => held.oncomplete?.(); };
        tx.onabort = () => held.onabort?.();
        return held;
      };
    });
    const stale = await confirm.elementHandle();
    assert.ok(stale);
    await confirm.press('Enter');
    await timed.waitForFunction(() => typeof window.releaseTimedCalendar === 'function');
    assert.equal(await confirm.getAttribute('aria-disabled'), 'true');
    await timed.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await timed.evaluate(() => window.releaseTimedCalendar());
    await stale.evaluate(button => button.click());
    await stale.dispose();
    assert.equal(await review.isVisible(), false);
    assert.equal(await timed.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await timed.locator('#calendar-storage-status').textContent(), '');
    assert.deepEqual(await storage(timed), [
      readonly, transaction, readonly, transaction, add, readonly, transaction, readonly, transaction, readonly, transaction,
    ]);
    assert.deepEqual(timedRequests, before);
    assert.deepEqual(timedBlocked, []);
    console.log('Saved timed calendar: exact UTC and local/DST date, mobile light/dark, zero-I/O Cancel, one checked readonly per Confirm, explicit Add only, stale same-time replacement and lock passed.');
  } finally { await timedContext.close(); }
} finally {
  await browser.close();
}
