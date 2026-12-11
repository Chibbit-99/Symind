import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, 'http://127.0.0.1:' + origin.port);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
const expectedReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
const focused = target => target.evaluate(e => e === document.activeElement);
const exactText = (target, text) => target.getByText(text, { exact: true }).waitFor();
const name = 'Synthetic duplicate-title block';
const earlier = { name, day: '2027-03-11', start: '12:00', end: '12:20' };
const overlap = { name: 'Synthetic overlapping block', day: earlier.day, start: '12:05', end: '12:10' };
const later = { name, day: '2027-03-12', start: '08:30', end: '09:15' };
const deadline = 'Synthetic later manual deadline';
const otherDeadline = 'Synthetic alternative deadline';
const rowLabel = block => [block.name, block.day, block.start + '–' + block.end].join(' · ');
const staleText = 'Refresh the suggestion before finding this study block.';

try {
  for (const [colorScheme, font] of [['light', ''], ['dark', 'DejaVu Sans']]) {
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, serviceWorkers: 'block',
      timezoneId: 'America/Los_Angeles', colorScheme });
    const requests = [];
    const denied = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin === origin.origin && (method === 'GET' || (method === 'POST' && url.pathname === '/api/owner/login'))) {
        requests.push([method, url.pathname]);
        return route.continue();
      }
      denied.push(method);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    let errors = 0;
    page.on('pageerror', () => errors++);
    const clock = iso => page.clock.setFixedTime(new Date(iso));
    await clock('2027-03-11T19:58:00Z'); // Thursday, 11:58 in the browser.
    const today = page.getByRole('region', { name: 'Next study action', exact: true });
    const jump = today.getByRole('button', { name: 'Find this study block', exact: true });
    const useTimeLeft = today.getByRole('button', { name: 'Use time left in Focus timer', exact: true });
    const focusPanel = page.getByRole('region', { name: 'Focus timer', exact: true });
    const focusDuration = focusPanel.getByRole('spinbutton', { name: 'Focus minutes (1–120)', exact: true });
    const focusStart = focusPanel.getByRole('button', { name: 'Start focus timer', exact: true });
    const focusPause = focusPanel.getByRole('button', { name: 'Pause focus timer', exact: true });
    const existingFind = today.getByRole('button', { name: 'Find this deadline', exact: true });
    const generic = today.getByRole('link', { name: 'Go to study blocks', exact: true });
    const refresh = today.getByRole('button', { name: 'Refresh suggestion', exact: true });
    const message = today.locator('#next-study-find-status');
    const list = page.locator('#study-block-list');
    const titleFor = row => list.getByText(rowLabel(row), { exact: true });
    const editFor = row => list.getByRole('button', { name: 'Edit study block: ' + rowLabel(row), exact: true });
    const copyFor = row => list.getByRole('button', { name: 'Copy to another date: ' + rowLabel(row), exact: true });
    const filter = page.getByLabel('Show saved study blocks', { exact: true });
    const addBlock = page.getByRole('form', { name: 'Add a study block', exact: true });
    const editBlock = page.getByRole('form', { name: 'Edit a study block', exact: true });
    const copyBlock = page.getByRole('form', { name: 'Copy a study block to another date', exact: true });
    const blockTitle = addBlock.getByLabel('Block title', { exact: true });
    const addDeadline = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const deadlineTitle = addDeadline.getByLabel('Title', { exact: true });
    const io = () => page.evaluate(() => globalThis.nextBlockIO);
    const hash = () => page.evaluate(() => location.hash);
    const report = text => exactText(message, text);
    const recommendation = (row, timing) => exactText(today.locator('#next-study-status'),
      row.name + ' · ' + timing + ': ' + row.day + ', ' + row.start + '–' + row.end + '.');
    const assertExactDestination = async row => {
      assert.equal(await focused(titleFor(row)), true);
      assert.equal(await titleFor(row).getAttribute('tabindex'), '-1');
      await page.keyboard.press('Tab');
      assert.equal(await focused(editFor(row)), true, 'Tab must reach the exact saved row’s existing Edit button');
      assert.equal(await editBlock.isVisible(), false);
    };
    const checkButtonGeometry = async (control = jump) => {
      await control.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
      assert.equal(await control.evaluate(e => {
        const rect = e.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(e);
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
          document.elementFromPoint(rect.left + 3, rect.top + rect.height / 2) === e &&
          Array.from(text.getClientRects()).every(box => box.left >= rect.left && box.right <= rect.right);
      }), true, 'The native Today action and all its text must remain in bounds and hittable');
    };

    await page.goto(origin.href);
    await exactText(page, 'Sign in with your deployment’s access token.');
    assert.equal(await jump.isVisible(), false);
    const ready = Promise.all(expectedReads.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').evaluate((e, value) => { e.value = value; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await ready;
    await exactText(page, 'Signed in as the owner.');
    const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('10:00');
    await hours.getByLabel('End time', { exact: true }).fill('11:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await exactText(page, 'Preferred study hours saved in this browser.');
    for (const row of [earlier, overlap, later]) {
      await blockTitle.fill(row.name);
      await addBlock.getByLabel('Block date', { exact: true }).fill(row.day);
      await addBlock.getByLabel('Block start', { exact: true }).fill(row.start);
      await addBlock.getByLabel('Block end', { exact: true }).fill(row.end);
      await addBlock.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      await titleFor(row).waitFor();
    }
    await deadlineTitle.fill(deadline);
    await addDeadline.getByLabel('Due date', { exact: true }).fill('2027-03-13');
    await addDeadline.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    const deadlineRow = page.locator('[data-deadline-row]').and(page.getByText(
      deadline + ' · Due 2027-03-13', { exact: true }));
    await deadlineRow.waitFor();
    await deadlineTitle.fill(otherDeadline);
    await addDeadline.getByLabel('Due date', { exact: true }).fill('2027-03-14');
    await addDeadline.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Mark done: ' + otherDeadline, exact: true }).waitFor();
    await recommendation(earlier, 'This is your next timed plan');

    const dirtyBlock = 'Unsubmitted study block';
    const dirtyDeadline = 'Unsubmitted manual deadline';
    await blockTitle.fill(dirtyBlock);
    await deadlineTitle.fill(dirtyDeadline);
    await context.setOffline(true);
    await exactText(page, 'Browser offline');
    const before = requests.toSorted();
    const initialHash = await hash();
    await page.evaluate(() => {
      globalThis.nextBlockIO = [];
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'put', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) for (const method of names) {
        const original = proto[method];
        proto[method] = function (...args) {
          globalThis.nextBlockIO.push(method === 'transaction' ? method + ':' + args[1] : method);
          return original.apply(this, args);
        };
      }
    });
    assert.equal(await generic.isVisible(), false);
    const about = today.getByText('About this suggestion', { exact: true });
    const checkMobileLayout = async beside => {
      await checkButtonGeometry();
      const layout = await jump.evaluate(e => {
        const status = document.querySelector('#next-study-status');
        const control = e.getBoundingClientRect(), copy = status.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(status);
        return {
          beside: control.left >= copy.right && control.top < copy.bottom,
          stacked: control.top >= copy.bottom,
          fit: [...range.getClientRects()].every(box => box.left >= copy.left && box.right <= copy.right)
            && document.documentElement.scrollWidth <= innerWidth,
          width: control.width,
        };
      });
      assert.ok(layout.fit && (beside ? layout.beside && layout.width <= 116 : layout.stacked),
        JSON.stringify({ colorScheme, beside, layout }));
    };
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(family => { document.documentElement.style.fontFamily = family; }, font);
    await checkMobileLayout(true);
    await jump.focus();
    await page.keyboard.press('Tab');
    assert.equal(await focused(refresh), true);
    await page.keyboard.press('Tab');
    assert.equal(await focused(about), true);
    await page.keyboard.press('Enter');
    await exactText(today, 'Based only on manual deadlines and study blocks loaded in this browser, across all subjects.');
    await page.keyboard.press('Enter');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await checkMobileLayout(false);
    await page.setViewportSize({ width: 320, height: 800 });
    await checkMobileLayout(false);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await checkMobileLayout(false);
    assert.deepEqual(await io(), []);
    assert.deepEqual(requests.toSorted(), before);
    await jump.press('Enter');
    await assertExactDestination(earlier);
    assert.equal(await hash(), initialHash);

    assert.equal(await useTimeLeft.isVisible(), false, 'Upcoming blocks do not offer time left.');

    // The same row is no longer the reviewed upcoming recommendation at its start minute.
    await clock('2027-03-11T20:00:00Z');
    await jump.press('Enter');
    await report(staleText);
    assert.equal(await focused(jump), true);
    const detached = await jump.elementHandle();
    assert.ok(detached);
    await refresh.press('Enter');
    await recommendation(earlier, 'Your saved study block is in progress');
    assert.equal(await detached.evaluate(e => e.isConnected), false);
    await detached.evaluate(e => e.click());
    await detached.dispose();
    assert.equal(await focused(refresh), true);
    assert.equal(await message.textContent(), '');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await jump.focus();
    await page.keyboard.press('Tab');
    assert.equal(await focused(useTimeLeft), true, 'Find remains the first action and the new action is next.');
    await checkButtonGeometry(useTimeLeft);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await clock('2027-03-11T20:02:31Z'); // Less than 18 whole minutes remain.
    await useTimeLeft.dispatchEvent('click');
    assert.equal(await focusDuration.inputValue(), '25');
    await useTimeLeft.press('Enter');
    await report('17 whole minutes left when checked. Choose Start in Focus timer when ready.');
    assert.equal(await focusDuration.inputValue(), '17');
    assert.equal(await focused(focusDuration), true);
    assert.equal(await focusStart.isEnabled(), true);
    assert.equal(await focusPause.isDisabled(), true, 'The handoff must never start a session.');
    assert.equal(await blockTitle.inputValue(), dirtyBlock);
    assert.equal(await deadlineTitle.inputValue(), dirtyDeadline);
    await focusStart.press('Enter');
    await focusPause.press('Enter');
    await clock('2027-03-11T20:03:10Z');
    await useTimeLeft.press('Enter');
    await report('Focus timer is not ready. Finish or reset the existing session first.');
    assert.equal(await focusDuration.inputValue(), '17');
    assert.equal(await focusPanel.getByRole('button', { name: 'Resume focus timer', exact: true }).isEnabled(), true);
    await focusPanel.getByRole('button', { name: 'Reset focus timer', exact: true }).press('Enter');
    await jump.press('Enter');
    await assertExactDestination(earlier);

    await clock('2027-03-11T20:05:00Z');
    await useTimeLeft.press('Enter');
    await report('Refresh the suggestion before using time left.');
    assert.equal(await focusDuration.inputValue(), '17');
    await jump.press('Enter');
    await report(staleText);
    assert.equal(await focused(jump), true);
    await refresh.press('Enter');
    await exactText(today, 'Review your study blocks. More than one saved block is in progress now.');
    assert.equal(await jump.isVisible(), false);
    assert.equal(await useTimeLeft.isVisible(), false);
    assert.equal(await generic.getAttribute('href'), '#study-blocks');
    await generic.press('Enter');
    assert.equal(await hash(), '#study-blocks');
    await clock('2027-03-11T20:10:00Z'); // Half-open end of the overlapping row.
    await refresh.press('Enter');
    await recommendation(earlier, 'Your saved study block is in progress');
    const retiredTimeLeft = await useTimeLeft.elementHandle();
    assert.ok(retiredTimeLeft);
    await clock('2027-03-11T20:19:01Z');
    await useTimeLeft.press('Enter');
    await report('No whole minutes within the Focus timer limit are available now.');
    assert.equal(await focusDuration.inputValue(), '17');
    await clock('2027-03-11T20:20:00Z'); // Half-open end of the first row.
    await jump.press('Enter');
    await report(staleText);
    assert.equal(await focused(jump), true);
    await refresh.press('Enter');
    await recommendation(later, 'This is your next timed plan');

    // Changing only the local day invalidates the old control even when the same row still ranks first.
    await clock('2027-03-12T08:02:00Z');
    await jump.press('Enter');
    await report(staleText);
    assert.equal(await focused(jump), true);
    await refresh.press('Enter');
    await recommendation(later, 'This is your next timed plan');
    await page.evaluate(family => {
      document.documentElement.style.fontSize = '200%';
      if (family) document.documentElement.style.fontFamily = family;
    }, font);
    await checkButtonGeometry();
    await jump.click();
    await assertExactDestination(later);
    assert.equal(await hash(), '#study-blocks');

    await filter.press('End');
    assert.equal(await filter.inputValue(), 'past');
    assert.equal(await titleFor(later).isVisible(), false);
    await jump.press('Enter');
    await report('This study block is hidden by your Study Blocks date filter.');
    assert.equal(await focused(jump), true);
    assert.equal(await filter.inputValue(), 'past');
    await filter.press('Home');
    await editFor(earlier).press('Enter');
    const editTitle = editBlock.getByLabel('Block title', { exact: true });
    await editTitle.fill('Unsubmitted edit');
    await jump.press('Enter');
    await report('Finish what you are doing in Study Blocks before finding a block.');
    assert.equal(await focused(jump), true);
    assert.equal(await editTitle.inputValue(), 'Unsubmitted edit');
    await editBlock.getByRole('button', { name: 'Cancel block edit', exact: true }).press('Enter');
    await copyFor(earlier).press('Enter');
    const copyDate = copyBlock.getByLabel('Copy date', { exact: true });
    await copyDate.fill('2027-03-15');
    await jump.press('Enter');
    await report('Finish what you are doing in Study Blocks before finding a block.');
    assert.equal(await focused(jump), true);
    assert.equal(await copyDate.inputValue(), '2027-03-15');
    await copyBlock.getByRole('button', { name: 'Cancel copy', exact: true }).press('Enter');
    assert.equal(await filter.inputValue(), 'all');
    assert.equal(await blockTitle.inputValue(), dirtyBlock);
    assert.equal(await deadlineTitle.inputValue(), dirtyDeadline);
    assert.deepEqual(await io(), []);

    await clock('2027-03-12T17:15:00Z');
    await refresh.press('Enter');
    await exactText(today, deadline + ' · This is your next manual deadline: 2027-03-13.');
    assert.equal(await jump.isVisible(), false);
    await existingFind.press('Enter');
    assert.equal(await focused(deadlineRow), true);
    assert.equal(await deadlineTitle.inputValue(), dirtyDeadline);
    assert.equal(await blockTitle.inputValue(), dirtyBlock);
    assert.deepEqual(await io(), []);

    const planPrep = today.getByRole('button', { name: 'Plan prep sessions', exact: true });
    const prep = page.getByRole('region', { name: 'Preview prep sessions for a deadline', exact: true });
    const prepDeadline = prep.locator('#deadline-prep-form select[name="deadline"]');
    const minutes = prep.getByLabel('Session length (minutes)', { exact: true });
    const prepCount = prep.locator('#deadline-prep-form select[name="sessions"]');
    const includeTitle = prep.getByRole('checkbox', { name: 'Include the deadline title when copying times', exact: true });
    const previewPrep = prep.getByRole('button', { name: 'Preview prep sessions', exact: true });
    const prepRows = prep.locator('#deadline-prep-results');
    const hashBeforePrep = await hash();
    for (const [control, name] of [[prepDeadline, 'Manual deadline'], [prepCount, 'Number of sessions']]) {
      assert.deepEqual(await control.evaluate(element => Array.from(element.labels ?? [], label =>
        [...label.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim())),
      [name], 'Native prep selects must retain their associated labels.');
    }
    await prepDeadline.selectOption({ label: otherDeadline + ' · Due 2027-03-14' });
    await planPrep.press('Enter');
    await report('A different deadline is already selected in prep. Clear it there before opening this one.');
    assert.equal(await focused(planPrep), true);
    assert.equal(await prepDeadline.evaluate(control => control.selectedOptions[0].textContent),
      otherDeadline + ' · Due 2027-03-14');
    await prepDeadline.selectOption('');
    await minutes.fill('30');
    await prepCount.selectOption('1');
    assert.equal(await includeTitle.isChecked(), false);
    await planPrep.press('Enter');
    assert.equal(await focused(prepDeadline), true);
    assert.equal(await prepDeadline.evaluate(control => control.selectedOptions[0].textContent), deadline + ' · Due 2027-03-13');
    assert.deepEqual(await Promise.all([minutes.inputValue(), prepCount.inputValue()]), ['30', '1']);
    assert.equal(await prepRows.locator('li').count(), 0, 'Today does not automatically preview sessions.');
    assert.equal(await hash(), hashBeforePrep);

    await includeTitle.press('Space');
    await previewPrep.press('Enter');
    const useTitle = prep.getByRole('button', { name: 'Use title and times: 2027-03-12 · 10:00–10:30 local time', exact: true });
    await useTitle.press('Enter');
    await exactText(prep, 'The study block form has unsaved changes. Nothing was changed.');
    assert.equal(await blockTitle.inputValue(), dirtyBlock);
    const blockFields = ['Block date', 'Block start', 'Block end'].map(label => addBlock.getByLabel(label, { exact: true }));
    const originalBlockFields = await Promise.all(blockFields.map(field => field.inputValue()));
    const beforeBlockRows = await list.locator('li > span').allTextContents();
    await blockTitle.fill('');
    await useTitle.press('Enter');
    await exactText(prep, 'Title and times copied to the manual study block form. Nothing was added.');
    assert.equal(await focused(blockTitle), true);
    assert.equal(await blockTitle.inputValue(), deadline);
    assert.deepEqual(await Promise.all(blockFields.map(field => field.inputValue())), ['2027-03-12', '10:00', '10:30']);
    assert.deepEqual(await list.locator('li > span').allTextContents(), beforeBlockRows);
    assert.equal(await deadlineTitle.inputValue(), dirtyDeadline);
    assert.equal(await filter.inputValue(), 'all');
    assert.deepEqual(await io(), []);
    await blockTitle.fill(dirtyBlock);
    for (const [index, field] of blockFields.entries()) await field.fill(originalBlockFields[index]);
    const stalePlan = await planPrep.elementHandle();
    assert.ok(stalePlan);
    await clock('2027-03-13T08:30:00Z'); // Saturday. The Today recommendation was read on Friday.
    await planPrep.press('Enter');
    await report('Refresh the suggestion before planning prep sessions.');
    assert.equal(await focused(planPrep), true);
    assert.deepEqual(await io(), []);

    // Recreate an eligible control through a real Refresh, then lock through the owner UI.
    await clock('2027-03-12T08:03:00Z');
    await refresh.press('Enter');
    // Deliberately clear the synthetic drafts before explicitly testing an occupied restore.
    await deadlineTitle.fill('');
    await blockTitle.fill('');
    const picker = page.getByLabel('Choose a manual planner copy to restore', { exact: true });
    const chosen = page.waitForEvent('filechooser');
    await picker.press('Space');
    await (await chosen).setFiles({ name: 'synthetic-backup.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ kind: 'symind-manual-planner-copy', version: 1,
        deadlines: [], studyBlocks: [], preferredStudyHours: { start: '10:00', end: '11:00' } }, null, 2) + '\n') });
    const restoreStatus = page.locator('#manual-planner-restore-status');
    await exactText(restoreStatus,
      'Review: 0 deadline(s), 0 study block(s), and saved preferred hours. Nothing is restored unless you confirm.');
    // Queue the real restore behind a genuine overlapping readonly transaction.
    await page.evaluate(() => new Promise((ready, reject) => {
      const open = indexedDB.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Could not open disposable planner'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readonly');
        const store = tx.objectStore('planner');
        const start = performance.now();
        let hold = true;
        const done = new Promise(resolve => {
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onabort = () => { db.close(); resolve(false); };
        });
        globalThis.releaseNextBlockRestore = () => { hold = false; return done; };
        const next = () => {
          if (hold && performance.now() - start < 8_000) store.count('study-blocks').onsuccess = next;
        };
        store.count('study-blocks').onsuccess = () => { next(); ready(); };
      };
    }));
    const restoreIO = ['open', 'transaction:readonly', 'transaction:readwrite'];
    try {
      await page.getByRole('button', { name: 'Restore reviewed copy in this browser', exact: true }).press('Enter');
      await exactText(restoreStatus, 'Checking that this browser planner is empty…');
      assert.deepEqual(await io(), restoreIO);
      await jump.press('Enter');
      await report('Finish what you are doing in the manual planner before finding a block.');
      assert.equal(await focused(jump), true);
      assert.equal(await picker.isDisabled(), true);
      assert.deepEqual(await io(), restoreIO);
    } finally {
      assert.equal(await page.evaluate(() => globalThis.releaseNextBlockRestore()), true);
    }
    await exactText(restoreStatus, 'This browser planner already has saved data. Nothing was restored.');
    const beforeLock = await jump.elementHandle();
    assert.ok(beforeLock);
    await page.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await today.isVisible(), false);
    assert.equal(await list.textContent(), '');
    const lockFocus = await page.evaluate(() => document.activeElement?.id);
    await beforeLock.evaluate(e => e.click());
    await beforeLock.dispose();
    await stalePlan.evaluate(e => e.click());
    await stalePlan.dispose();
    await retiredTimeLeft.evaluate(e => e.click());
    await retiredTimeLeft.dispose();
    assert.equal(await page.locator('#focus-minutes').inputValue(), '25');
    assert.equal(await page.locator('#deadline-prep-form [name=copy-title]').isChecked(), false);
    assert.equal(await page.locator('#deadline-prep-results').textContent(), '');
    assert.equal(await page.evaluate(() => document.activeElement?.id), lockFocus);
    assert.equal(await page.locator('#next-study-find-status').textContent(), '');
    assert.deepEqual(await io(), restoreIO);
    assert.deepEqual(requests.toSorted(), before);
    assert.deepEqual(denied, []);
    assert.equal(errors, 0);
    await context.close();
  }
  console.log('Offline Today study block jump: exact duplicate-title rows and native Tab to Edit, both themes at 320/200%, stale clock/day/overlap/filtered/occupied-restore/Lock guards, existing Find deadline, exact prep title and remaining Focus duration handoffs, and zero jump I/O.');
} finally { await browser.close(); }
