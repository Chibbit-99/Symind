import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');

const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
async function witness(colorScheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', colorScheme,
    viewport: { width: 320, height: 780 } });
  const blocked = [];
  const requests = [];
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin.origin &&
        (request.method() === 'GET' || (request.method() === 'POST' && url.pathname === '/api/owner/login'))) {
      requests.push([request.method(), url.pathname]);
      return route.continue();
    }
    blocked.push(request.method());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  let errors = 0;
  page.on('pageerror', () => errors++);
  await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
  const section = page.getByRole('region', { name: 'Subjects', exact: true });
  const find = section.getByRole('searchbox', { name: 'Find a subject', exact: true });
  const active = section.getByRole('checkbox', { name: 'Only show subjects with active deadlines', exact: true });
  const clear = section.getByRole('button', { name: 'Clear subject search', exact: true });
  const sort = section.getByRole('combobox', { name: 'Sort subject groups', exact: true });
  const list = section.getByRole('list');
  const headings = () => list.getByRole('heading').allTextContents();
  const status = page.locator('#subjects-status');
  assert.equal(await section.isVisible(), false);
  await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await status.getByText('No manual deadlines saved in this browser.', { exact: true }).waitFor();
  assert.equal(await find.isVisible(), false);
  const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = form.getByLabel('Title', { exact: true });
  const subject = form.getByLabel('Subject (optional)', { exact: true });
  const add = form.getByRole('button', { name: 'Add draft', exact: true });
  for (const [name, group] of [
    ['Current notes', 'Café [lab]+'],
    ['Finished notes', 'CAFÉ archive'],
    ['Named notes', 'No subject assigned'],
    ['Current notes', 'No subject assigned'],
    ['Unassigned notes', ''],
  ]) {
    await title.fill(name);
    await subject.fill(group);
    await form.getByLabel('Due date', { exact: true }).fill(group ? '2027-03-13' : '2027-03-11');
    await add.press('Enter');
    await page.getByText('Draft saved in this browser.', { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Mark done: Finished notes', exact: true }).press('Enter');
  const completed = list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Subject: CAFÉ archive', exact: true }) });
  await completed.getByText('No active deadlines.', { exact: true }).waitFor();
  const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
  await hours.getByLabel('Start time', { exact: true }).fill('09:00');
  await hours.getByLabel('End time', { exact: true }).fill('11:00');
  await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
  await page.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
  await title.fill('Unsaved synthetic draft');
  await subject.fill('Still editing');
  const original = await headings();
  assert.equal(original.length, 4);
  assert.ok(original.includes('Subject: No subject assigned'));
  assert.ok(original.includes('No subject assigned'));
  const stale = await list.getByRole('button', { name: 'Show deadlines for subject: CAFÉ archive', exact: true }).elementHandle();
  const plannerFilter = page.locator('#draft-subject-filter');

  // Wait for all five existing signed-in reads before the no-I/O phase.
  const bootstrap = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
    '/api/owner/activity', '/api/owner/today/canvas'];
  for (const path of bootstrap) {
    if (!requests.some(([, url]) => url === path)) await page.waitForResponse(origin.origin + path);
  }
  assert.deepEqual(requests.filter(([, url]) => url.startsWith('/api/')).toSorted(),
    [['GET', '/api/health'], ['GET', '/api/owner/session'], ['POST', '/api/owner/login'],
      ...bootstrap.map(path => ['GET', path])].toSorted());
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const prior = requests.length;
  const attempts = [];
  page.on('request', request => attempts.push(request.method()));
  await page.evaluate(() => {
    globalThis.subjectNavigationChanges = 0;
    document.getElementById('draft-subject-filter').addEventListener('change', () => globalThis.subjectNavigationChanges++);
    const calls = [];
    globalThis.subjectFindStorageCalls = calls;
    // Test-only exact saved-row comparison, separate from app I/O counters.
    const open = IDBFactory.prototype.open;
    const transaction = IDBDatabase.prototype.transaction;
    globalThis.readSyntheticSubjectRows = () => new Promise((resolve, reject) => {
      const opening = open.call(indexedDB, 'symind-browser-drafts', 1);
      opening.onerror = () => reject(new Error('Synthetic planner open failed'));
      opening.onsuccess = () => {
        const db = opening.result;
        const tx = transaction.call(db, 'planner', 'readonly');
        const row = tx.objectStore('planner').get('drafts');
        tx.oncomplete = () => { db.close(); resolve(row.result); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic planner read aborted')); };
      };
    });
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['put', 'delete', 'clear']],
      [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) {
          calls.push(name === 'transaction' ? `transaction:${args[1]}` : name);
          return original.apply(this, args);
        };
      }
    }
  });
  await page.getByRole('navigation', { name: 'Study desk', exact: true })
    .getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
  await page.waitForURL(url => url.hash === '#subjects');
  assert.equal(await section.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await active.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await find.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  assert.equal(await find.getAttribute('maxlength'), '60');
  await page.keyboard.insertText('[LAB]+');
  assert.deepEqual(await headings(), ['Subject: Café [lab]+']);
  assert.equal(await status.textContent(), 'Showing 1 of 4 subject groups that match your search.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await stale.dispatchEvent('click');
  await stale.evaluate(old => {
    const list = document.getElementById('subjects-summary');
    list.append(old);
    old.click();
    old.remove();
  });
  assert.equal(await find.evaluate(el => el === document.activeElement), true);
  assert.equal(await plannerFilter.inputValue(), '');
  await find.fill('CAFE\u0301');
  assert.deepEqual(await headings(), original.filter(name => name === 'Subject: Café [lab]+' || name === 'Subject: CAFÉ archive'));
  await active.press('Space');
  assert.deepEqual(await headings(), ['Subject: Café [lab]+']);
  assert.equal(await status.textContent(), 'Showing 1 of 3 active subject groups that match your search.');

  await find.fill('Archive');
  assert.deepEqual(await headings(), []);
  assert.equal(await status.textContent(), 'No active subject groups match your search.');
  assert.equal(await section.getByRole('button', { name: 'Go to the new deadline form', exact: true }).isVisible(), false);
  await clear.press('Enter');
  assert.equal(await find.evaluate(el => el === document.activeElement), true);
  assert.equal(await find.inputValue(), '');
  assert.equal(await active.isChecked(), true);
  assert.deepEqual(await headings(), original.filter(name => name !== 'Subject: CAFÉ archive'));
  await active.press('Space');
  assert.deepEqual(await headings(), original);

  // Reach the native selector from the search field by keyboard. The clear
  // button is disabled once the field has been emptied.
  await find.focus();
  await page.keyboard.press('Tab');
  assert.equal(await sort.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  assert.equal(await sort.inputValue(), 'name');
  await sort.press('ArrowDown');
  assert.equal(await sort.inputValue(), 'due');
  const archiveGroup = 'Subject: CAFÉ archive';
  const unassignedGroup = 'No subject assigned';
  const byDue = [unassignedGroup, ...original.filter(name => name !== unassignedGroup && name !== archiveGroup), archiveGroup];
  assert.deepEqual(await headings(), byDue);
  assert.equal(await sort.evaluate(el => el === document.activeElement), true);
  await active.press('Space');
  assert.deepEqual(await headings(), byDue.filter(name => name !== archiveGroup));
  await find.fill('NO SUBJECT ASSIGNED');
  assert.deepEqual(await headings(), ['No subject assigned', 'Subject: No subject assigned']);
  assert.equal(await sort.inputValue(), 'due');
  await clear.press('Enter');
  assert.deepEqual(await headings(), byDue.filter(name => name !== archiveGroup));
  await active.press('Space');
  await sort.press('ArrowUp');
  assert.equal(await sort.inputValue(), 'name');
  assert.deepEqual(await headings(), original);
  assert.equal(await title.inputValue(), 'Unsaved synthetic draft');
  assert.equal(await subject.inputValue(), 'Still editing');
  assert.deepEqual(requests.slice(prior), []);
  assert.deepEqual(await page.evaluate(() => globalThis.subjectFindStorageCalls), []);

  const navigation = page.locator('#subjects-navigation-status');
  const earliest = list.getByRole('button', { name: 'Find earliest deadline for subject: Café [lab]+', exact: true });
  const exactRows = await page.evaluate(() => globalThis.readSyntheticSubjectRows());
  const exactDeadline = exactRows.find(row => row.title === 'Current notes' && row.subject === 'Café [lab]+');
  const duplicate = exactRows.find(row => row.title === 'Current notes' && row.subject === 'No subject assigned');
  assert.ok(exactDeadline?.id && duplicate?.id && exactDeadline.id !== duplicate.id);
  const target = page.locator('[data-deadline-row="' + exactDeadline.id + '"]');
  const otherRow = page.locator('[data-deadline-row="' + duplicate.id + '"]');
  await page.evaluate(scheme => {
    document.documentElement.style.fontSize = '200%';
    if (scheme === 'dark') document.documentElement.style.fontFamily = 'DejaVu Sans';
  }, colorScheme);
  await find.fill('[lab]+');
  await list.getByText('Earliest active deadline: 2027-03-13 · Current notes', { exact: true }).waitFor();
  const untouched = [await plannerFilter.inputValue(), await find.inputValue(), await title.inputValue(), await subject.inputValue()];
  const weekly = page.getByRole('region', { name: 'Preview a manual study week', exact: true });
  const weeklySearch = weekly.locator('#manual-week-search');
  const namedWeek = list.getByRole('button', { name: 'Find in weekly planner for subject: Café [lab]+', exact: true });
  const pinnedWeek = weekly.getByRole('checkbox', { name: 'Current notes · Due 2027-03-13 · No subject assigned', exact: true });
  const targetWeek = weekly.getByRole('checkbox', { name: 'Current notes · Due 2027-03-13 · Café [lab]+', exact: true });
  const ignoredWeek = weekly.getByRole('checkbox', { name: 'Named notes · Due 2027-03-13 · No subject assigned', exact: true });
  const showAllWeeks = weekly.getByRole('button', { name: 'Show all subjects in weekly planner', exact: true });
  const scopedWeek = weekly.locator('#manual-week-subject-status');
  await pinnedWeek.check();
  await namedWeek.press('Enter');
  assert.equal(await weeklySearch.evaluate(control => control === document.activeElement), true);
  await scopedWeek.getByText('Weekly subject: Café [lab]+. Other selected deadlines stay selected.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await targetWeek.isVisible(), true);
  assert.equal(await targetWeek.isChecked(), false, 'A subject shortcut never selects a deadline.');
  assert.equal(await pinnedWeek.isChecked(), true);
  assert.equal(await ignoredWeek.isVisible(), false);
  assert.deepEqual([await plannerFilter.inputValue(), await find.inputValue(), await title.inputValue(), await subject.inputValue()],
    untouched);
  await weeklySearch.fill('not a matching deadline');
  assert.equal(await targetWeek.isVisible(), false);
  assert.equal(await pinnedWeek.isChecked(), true);
  await weekly.getByRole('button', { name: 'Clear deadline filter', exact: true }).press('Enter');
  assert.equal(await targetWeek.isVisible(), true, 'Clearing text does not clear exact subject scope.');
  await showAllWeeks.press('Enter');
  assert.equal(await showAllWeeks.isVisible(), false);
  assert.equal(await ignoredWeek.isVisible(), true);
  assert.equal(await pinnedWeek.isChecked(), true);
  await pinnedWeek.uncheck();
  const oldWeekly = await namedWeek.elementHandle();
  assert.ok(oldWeekly);
  await find.fill('Archive');
  await oldWeekly.evaluate(button => button.click());
  await oldWeekly.dispose();
  assert.equal(await scopedWeek.textContent(), '');
  await find.fill('[lab]+');
  await page.clock.setFixedTime(new Date('2027-03-11T12:00:00Z'));
  await namedWeek.press('Enter');
  assert.equal(await navigation.textContent(), 'This subject has no current deadlines in the weekly preview window.');
  assert.equal(await scopedWeek.textContent(), '');
  await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
  assert.deepEqual(await page.evaluate(() => globalThis.subjectFindStorageCalls), []);
  assert.deepEqual(await page.evaluate(() => globalThis.readSyntheticSubjectRows()), exactRows);
  assert.deepEqual(attempts, []);
  await list.getByRole('button', { name: 'New deadline in subject: Café [lab]+', exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await earliest.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await earliest.scrollIntoViewIfNeeded();
  assert.equal(await earliest.evaluate(el => {
    const b = el.getBoundingClientRect();
    return b.left >= 0 && b.right <= innerWidth &&
      el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)) &&
      document.documentElement.scrollWidth <= innerWidth;
  }), true);
  await page.keyboard.press('Enter');
  assert.equal(await target.evaluate(row => document.activeElement === row), true);
  assert.equal(await otherRow.evaluate(row => document.activeElement === row), false);
  assert.deepEqual([await plannerFilter.inputValue(), await find.inputValue(), await title.inputValue(), await subject.inputValue()],
    untouched);
  await plannerFilter.selectOption('No subject assigned');
  await earliest.press('Enter');
  assert.equal(await navigation.textContent(), 'This deadline is hidden by your manual planner filters or search.');
  assert.equal(await earliest.evaluate(el => el === document.activeElement), true);
  assert.equal(await plannerFilter.inputValue(), 'No subject assigned');
  await plannerFilter.selectOption('');
  await earliest.press('Enter');
  assert.equal(await target.evaluate(row => document.activeElement === row), true);
  await page.keyboard.press('Tab');
  const editTarget = page.locator('[data-edit-draft="' + exactDeadline.id + '"]');
  assert.equal(await editTarget.evaluate(button => document.activeElement === button), true);
  await page.keyboard.press('Enter');
  const activeEdit = page.getByRole('form', { name: 'Edit a manual deadline', exact: true });
  await activeEdit.getByLabel('Title', { exact: true }).fill('Unsaved target edit stays');
  await earliest.press('Enter');
  assert.equal(await navigation.textContent(), 'Finish what you are doing in the manual planner before finding a deadline.');
  assert.equal(await activeEdit.getByLabel('Title', { exact: true }).inputValue(), 'Unsaved target edit stays');
  assert.equal(await earliest.evaluate(el => el === document.activeElement), true);
  await activeEdit.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');

  await page.clock.setFixedTime(new Date('2027-03-11T12:00:00Z'));
  await earliest.press('Enter');
  assert.equal(await navigation.textContent(), 'The local date changed. Find the deadline from the current manual list instead.');
  assert.equal(await earliest.evaluate(el => el === document.activeElement), true);
  await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
  const oldEarliest = await earliest.elementHandle();
  await find.fill('NO SUBJECT ASSIGNED');
  const tied = list.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'Subject: No subject assigned', exact: true }),
  });
  assert.equal(await tied.getByText('Earliest active deadline: 2027-03-13 · 2 active deadlines share this date.',
    { exact: true }).count(), 1);
  assert.equal(await tied.getByRole('button', { name: /^Find earliest deadline/ }).count(), 0);
  assert.equal(await list.getByRole('button', { name: 'Find earliest deadline for unassigned deadlines', exact: true }).count(), 1);
  await oldEarliest.evaluate(button => button.click());
  await oldEarliest.dispose();
  assert.equal(await find.evaluate(el => el === document.activeElement), true);
  assert.deepEqual(await page.evaluate(() => globalThis.subjectFindStorageCalls), []);
  assert.deepEqual(requests.slice(prior), []);
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '';
    document.documentElement.style.fontFamily = '';
  });

  assert.deepEqual(await headings(), original.filter(name => name.toLowerCase().includes('no subject assigned')));
  const named = list.getByRole('button', { name: 'Show deadlines for subject: No subject assigned', exact: true });
  const unassigned = list.getByRole('button', { name: 'Show unassigned deadlines', exact: true });
  await named.press('Enter');
  assert.equal(await plannerFilter.evaluate(el => document.activeElement === el && !el.selectedOptions[0].hasAttribute('data-unassigned')), true);
  assert.equal(await plannerFilter.inputValue(), 'No subject assigned');
  await unassigned.press('Enter');
  assert.equal(await plannerFilter.evaluate(el => document.activeElement === el && el.selectedOptions[0].hasAttribute('data-unassigned')), true);
  assert.equal(await title.inputValue(), 'Unsaved synthetic draft');
  assert.equal(await subject.inputValue(), 'Still editing');

  const matches = page.locator('#draft-search');
  const due = page.getByRole('button', { name: 'Due today only', exact: true });
  const rename = page.getByRole('form', { name: 'Rename a manual subject', exact: true });
  const renameText = rename.getByLabel('New subject name', { exact: true });
  const changes = () => page.evaluate(() => globalThis.subjectNavigationChanges);
  const workingView = async () => ({
    subject: await plannerFilter.inputValue(), query: await matches.inputValue(), due: await due.getAttribute('aria-pressed'),
    subjectSearch: await find.inputValue(), activeOnly: await active.isChecked(), subjectStatus: await status.textContent(),
    title: await title.inputValue(), draftSubject: await subject.inputValue(), changes: await changes(),
  });
  const blockedHop = async action => {
    const snapshot = await workingView();
    await action.press('Enter');
    assert.equal(await navigation.textContent(), 'Finish or cancel the open planner draft or review before opening a subject.');
    assert.equal(await action.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(await workingView(), snapshot);
  };

  await named.press('Enter');
  await renameText.fill('  ');
  await blockedHop(named);
  await blockedHop(unassigned);
  assert.equal(await renameText.inputValue(), '  ', 'Even an unsubmitted raw whitespace draft must remain in its own subject');
  await renameText.fill('Unsubmitted new name');
  await rename.getByRole('button', { name: 'Review subject rename', exact: true }).press('Enter');
  const renameReview = page.getByRole('region', { name: 'Review subject rename', exact: true });
  const frozenRename = await renameReview.locator('#subject-rename-items').textContent();
  await blockedHop(named);
  await blockedHop(unassigned);
  assert.equal(await renameReview.isVisible(), true);
  assert.equal(await renameReview.locator('#subject-rename-items').textContent(), frozenRename);
  await renameReview.getByRole('button', { name: 'Cancel rename', exact: true }).press('Enter');
  assert.equal(await renameText.inputValue(), 'Unsubmitted new name');
  await blockedHop(unassigned);
  await renameText.fill('');
  const beforeReopen = await changes();
  await named.press('Enter');
  assert.equal(await plannerFilter.evaluate(e => e === document.activeElement), true);
  assert.equal(await changes(), beforeReopen, 'Reopening the selected subject focuses the list without a change event');
  assert.equal(await navigation.textContent(), '');
  await unassigned.press('Enter');
  assert.equal(await plannerFilter.evaluate(e => e.selectedOptions[0].hasAttribute('data-unassigned')), true);
  assert.equal(await changes(), beforeReopen + 1);
  await named.press('Enter');

  await page.getByRole('button', { name: 'Edit: Named notes', exact: true }).press('Enter');
  const edit = page.getByRole('form', { name: 'Edit a manual deadline', exact: true });
  const editTitle = edit.getByLabel('Title', { exact: true });
  await editTitle.fill('Unsubmitted edit');
  await blockedHop(unassigned);
  assert.equal(await editTitle.inputValue(), 'Unsubmitted edit');
  await edit.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Snooze to date: Named notes', exact: true }).press('Enter');
  const snooze = page.getByRole('form', { name: 'Snooze a manual deadline', exact: true });
  const snoozeDate = snooze.getByLabel('Show again on', { exact: true });
  await snoozeDate.fill('2027-03-12');
  await blockedHop(unassigned);
  assert.equal(await snoozeDate.inputValue(), '2027-03-12');
  await snooze.getByRole('button', { name: 'Cancel snooze', exact: true }).press('Enter');

  await find.fill('Archive');
  const archive = list.getByRole('button', { name: 'Show deadlines for subject: CAFÉ archive', exact: true });
  await archive.press('Enter');
  await page.getByRole('button', { name: 'Review completed deadlines for removal', exact: true }).press('Enter');
  const cleanup = page.getByRole('region', { name: 'Review removal of completed deadlines', exact: true });
  const frozenCleanup = await cleanup.locator('#draft-cleanup-items').textContent();
  await blockedHop(archive);
  assert.equal(await cleanup.isVisible(), true);
  assert.equal(await cleanup.locator('#draft-cleanup-items').textContent(), frozenCleanup);
  await cleanup.getByRole('button', { name: 'Cancel removal', exact: true }).press('Enter');

  await find.fill('NO SUBJECT ASSIGNED');
  await matches.fill('notes');
  await due.press('Enter');
  const beforeMaskedHop = await workingView();
  // Programmatic mismatch of the select and rendered rows cannot be treated as a clean same-subject re-open.
  await plannerFilter.evaluate(e => { e.value = 'No subject assigned'; });
  await named.press('Enter');
  assert.equal(await navigation.textContent(), 'The manual deadline list is not ready in this tab.');
  assert.equal(await named.evaluate(e => e === document.activeElement), true);
  assert.equal(await changes(), beforeMaskedHop.changes);
  await plannerFilter.evaluate((e, subjectValue) => { e.value = subjectValue; }, beforeMaskedHop.subject);
  assert.deepEqual(await workingView(), beforeMaskedHop);

  await page.evaluate(scheme => {
    document.documentElement.style.fontSize = '200%';
    if (scheme === 'dark') document.documentElement.style.fontFamily = 'DejaVu Sans';
  }, colorScheme);
  await sort.press('ArrowDown');
  assert.equal(await sort.inputValue(), 'due');
  assert.deepEqual(await headings(), ['No subject assigned', 'Subject: No subject assigned']);
  assert.equal(await sort.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
      document.documentElement.scrollWidth <= innerWidth;
  }), true);
  await named.evaluate(e => e.scrollIntoView({ block: 'center' }));
  assert.equal(await named.evaluate(e => {
    const b = e.getBoundingClientRect();
    const label = document.createRange();
    label.selectNodeContents(e);
    return b.left >= 0 && b.right <= innerWidth &&
      e.contains(document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)) &&
      [...label.getClientRects()].every(rect => rect.left >= 0 && rect.right <= innerWidth);
  }), true);
  await named.press('Enter');
  assert.equal(await plannerFilter.inputValue(), 'No subject assigned');
  assert.equal(await plannerFilter.evaluate(e => e === document.activeElement), true);
  assert.equal(await matches.inputValue(), beforeMaskedHop.query);
  assert.equal(await due.getAttribute('aria-pressed'), beforeMaskedHop.due);
  assert.equal(await find.inputValue(), beforeMaskedHop.subjectSearch);
  assert.equal(await active.isChecked(), beforeMaskedHop.activeOnly);
  assert.equal(await title.inputValue(), beforeMaskedHop.title);
  assert.equal(await subject.inputValue(), beforeMaskedHop.draftSubject);

  await active.press('Space');
  const detached = await unassigned.elementHandle();
  assert.deepEqual(requests.slice(prior), []);
  const ops = () => page.evaluate(() => globalThis.subjectFindStorageCalls);
  const saved = () => page.evaluate(() => globalThis.readSyntheticSubjectRows());
  assert.deepEqual(await ops(), []);

  const plainGroup = list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'No subject assigned', exact: true }) });
  const literalGroup = list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Subject: No subject assigned', exact: true }) });
  assert.equal(await plainGroup.getByRole('button', { name: /^New deadline/ }).count(), 0);
  assert.equal(await literalGroup.getByRole('button', { name: 'New deadline in subject: No subject assigned', exact: true }).count(), 1);
  await find.fill('[lab]+');
  const label = 'Café [lab]+';
  const newDeadline = list.getByRole('button', { name: 'New deadline in subject: ' + label, exact: true });
  const originalValues = await workingView();
  const draftDate = form.getByLabel('Due date', { exact: true });
  const defaultDate = await draftDate.inputValue();
  const blockedShortcut = 'Finish or clear the open planner draft or review before starting a new deadline here.';
  await newDeadline.press('Enter');
  assert.equal(await navigation.textContent(), blockedShortcut);
  assert.equal(await newDeadline.evaluate(el => el === document.activeElement), true);
  assert.deepEqual(await workingView(), originalValues);
  assert.equal(await draftDate.inputValue(), defaultDate);
  await title.fill('');
  await subject.fill('');
  await draftDate.fill('2027-03-20');
  await newDeadline.press('Enter');
  assert.equal(await navigation.textContent(), blockedShortcut);
  assert.equal(await draftDate.inputValue(), '2027-03-20');
  assert.equal(await subject.inputValue(), '');
  await draftDate.fill(defaultDate);

  const oldShortcut = await newDeadline.elementHandle();
  assert.ok(oldShortcut);
  await find.fill('Archive');
  assert.equal(await newDeadline.count(), 0);
  await oldShortcut.evaluate(button => button.click());
  assert.equal(await subject.inputValue(), '');
  assert.equal(await draftDate.inputValue(), defaultDate);
  await oldShortcut.dispose();
  await find.fill('[lab]+');
  const filterState = async () => [await plannerFilter.inputValue(), await matches.inputValue(),
    await due.getAttribute('aria-pressed'), await find.inputValue(), await active.isChecked(), await changes()];
  const initialFilters = await filterState();
  await newDeadline.evaluate(el => el.scrollIntoView({ block: 'center' }));
  assert.equal(await newDeadline.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const tex = document.createRange();
    tex.selectNodeContents(el);
    return rect.left >= 0 && rect.right <= innerWidth &&
      [...tex.getClientRects()].every(box => box.left >= 0 && box.right <= innerWidth);
  }), true);
  await list.getByRole('button', { name: 'Show deadlines for subject: ' + label, exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await newDeadline.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  assert.equal(await title.evaluate(el => el === document.activeElement), true);
  assert.equal(await title.inputValue(), '');
  assert.equal(await subject.inputValue(), label);
  assert.equal(await draftDate.inputValue(), defaultDate);
  assert.deepEqual(await filterState(), initialFilters);
  assert.deepEqual(await ops(), []);
  const priorRows = await saved();
  assert.equal(priorRows.length, 5);
  await title.fill('Synthetic subject deadline through explicit Add');
  await draftDate.fill('2027-03-14');
  await add.press('Enter');
  await page.getByText('Draft saved in this browser.', { exact: true }).waitFor();
  const afterRows = await saved();
  const created = afterRows.find(row => row.title === 'Synthetic subject deadline through explicit Add');
  assert.ok(created?.id && !priorRows.some(row => row.id === created.id));
  assert.equal(created.subject, label);
  assert.equal(created.dueDate, '2027-03-14');
  assert.deepEqual(afterRows.filter(row => row.id !== created.id), priorRows);
  assert.deepEqual(await ops(), ['transaction:readwrite', 'put']);
  assert.deepEqual(await filterState(), initialFilters);

  const droppedShortcut = await newDeadline.elementHandle();
  const droppedEarliest = await earliest.elementHandle();
  assert.ok(droppedShortcut);
  await newDeadline.press('Enter');
  assert.equal(await subject.inputValue(), label);
  await find.fill('[lab]+');
  await namedWeek.press('Enter');
  await scopedWeek.getByText(/Weekly subject:/).waitFor();
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  // The whole region leaves the accessibility tree on Lock. Read the original DOM to prove clearing.
  assert.deepEqual(await page.locator('#manual-week-subject-status').evaluate(node => [
    node.textContent, node.parentElement?.hidden,
  ]), ['', true]);
  assert.equal(await showAllWeeks.isVisible(), false);
  await droppedShortcut.evaluate(button => button.click());
  await droppedShortcut.dispose();
  await droppedEarliest.evaluate(button => button.click());
  await droppedEarliest.dispose();
  assert.equal(await page.locator('#draft-form [name=subject]').inputValue(), '');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await section.isVisible(), false);
  assert.equal(await page.locator('#subjects-search').inputValue(), '');
  assert.equal(await page.locator('#subjects-active-only').isChecked(), false);
  assert.equal(await page.locator('#subjects-sort').inputValue(), 'name');
  assert.equal(await page.locator('#subjects-summary').textContent(), '');
  await detached.dispatchEvent('click');
  await detached.dispose();
  await stale.dispose();
  assert.equal(await navigation.textContent(), '');
  assert.deepEqual(requests.slice(prior), []);
  assert.deepEqual(attempts, []);
  assert.deepEqual(await ops(), ['transaction:readwrite', 'put']);
  assert.deepEqual(blocked, []);
  assert.equal(errors, 0);
  await context.close();
}
async function witnessShelf(colorScheme) {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', colorScheme,
    viewport: { width: 320, height: 780 } });
  const blocked = [];
  try {
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin.origin && (request.method() === 'GET' ||
        (request.method() === 'POST' && ['/api/owner/login', '/api/owner/logout'].includes(url.pathname)))) return route.continue();
      blocked.push(request.method());
      return route.abort();
    });
    const [a, b] = [await context.newPage(), await context.newPage()];
    const opts = page => ({
      toggle: page.getByRole('button', { name: 'Saved subject names', exact: true }),
      shelf: page.getByRole('region', { name: 'Saved subject names', exact: true }),
      name: page.getByLabel('Subject name', { exact: true }),
      save: page.getByRole('button', { name: 'Save name', exact: true }),
      draft: page.getByRole('form', { name: 'Add a manual deadline', exact: true }),
    });
    const A = opts(a), B = opts(b);
    const ready = async (page, navigate = false) => {
      const routes = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
        '/api/owner/activity', '/api/owner/today/canvas'];
      const bootstrap = Promise.all(routes.map(path => page.waitForResponse(origin.origin + path)));
      if (navigate) await page.goto(origin.href);
      else {
        await page.getByLabel('Owner access token').evaluate((input, testToken) => { input.value = testToken; }, token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      }
      await bootstrap;
      await page.locator('#subjects-status').getByText('No manual deadlines saved in this browser.', { exact: true }).waitFor();
      await page.locator('#desk-nav').getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
        document.documentElement.style.fontFamily = 'DejaVu Sans';
      });
    };
    for (const page of [a, b]) {
      page.setDefaultTimeout(8_000);
      await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
    }
    await a.goto(origin.href);
    await a.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await A.toggle.isVisible(), false);
    await ready(a);
    await ready(b, true);
    const attachWriteLedger = page => page.evaluate(() => {
      window.shelfWrites = [];
      for (const method of ['put', 'delete']) {
        const original = IDBObjectStore.prototype[method];
        IDBObjectStore.prototype[method] = function (...args) {
          window.shelfWrites.push([this.name, method, args[method === 'put' ? 1 : 0]]);
          return original.apply(this, args);
        };
      }
    });
    for (const page of [a, b]) await attachWriteLedger(page);
    await context.setOffline(true);
    await a.getByText('Browser offline', { exact: true }).waitFor();
    await b.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    for (const page of [a, b]) page.on('request', request => requests.push(request.method()));
    const reveal = async (page, ui) => {
      await page.bringToFront();
      await ui.toggle.press('Enter');
      await ui.name.waitFor();
      assert.equal(await ui.toggle.getAttribute('aria-expanded'), 'true');
    };
    const save = async (ui, name) => {
      await ui.name.fill(name);
      await ui.save.press('Enter');
      await ui.shelf.getByText('Subject name saved on this browser.', { exact: true }).waitFor();
    };
    const names = ui => ui.shelf.locator('li > p');
    await reveal(a, A);
    await reveal(b, B);
    // Both tabs opened the empty shelf. The second write must not replace the first.
    assert.equal(await names(A).count(), 0);
    assert.equal(await names(B).count(), 0);
    await a.bringToFront();
    await save(A, 'Café [lab]+');
    await b.bringToFront();
    await save(B, '<b>literal</b>');
    assert.deepEqual(await names(B).allTextContents(), ['Café [lab]+', '<b>literal</b>']);
    assert.equal(await B.shelf.locator('b').count(), 0);
    const use = B.shelf.getByRole('button', { name: 'New deadline using saved name: Café [lab]+', exact: true });
    await use.scrollIntoViewIfNeeded();
    assert.equal(await use.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
        document.documentElement.scrollWidth === innerWidth && (hit === button || button.contains(hit));
    }), true);
    const title = B.draft.getByLabel('Title', { exact: true });
    const subject = B.draft.getByLabel('Subject (optional)', { exact: true });
    await title.fill('Unsaved synthetic draft');
    await use.press('Enter');
    await B.shelf.getByText(/Finish or clear the open planner draft/).waitFor();
    assert.equal(await subject.inputValue(), '');
    assert.equal(await title.inputValue(), 'Unsaved synthetic draft');
    await title.fill('');
    await use.press('Enter');
    assert.equal(await subject.inputValue(), 'Café [lab]+');
    assert.equal(await title.evaluate(input => input === document.activeElement), true);
    assert.equal(await b.locator('#subjects-summary > li').count(), 0, 'Prefill is not Add');
    await subject.fill('');
    const forget = ui => ui.shelf.getByRole('button', { name: 'Forget saved name: Café [lab]+', exact: true });
    await forget(B).press('Enter');
    await B.shelf.getByText('Name forgotten. No deadlines were removed.', { exact: true }).waitFor();
    await save(B, 'Café [lab]+');
    await a.bringToFront();
    await forget(A).press('Enter');
    await A.shelf.getByText('This saved name changed in another tab. Nothing was forgotten.', { exact: true }).waitFor();
    assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+']);
    const writes = page => page.evaluate(() => window.shelfWrites);
    const write = ['planner', 'put', 'saved-subject-names-v1'];
    assert.deepEqual(await writes(a), [write]);
    assert.deepEqual(await writes(b), [write, write, write]);

    const visibility = await a.evaluateHandle(() => {
      const cursor = IDBObjectStore.prototype.openCursor;
      const put = IDBObjectStore.prototype.put;
      const key = 'saved-subject-names-v1';
      let planned = '', hiddenAt = '', completed = false;
      const hide = stage => {
        if (planned !== stage) return;
        planned = '';
        hiddenAt = stage;
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      };
      IDBObjectStore.prototype.openCursor = function (...args) {
        const request = cursor.apply(this, args);
        if (args[0] === key && this.transaction.mode === 'readwrite' && planned) {
          this.transaction.addEventListener('complete', () => { completed = true; }, { once: true });
          if (planned === 'before-put') request.addEventListener('success', () => hide('before-put'), { once: true });
        }
        return request;
      };
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (args[1] === key) hide('after-put');
        return request;
      };
      const resume = () => { delete document.visibilityState; };
      return {
        arm(stage) { planned = stage; hiddenAt = ''; completed = false; },
        completed: () => completed,
        hiddenAt: () => hiddenAt,
        resume,
        restore() {
          resume();
          IDBObjectStore.prototype.openCursor = cursor;
          IDBObjectStore.prototype.put = put;
        },
      };
    });
    const settled = async expected => {
      await a.waitForFunction(control => control.completed() &&
        !document.querySelector('#subject-shelf button[type="submit"]').hasAttribute('aria-disabled'), visibility);
      assert.equal(await visibility.evaluate(control => control.hiddenAt()), expected);
      assert.equal(await a.evaluate(() => document.visibilityState), 'hidden');
    };
    const temporaryName = 'Synthetic committed before hiding';
    try {
      await A.name.fill(temporaryName);
      await visibility.evaluate(control => control.arm('before-put'));
      await A.save.press('Enter');
      await settled('before-put');
      await visibility.evaluate(control => control.resume());
      assert.deepEqual(await writes(a), [write]);
      assert.equal(await A.name.inputValue(), temporaryName);
      assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+']);

      await visibility.evaluate(control => control.arm('after-put'));
      await A.save.press('Enter');
      await settled('after-put');
      await visibility.evaluate(control => control.resume());
      await A.shelf.getByText('Subject name saved on this browser.', { exact: true }).waitFor();
      assert.equal(await A.name.inputValue(), '');
      assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+', temporaryName]);
      assert.deepEqual(await writes(a), [write, write]);

      // This forget still uses put because two other saved names remain.
      const remove = A.shelf.getByRole('button', { name: 'Forget saved name: ' + temporaryName, exact: true });
      await visibility.evaluate(control => control.arm('after-put'));
      await remove.press('Enter');
      await settled('after-put');
      assert.equal(await A.name.evaluate(input => document.activeElement === input), false);
      await visibility.evaluate(control => control.resume());
      await A.shelf.getByText('Name forgotten. No deadlines were removed.', { exact: true }).waitFor();
      assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+']);
      assert.deepEqual(await writes(a), [write, write, write]);
    } finally {
      await visibility.evaluate(control => control.restore());
      await visibility.dispose();
    }
    await A.name.fill('Unsaved name should clear');
    const retired = await forget(A).elementHandle();
    await a.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await a.getByText(/This tab is locked locally/).waitFor();
    await retired.dispatchEvent('click');
    await retired.dispose();
    assert.equal(await A.toggle.isVisible(), false);
    assert.equal(await a.locator('#subject-shelf-name').inputValue(), '');
    assert.equal(await a.locator('#subject-shelf li').count(), 0);
    assert.deepEqual(await writes(a), [write, write, write]);
    assert.deepEqual(requests, []);
    await context.setOffline(false);
    await ready(a);
    assert.equal(await A.shelf.isVisible(), false);
    await reveal(a, A);
    assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+']);
    await a.locator('#owner-logout').press('Enter');
    await a.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await A.toggle.isVisible(), false);
    assert.equal(await a.locator('#subject-shelf li').count(), 0);
    await a.reload();
    await a.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await A.toggle.isVisible(), false);
    await ready(a);
    await reveal(a, A);
    assert.deepEqual(await names(A).allTextContents(), ['<b>literal</b>', 'Café [lab]+']);
    // The already-open shelf uses only the manual deadline snapshot this tab draws.
    const fromDeadline = A.shelf.getByLabel('Subject from loaded deadlines', { exact: true });
    const fillName = A.shelf.getByRole('button', { name: 'Fill name', exact: true });
    assert.equal(await fromDeadline.isVisible(), false);
    await context.setOffline(true);
    await a.getByText('Browser offline', { exact: true }).waitFor();
    const sourceName = '物理 Café <b>literal</b>';
    const draftTitle = A.draft.getByLabel('Title', { exact: true });
    const draftSubject = A.draft.getByLabel('Subject (optional)', { exact: true });
    const addDraft = A.draft.getByRole('button', { name: 'Add draft', exact: true });
    for (const [name, group] of [
      ['First loaded source', sourceName],
      ['Second loaded source', sourceName],
      ['Unnamed loaded source', ''],
      ['Named group that sounds unassigned', 'No subject assigned'],
      ['Already kept group', 'Café [lab]+'],
    ]) {
      await draftTitle.fill(name);
      await draftSubject.fill(group);
      await A.draft.getByLabel('Due date', { exact: true }).fill('2027-03-13');
      await addDraft.press('Enter');
      await a.getByText('Draft saved in this browser.', { exact: true }).waitFor();
    }
    await fromDeadline.waitFor();
    const available = await fromDeadline.locator('option').evaluateAll(rows => rows.map(row => row.value));
    assert.deepEqual(available.toSorted(), ['', 'No subject assigned', sourceName].toSorted(),
      'Only distinct loaded eligible names, including a real group named like the unassigned label');
    assert.equal(await fillName.isDisabled(), true, 'Nothing is selected automatically');
    assert.equal(await A.shelf.locator('b').count(), 0);

    const networkBefore = requests.length;
    // The real reload above discarded the earlier document’s test instrumentation.
    await attachWriteLedger(a);
    await a.evaluate(() => {
      window.subjectReuseStorage = [];
      for (const [target, key] of [[IDBFactory.prototype, 'open'], [IDBDatabase.prototype, 'transaction']]) {
        const native = target[key];
        target[key] = function (...args) {
          window.subjectReuseStorage.push(key);
          return native.apply(this, args);
        };
      }
    });
    const writesBefore = await writes(a);
    assert.deepEqual(writesBefore, []);
    const io = () => a.evaluate(() => window.subjectReuseStorage);
    const plannerFilter = a.locator('#draft-subject-filter');
    const filterBefore = await plannerFilter.inputValue();
    await draftTitle.fill('Separate unsaved deadline');
    await draftSubject.fill('Separate unsaved subject');
    await A.name.fill('  Unfinished shelf name  ');
    await fromDeadline.selectOption({ label: 'No subject assigned' });
    await fillName.press('Enter');
    await A.shelf.getByText('Clear the current name before filling it from a deadline.', { exact: true }).waitFor();
    assert.equal(await A.name.inputValue(), '  Unfinished shelf name  ');
    assert.equal(await fillName.evaluate(button => button === document.activeElement), true);
    await A.name.fill('');

    // Exercise the real select's keyboard then its adjacent native button.
    await fromDeadline.press('End');
    if (await fromDeadline.inputValue() !== sourceName) await fromDeadline.press('ArrowUp');
    assert.equal(await fromDeadline.inputValue(), sourceName);
    await a.keyboard.press('Tab');
    assert.equal(await fillName.evaluate(button => button === document.activeElement), true);
    await fillName.press('Enter');
    await A.shelf.getByText('Name filled in. Use Save name to keep it in this browser.', { exact: true }).waitFor();
    assert.equal(await A.name.inputValue(), sourceName);
    assert.equal(await A.name.evaluate(input => input === document.activeElement), true);
    assert.equal(await plannerFilter.inputValue(), filterBefore);
    assert.equal(await draftTitle.inputValue(), 'Separate unsaved deadline');
    assert.equal(await draftSubject.inputValue(), 'Separate unsaved subject');
    assert.equal(await names(A).count(), 2, 'Filling is not saving');
    assert.deepEqual(await io(), []);
    assert.deepEqual(await writes(a), writesBefore);
    assert.equal(requests.length, networkBefore);
    await fromDeadline.scrollIntoViewIfNeeded();
    assert.equal(await fromDeadline.evaluate(select => {
      const bounds = select.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
      return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth &&
        (hit === select || select.contains(hit));
    }), true);
    await A.save.press('Enter');
    await A.shelf.getByText('Subject name saved on this browser.', { exact: true }).waitFor();
    assert.deepEqual((await names(A).allTextContents()).toSorted(), ['<b>literal</b>', 'Café [lab]+', sourceName].toSorted());
    assert.deepEqual(await fromDeadline.locator('option').evaluateAll(rows => rows.map(row => row.value)),
      ['', 'No subject assigned']);
    assert.deepEqual(await io(), ['transaction']);
    assert.deepEqual(await writes(a), [...writesBefore, write]);

    await fromDeadline.press('End');
    await fillName.press('Enter');
    assert.equal(await A.name.inputValue(), 'No subject assigned');
    const staleReuse = await fillName.elementHandle();
    await a.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await a.getByText(/This tab is locked locally/).waitFor();
    await staleReuse.dispatchEvent('click');
    await staleReuse.dispose();
    assert.equal(await a.locator('#subject-shelf-name').inputValue(), '');
    assert.equal(await a.locator('#subject-shelf-deadline-name option').count(), 0);
    assert.deepEqual(await io(), ['transaction']);
    assert.deepEqual(await writes(a), [...writesBefore, write]);
    assert.equal(requests.length, networkBefore);
    assert.deepEqual(blocked, []);
  } finally { await context.close(); }
}
try {
  await witness('light');
  await witness('dark');
  await witnessShelf('light');
  await witnessShelf('dark');
  console.log('Real Chromium saved subject names: offline two tabs, no lost names or stale forget, reuse a loaded subject without I/O before explicit Save, Lock/re-auth and sign-out, 320px/200% both themes.');
  console.log('Real offline Chromium Subjects: 320px/200% both themes, literal/active search, exact earliest urgency and tie refusal, scoped weekly navigation, named/unassigned focus, one explicit named deadline Add, draft/filter/old rows preserved, stale and lock refusal, zero extra HTTP/storage.');
} finally {
  await browser.close();
}
