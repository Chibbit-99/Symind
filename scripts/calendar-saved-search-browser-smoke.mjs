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
  for (const { title, day, key, withLink } of rows) {
    content.push('BEGIN:VTODO', 'UID:synthetic-' + key, 'DTSTAMP:20270310T100000Z',
      'DUE;VALUE=DATE:' + day.replaceAll('-', ''), 'SUMMARY:' + title);
    if (withLink) content.push('URL:https://calendar.example/' + key);
    content.push('END:VTODO');
  }
  return { name, mimeType: 'text/calendar', buffer: Buffer.from([...content, 'END:VCALENDAR', ''].join('\r\n')) };
}
const old = fixture(`synthetic-saved-${'x'.repeat(96)}.ics`, titles.map((title, i) =>
  ({ title, day: dates[i], key: 'original-' + i, withLink: true })));
const newFile = fixture('synthetic-replacement.ics', [
  { title: 'Replacement materials', day: dates[0], key: 'replacement', withLink: true },
  { title: 'Other saved item', day: dates[1], key: 'other', withLink: false },
]);
const preview = fixture('synthetic-preview-only.ics', [
  { title: 'Preview only', day: dates[0], key: 'preview', withLink: false },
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
  await assertFits(picker, 320);
  assert.equal(await picker.evaluate(input => input.files?.[0]?.name.length > 100), true);
  assert.equal(await search(a).isVisible(), false, 'Only a saved copy is searchable');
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

  for (const zoom of [100, 200]) {
    await a.evaluate(({ zoom, font }) => {
      document.documentElement.style.fontSize = zoom + '%';
      if (font) document.documentElement.style.fontFamily = font;
    }, { zoom, font });
    assert.deepEqual(await layout(), { matchedSurface: true, stacked: true, sideBySide: false, overflow: false });
    await assertFits(picker, 320);
    await assertFits(previewCard.getByRole('button', { name: 'Replace saved calendar', exact: true }), 320);
    await assertFits(previewCard.getByRole('button', { name: 'Clear preview', exact: true }), 320);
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
  await b.getByRole('button', { name: 'Replace saved calendar', exact: true }).press('Enter');
  await visibleReceipt(b, 'Calendar saved on this browser.');
  assert.equal(await selectedCopy(b), importedAt, 'same import timestamp is not proof of matching snapshot');
  await a.bringToFront();
  const shownUse = shown(a).getByRole('button', { name: 'Use in manual planner: Café [Lab]+', exact: true });
  await shownUse.press('Enter');
  await visibleReceipt(a, 'The saved calendar changed. Review it again before copying a deadline. Nothing was copied.');
  assert.equal(await search(a).isVisible(), false);
  assert.deepEqual(await draftValues(), originalDraft);
  const read = [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readonly']];
  assert.deepEqual(await storage(a), read);
  const review = a.getByRole('button', { name: 'Review saved calendar again', exact: true });
  await review.press('Enter');
  await visibleReceipt(a, 'Saved calendar reviewed. Nothing was copied or changed.');
  assert.equal(await shown(a).count(), 2);
  await shown(a).getByText(/Replacement materials/).waitFor();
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
  await a.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
  await a.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  assert.equal(await search(a).isVisible(), false);
  assert.equal(await a.locator('#calendar-saved-search').inputValue(), '');
  assert.equal(await rows(a).count(), 0);
  assert.deepEqual(await storage(a), [...read, ...read, ...read]);
  await b.bringToFront();
  await observeStorage(b);
  await searchRun(b, 'replacement');
  assert.equal(await shown(b).count(), 1);
  await b.getByRole('button', { name: 'Remove saved calendar', exact: true }).press('Enter');
  assert.equal(await shown(b).count(), 2);
  await b.getByRole('button', { name: 'Confirm removal', exact: true }).press('Enter');
  await visibleReceipt(b, 'Saved calendar removed.');
  await visibleReceipt(b, 'No calendar saved in this browser.');
  assert.equal(await search(b).isVisible(), false);
  assert.deepEqual(await storage(b), [['open', 'symind-calendar-import'], ['transaction', 'symind-calendar-import', 'readwrite']]);
  assert.deepEqual(requests.toSorted(), before);
  assert.deepEqual(blocked, []);
  await context.close();
  console.log('Calendar file cards match the Lab surface; saved title search: 320px normal/200% native keyboard, exact duplicate source and date, zero search I/O, removal Cancel, same-time replacement refusal and lock cleared.');
} finally {
  await browser.close();
}
