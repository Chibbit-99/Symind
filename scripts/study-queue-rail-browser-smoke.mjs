import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.protocol, 'http:');
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');

const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({ ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000 });
try {
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', colorScheme,
      viewport: { width: 1360, height: 900 } });
    const blocked = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin.origin) return route.continue();
      blocked.push(route.request().method());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date('2027-03-10T12:00:00Z'));
    await page.goto(origin.href);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    const rail = page.locator('#desk-study-progress');
    const meter = rail.locator('progress');
    const completion = rail.locator('#desk-study-completion');
    const isClear = async browserPage => {
      const section = browserPage.locator('#desk-study-progress');
      assert.equal(await section.isVisible(), false);
      assert.equal(await section.locator('#desk-study-completion').textContent(), '');
      assert.equal(await section.locator('progress').getAttribute('value'), null);
      assert.equal(await section.locator('progress').getAttribute('max'), null);
    };
    await isClear(page);
    const neutral = 'Review the deadlines you keep in this browser.';
    const summary = page.locator('#study-queue-summary');
    assert.equal(await summary.textContent(), neutral);
    assert.equal(await summary.isVisible(), false);
    await page.getByLabel('Owner access token').fill(token);
    const startup = Promise.all(['/api/owner/connections/canvas', '/api/owner/goals/school-day',
      '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'].map(path => page.waitForResponse(origin.origin + path)));
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    const responses = await startup;
    // Optional acceptance setup: only a disposable local D1 is seeded with
    // this fixed synthetic title. This is the real owner Today route.
    if (process.env.SYMIND_RAIL_CANVAS_FIXTURE === '1') {
      const canvas = await responses.at(-1).json();
      assert.equal(canvas.deadlines.length, 1);
      assert.equal(canvas.deadlines[0].title, 'Synthetic Canvas deadline excluded');
    }
    await page.getByText('Signed in as the owner.', { exact: true }).waitFor();

    async function expectCount(n) {
      const text = n === 0 ? 'No unfinished manual deadlines loaded in this tab.' :
        `${n} unfinished manual deadline${n === 1 ? '' : 's'} loaded in this tab.`;
      await summary.getByText(text, { exact: true }).waitFor();
    }
    const expectRail = async (completed, total) => {
      const text = total ? `${completed} of ${total} completed` : 'No saved manual deadlines.';
      await completion.getByText(text, { exact: true }).waitFor();
      assert.equal(await meter.isVisible(), total > 0);
      assert.equal(await meter.getAttribute('value'), total ? String(completed) : null);
      assert.equal(await meter.getAttribute('max'), total ? String(total) : null);
    };
    await expectCount(0);
    await expectRail(0, 0);
    const form = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const title = form.getByLabel('Title', { exact: true });
    const subject = form.getByLabel('Subject (optional)');
    const due = form.getByLabel('Due date');
    const rows = page.locator('#draft-groups [data-deadline-row]');
    async function add(name, topic, date) {
      await title.fill(name);
      await subject.fill(topic);
      await due.fill(date);
      await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await rows.filter({ hasText: name }).waitFor();
    }
    await add('Synthetic soon', 'Geography', '2027-03-12');
    await expectCount(1);
    await add('Synthetic next month', 'Maths', '2027-04-01');
    await add('Synthetic third', 'English', '2027-03-15');
    await add('Synthetic fourth', 'Science', '2027-03-17');
    await expectCount(4);
    await expectRail(0, 4);
    await page.getByRole('button', { name: 'Snooze until tomorrow: Synthetic soon', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Unsnooze: Synthetic soon', exact: true }).waitFor();
    await expectCount(4);
    await expectRail(0, 4);
    await page.getByRole('button', { name: 'Mark done: Synthetic next month', exact: true }).press('Enter');
    await expectCount(3);
    await expectRail(1, 4);
    await page.getByRole('button', { name: 'Reopen: Synthetic next month', exact: true }).press('Enter');
    await expectCount(4);
    await expectRail(0, 4);
    await page.getByRole('button', { name: 'Mark done: Synthetic next month', exact: true }).press('Enter');
    await expectCount(3);
    await expectRail(1, 4);

    const calendar = page.locator('#calendar-preview');
    await calendar.getByLabel('Choose a calendar export').setInputFiles({
      name: 'queue-exclusion.ics', mimeType: 'text/calendar', buffer: Buffer.from([
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:synthetic-queue-exclusion',
        'DUE;VALUE=DATE:20270311', 'SUMMARY:Synthetic calendar deadline',
        'URL:https://example.test/calendar/synthetic', 'END:VTODO', 'END:VCALENDAR', '',
      ].join('\r\n')),
    });
    await calendar.locator('#calendar-items').getByText('Synthetic calendar deadline', { exact: false }).waitFor();
    await calendar.getByRole('button', { name: 'Save calendar on this browser' }).click();
    await calendar.locator('#calendar-saved-items').getByText('Synthetic calendar deadline', { exact: false }).waitFor();
    const block = page.getByRole('form', { name: 'Add a study block', exact: true });
    await block.getByLabel('Block title', { exact: true }).fill('Synthetic block excluded');
    await block.getByLabel('Block date', { exact: true }).fill('2027-03-12');
    await block.getByLabel('Block start', { exact: true }).fill('09:00');
    await block.getByLabel('Block end', { exact: true }).fill('10:00');
    await block.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await page.locator('#study-block-list').getByText('Synthetic block excluded · 2027-03-12 · 09:00–10:00', { exact: true }).waitFor();
    await expectCount(3);
    await expectRail(1, 4);


    const failed = await context.newPage();
    await failed.addInitScript(() => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        if (this.transaction.db.name === 'symind-browser-drafts' && this.transaction.mode === 'readonly' && key === 'drafts') {
          throw new Error('Synthetic planner read failure');
        }
        return get.call(this, key);
      };
    });
    await failed.goto(origin.href);
    await failed.getByText('Browser storage is unavailable. Drafts cannot be saved.', { exact: true }).waitFor();
    await isClear(failed);
    assert.equal(await failed.locator('#study-queue-summary').textContent(), neutral);
    await failed.close();

    const late = await context.newPage();
    await late.addInitScript(() => {
      const get = IDBObjectStore.prototype.get;
      const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
      const held = new WeakSet();
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', { ...completion, set(callback) {
        completion.set.call(this, !held.has(this) ? callback : function (event) {
          globalThis.releaseRailRead = () => callback.call(this, event);
        });
      } });
      IDBObjectStore.prototype.get = function (key) {
        const request = get.call(this, key);
        if (this.transaction.db.name === 'symind-browser-drafts' && this.transaction.mode === 'readonly' && key === 'drafts') {
          held.add(this.transaction);
          request.addEventListener('success', () => { globalThis.railReadCount = request.result.length; });
        }
        return request;
      };
    });
    await late.goto(origin.href);
    await late.waitForFunction(() => typeof globalThis.releaseRailRead === 'function');
    assert.equal(await late.evaluate(() => globalThis.railReadCount), 4);
    await late.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await late.evaluate(async () => { globalThis.releaseRailRead(); await Promise.resolve(); });
    await isClear(late);
    await late.close();
    await page.bringToFront();
    const requests = [];
    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    page.on('request', request => requests.push(request.method()));
    await page.evaluate(() => {
      const calls = [];
      globalThis.studyRailIO = calls;
      for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['get', 'put', 'delete', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = prototype[name];
          prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
        }
      }
    });
    await title.fill('Synthetic unsaved title');
    const filter = page.getByLabel('Filter by subject');
    await filter.selectOption('Maths');
    await page.getByLabel('Search manual deadlines').fill('no matches');
    assert.equal(await rows.count(), 0);
    await expectCount(3);
    const lock = page.getByRole('button', { name: 'Lock this tab', exact: true });
    const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
    for (const [width, height, zoom] of [[1360, 900, 100], [851, 380, 100], [851, 380, 200], [850, 780, 100], [320, 780, 100], [320, 780, 200]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size}%`; }, zoom);
      const ownerPlacement = width > 850 ? '.desk-rail > .desk-owner' : '.desk-layout > .desk-owner';
      await page.locator(ownerPlacement).waitFor();
      assert.equal(await page.locator('.desk-owner').count(), 1);
      const measure = await rail.evaluate(element => {
        const card = element.getBoundingClientRect();
        const meter = element.querySelector('progress').getBoundingClientRect();
        const owner = document.querySelector('.desk-owner').getBoundingClientRect();
        const frame = element.parentElement;
        const styles = getComputedStyle(element);
        return { width: document.documentElement.scrollWidth, card: [card.x, card.y, card.width, card.height],
          meter: [meter.width, meter.height], ownerGap: owner.y - card.bottom, railWidth: frame.clientWidth,
          padding: styles.padding, radius: styles.borderRadius, paint: styles.backgroundColor,
          railScrollWidth: frame.scrollWidth };
      });
      assert.equal(measure.width, width);
      assert.equal(await rail.isVisible(), width > 850);
      if (width > 850) {
        assert.equal(measure.card[0], 15);
        assert.equal(measure.ownerGap, 9);
        assert.equal(measure.meter[1], 7);
        assert.equal(measure.padding, '13px');
        assert.equal(measure.radius, '8px');
        assert.equal(measure.paint, colorScheme === 'dark' ? 'rgb(35, 43, 55)' : 'rgb(244, 246, 249)');
        assert.equal(await page.getByRole('progressbar', { name: 'Completed manual deadlines', exact: true }).count(), 1);
        assert.equal(measure.railScrollWidth, measure.railWidth);
        assert.equal(await meter.evaluate(element => element.tabIndex), -1);
        await expectRail(1, 4);
      }
      await lock.focus();
      await page.keyboard.press('Tab');
      assert.equal(await signOut.evaluate(element => element === document.activeElement), true);
      assert.equal(await signOut.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
          element.contains(document.elementFromPoint(rect.x + rect.width / 2, Math.min(innerHeight - 1, rect.y + rect.height / 2)));
      }), true);
      assert.equal(await title.inputValue(), 'Synthetic unsaved title');
      console.log(colorScheme, width, height, zoom, measure);
    }
    // Leave the Owner controls through the real mobile Study desk navigation
    // before checking the Today content again.
    const today = page.getByRole('navigation', { name: 'Study desk', exact: true })
      .getByRole('link', { name: 'Today', exact: true });
    await today.press('Enter');
    await page.waitForURL(url => url.hash === '#planner');
    const planner = page.locator('#planner');
    await planner.waitFor();
    assert.equal(await planner.evaluate(element => element === document.activeElement), true);
    const addDeadline = page.getByRole('link', { name: 'Add deadline', exact: true });
    for (const family of ['', 'DejaVu Sans']) {
      await page.evaluate(font => { document.documentElement.style.fontFamily = font; }, family);
      await expectCount(3);
      const measure = await addDeadline.evaluate(action => {
        const box = action.getBoundingClientRect();
        const copy = document.getElementById('study-queue-summary').getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(action);
        return {
          copyWidth: copy.width, actionWidth: box.width, documentWidth: document.documentElement.scrollWidth,
          fullLabel: [...range.getClientRects()].every(rect => rect.left >= box.left - .5 &&
            rect.right <= box.right + .5 && rect.top >= box.top - .5 && rect.bottom <= box.bottom + .5),
        };
      });
      assert(measure.copyWidth > 0 && measure.actionWidth <= 116 && measure.fullLabel);
      assert.equal(measure.documentWidth, 320);
      await addDeadline.focus();
      assert.equal(await addDeadline.evaluate(action => action === document.activeElement && action.matches(':focus-visible')), true);
      console.log('Enlarged Today Study queue', colorScheme, family || 'system', measure);
    }
    await page.evaluate(() => { document.documentElement.style.fontFamily = ''; });
    assert.equal(await title.inputValue(), 'Synthetic unsaved title');
    assert.equal(await filter.inputValue(), 'Maths');
    assert.equal(await page.getByLabel('Search manual deadlines').inputValue(), 'no matches');
    await lock.press('Enter');
    await page.getByText(/This tab is locked locally/).waitFor();
    await isClear(page);
    assert.equal(await summary.textContent(), neutral);
    assert.deepEqual(await page.evaluate(() => globalThis.studyRailIO), []);
    assert.deepEqual(requests, []);

    await context.setOffline(false);
    await signOut.press('Enter');
    await page.getByText('Signed out.', { exact: true }).waitFor();
    await page.getByLabel('Owner access token').fill('invalid-synthetic-token');
    const rejected = page.waitForResponse(origin.origin + '/api/owner/login');
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    assert.equal((await rejected).status(), 401);
    await page.getByText('That access token is not valid.', { exact: true }).waitFor();
    await isClear(page);
    assert.deepEqual(blocked, []);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Desktop Study queue rail: exact loaded manual progress vs Today unfinished count, source exclusion, real native desktop/mobile/200%, eligible Owner focus, and failed/stale/401/Lock clearing. No measurement-time HTTP or browser storage.');
} finally {
  await browser.close();
}
