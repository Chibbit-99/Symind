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
const compare = (section, selector, text) => section.locator(selector).getByText(text, { exact: true }).waitFor();
const options = ['all', 'add', 'edit', 'complete', 'reopen', 'snooze', 'unsnooze', 'add-week', 'remove'];
const label = 'Filter local planner activity';
const count = (shown, total) => `Showing ${shown} of ${total} recent saves in this tab.`;
const resultsId = '#manual-deadline-activity-results';
const focusOn = control => control.evaluate(e => e === document.activeElement);

try {
  for (const [colorScheme, font] of [['light', ''], ['dark', 'DejaVu Sans']]) {
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, serviceWorkers: 'block',
      timezoneId: 'UTC', colorScheme });
    const denied = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin.origin &&
          (request.method() === 'GET' || (request.method() === 'POST' && url.pathname === '/api/owner/login'))) {
        return route.continue();
      }
      denied.push(request.method());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.name));
    await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
    await page.goto(origin.href);
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const nativeSelect = page.locator('#manual-deadline-activity-filter');
    assert.equal(await nativeSelect.isVisible(), false);
    const ready = expectedReads.map(async path => {
      const response = await page.waitForResponse(r => r.url() === origin.origin + path && r.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await page.getByLabel('Owner access token').evaluate((e, value) => { e.value = value; }, token);
    await Promise.all([...ready, page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter')]);
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
    const activity = page.getByRole('region', { name: 'Activity', exact: true });
    const card = activity.getByRole('region', { name: 'Manual planner activity in this tab', exact: true });
    const filter = card.getByLabel(label, { exact: true });
    const rows = page.locator('#manual-deadline-activity-items > li');
    const visible = () => card.getByRole('listitem').allTextContents();
    const empty = card.getByText('No local planner actions recorded in this tab.', { exact: true });
    const nav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const openActivity = async () => {
      await nav.getByRole('link', { name: 'Activity', exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === '#activity');
      assert.equal(await focusOn(activity), true);
    };
    const planner = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const input = planner.getByLabel('Title', { exact: true });
    const add = async (title, wait = true) => {
      await input.fill(title);
      await planner.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      if (wait) await page.getByRole('button', { name: 'Edit: ' + title, exact: true }).waitFor();
    };
    const op = (action, title) => page.getByRole('button', { name: action + ': ' + title, exact: true });
    const canvas = activity.getByLabel('Filter scheduled checks', { exact: true });
    await page.waitForFunction(() => {
      const ready = id => document.querySelector(id)?.disabled === false;
      return ready('#activity-filter') && ready('#draft-form fieldset') && ready('#study-hours-form fieldset') &&
        ready('#study-block-form fieldset');
    });
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    page.on('request', request => requests.push([request.method(), new URL(request.url()).pathname]));
    await page.evaluate(() => {
      globalThis.activityFilterIO = [];
      globalThis.abortNextSyntheticSave = false;
      for (const [proto, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const native = proto[method];
          proto[method] = function (...args) {
            const result = native.apply(this, args);
            const key = method === 'transaction' ? args[1] ?? 'readonly' : method;
            globalThis.activityFilterIO.push(key);
            if (method === 'transaction' && this.name === 'symind-browser-drafts' && key === 'readwrite' &&
                globalThis.abortNextSyntheticSave) {
              globalThis.abortNextSyntheticSave = false;
              queueMicrotask(() => result.abort());
            }
            return result;
          };
        }
      }
    });
    const io = () => page.evaluate(() => globalThis.activityFilterIO);
    const snapshotCanvas = () => page.evaluate(() => [
      document.querySelector('#activity-filter').value,
      ...['#activity-status', '#activity-filter-status', '#activity-items',
        '#desk-recent-checks-status', '#desk-recent-checks-items'].map(id => document.querySelector(id).textContent),
    ]);

    await openActivity();
    await empty.waitFor();
    assert.equal(await filter.isDisabled(), true);
    assert.equal(await filter.inputValue(), 'all');
    assert.equal(await filter.getAttribute('aria-controls'), 'manual-deadline-activity-items');
    assert.deepEqual(await filter.locator('option').evaluateAll(nodes => nodes.map(node => node.value)), options);
    assert.equal(await card.locator(resultsId).textContent(), '');
    await canvas.press('End');
    assert.equal(await canvas.inputValue(), 'problems');
    const unchangedCanvas = await snapshotCanvas();
    if (process.env.SYMIND_SMOKE_EXPECT_ACTIVITY_ROWS === '1') {
      assert.equal(await page.locator('#activity-items li').count(), 1);
      assert.equal(await page.locator('#desk-recent-checks-items li').count(), 2);
      assert.match(unchangedCanvas[3], /Canvas refresh failed/);
    }
    assert.deepEqual(await io(), []);

    const source = 'Synthetic private source title';
    const revised = 'Synthetic revised private title';
    await add(source);
    await op('Edit', source).press('Enter');
    const editor = page.getByRole('form', { name: 'Edit a manual deadline', exact: true });
    await editor.getByLabel('Title', { exact: true }).fill(revised);
    await editor.getByRole('button', { name: 'Save changes', exact: true }).press('Enter');
    await op('Mark done', revised).press('Enter');
    await op('Reopen', revised).press('Enter');
    await op('Snooze until tomorrow', revised).press('Enter');
    await op('Unsnooze', revised).press('Enter');
    await op('Snooze until tomorrow', revised).waitFor();
    await openActivity();
    await compare(card, resultsId, count(6, 6));
    await filter.press('End');
    await compare(card, resultsId, 'No matching saves. Recent saves in this tab: 6.');
    assert.equal(await focusOn(filter), true);
    assert.equal(await empty.isVisible(), false);
    assert.deepEqual(await visible(), []);
    assert.equal(await rows.count(), 6);
    assert.deepEqual(await io(), Array(6).fill('readwrite'));

    // One real, explicit synthetic removal populates the selected filter without changing it.
    const dialog = page.waitForEvent('dialog').then(async confirmation => {
      await confirmation.accept();
      assert.equal(confirmation.type(), 'confirm');
      assert.match(confirmation.message(), /Remove this draft from this browser/);
    });
    await Promise.all([dialog, op('Remove', revised).press('Enter')]);
    await compare(card, resultsId, count(1, 7));
    assert.equal(await filter.inputValue(), 'remove');
    assert.deepEqual(await visible(), ['Remove deadline']);
    for (let i = 0; i < 4; i++) await add('Synthetic newer save ' + i);
    await compare(card, resultsId, count(1, 10));
    assert.equal(await filter.inputValue(), 'remove');
    const expected = ['Add deadline', 'Add deadline', 'Add deadline', 'Add deadline', 'Remove deadline',
      'Unsnooze deadline', 'Snooze deadline', 'Reopen deadline', 'Mark deadline done', 'Edit deadline'];
    assert.deepEqual(await rows.allTextContents(), expected);

    await page.evaluate(() => { globalThis.abortNextSyntheticSave = true; });
    const dirty = 'Synthetic aborted private draft';
    await add(dirty, false);
    await compare(page, '#draft-status', 'Could not finish using browser storage. Try refreshing.');
    await openActivity();
    assert.equal(await input.inputValue(), dirty);
    assert.deepEqual(await rows.allTextContents(), expected);
    const measured = Array(12).fill('readwrite');
    assert.deepEqual(await io(), measured);

    const checkGeometry = async ({ enlarged = false } = {}) => {
      await filter.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
      const geometry = await filter.evaluate(e => {
        const { left, right, top, height, width } = e.getBoundingClientRect();
        const card = e.closest('#manual-deadline-activity');
        const bounds = card.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2) === e;
        const viewport = innerWidth;
        const scrollWidth = document.documentElement.scrollWidth;
        // Compare the old card's layout at the same text size and with the same receipts.
        const added = [e.closest('.desk-feed-controls'), document.querySelector('#manual-deadline-activity-results')];
        const displays = added.map(node => node.style.display);
        for (const node of added) node.style.display = 'none';
        const withoutFilter = document.documentElement.scrollWidth;
        for (const [index, node] of added.entries()) node.style.display = displays[index];
        return {
          viewport, scrollWidth, withoutFilter, hit,
          fits: width > 0 && left >= Math.max(0, bounds.left) && right <= Math.min(viewport, bounds.right),
        };
      });
      assert.equal(geometry.hit && geometry.fits, true, 'The native filter must fit the card and viewport and be hit-testable');
      assert.equal(geometry.scrollWidth, geometry.withoutFilter, 'The receipt filter must not add horizontal overflow');
      if (!enlarged) assert.equal(geometry.scrollWidth, geometry.viewport);
    };
    await checkGeometry();
    await filter.press('Home');
    await compare(card, resultsId, count(10, 10));
    assert.deepEqual(await visible(), expected);
    assert.equal(await focusOn(filter), true);
    assert.doesNotMatch(await card.textContent(), /Synthetic (?:private|revised|aborted)|2027-/);
    assert.equal(await rows.locator('time').count(), 0);

    // Dispatch against the actual detached control, not a clone missing the handler.
    const detached = await filter.evaluate(control => {
      const parent = control.parentElement;
      const prior = control.value;
      control.remove();
      const active = document.activeElement;
      control.value = 'remove';
      control.dispatchEvent(new Event('change', { bubbles: true }));
      parent.append(control);
      control.value = prior;
      return document.activeElement === active;
    });
    assert.equal(detached, true);
    assert.deepEqual(await visible(), expected);
    await compare(card, resultsId, count(10, 10));
    await page.evaluate(family => {
      document.documentElement.style.fontSize = '200%';
      if (family) document.documentElement.style.fontFamily = family;
    }, font);
    await checkGeometry({ enlarged: true });
    await filter.press('ArrowDown');
    assert.equal(await filter.inputValue(), 'add');
    await compare(card, resultsId, count(4, 10));
    assert.deepEqual(await visible(), expected.slice(0, 4));
    assert.equal(await focusOn(filter), true);
    assert.equal(await input.inputValue(), dirty);
    assert.deepEqual(await snapshotCanvas(), unchangedCanvas);
    assert.deepEqual(await io(), measured);
    assert.deepEqual(requests, []);

    await page.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await page.getByText(/This tab is locked locally/).waitFor();
    assert.equal(await activity.isVisible(), false);
    assert.equal(await nativeSelect.isDisabled(), true);
    assert.equal(await nativeSelect.inputValue(), 'all');
    await nativeSelect.dispatchEvent('change');
    assert.equal(await page.locator(resultsId).textContent(), '');
    assert.equal(await rows.count(), 0);
    assert.deepEqual(await io(), measured);
    assert.deepEqual(requests, []);
    assert.deepEqual(denied, []);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Offline manual Activity filter: native keyboard at 320px/200% both themes, actual saves and failed save, cap/order and empty distinction, untouched Canvas/drafts, Lock, zero filter I/O.');
  // Keep this case separate from the Activity row-count fixture. Both pages
  // use the same disposable origin/profile, then work entirely offline.
  const shared = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 800 } });
  try {
    await shared.route('**/*', route => {
      const { origin: requested, pathname } = new URL(route.request().url());
      const method = route.request().method();
      return requested === origin.origin && (method === 'GET' || (method === 'POST' && pathname === '/api/owner/login'))
        ? route.continue() : route.abort();
    });
    const first = await shared.newPage();
    const second = await shared.newPage();
    for (const tab of [first, second]) {
      tab.setDefaultTimeout(8_000);
      await tab.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
    }
    const readOwner = tab => Promise.all(expectedReads.map(path => tab.waitForResponse(response =>
      response.url() === origin.origin + path && response.status() === 200).then(response => response.finished())));
    await first.goto(origin.href);
    await first.getByLabel('Owner access token').evaluate((field, synthetic) => { field.value = synthetic; }, token);
    await Promise.all([readOwner(first), first.getByRole('button', { name: 'Sign in', exact: true }).press('Enter')]);
    const draft = first.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const label = 'Synthetic deadline completion review';
    const customLabel = 'Synthetic deadline custom date review';
    const unsnoozeLabel = 'Synthetic deadline unsnooze review';
    const action = (tab, text, title = label) => tab.getByRole('button', { name: text + ': ' + title, exact: true });
    for (const title of [label, customLabel, unsnoozeLabel]) {
      await draft.getByLabel('Title', { exact: true }).fill(title);
      await draft.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await action(first, 'Mark done', title).waitFor();
      if (title !== label) {
        await action(first, 'Snooze until tomorrow', title).press('Enter');
        await action(first, 'Unsnooze', title).waitFor();
      }
    }
    const stale = action(first, 'Mark done');
    await stale.waitFor();
    await Promise.all([readOwner(second), second.goto(origin.href)]);
    const snooze = action(second, 'Snooze until tomorrow');
    await snooze.waitFor();
    await shared.setOffline(true);
    const afterLoad = [];
    for (const tab of [first, second]) tab.on('request', request => afterLoad.push(request.method()));
    const snoozeForm = tab => tab.getByRole('form', { name: 'Snooze a manual deadline', exact: true });
    const snoozeDate = tab => snoozeForm(tab).getByLabel('Show again on', { exact: true });
    const saveDate = tab => snoozeForm(tab).getByRole('button', { name: 'Save snooze date', exact: true });
    const cancelDate = tab => snoozeForm(tab).getByRole('button', { name: 'Cancel snooze', exact: true });
    const byStatus = (tab, text) => tab.locator('#draft-status').getByText(text, { exact: true }).waitFor();
    const receipts = tab => tab.locator('#manual-deadline-activity-items > li').count();
    const staleMessage = 'This deadline changed in another tab. Nothing was changed. Reload and try again.';
    const customConflict = 'The saved deadline changed. Nothing was saved. Review it here or cancel; your proposed date is still in the form.';
    const review = tab => snoozeForm(tab).getByRole('button', { name: 'Review current deadline', exact: true });
    const summary = tab => tab.locator('#draft-snooze-review-summary');
    for (const tab of [first, second]) await tab.evaluate(() => {
      globalThis.reviewWrites = 0;
      globalThis.reviewAborts = 0;
      globalThis.snoozeReviewReads = 0;
      globalThis.holdNextSnoozeReview = false;
      const transaction = IDBDatabase.prototype.transaction;
      const onComplete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
      if (!onComplete?.set) throw new Error('Cannot delay the late local review fixture.');
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        if (this.name !== 'symind-browser-drafts') return tx;
        if (tx.mode === 'readwrite') {
          tx.addEventListener('abort', () => { globalThis.reviewAborts++; });
        } else if (tx.mode === 'readonly') {
          globalThis.snoozeReviewReads++;
          if (globalThis.holdNextSnoozeReview) {
            globalThis.holdNextSnoozeReview = false;
            Object.defineProperty(tx, 'oncomplete', { set(callback) {
              onComplete.set.call(tx, event => {
                globalThis.releaseLateSnooze = () => callback.call(tx, event);
              });
            } });
          }
        }
        return tx;
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        globalThis.reviewWrites++;
        return put.apply(this, args);
      };
    });
    const writes = tab => tab.evaluate(() => globalThis.reviewWrites);
    await first.bringToFront();
    await action(first, 'Snooze to date', customLabel).press('Enter');
    await snoozeDate(first).fill('2027-03-14');
    const firstReceipts = await receipts(first);

    await second.bringToFront();
    await snooze.press('Enter');
    await action(second, 'Unsnooze').waitFor();
    for (const title of [customLabel, unsnoozeLabel]) {
      await action(second, 'Snooze to date', title).press('Enter');
      await snoozeDate(second).fill('2027-03-15');
      await saveDate(second).press('Enter');
      await byStatus(second, 'Snoozed until 2027-03-15 in this browser.');
    }
    const secondReceipts = await receipts(second);
    const secondWrites = await writes(second);
    await action(second, 'Snooze to date', customLabel).press('Enter');
    assert.equal(await snoozeDate(second).inputValue(), '2027-03-15');
    await saveDate(second).press('Enter');
    await byStatus(second, 'The snooze date is unchanged. Nothing was saved.');
    assert.equal(await snoozeDate(second).inputValue(), '2027-03-15');
    assert.equal(await focusOn(snoozeDate(second)), true);
    assert.equal(await receipts(second), secondReceipts);
    assert.equal(await writes(second), secondWrites);
    await cancelDate(second).press('Enter');

    await first.bringToFront();
    let refusalCount = 0;
    const refuse = async (control, message = staleMessage) => {
      await control.press('Enter');
      await first.waitForFunction(count => globalThis.reviewAborts === count, ++refusalCount);
      await byStatus(first, message);
    };
    const stats = async tab => [await writes(tab), await receipts(tab),
      await tab.evaluate(() => globalThis.snoozeReviewReads), afterLoad.length];
    const readReview = async (title, savedDate) => {
      const [written, saved, reads, requests] = await stats(first);
      assert.equal(await saveDate(first).isDisabled(), true);
      await review(first).press('Enter');
      await summary(first).getByText(
        `Current saved deadline: ${title} · Due 2027-03-10. Snoozed until ${savedDate}.`, { exact: true }).waitFor();
      assert.equal(await snoozeDate(first).inputValue(), '2027-03-14');
      assert.equal(await focusOn(snoozeDate(first)), true);
      assert.equal(await saveDate(first).isEnabled(), true);
      assert.deepEqual(await stats(first), [written, saved, reads + 1, requests]);
    };
    await refuse(saveDate(first), customConflict);
    assert.equal(await snoozeDate(first).inputValue(), '2027-03-14');
    assert.equal(await focusOn(snoozeDate(first)), true);
    for (const control of [stale, action(first, 'Snooze until tomorrow'), action(first, 'Unsnooze', unsnoozeLabel)]) {
      await refuse(control);
    }
    await readReview(customLabel, '2027-03-15');

    await second.bringToFront();
    await action(second, 'Snooze to date', customLabel).press('Enter');
    await snoozeDate(second).fill('2027-03-16');
    await saveDate(second).press('Enter');
    await byStatus(second, 'Snoozed until 2027-03-16 in this browser.');
    await first.bringToFront();
    await refuse(saveDate(first), customConflict);
    assert.equal(await summary(first).isHidden(), true, 'Do not leave the old reviewed date visible.');
    assert.equal(await writes(first), 0);
    assert.equal(await receipts(first), firstReceipts);
    await readReview(customLabel, '2027-03-16');
    await saveDate(first).press('Enter');
    await byStatus(first, 'Snoozed until 2027-03-14 in this browser.');
    assert.equal(await writes(first), 1);
    assert.equal(await receipts(first), firstReceipts + 1);

    // A completed saved row can be reviewed, but never submitted again.
    await action(first, 'Snooze to date').press('Enter');
    await second.bringToFront();
    await action(second, 'Mark done').press('Enter');
    await action(second, 'Reopen').waitFor();
    await first.bringToFront();
    await refuse(saveDate(first), customConflict);
    await review(first).press('Enter');
    await byStatus(first, 'This deadline is completed. Nothing was saved. Cancel to close the editor.');
    assert.equal(await saveDate(first).isDisabled(), true);
    assert.equal(await review(first).isHidden(), true);
    assert.equal(await focusOn(cancelDate(first)), true);
    await cancelDate(first).press('Enter');
    assert.equal(await writes(first), 1);
    assert.equal(await receipts(first), firstReceipts + 1);

    // Delay only the readonly completion callback. A late result must not
    // repopulate or focus a local date editor after Lock cleared the page.
    await action(first, 'Snooze to date', unsnoozeLabel).press('Enter');
    await second.bringToFront();
    await action(second, 'Unsnooze', unsnoozeLabel).press('Enter');
    await action(second, 'Snooze until tomorrow', unsnoozeLabel).waitFor();
    assert.equal(await writes(second), secondWrites + 3);
    await first.bringToFront();
    await refuse(saveDate(first), customConflict);
    await first.evaluate(() => { globalThis.holdNextSnoozeReview = true; });
    await review(first).press('Enter');
    await first.waitForFunction(() => typeof globalThis.releaseLateSnooze === 'function');
    await first.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await first.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await first.getByText(/This tab is locked locally/).waitFor();
    await first.evaluate(async () => {
      globalThis.releaseLateSnooze();
      await new Promise(resolve => queueMicrotask(resolve));
    });
    assert.equal(await snoozeForm(first).isHidden(), true);
    assert.equal(await summary(first).textContent(), '');
    assert.equal(await first.locator('#draft-status').textContent(), '');
    assert.equal(await writes(first), 1);
    assert.equal(await receipts(first), 0);
    assert.deepEqual(afterLoad, []);
  } finally { await shared.close(); }
  console.log('Offline deadline actions: stale actions refused, local snooze review required a new save, completed rows stayed blocked, and a late review was ignored after Lock.');
} finally { await browser.close(); }
