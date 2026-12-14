import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const origin = 'http://127.0.0.1:8787';
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const lockedTabMessage = 'This tab is locked. Sign-out could not be confirmed. ' +
  'Reloading or using another tab may still show signed-in data. Retry sign-out or sign in again here.';
const pendingSignOutMessage = 'This tab is locked. Signing out…';

async function assertFocused(locator) {
  assert.equal(await locator.evaluate(element => document.activeElement === element), true,
    `Expected keyboard focus on ${locator}`);
}

async function assertWorkspaceRoute(page, region) {
  const targetId = await region.getAttribute('id');
  await page.waitForFunction(id => {
    const region = document.getElementById(id);
    return Math.abs(region.getBoundingClientRect().top - 117) <= 1;
  }, targetId);
  const sample = await region.evaluate(element => {
    const tabs = document.querySelector('.desk-view-tabs').getBoundingClientRect();
    const heading = element.querySelector('.desk-feed-heading h2').getBoundingClientRect();
    const { top, left, width } = element.getBoundingClientRect();
    const gap = document.elementFromPoint(left + width / 2, 128);
    return { tabTop: tabs.top, tabBottom: tabs.bottom, headingTop: heading.top,
      targetTop: top, gapBelongsToRoute: element.contains(gap) };
  });
  assert.deepEqual([sample.tabTop, sample.tabBottom], [67, 117], JSON.stringify(sample));
  assert.ok(Math.abs(sample.headingTop - 150) <= 1 && sample.gapBelongsToRoute, JSON.stringify(sample));
}

async function assertOwnerPresentationCleared(page) {
  assert.equal(await page.locator('.desk-view-tabs').isVisible(), false);
  assert.equal(await page.locator('.desk-layout').evaluate(layout => getComputedStyle(layout).display), 'block',
    'An owner lock must remove the desktop rail and its content column.');
  for (const panel of ['desk-nav', 'planner', 'subjects', 'focus-timer', 'practice-target', 'quick-review', 'byok-setup-preview',
    'canvas-connection', 'canvas-today', 'school-goal', 'calendar-preview', 'saved-calendar-agenda', 'inbox', 'activity']) {
    assert.equal(await page.locator('#' + panel).isVisible(), false, 'Owner panel must be hidden: ' + panel);
  }
  for (const item of ['draft-groups', 'subjects-summary', 'subjects-status', 'weekly-agenda-days', 'weekly-preferred-status', 'weekly-agenda-subject-status',
    'weekly-agenda-navigation-status',
    'next-study-status', 'next-study-find', 'next-study-find-status', 'study-block-list', 'study-slot-status', 'draft-capacity', 'study-block-capacity',
    'subject-rename-scope', 'subject-rename-items', 'study-block-copy-source', 'study-block-copy-weekly-dates',
    'manual-week-status', 'manual-week-results', 'manual-week-choices', 'manual-week-search-status', 'draft-search-status',
    'manual-week-review-scope', 'manual-week-review-rows', 'manual-week-effort-list', 'manual-week-explanation-rows',
    'desk-weekly-review-count',
    'deadline-prep-status', 'deadline-prep-results',
    'calendar-saved-items', 'calendar-saved-meta', 'saved-calendar-agenda-status', 'saved-calendar-agenda-imported',
    'saved-calendar-agenda-items', 'weekly-saved-file-status', 'draft-cleanup-scope', 'draft-cleanup-items', 'manual-planner-copy-status',
    'manual-planner-inspect-status', 'manual-planner-inspect-hours', 'manual-planner-inspect-deadlines',
    'manual-planner-inspect-blocks', 'manual-planner-inspect-more-deadlines', 'manual-planner-inspect-more-blocks',
    'manual-planner-inspect-options', 'manual-planner-inspect-review-rows', 'manual-planner-restore-status',
    'manual-planner-restore-deadlines', 'manual-planner-restore-more-deadlines', 'manual-planner-restore-blocks',
    'manual-planner-restore-more-blocks', 'manual-planner-restore-hours',
    'calendar-items', 'canvas-status', 'goal-status', 'goal-review-schedule', 'goal-review-dispatch',
    'today-canvas-deadlines', 'today-canvas-freshness',
    'inbox-items', 'activity-items', 'desk-recent-checks-status', 'desk-recent-checks-items',
    'focus-status', 'practice-target-label', 'practice-target-status',
    'quick-review-prompt', 'quick-review-answer', 'quick-review-status']) {
    assert.equal(await page.locator('#' + item).textContent(), '', 'Owner content must be cleared: ' + item);
  }
  for (const input of ['canvas-url', 'goal-zone', 'practice-target-title', 'quick-review-input']) {
    assert.equal(await page.locator('#' + input).inputValue(), '', 'Owner input must be cleared: ' + input);
  }
  const weeklySubjects = page.locator('#weekly-agenda-subject');
  assert.equal(await weeklySubjects.inputValue(), 'all');
  assert.deepEqual(await weeklySubjects.locator('option').allTextContents(), ['All subjects']);
}
async function assertNarrowOwnerReflow(page, boxes) {
  const viewport = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth }));
  assert.equal(viewport.width, 320);
  assert.ok(viewport.content <= viewport.width, 'Owner text must not add a horizontal viewport scrollbar.');
  for (const box of boxes) {
    const dimensions = await box.evaluate(element => ({
      width: element.clientWidth, content: element.scrollWidth, overflow: getComputedStyle(element).overflowX,
    }));
    assert.ok(dimensions.width > 0 && dimensions.content <= dimensions.width,
      'Owner card and text must reflow without horizontal overflow.');
    assert.equal(dimensions.overflow, 'visible', 'Reflow must not hide or clip the text.');
  }
}

const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch({
  ...(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' }),
  headless: true, timeout: 20_000,
});
try {
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  const blocked = [];
  const goalApi = '/api/owner/goals/school-day';
  const canvasApi = '/api/owner/connections/canvas';
  const todayApi = '/api/owner/today/canvas';
  const inboxApi = '/api/owner/inbox';
  const activityApi = '/api/owner/activity';
  const allowed = new Set(['/api/owner/session', '/api/owner/login', '/api/owner/logout', '/api/health', canvasApi, goalApi, inboxApi, todayApi, activityApi]);
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname)) ||
      (request.postData() && !['/api/owner/login', canvasApi, goalApi, inboxApi, todayApi].includes(url.pathname))) {
      blocked.push(`${request.method()} ${url.pathname}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(new Date('2027-03-10T23:59:00Z'));
  await page.goto(origin);
  await page.getByText('Sign in with your deployment’s access token.').waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  const signedOutOwner = page.locator('.desk-rail > .desk-owner');
  await signedOutOwner.waitFor();
  const signedOutToken = signedOutOwner.getByLabel('Owner access token', { exact: true });
  await signedOutToken.focus();
  await page.keyboard.press('Tab');
  await assertFocused(signedOutOwner.getByRole('button', { name: 'Sign in', exact: true }));
  assert.equal(await page.getByRole('link', { name: 'Owner access', exact: true }).count(), 0);
  assert.equal(await page.locator('.desk-layout > .desk-owner').count(), 0);
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.equal(await page.getByRole('navigation', { name: 'Study desk' }).count(), 0);
  assert.equal(await page.locator('.desk-layout').evaluate(layout => getComputedStyle(layout).display), 'block');
  assert.equal(await page.locator('#planner').isVisible(), false);
  assert.equal(await page.locator('#next-study-action').isVisible(), false);
  assert.equal(await page.locator('#canvas-connection').isVisible(), false);
  assert.equal((await context.request.get(origin + inboxApi)).status(), 401);
  assert.equal((await context.request.get(origin + todayApi)).status(), 401);
  assert.equal(await page.locator('#inbox').isVisible(), false);
  const activity = page.locator('#activity');
  assert.equal(await activity.isVisible(), false);
  assert.equal((await context.request.get(origin + activityApi)).status(), 401);
  assert.equal((await context.request.get(origin + canvasApi)).status(), 401);
  assert.equal((await context.request.get(origin + goalApi)).status(), 401);
  assert.equal((await context.request.post(origin + goalApi, {
    headers: { Origin: origin }, data: { action: 'pause' },
  })).status(), 401);
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: origin }, data: { action: 'remove' },
  })).status(), 401);
  const ownerToken = page.getByLabel('Owner access token');
  const ownerHeading = page.getByRole('heading', { name: 'Owner access', exact: true });
  const todayNav = page.getByRole('navigation', { name: 'Study desk' }).getByRole('link', { name: 'Today', exact: true });
  await ownerToken.fill(token);
  await ownerToken.press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await assertFocused(todayNav);

  await page.getByRole('link', { name: 'Activity', exact: true }).click();
  await activity.getByText('No deadline changes', { exact: true }).waitFor();
  assert.equal(await activity.locator('#activity-items time').count(), 2);
  await activity.getByRole('button', { name: 'Refresh activity' }).click();
  await activity.getByText('No deadline changes', { exact: true }).waitFor();
  const inbox = page.locator('#inbox');
  await page.getByRole('navigation', { name: 'Study desk', exact: true }).getByRole('link', { name: 'Inbox', exact: true }).click();
  const notice = inbox.getByRole('heading', { name: 'Deadline moved: <em>Synthetic maths</em>' });
  await notice.waitFor();
  assert.equal(await notice.locator('em').count(), 0);
  const source = inbox.getByRole('link', { name: 'Open in Canvas' });
  assert.equal(await source.getAttribute('href'),
    'https://symind-fixture.instructure.com/calendar?month=03&year=2027#assignment_41');
  assert.equal(await source.getAttribute('rel'), 'noopener noreferrer');
  assert.equal((await context.request.post(origin + inboxApi, {
    headers: { Origin: 'https://elsewhere.example.test' },
    data: { id: 'inbox-fixture-run:event-assignment-41', read: true },
  })).status(), 403);
  await inbox.getByRole('button', { name: 'Mark read', exact: true }).click();
  await inbox.getByText('Update marked read.').waitFor();
  await page.reload();
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  // Chrome may restore its own focus to the existing URL fragment on reload.
  assert.equal(await page.evaluate(() => document.activeElement?.matches('#owner-heading, #desk-nav a[href="#planner"]')),
    false, 'Passive session restoration must not run the explicit focus handoff.');
  await inbox.getByRole('button', { name: 'Mark unread' }).click();
  await inbox.getByText('Update marked unread.').waitFor();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: 'dark' });
  assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(18, 21, 27)');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(243, 244, 246)');
  await page.setViewportSize({ width: 1280, height: 720 });
  console.log('Browser Inbox: escaped source title, safe link, persisted read state, and mobile light/dark shell passed.');

  // UI Lab interior: check real seeded feeds separately from shell geometry.
  // Wait for the genuine rows before measuring; the controls remain operable.
  const inboxRow = inbox.locator('#inbox-items > li').filter({
    has: page.getByRole('heading', { name: 'Deadline moved: <em>Synthetic maths</em>', exact: true }),
  });
  const activityRow = activity.locator('#activity-items > li').filter({
    hasText: 'No deadline changes',
  });
  await inboxRow.getByText('Unread', { exact: true }).waitFor();
  await activityRow.getByText('No deadline changes', { exact: true }).waitFor();
  const baseReads = [];
  const observeFeedRequests = request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) baseReads.push(request.method());
  };
  page.on('request', observeFeedRequests);
  try {
    const inboxCard = inbox.locator('.desk-feed-card');
    const activityCards = activity.locator('.desk-feed-card');
    assert.equal(await activityCards.count(), 2);
    assert.equal(await activityCards.nth(0).getByLabel('Filter scheduled checks').count(), 1);
    assert.equal(await activityCards.nth(1).locator('#manual-deadline-activity-items').count(), 1);
    assert.equal(await inboxRow.locator('time[datetime]').count(), 1);
    assert.equal(await activityRow.locator('time[datetime]').count(), 2);
    assert.equal(await inboxRow.evaluate(row => {
      const title = row.querySelector('h3').getBoundingClientRect();
      const mark = row.querySelector('button').getBoundingClientRect();
      return getComputedStyle(row).borderTopWidth === '0px' && mark.left >= title.right;
    }), true, 'A wide source row has in-flow actions alongside its title.');
    for (const [scheme, surface] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(27, 32, 41)']]) {
      await page.setViewportSize({ width: 320, height: 800 });
      await page.emulateMedia({ colorScheme: scheme });
      await assertNarrowOwnerReflow(page, [inboxCard, activityCards.nth(0), activityCards.nth(1), inboxRow, activityRow]);
      for (const card of [inboxCard, activityCards.nth(0), activityCards.nth(1)]) {
        assert.deepEqual(await card.evaluate(element => {
          const style = getComputedStyle(element);
          return [style.backgroundColor, style.borderTopLeftRadius, style.paddingInlineStart];
        }), [surface, '8px', '17px']);
      }
      assert.equal(await inboxRow.evaluate(row =>
        row.querySelector('.inbox-actions').getBoundingClientRect().top >=
        row.querySelector('.inbox-meta').getBoundingClientRect().bottom), true);
      assert.equal(await inboxRow.getByRole('heading').textContent(), 'Deadline moved: <em>Synthetic maths</em>');
    }
    assert.deepEqual(baseReads, [], 'Feed reflow and palette changes must not fetch owner data.');
  } finally {
    page.off('request', observeFeedRequests);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  console.log('Browser UI Lab feeds: true Inbox and Canvas rows, separate local receipts, and unclipped 320px cards in both palettes.');

  // In both actual color schemes, enabled planner fields should be identifiable
  // by their boundaries independently of hints, values, or keyboard focus.
  const appearanceFields = [
    '#draft-form input[name="title"]', '#draft-form input[name="due"]',
    '#study-hours-form input[name="start"]', '#study-block-filter',
  ];
  await page.waitForFunction(selectors => selectors.every(selector =>
    document.querySelector(selector)?.matches(':enabled')), appearanceFields);
  const appearanceRequests = [];
  const observeAppearance = request => appearanceRequests.push(request.method());
  page.on('request', observeAppearance);
  const appearanceTrace = await page.evaluateHandle(() => {
    const open = IDBFactory.prototype.open;
    const transaction = IDBDatabase.prototype.transaction;
    const calls = [];
    IDBFactory.prototype.open = function (...args) { calls.push('open'); return open.apply(this, args); };
    IDBDatabase.prototype.transaction = function (...args) { calls.push('transaction'); return transaction.apply(this, args); };
    return { calls: () => [...calls], restore: () => {
      IDBFactory.prototype.open = open;
      IDBDatabase.prototype.transaction = transaction;
    } };
  });
  const luminance = rgb => {
    assert.match(rgb, /^rgb\(\d+, \d+, \d+\)$/);
    const channels = rgb.slice(4, -1).split(', ').map(value => {
      const unit = Number(value) / 255;
      return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const contrast = (first, second) => {
    const a = luminance(first), b = luminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    let geometry;
    const plannerCard = page.locator('#planner');
    const appearanceTitle = page.locator(appearanceFields[0]);
    const appearanceSubject = page.locator('#draft-form input[name="subject"]');
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await assertNarrowOwnerReflow(page, [plannerCard]);
      const layout = [];
      for (const selector of appearanceFields) {
        const field = page.locator(selector);
        assert.equal(await field.isVisible(), true);
        assert.equal(await field.isEnabled(), true);
        const sample = await field.evaluate(el => {
          const style = getComputedStyle(el);
          const bounds = el.getBoundingClientRect();
          let backdrop = el.parentElement;
          while (backdrop && getComputedStyle(backdrop).backgroundColor === 'rgba(0, 0, 0, 0)') {
            backdrop = backdrop.parentElement;
          }
          if (!backdrop) throw new Error('No opaque backdrop for the planner field.');
          const surroundings = getComputedStyle(backdrop).backgroundColor;
          return {
            border: style.borderTopColor, fill: style.backgroundColor,
            card: surroundings,
            borderWidth: style.borderTopWidth, borderStyle: style.borderTopStyle,
            left: bounds.left, width: bounds.width, height: bounds.height,
          };
        });
        assert.equal(sample.borderWidth, '1px');
        assert.equal(sample.borderStyle, 'solid');
        assert.ok(sample.left >= 0 && sample.left + sample.width <= 320,
          `Field geometry must stay in the narrow viewport: ${selector} (${scheme}).`);
        assert.ok(contrast(sample.border, sample.card) >= 3 && contrast(sample.border, sample.fill) >= 3,
          `Enabled field boundary must contrast with its surroundings and fill: ${selector} (${scheme}).`);
        layout.push([sample.left, sample.width, sample.height]);
      }
      if (geometry) assert.deepEqual(layout, geometry, 'Switching palette must not change field geometry.');
      geometry = layout;

      await appearanceSubject.focus();
      await page.keyboard.press('Shift+Tab');
      await assertFocused(appearanceTitle);
      const focusStyle = await appearanceTitle.evaluate(el => {
        const style = getComputedStyle(el);
        let backdrop = el.parentElement;
        while (backdrop && getComputedStyle(backdrop).backgroundColor === 'rgba(0, 0, 0, 0)') {
          backdrop = backdrop.parentElement;
        }
        if (!backdrop) throw new Error('No opaque backdrop for the planner field.');
        const surroundings = getComputedStyle(backdrop).backgroundColor;
        return { visible: el.matches(':focus-visible'), outline: style.outlineColor, width: style.outlineWidth,
          offset: style.outlineOffset, style: style.outlineStyle, card: surroundings };
      });
      assert.equal(focusStyle.visible, true);
      assert.equal(focusStyle.style, 'solid');
      assert.equal(focusStyle.width, '3px');
      assert.equal(focusStyle.offset, '3px');
      assert.ok(contrast(focusStyle.outline, focusStyle.card) >= 3);
    }
    assert.deepEqual(await appearanceTrace.evaluate(probe => probe.calls()), []);
    assert.deepEqual(appearanceRequests, []);
  } finally {
    page.off('request', observeAppearance);
    await appearanceTrace.evaluate(probe => probe.restore());
    await appearanceTrace.dispose();
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  console.log('Browser planner field boundaries: 320px light/dark contrast, stable geometry, real keyboard focus and zero I/O.');

  const readyWorker = page.locator('#service-status[data-state="ready"]');
  await readyWorker.waitFor();
  assert.equal(await readyWorker.textContent(), 'Worker connected');
  const desk = page.getByRole('navigation', { name: 'Study desk' });
  const navigationRequests = [];
  const observeNavigation = request => navigationRequests.push(request.method());
  const navStorage = await page.evaluateHandle(() => {
    const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
    let count = 0;
    IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
    IDBDatabase.prototype.transaction = function (...args) { count++; return transaction.apply(this, args); };
    return { count: () => count, restore() {
      IDBFactory.prototype.open = open;
      IDBDatabase.prototype.transaction = transaction;
    } };
  });
  page.on('request', observeNavigation);
  try {
    const layout = () => desk.evaluate(nav => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const content = box('.desk-content');
      const planner = box('#planner');
      const heading = box('.desk-overview-heading h1');
      const topbar = box('.desk-topbar');
      const tabs = box('.desk-view-tabs');
      const rail = nav.closest('.desk-rail');
      const railStyle = getComputedStyle(rail);
      const frame = railStyle.display === 'contents' ? nav.getBoundingClientRect() : rail.getBoundingClientRect();
      const links = [...nav.querySelectorAll('a')].map(link => link.getBoundingClientRect());
      return {
        position: railStyle.display === 'contents' ? getComputedStyle(nav).position : railStyle.position,
        width: frame.width, top: frame.top, bottom: frame.bottom, left: frame.left, right: frame.right,
        contentLeft: content.left, contentTop: content.top, plannerLeft: planner.left,
        headingTop: heading.top, headingFont: getComputedStyle(document.querySelector('.desk-overview-heading h1')).fontSize,
        headerHeight: topbar.height, headerWidth: topbar.width, headerTop: topbar.top, tabsHeight: tabs.height,
        headerVariant: document.getElementById('service-status').dataset.state,
        headerParts: Object.fromEntries(['.desk-topbar .brand', '.desk-topbar .brand small',
          '.desk-topbar-controls', '#service-status'].map(selector => {
          const { width, height } = box(selector);
          return [selector, { width, height }];
        })),
        workspaceColor: getComputedStyle(document.querySelector('.desk-layout')).backgroundColor,
        workspaceRadius: getComputedStyle(document.querySelector('.desk-layout')).borderTopLeftRadius,
        cardColumns: getComputedStyle(document.querySelector('.desk-workspace-cards')).gridTemplateColumns.split(' ').length,
        linkColumns: new Set(links.map(link => link.left)).size, linkRows: new Set(links.map(link => link.top)).size,
        linksFit: links.every(link => link.left >= 0 && link.right <= innerWidth),
        linkLabelsFit: [...nav.querySelectorAll('a')].every(link => link.scrollWidth <= link.clientWidth),
        viewportHeight: innerHeight, viewportWidth: innerWidth,
      };
    });
    const selected = async name => {
      const current = desk.getByRole('link', { name, exact: true });
      assert.equal(await current.evaluate(link => getComputedStyle(link).backgroundColor), 'rgb(230, 238, 252)');
      assert.equal(await desk.getByRole('link').evaluateAll(links =>
        links.filter(link => getComputedStyle(link).backgroundColor === 'rgb(230, 238, 252)').length), 1);
    };
    await page.setViewportSize({ width: 1360, height: 1000 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const desktop = await layout();
    assert.equal(desktop.viewportWidth, 1360);
    assert.equal(desktop.position, 'fixed');
    assert.deepEqual([desktop.left, desktop.top, desktop.width, desktop.right], [0, 67, 234, 234]);
    assert.deepEqual([desktop.headerTop, desktop.headerWidth, desktop.headerHeight], [0, 1360, 67]);
    assert.deepEqual([desktop.contentLeft, desktop.contentTop, desktop.tabsHeight], [234, 67, 50]);
    assert.deepEqual([desktop.plannerLeft, desktop.headingTop, desktop.headingFont], [288, 150, '42.4px']);
    assert.equal(desktop.workspaceColor, 'rgb(255, 255, 255)');
    assert.equal(desktop.workspaceRadius, '8px');
    assert.equal(desktop.cardColumns, 3);
    assert.equal(desktop.linkColumns, 1);
    assert.equal(desktop.linkRows, 7);
    assert.equal(await page.getByRole('heading', { name: 'Study overview', exact: true }).isVisible(), true);
    assert.equal(await page.getByRole('heading', { name: 'A calmer way to keep up.', exact: true }).isVisible(), false);
    assert.deepEqual(await page.locator('.desk-workspace-card h3').allTextContents(), ['Goals', 'Connections', 'Calendar files']);
    assert.equal(await page.locator('.desk-owner #owner-lock-help').isVisible(), true);
    assert.equal(await page.locator('.desk-owner #owner-lock').isVisible(), true);
    assert.equal(await page.locator('.desk-rail > .desk-owner').count(), 1);
    const tabs = page.getByRole('navigation', { name: 'Current section', exact: true });
    assert.deepEqual(await tabs.getByRole('link').allTextContents(), ['Today', 'Inbox', 'Goals']);

    await page.setViewportSize({ width: 960, height: 800 });
    const medium = await layout();
    assert.deepEqual([medium.left, medium.top, medium.width, medium.contentLeft], [0, 67, 192, 192]);
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.equal((await layout()).workspaceColor, 'rgb(27, 32, 41)');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1360, height: 1000 });

    const links = await desk.getByRole('link').evaluateAll(links => links.map(link => {
      const href = link.getAttribute('href');
      return [href, document.getElementById(href?.slice(1))?.getAttribute('tabindex')];
    }));
    assert.deepEqual(links, ['planner', 'subjects', 'inbox', 'activity',
      'school-goal', 'canvas-connection', 'calendar-preview'].map(id => ['#' + id, '-1']));
    await desk.getByRole('link', { name: 'Today', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(url => url.hash === '#planner');
    assert.equal(await page.getByRole('region', { name: 'Today and upcoming' }).evaluate(element =>
      document.activeElement === element), true);
    await selected('Today');

    await desk.getByRole('link', { name: 'Inbox', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(url => url.hash === '#inbox');
    const inboxRegion = page.getByRole('region', { name: 'Inbox', exact: true });
    assert.equal(await inboxRegion.evaluate(element => document.activeElement === element), true);
    await assertWorkspaceRoute(page, inboxRegion);
    await page.keyboard.press('Tab');
    assert.equal(await inboxRegion.getByRole('button', { name: 'Refresh inbox' }).evaluate(element =>
      document.activeElement === element), true);
    await selected('Inbox');
    assert.equal(await tabs.getByRole('link', { name: 'Inbox', exact: true }).evaluate(link =>
      getComputedStyle(link).borderBottomColor), 'rgb(36, 87, 175)');
    const actions = page.getByRole('region', { name: 'Study actions', exact: true });
    await actions.getByRole('link', { name: 'Add deadline', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#draft-form');
    const draft = page.getByRole('form', { name: 'Add a manual deadline', exact: true });
    await assertFocused(draft);
    await selected('Today');
    const draftTitle = draft.getByLabel('Title', { exact: true });
    await draftTitle.fill('Synthetic unsaved workspace navigation draft');
    for (const [name, hash, region] of [
      ['Goals', '#school-goal', page.getByRole('region', { name: 'School-day deadline check', exact: true })],
      ['Connections', '#canvas-connection', page.getByRole('region', { name: 'Canvas calendar', exact: true })],
    ]) {
      await desk.getByRole('link', { name, exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === hash);
      await assertFocused(region);
      await assertWorkspaceRoute(page, region);
      await selected(name);
      assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved workspace navigation draft');
    }
    await desk.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#planner');
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved workspace navigation draft');
    await draftTitle.fill('');
    await tabs.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#inbox');
    await assertFocused(inboxRegion);
    await desk.getByRole('link', { name: 'Activity', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#activity');
    const activityRoute = page.getByRole('region', { name: 'Activity', exact: true });
    await assertFocused(activityRoute);
    await assertWorkspaceRoute(page, activityRoute);
    await selected('Activity');
    const lower = await layout();
    assert.deepEqual([lower.top, lower.bottom, lower.headerTop], [67, lower.viewportHeight, 0],
      'Keep the full-height rail and topbar fixed beside a distant section.');
    await page.goBack();
    await page.waitForURL(url => url.hash === '#inbox');
    await assertWorkspaceRoute(page, inboxRegion);
    await selected('Inbox');

    for (const width of [850, 390, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await page.evaluate(() => window.scrollTo(0, 0));
      const compact = await layout();
      assert.equal(compact.position, 'static');
      assert.equal(compact.left, 0);
      assert.equal(compact.contentLeft, 0);
      assert.equal(compact.tabsHeight, 0);
      const header = JSON.stringify({ width, variant: compact.headerVariant, parts: compact.headerParts });
      assert.equal(compact.headerVariant, 'ready', header);
      if (width === 850) {
        // The medium header keeps a 44px Appearance button below a separate Worker status row.
        assert.ok(compact.headerHeight >= 61 && compact.headerHeight <= 63, header);
        assert.equal(compact.top, compact.headerTop + compact.headerHeight, header);
      } else {
        assert.equal(compact.headerHeight, 58, header);
      }
      if (width === 320) console.log('Browser Study desk compact header:', header);
      assert.ok(compact.bottom <= compact.contentTop && compact.linkColumns > 1 && compact.linksFit,
        'Compact navigation belongs above the actual workspace and fits its viewport.');
      if (width <= 390) {
        assert.equal(compact.plannerLeft, 14);
        assert.equal(compact.cardColumns, 1);
        assert.equal(compact.linkRows, 2, 'Seven native links fit in two compact phone rows.');
        assert.equal(compact.bottom - compact.top, 104);
        assert.equal(compact.headingTop, 185);
        assert.equal(compact.linkLabelsFit, true, 'The seven links must retain every visible label.');
      }
    }
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await page.locator('.desk-layout > .desk-owner').waitFor();
      const lastNav = desk.getByRole('link', { name: 'Calendar files', exact: true });
      const firstContent = actions.getByRole('link', { name: 'View inbox', exact: true });
      await lastNav.focus();
      await page.keyboard.press('Tab');
      await assertFocused(firstContent);
      await page.keyboard.press('Shift+Tab');
      await assertFocused(lastNav);
      assert.equal(await page.evaluate(() => document.querySelectorAll('#owner-heading').length), 1);
    }
    await page.setViewportSize({ width: 320, height: 720 });
    await assertNarrowOwnerReflow(page, [desk]);
    await desk.getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#subjects');
    await assertFocused(page.getByRole('region', { name: 'Subjects', exact: true }));
    await selected('Subjects');
    await desk.getByRole('link', { name: 'Today', exact: true }).press('Enter');
    await page.locator('#study-tool-jumps').getByRole('link', { name: 'Practice target', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#practice-target');
    await selected('Today');
    await page.getByRole('link', { name: 'Owner access', exact: true }).press('Enter');
    await page.waitForURL(url => url.hash === '#owner-heading');
    await assertFocused(page.getByRole('heading', { name: 'Owner access', exact: true }));
    assert.equal(await page.getByRole('button', { name: 'Lock this tab', exact: true }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).isVisible(), true);
    const lock = page.getByRole('button', { name: 'Lock this tab', exact: true });
    await page.keyboard.press('Tab');
    await assertFocused(lock);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('.desk-rail > .desk-owner').waitFor();
    await assertFocused(lock);
    await desk.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
    assert.equal(await navStorage.evaluate(probe => probe.count()), 0);
    assert.deepEqual(navigationRequests, [], 'Study desk fragment navigation must not make requests.');
  } finally {
    page.off('request', observeNavigation);
    await navStorage.evaluate(probe => probe.restore());
    await navStorage.dispose();
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  console.log('Browser Study desk: UI Lab header, fixed rail and real Today first fold; desktop/compact geometry, keyboard/history, dark colors and zero I/O.');

  const calendar = page.locator('#calendar-preview');
  const calendarFile = calendar.getByLabel('Choose a calendar export');
  const savedCalendar = calendar.locator('#calendar-saved-items');
  const calendarFixture = (title, day) => Buffer.from([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:local-fixture',
    `DTSTART;VALUE=DATE:${day}`, `SUMMARY:${title}`,
    'URL:https://example.test/calendar/synthetic', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
  const loadCalendar = async (title, day) => {
    await calendarFile.setInputFiles({ name: 'synthetic.ics', mimeType: 'text/calendar', buffer: calendarFixture(title, day) });
    await calendar.locator('#calendar-items').getByText(title, { exact: false }).waitFor();
  };
  await loadCalendar('Synthetic calendar import', '20270311');
  assert.equal(await savedCalendar.textContent(), '');
  await page.reload();
  await calendar.getByText('No calendar saved in this browser.').waitFor();
  assert.equal(await calendar.locator('#calendar-items').textContent(), '');
  await loadCalendar('Synthetic calendar import', '20270311');
  await calendar.getByRole('button', { name: 'Save calendar on this browser' }).click();
  await savedCalendar.getByText('Synthetic calendar import · 2027-03-11 (all day)').waitFor();
  assert.equal(await calendar.locator('time').getAttribute('datetime'), '2027-03-10T23:59:00.000Z');
  const calendarStartup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
    const response = await page.waitForResponse(candidate =>
      candidate.url() === origin + path && candidate.request().method() === 'GET');
    assert.equal(response.status(), 200);
    assert.equal(await response.finished(), null);
  });
  await Promise.all([...calendarStartup, page.reload()]);
  await savedCalendar.getByText('Synthetic calendar import', { exact: false }).waitFor();
  const calendarRequests = [];
  const observeCalendar = request => calendarRequests.push(request.method());
  const clearCalendar = calendar.getByRole('button', { name: 'Clear preview' });
  const calendarPreview = calendar.locator('#calendar-items');
  const replaceCalendar = calendar.getByRole('button', { name: 'Replace saved calendar' });
  const assertSavedCalendarCopy = async () => {
    const source = savedCalendar.getByRole('link', { name: 'Open calendar item source', exact: true });
    await source.waitFor();
    const item = savedCalendar.getByRole('listitem');
    assert.equal(await item.count(), 1);
    assert.equal(await item.textContent(), 'Synthetic calendar import · 2027-03-11 (all day) · Open calendar item source');
    assert.equal(await source.getAttribute('href'), 'https://example.test/calendar/synthetic');
    assert.equal(await calendar.locator('#calendar-saved-meta time').getAttribute('datetime'), '2027-03-10T23:59:00.000Z');
  };
  const assertClearedPreview = async () => {
    await calendar.getByText('Preview cleared. Nothing was saved or removed.', { exact: true }).waitFor();
    assert.equal(await calendarFile.inputValue(), '');
    assert.equal(await calendarPreview.textContent(), '');
    assert.equal(await replaceCalendar.isDisabled(), true);
    assert.equal(await clearCalendar.isVisible(), false);
    await assertFocused(calendarFile);
    await assertSavedCalendarCopy();
  };
  page.on('request', observeCalendar);
  try {
    await loadCalendar('Synthetic discardable private preview', '20270312');
    assert.equal(await replaceCalendar.isEnabled(), true);
    await clearCalendar.press('Enter');
    await assertClearedPreview();

    // Hold the exact local File read after its bytes became available.
    await page.evaluate(() => {
      const originalRead = File.prototype.arrayBuffer;
      const descriptor = Object.getOwnPropertyDescriptor(File.prototype, 'arrayBuffer');
      File.prototype.arrayBuffer = async function () {
        if (this.name !== 'synthetic-held-preview.ics') return originalRead.call(this);
        const bytes = await originalRead.call(this);
        await new Promise(resolve => { window.releaseCalendarPreviewRead = resolve; });
        if (descriptor) Object.defineProperty(File.prototype, 'arrayBuffer', descriptor);
        else Reflect.deleteProperty(File.prototype, 'arrayBuffer');
        return bytes;
      };
    });
    await calendarFile.setInputFiles({ name: 'synthetic-held-preview.ics', mimeType: 'text/calendar',
      buffer: calendarFixture('Synthetic stale hidden preview', '20270312') });
    await page.waitForFunction(() => typeof window.releaseCalendarPreviewRead === 'function');
    await calendar.getByText('Reading the file on this device…', { exact: true }).waitFor();
    await clearCalendar.press('Enter');
    await assertClearedPreview();
    await page.evaluate(async () => {
      window.releaseCalendarPreviewRead();
      delete window.releaseCalendarPreviewRead;
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    await assertClearedPreview();
    assert.deepEqual(calendarRequests, [], 'Reading or clearing local calendar previews must not make requests.');
  } finally {
    page.off('request', observeCalendar);
  }
  await page.reload();
  await assertSavedCalendarCopy();
  assert.equal(await calendarPreview.textContent(), '');
  assert.equal(await calendarFile.inputValue(), '');
  console.log('Browser calendar previews: clear confirmed, withheld read ignored, saved copy retained and no upload.');
  await calendarFile.setInputFiles({ name: 'invalid.ics', mimeType: 'text/calendar', buffer: Buffer.from('not a calendar') });
  assert.equal(await calendar.getByRole('button', { name: 'Replace saved calendar' }).isDisabled(), true);
  await savedCalendar.getByText('Synthetic calendar import', { exact: false }).waitFor();
  await loadCalendar('Replacement calendar import', '20270312');
  await calendar.getByRole('button', { name: 'Replace saved calendar' }).click();
  await savedCalendar.getByText('Replacement calendar import', { exact: false }).waitFor();
  assert.equal(await savedCalendar.locator('li').count(), 1);

  const hours = page.getByRole('form', { name: 'Preferred study hours' });
  const start = hours.getByLabel('Start time');
  const end = hours.getByLabel('End time');
  const saveHours = hours.getByRole('button', { name: 'Save study hours' });
  const clearHours = hours.getByRole('button', { name: 'Clear study hours' });
  const slot = page.getByRole('region', { name: 'Find a study slot' });
  const slotStatus = page.locator('#study-slot-status');
  const slotDuration = slot.getByLabel('Duration (minutes)');
  const slotDate = slot.getByLabel('By date (optional)');
  const findSlot = slot.getByRole('button', { name: 'Find slot' });
  const useSlot = slot.getByRole('button', { name: 'Use these times' });
  const agenda = page.getByRole('region', { name: 'Next 7 days', exact: true });
  const refreshPreferred = agenda.getByRole('button', { name: 'Refresh preferred time estimates' });
  const preferredStatus = agenda.locator('#weekly-preferred-status');
  const agendaDay = date => agenda.locator('section').filter({ has: page.locator('time[datetime="' + date + '"]') });
  const estimate = minutes => 'Unallocated preferred time: ' + minutes + ' wall-clock minutes.';
  await slot.getByText('Save preferred study hours above to search for a slot.', { exact: true }).waitFor();
  assert.equal(await findSlot.isDisabled(), true);
  await agenda.getByText('Save preferred study hours to see unallocated time.', { exact: true }).waitFor();
  assert.equal(await agenda.getByRole('button', { name: 'Refresh agenda dates', exact: true }).isEnabled(), true);
  const hourRequests = [];
  const trackHours = (request) => hourRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  await start.fill('16:15');
  await end.fill('18:30');
  page.on('request', trackHours);
  await saveHours.click();
  await hours.getByText('Preferred study hours saved in this browser.').waitFor();
  await agendaDay('2027-03-10').getByText(estimate(0), { exact: true }).waitFor();
  await agendaDay('2027-03-12').getByText(estimate(135), { exact: true }).waitFor();
  await start.fill('22:30');
  await end.fill('08:30');
  await saveHours.click();
  await hours.getByText('Choose a start time before the end time on the same day.').waitFor();
  page.off('request', trackHours);
  assert.deepEqual(hourRequests, [], 'Saving or rejecting preferred hours must not make requests.');
  await page.reload();
  await page.locator('#study-hours-clear:not([disabled])').waitFor();
  assert.equal(await start.inputValue(), '16:15');
  assert.equal(await end.inputValue(), '18:30');

  const blocks = page.getByRole('region', { name: 'Study blocks on this browser' });
  const warnings = blocks.locator('.study-block-warning');
  const blockForm = blocks.getByRole('form', { name: 'Add a study block' });
  const blockRequests = [];
  const trackBlocks = (request) => blockRequests.push(request.method() + ' ' + new URL(request.url()).pathname);
  const collectBlock = async (title, date, start, end, message) => {
    await blockForm.getByLabel('Block title').fill(title);
    await blockForm.getByLabel('Block date').fill(date);
    await blockForm.getByLabel('Block start').fill(start);
    await blockForm.getByLabel('Block end').fill(end);
    await blockForm.getByRole('button', { name: 'Add study block' }).click();
    await blocks.getByText(message, { exact: true }).waitFor();
  };
  await blocks.getByText('No study blocks saved in this browser.').waitFor();
  page.on('request', trackBlocks);
  const firstBlock = 'Synthetic reading <plain>';
  const adjacentBlock = 'Synthetic adjacent';
  const overlapBlock = 'Synthetic overlapping';
  const validSave = 'Study block saved in this browser.';
  await collectBlock(firstBlock, '2027-03-12', '16:00', '17:00', validSave);
  await collectBlock(adjacentBlock, '2027-03-12', '17:00', '18:00', validSave);
  assert.equal(await warnings.count(), 0);
  await collectBlock(overlapBlock, '2027-03-12', '16:20', '16:40', 'Study block saved with an overlap.');
  const overlapWarnings = [`Overlaps ${overlapBlock}`, `Overlaps ${firstBlock}`];
  assert.deepEqual(await warnings.allTextContents(), overlapWarnings);
  await collectBlock('Synthetic invalid', '2027-03-12', '21:00', '08:00',
    'Choose a start time before the end time on the same day.');
  assert.equal(await blocks.locator('#study-block-list li').count(), 3);
  page.off('request', trackBlocks);
  assert.deepEqual(blockRequests, [], 'Saving or rejecting study blocks must not make requests.');
  await page.reload();
  await warnings.first().waitFor();
  assert.deepEqual(await warnings.allTextContents(), overlapWarnings);

  const agendaDates = agenda.locator('h4 time');
  await agendaDates.first().waitFor();
  assert.deepEqual(await agendaDates.evaluateAll(dates => dates.map(date => date.dateTime)),
    ['2027-03-10', '2027-03-11', '2027-03-12', '2027-03-13', '2027-03-14', '2027-03-15', '2027-03-16']);
  const agendaFriday = agendaDay('2027-03-12');
  await agendaFriday.getByText(estimate(30), { exact: true }).waitFor();
  await agendaDay('2027-03-11').getByText(estimate(135), { exact: true }).waitFor();
  assert.deepEqual(await agendaFriday.getByRole('listitem').allTextContents(), [
    `Study block: 16:00–17:00 · ${firstBlock}`,
    `Study block: 16:20–16:40 · ${overlapBlock}`,
    `Study block: 17:00–18:00 · ${adjacentBlock}`,
  ]);
  const subjects = page.getByRole('region', { name: 'Subjects', exact: true });
  const subjectList = subjects.locator('#subjects-summary');
  const subjectsNewDeadline = subjects.getByRole('button', { name: 'Go to the new deadline form', exact: true });
  const subjectsActiveOnly = subjects.getByRole('checkbox', { name: 'Only show subjects with active deadlines', exact: true });
  const subjectRow = label => subjectList.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: label, exact: true }),
  });
  const counts = (due, later, snoozed, completed) =>
    'Due today or overdue: ' + due + ' · Upcoming: ' + later + ' · Snoozed: ' + snoozed + ' · Completed: ' + completed;
  assert.equal(await page.getByRole('link', { name: 'Subjects', exact: true }).getAttribute('href'), '#subjects');

  const weeklyTitle = 'Synthetic weekly deadline <plain>';
  const weeklyDraft = page.locator('#draft-form');
  await weeklyDraft.getByLabel('Title').fill(weeklyTitle);
  await weeklyDraft.getByLabel('Subject (optional)').fill('Literature');
  await weeklyDraft.getByLabel('Due date').fill('2027-03-12');
  page.on('request', trackBlocks);
  await weeklyDraft.getByRole('button', { name: 'Add draft' }).click();
  const agendaDeadline = agendaFriday.getByText(`Manual deadline: ${weeklyTitle} · Literature`, { exact: true });
  await agendaDeadline.waitFor();
  await subjectRow('Subject: Literature').getByText(counts(0, 1, 0, 0), { exact: true }).waitFor();
  assert.equal(await subjectRow('Subject: Literature').locator('time').getAttribute('datetime'), '2027-03-12');
  assert.equal(await agendaFriday.locator('plain').count(), 0);
  await page.getByRole('button', { name: `Mark done: ${weeklyTitle}` }).click();
  await agendaDeadline.waitFor({ state: 'detached' });
  await subjectRow('Subject: Literature').getByText(counts(0, 0, 0, 1), { exact: true }).waitFor();
  assert.equal(await subjectRow('Subject: Literature').locator('time').count(), 0);
  assert.equal(await subjectsNewDeadline.isVisible(), false, 'Completed-only is not an empty planner.');
  await subjectsActiveOnly.press('Space');
  await subjects.getByText('No subjects have active deadlines in this browser.', { exact: true }).waitFor();
  assert.equal(await subjectList.getByRole('listitem').count(), 0);
  assert.equal(await subjectsNewDeadline.isVisible(), false, 'Filtered-empty is not an empty planner.');
  await subjectsActiveOnly.press('Space');
  await subjectRow('Subject: Literature').getByText(counts(0, 0, 0, 1), { exact: true }).waitFor();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: `Remove: ${weeklyTitle}` }).click();
  await page.getByText('Draft removed from this browser.').waitFor();
  page.off('request', trackBlocks);
  assert.deepEqual(blockRequests, [], 'Updating the local agenda must not make network requests.');

  const manualSubject = 'No subject assigned <plain>';
  const lookalikeSubject = 'No subject assigned';
  const namedTitle = 'Synthetic named deadline';
  const lookalikeTitle = 'Synthetic literal subject deadline';
  const unassignedTitle = 'Synthetic unassigned deadline';
  const addLocalDraft = async (name, subject) => {
    await weeklyDraft.getByLabel('Title').fill(name);
    await weeklyDraft.getByLabel('Subject (optional)').fill(subject);
    await weeklyDraft.getByLabel('Due date').fill('2027-03-12');
    await weeklyDraft.getByRole('button', { name: 'Add draft' }).click();
    await page.locator('#draft-groups').getByText(`${name} · Due 2027-03-12${subject ? ` · ${subject}` : ''}`, { exact: true }).waitFor();
  };
  await addLocalDraft(namedTitle, manualSubject);
  await addLocalDraft(lookalikeTitle, lookalikeSubject);
  await addLocalDraft(unassignedTitle, '');
  const otherAgendaSubject = 'Synthetic agenda duplicate subject';
  await addLocalDraft(namedTitle, otherAgendaSubject);

  const agendaSubject = agenda.getByLabel('Manual deadlines by subject', { exact: true });
  const agendaSubjectStatus = agenda.locator('#weekly-agenda-subject-status');
  const beforeFilter = await agendaFriday.getByRole('listitem').allTextContents();
  const beforeEstimate = await preferredStatus.textContent();
  const agendaFilterRequests = [];
  const observeAgendaFilter = request => agendaFilterRequests.push(request.method());
  const filterViewport = page.viewportSize();
  const storageFilterProbe = await page.evaluateHandle(() => {
    const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
    let uses = 0;
    IDBFactory.prototype.open = function (...args) { uses++; return open.apply(this, args); };
    IDBDatabase.prototype.transaction = function (...args) { uses++; return transaction.apply(this, args); };
    return { count: () => uses, restore: () => {
      IDBFactory.prototype.open = open;
      IDBDatabase.prototype.transaction = transaction;
    } };
  });
  page.on('request', observeAgendaFilter);
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    await agendaSubject.focus();
    await agendaSubject.press('ArrowDown');
    await agendaSubjectStatus.getByText('Showing 1 matching manual deadline in the next 7 days.', { exact: true }).waitFor();
    assert.equal(await agendaSubject.inputValue(), 'unassigned');
    await assertFocused(agendaSubject);
    assert.deepEqual(await agendaFriday.getByRole('listitem').allTextContents(),
      beforeFilter.filter(line => !line.includes(namedTitle) && !line.includes(lookalikeTitle)));
    await agendaSubject.selectOption({ label: 'Subject: ' + lookalikeSubject });
    assert.deepEqual(await agendaFriday.getByRole('listitem').allTextContents(),
      beforeFilter.filter(line => !line.includes(namedTitle) && !line.includes(unassignedTitle)));
    assert.equal(await agendaFriday.getByText(estimate(30), { exact: true }).count(), 1);
    assert.equal(await preferredStatus.textContent(), beforeEstimate);
    assert.equal(await page.locator('#draft-groups').getByText(unassignedTitle, { exact: false }).count(), 1);
    await assertNarrowOwnerReflow(page, [agenda]);
    await agendaSubject.press('Home');
    assert.equal(await agendaSubject.inputValue(), 'all');
    assert.deepEqual(await agendaFriday.getByRole('listitem').allTextContents(), beforeFilter);
    const agendaJump = agendaFriday.getByRole('button', {
      name: `Manual deadline: ${namedTitle} · ${otherAgendaSubject} · Find in manual planner`, exact: true,
    });
    const jumpStatus = agenda.locator('#weekly-agenda-navigation-status');
    const manualRows = page.locator('#draft-groups');
    const destination = manualRows.getByText(`${namedTitle} · Due 2027-03-12 · ${otherAgendaSubject}`, { exact: true });
    const topicFilter = page.getByLabel('Filter by subject');
    const literalSearch = page.getByLabel('Search manual deadlines');
    const draftTitle = weeklyDraft.getByLabel('Title');
    await draftTitle.fill('Synthetic unsaved agenda navigation draft');
    await agendaJump.press('Enter');
    await assertFocused(destination);
    assert.equal(await page.locator('#draft-edit-form').isVisible(), false);
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved agenda navigation draft');
    const jumpBox = await agendaJump.boundingBox();
    assert.ok(jumpBox && jumpBox.x >= 0 && jumpBox.x + jumpBox.width <= 320);
    await topicFilter.selectOption(manualSubject);
    await agendaJump.press('Enter');
    await assertFocused(agendaJump);
    assert.equal(await jumpStatus.textContent(), 'This deadline is hidden by your manual planner filters or search.');
    assert.equal(await topicFilter.inputValue(), manualSubject);
    await topicFilter.selectOption({ label: 'All subjects' });
    await literalSearch.fill('no matching manual deadline');
    await agendaJump.press('Enter');
    await assertFocused(agendaJump);
    assert.equal(await jumpStatus.textContent(), 'This deadline is hidden by your manual planner filters or search.');
    assert.equal(await literalSearch.inputValue(), 'no matching manual deadline');
    await page.getByRole('button', { name: 'Clear deadline search', exact: true }).press('Enter');

    const duplicateRow = manualRows.getByRole('listitem').filter({ hasText: otherAgendaSubject });
    await duplicateRow.getByRole('button', { name: `Edit: ${namedTitle}`, exact: true }).press('Enter');
    const editor = page.getByRole('form', { name: 'Edit a manual deadline', exact: true });
    const editedTitle = editor.getByLabel('Title', { exact: true });
    await editedTitle.fill('Synthetic unfinished deadline edit');
    await agendaJump.press('Enter');
    await assertFocused(agendaJump);
    assert.equal(await jumpStatus.textContent(), 'Finish what you are doing in the manual planner before finding a deadline.');
    assert.equal(await editedTitle.inputValue(), 'Synthetic unfinished deadline edit');
    await editor.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');

    const staleJump = await agendaJump.elementHandle();
    assert.ok(staleJump);
    await agendaSubject.selectOption({ label: 'Subject: ' + lookalikeSubject });
    await agendaSubject.focus();
    await staleJump.evaluate(button => button.click());
    await assertFocused(agendaSubject);
    assert.equal(await jumpStatus.textContent(), '');
    await staleJump.dispose();
    await agendaSubject.press('Home');
    await agendaJump.press('Enter');
    await assertFocused(destination);
    assert.equal(await jumpStatus.textContent(), '');
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved agenda navigation draft');

    await context.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    const plannedDay = agendaFriday.getByRole('button', { name: 'Plan a study block for 2027-03-12', exact: true });
    const emptyDay = agendaDay('2027-03-13');
    await emptyDay.getByText('Nothing planned.', { exact: true }).waitFor();
    const emptyDayPlan = emptyDay.getByRole('button', { name: 'Plan a study block for 2027-03-13', exact: true });
    const blockForm = page.getByRole('form', { name: 'Add a study block', exact: true });
    const blockName = blockForm.getByLabel('Block title', { exact: true });
    const blockDay = blockForm.getByLabel('Block date', { exact: true });
    const blockStart = blockForm.getByLabel('Block start', { exact: true });
    const blockEnd = blockForm.getByLabel('Block end', { exact: true });
    const blockValues = () => Promise.all([blockName.inputValue(), blockDay.inputValue(), blockStart.inputValue(), blockEnd.inputValue()]);
    const savedRows = await page.locator('#study-block-list li').allTextContents();
    const blankDay = await blockDay.inputValue();
    assert.deepEqual(await blockValues(), ['', blankDay, '', '']);
    await emptyDayPlan.press('Enter');
    await assertFocused(blockName);
    assert.deepEqual(await blockValues(), ['', '2027-03-13', '', '']);
    await jumpStatus.getByText('Date copied to the blank study block form. Nothing was added.', { exact: true }).waitFor();
    await blockName.fill('Synthetic unfinished study block');
    await plannedDay.press('Enter');
    await assertFocused(plannedDay);
    assert.equal(await jumpStatus.textContent(), 'Finish or clear your study block draft first. Nothing was changed.');
    assert.deepEqual(await blockValues(), ['Synthetic unfinished study block', '2027-03-13', '', '']);
    await blockName.fill('');
    await blockDay.fill(blankDay);
    const currentClock = await page.evaluate(() => Date.now());
    await page.clock.setFixedTime(new Date('2027-03-11T00:01:00Z'));
    await plannedDay.press('Enter');
    await assertFocused(plannedDay);
    assert.equal(await jumpStatus.textContent(), 'The local date changed. Switch away and back to refresh the agenda.');
    assert.deepEqual(await blockValues(), ['', blankDay, '', '']);
    await page.clock.setFixedTime(new Date(currentClock));
    const detachedDay = await plannedDay.elementHandle();
    assert.ok(detachedDay);
    await agendaSubject.selectOption({ label: 'Subject: ' + lookalikeSubject });
    await agendaSubject.focus();
    await detachedDay.evaluate(button => button.click());
    await detachedDay.dispose();
    await assertFocused(agendaSubject);
    assert.equal(await jumpStatus.textContent(), '');
    assert.deepEqual(await blockValues(), ['', blankDay, '', '']);
    await agendaSubject.press('Home');
    await plannedDay.press('Enter');
    await assertFocused(blockName);
    assert.deepEqual(await blockValues(), ['', '2027-03-12', '', '']);
    const plannedBox = await plannedDay.boundingBox();
    assert.ok(plannedBox && plannedBox.x >= 0 && plannedBox.x + plannedBox.width <= 320);
    assert.deepEqual(await page.locator('#study-block-list li').allTextContents(), savedRows);
    await blockDay.fill(blankDay);
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved agenda navigation draft');
    await draftTitle.fill('');
    assert.equal(await storageFilterProbe.evaluate(probe => probe.count()), 0);
    assert.deepEqual(agendaFilterRequests, []);
  } finally {
    page.off('request', observeAgendaFilter);
    await context.setOffline(false);
    await storageFilterProbe.evaluate(probe => probe.restore());
    await storageFilterProbe.dispose();
    if (filterViewport) await page.setViewportSize(filterViewport);
  }
  const duplicateAgendaRow = page.locator('#draft-groups').getByRole('listitem').filter({ hasText: otherAgendaSubject });
  page.once('dialog', dialog => dialog.accept());
  await duplicateAgendaRow.getByRole('button', { name: `Remove: ${namedTitle}`, exact: true }).press('Enter');
  await duplicateAgendaRow.waitFor({ state: 'detached' });
  console.log('Browser weekly manual agenda: exact-row navigation and offline keyboard date-only prefill, stale/dirty safeguards, no HTTP/IDB.');

  for (const title of [namedTitle, unassignedTitle]) {
    await page.getByRole('button', { name: 'Mark done: ' + title, exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Reopen: ' + title, exact: true }).waitFor();
  }

  const snoozedSubject = 'Synthetic snoozed subject';
  const snoozedSubjectTitle = 'Synthetic snoozed subject deadline';
  await addLocalDraft(snoozedSubjectTitle, snoozedSubject);
  await page.getByRole('button', { name: 'Snooze until tomorrow: ' + snoozedSubjectTitle, exact: true }).press('Enter');
  await subjectRow('Subject: ' + snoozedSubject).getByText(counts(0, 0, 1, 0), { exact: true }).waitFor();
  const namedSubject = subjectRow('Subject: ' + manualSubject);
  const exactLookalike = subjectRow('Subject: ' + lookalikeSubject);
  const withoutSubject = subjectRow('No subject assigned');
  await namedSubject.waitFor();
  await exactLookalike.waitFor();
  await withoutSubject.waitFor();
  assert.equal(await subjectList.getByRole('listitem').count(), 4);
  assert.equal(await subjectList.locator('plain').count(), 0);
  const subjectFilter = page.getByLabel('Filter by subject');
  const subjectListRows = page.locator('#draft-groups');
  const cleanupButton = page.locator('#draft-cleanup-review');
  const renamePanel = page.locator('#subject-rename-form');
  const keepDraft = weeklyDraft.getByLabel('Title');
  await keepDraft.fill('Synthetic unsaved Subjects input');
  const subjectsRequests = [];
  const observeSubjects = request => subjectsRequests.push(request.method());
  const subjectsViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 780 });
  let readScopedTransactions;
  try {
    readScopedTransactions = await page.evaluateHandle(() => {
      const tx = IDBDatabase.prototype.transaction;
      const open = IDBFactory.prototype.open;
      let count = 0;
      IDBDatabase.prototype.transaction = function (...args) { count++; return tx.apply(this, args); };
      IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
      return {
        count: () => count,
        restore: () => {
          IDBDatabase.prototype.transaction = tx;
          IDBFactory.prototype.open = open;
        },
      };
    });
    page.on('request', observeSubjects);
    const showSubjectCards = () => subjectList.evaluate(list => {
      const listBox = list.getBoundingClientRect(), style = getComputedStyle(list);
      const cards = [...list.children].map(card => {
        const box = card.getBoundingClientRect(), computed = getComputedStyle(card);
        return { left: box.left - listBox.left, width: box.width, radius: computed.borderTopLeftRadius,
          fill: computed.backgroundColor, fits: card.scrollWidth <= card.clientWidth };
      });
      return { listWidth: listBox.width, columns: style.gridTemplateColumns.split(' ').length, cards };
    });
    await page.setViewportSize({ width: 1360, height: 900 });
    const desktopSubjects = await showSubjectCards();
    assert.equal(desktopSubjects.columns, 3);
    assert.deepEqual(desktopSubjects.cards.slice(0, 3).map(card => card.left), [0, 344, 688]);
    assert.ok(desktopSubjects.cards.every(card => card.width === 330 && card.radius === '8px' && card.fits));
    await page.setViewportSize({ width: 320, height: 780 });
    await page.emulateMedia({ colorScheme: 'dark' });
    const mobileSubjects = await showSubjectCards();
    assert.equal(mobileSubjects.columns, 1);
    assert.ok(mobileSubjects.cards.every(card => card.left === 0 && card.width === mobileSubjects.listWidth &&
      card.radius === '8px' && card.fill === 'rgb(27, 32, 41)' && card.fits));
    await assertNarrowOwnerReflow(page, [subjects, subjectList]);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
    await assertFocused(subjects);
    await page.keyboard.press('Tab');
    await assertFocused(subjectsActiveOnly);
    assert.equal(await subjectsActiveOnly.isChecked(), false);
    const oldUnassigned = await withoutSubject.getByRole('button', { name: 'Show unassigned deadlines', exact: true }).elementHandle();
    assert.ok(oldUnassigned);
    const beforeScope = await subjectFilter.inputValue();
    const beforeAgenda = await agendaSubject.inputValue();
    await subjectsActiveOnly.press('Space');
    await subjects.getByText('Showing 1 of 4 subject groups with active deadlines.', { exact: true }).waitFor();
    assert.equal(await subjectsActiveOnly.isChecked(), true);
    await assertFocused(subjectsActiveOnly);
    assert.deepEqual(await subjectList.getByRole('heading').allTextContents(), ['Subject: ' + lookalikeSubject]);
    await assertNarrowOwnerReflow(page, [subjects, subjectList]);
    await oldUnassigned.evaluate(button => button.click());
    await oldUnassigned.dispose();
    await assertFocused(subjectsActiveOnly);
    assert.equal(await subjectFilter.inputValue(), beforeScope);
    assert.equal(await agendaSubject.inputValue(), beforeAgenda);
    assert.equal(await keepDraft.inputValue(), 'Synthetic unsaved Subjects input');
    await subjectsActiveOnly.press('Space');
    await withoutSubject.waitFor();
    assert.equal(await subjectList.getByRole('listitem').count(), 4);

    await namedSubject.getByRole('button', { name: 'Show deadlines for subject: ' + manualSubject, exact: true }).click();
    await assertFocused(subjectFilter);
    assert.equal(await subjectFilter.inputValue(), manualSubject);
    assert.equal(await subjectListRows.getByText(unassignedTitle, { exact: false }).count(), 0);
    const staleNamedRow = await subjectListRows.getByRole('button', { name: 'Edit: ' + namedTitle, exact: true }).elementHandle();
    assert.ok(staleNamedRow);

    await exactLookalike.getByRole('button', { name: 'Show deadlines for subject: ' + lookalikeSubject, exact: true }).press('Enter');
    assert.equal(await subjectFilter.inputValue(), lookalikeSubject);
    assert.equal(await subjectListRows.getByText(lookalikeTitle, { exact: false }).count(), 1);
    assert.equal(await subjectListRows.getByText(unassignedTitle, { exact: false }).count(), 0);

    await subjectFilter.selectOption({ label: 'All subjects' });
    await cleanupButton.press('Enter');
    await assertFocused(page.locator('#draft-cleanup-cancel'));
    const staleCleanup = page.locator('#draft-cleanup-confirm');
    const unassignedAction = withoutSubject.getByRole('button', { name: 'Show unassigned deadlines', exact: true });
    const reviewedCleanup = await page.locator('#draft-cleanup').textContent();
    const beforeBlockedTransactions = await readScopedTransactions.evaluate(probe => probe.count());
    const beforeBlockedRequests = subjectsRequests.length;
    await unassignedAction.press('Enter');
    await assertFocused(unassignedAction);
    await subjects.getByText('Finish or cancel the open planner draft or review before opening a subject.',
      { exact: true }).waitFor();
    assert.equal(await subjectFilter.locator('option:checked').textContent(), 'All subjects');
    assert.equal(await keepDraft.inputValue(), 'Synthetic unsaved Subjects input');
    assert.equal(await staleCleanup.isVisible(), true);
    assert.equal(await page.locator('#draft-cleanup').textContent(), reviewedCleanup);
    assert.equal(await readScopedTransactions.evaluate(probe => probe.count()), beforeBlockedTransactions);
    assert.equal(subjectsRequests.length, beforeBlockedRequests);
    await page.locator('#draft-cleanup-cancel').press('Enter');
    await assertFocused(cleanupButton);
    await unassignedAction.press('Enter');
    await assertFocused(subjectFilter);
    assert.equal(await subjectFilter.locator('option:checked').textContent(), 'Unassigned deadlines only');
    await subjectListRows.getByText(unassignedTitle, { exact: false }).waitFor();
    assert.equal(await subjectListRows.locator('li').count(), 1);
    assert.equal(await subjectListRows.getByText(namedTitle, { exact: false }).count(), 0);
    assert.equal(await subjectListRows.getByText(lookalikeTitle, { exact: false }).count(), 0);
    assert.equal(await cleanupButton.isDisabled(), true);
    assert.equal(await renamePanel.isVisible(), false);
    assert.equal(await staleCleanup.isVisible(), false);
    await staleCleanup.dispatchEvent('click');
    await staleNamedRow.evaluate(button => button.dispatchEvent(new MouseEvent('click')));
    await staleNamedRow.dispose();
    assert.equal(await page.locator('#draft-edit-form').isVisible(), false);
    assert.equal(await keepDraft.inputValue(), 'Synthetic unsaved Subjects input');

    const search = page.getByRole('searchbox', { name: 'Search manual deadlines', exact: true });
    await search.fill(namedTitle);
    assert.equal(await subjectListRows.locator('li').count(), 0);
    await search.fill('UNASSIGNED');
    assert.equal(await subjectListRows.locator('li').count(), 1);
    assert.equal(await subjectListRows.getByText(unassignedTitle, { exact: false }).count(), 1);
    await search.fill('');
    await subjectsActiveOnly.press('Space');
    await subjects.getByText('Showing 1 of 4 subject groups with active deadlines.', { exact: true }).waitFor();
    assert.equal(await subjectFilter.locator('option:checked').textContent(), 'Unassigned deadlines only');
    assert.equal(await readScopedTransactions.evaluate(probe => probe.count()), 0);
    assert.deepEqual(subjectsRequests, [], 'Subjects selection, active filter, and search must not make network requests.');
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
    page.off('request', observeSubjects);
    if (readScopedTransactions) {
      await readScopedTransactions.evaluate(probe => probe.restore());
      await readScopedTransactions.dispose();
    }
    if (subjectsViewport) await page.setViewportSize(subjectsViewport);
  }

  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await assertOwnerPresentationCleared(page);
  assert.equal(await page.locator('#subjects-active-only').isVisible(), false);
  assert.equal(await page.locator('#subjects-active-only').isChecked(), false);
  assert.equal(await page.locator('#subjects-new-deadline').evaluate(button => button.hidden), true);
  assert.equal(await page.locator('#draft-subject-filter').inputValue(), '');
  await ownerToken.fill(token);
  const subjectRecovery = [canvasApi, goalApi, inboxApi, todayApi, activityApi].map(path =>
    page.waitForResponse(response => response.url() === origin + path && response.request().method() === 'GET')
      .then(async response => { assert.equal(await response.finished(), null); }));
  await Promise.all([...subjectRecovery, ownerToken.press('Enter')]);
  await subjectListRows.getByRole('button', { name: 'Reopen: ' + unassignedTitle, exact: true }).waitFor();
  assert.equal(await subjectFilter.inputValue(), '');
  assert.equal(await subjectListRows.getByRole('button', { name: 'Reopen: ' + namedTitle, exact: true }).count(), 1);
  assert.equal(await subjectListRows.getByText(lookalikeTitle, { exact: false }).count(), 1);
  assert.equal(await subjectsActiveOnly.isChecked(), false);
  assert.equal(await subjectList.getByRole('listitem').count(), 4);
  for (const draft of [namedTitle, lookalikeTitle, unassignedTitle, snoozedSubjectTitle]) {
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Remove: ' + draft, exact: true }).click();
    await subjectListRows.getByText(draft, { exact: false }).waitFor({ state: 'detached' });
  }
  await subjects.getByText('No manual deadlines saved in this browser.', { exact: true }).waitFor();
  assert.equal(await subjectsActiveOnly.isVisible(), false);
  assert.equal(await subjectsNewDeadline.isVisible(), true);
  console.log('Browser Subjects: active filter, exact unassigned and literal-named scopes, keyboard/focus, search, guarded bulk actions, zero I/O and lock reset passed.');

  const longestTitle = 'W'.repeat(160);
  const longestSubject = 'M'.repeat(60);
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 780 });
  try {
    await subjectsNewDeadline.waitFor();
    const emptyTitle = weeklyDraft.getByLabel('Title', { exact: true });
    const emptySubject = weeklyDraft.getByLabel('Subject (optional)', { exact: true });
    const emptyDue = weeklyDraft.getByLabel('Due date', { exact: true });
    const before = [await emptyTitle.inputValue(), await emptySubject.inputValue(), await emptyDue.inputValue()];
    await emptyTitle.fill('Synthetic unsaved title before opening Subjects');
    await emptySubject.fill('Synthetic unsaved subject');
    await emptyDue.fill('2027-03-14');
    const requests = [];
    const observe = request => requests.push(request.method());
    const browserStorage = await page.evaluateHandle(() => {
      const tx = IDBDatabase.prototype.transaction;
      const open = IDBFactory.prototype.open;
      let count = 0;
      IDBDatabase.prototype.transaction = function (...args) { count++; return tx.apply(this, args); };
      IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
      return {
        count: () => count,
        restore: () => {
          IDBDatabase.prototype.transaction = tx;
          IDBFactory.prototype.open = open;
        },
      };
    });
    page.on('request', observe);
    try {
      await page.getByRole('link', { name: 'Subjects', exact: true }).press('Enter');
      await assertFocused(subjects);
      await page.keyboard.press('Tab');
      await assertFocused(subjectsNewDeadline);
      await page.keyboard.press('Enter');
      await assertFocused(emptyTitle);
      assert.equal(await emptyTitle.inputValue(), 'Synthetic unsaved title before opening Subjects');
      assert.equal(await emptySubject.inputValue(), 'Synthetic unsaved subject');
      assert.equal(await emptyDue.inputValue(), '2027-03-14');
      assert.equal(await subjectList.getByRole('listitem').count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await browserStorage.evaluate(probe => probe.count()), 0);
      assert.deepEqual(requests, []);
    } finally {
      page.off('request', observe);
      await browserStorage.evaluate(probe => probe.restore());
      await browserStorage.dispose();
    }
    await emptyTitle.fill(before[0]);
    await emptySubject.fill(before[1]);
    await emptyDue.fill(before[2]);
    await addLocalDraft(longestTitle, longestSubject);
    await subjectsNewDeadline.waitFor({ state: 'hidden' });
    const heading = subjects.getByRole('heading', { name: 'Subject: ' + longestSubject, exact: true });
    const manualLine = 'Manual deadline: ' + longestTitle + ' · ' + longestSubject;
    const row = agenda.getByText(manualLine, { exact: true });
    await row.waitFor();
    assert.equal(await heading.textContent(), 'Subject: ' + longestSubject);
    assert.equal(await row.textContent(), manualLine);
    await assertNarrowOwnerReflow(page, [page.locator('#planner'), subjects, heading, agenda, row]);
    const baseFont = await page.evaluate(() => {
      const style = document.documentElement.style;
      const previous = style.fontSize;
      style.fontSize = '200%';
      return previous;
    });
    try {
      const card = subjectRow('Subject: ' + longestSubject);
      assert.equal(await card.getByRole('heading').textContent(), 'Subject: ' + longestSubject);
      assert.equal(await card.locator('time').getAttribute('datetime'), '2027-03-12');
      assert.equal(await card.getByRole('button', { name: 'Show deadlines for subject: ' + longestSubject, exact: true }).isVisible(), true);
      assert.equal(await card.evaluate(element => {
        const bounds = element.getBoundingClientRect(), style = getComputedStyle(element);
        return bounds.left >= 0 && bounds.right <= innerWidth && element.scrollWidth <= element.clientWidth &&
          style.overflowX === 'visible';
      }), true, 'The full maximum-length Subject card must wrap at 200% instead of clipping.');
    } finally {
      await page.evaluate(value => { document.documentElement.style.fontSize = value; }, baseFont);
    }
  } finally {
    await page.setViewportSize(desktopViewport);
  }
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Remove: ' + longestTitle, exact: true }).click();
  await subjects.getByText('No manual deadlines saved in this browser.', { exact: true }).waitFor();
  console.log('Browser manual views: full maximum-length title and subject reflow at 320px.');

  const title = 'Synthetic maths practice';
  const submit = page.getByRole('button', { name: 'Add draft' });
  await page.locator('#draft-form').getByLabel('Title').fill(title);
  await page.locator('#draft-form').getByLabel('Subject (optional)').fill('Maths');
  await page.locator('#draft-form').getByLabel('Due date').fill('2024-08-11');
  await submit.click();
  await page.locator('#draft-groups').getByRole('heading', { name: 'Due today or overdue', exact: true }).waitFor();
  assert.equal(await agenda.getByText(title, { exact: false }).count(), 0);
  const nextStudy = page.getByRole('region', { name: 'Next study action' });
  const nextStatus = nextStudy.locator('#next-study-status');
  const nextChecked = nextStudy.locator('time');
  const refreshNextStudy = nextStudy.getByRole('button', { name: 'Refresh suggestion' });
  const overdueSuggestion = `${title} · This is your oldest overdue manual deadline: 2024-08-11.`;
  await nextStudy.getByText(overdueSuggestion, { exact: true }).waitFor();
  await addLocalDraft(title, 'Synthetic different subject');
  await nextStudy.getByText(overdueSuggestion, { exact: true }).waitFor();
  const findDeadline = nextStudy.getByRole('button', { name: 'Find this deadline', exact: true });
  const findStatus = nextStudy.locator('#next-study-find-status');
  const todayRows = page.locator('#draft-groups');
  const targetText = `${title} · Due 2024-08-11 · Maths`;
  const target = todayRows.getByText(targetText, { exact: true });
  const matchingRow = todayRows.getByRole('listitem').filter({ hasText: targetText });
  const duplicateSubject = 'Synthetic different subject';
  const otherTodayRow = todayRows.getByRole('listitem').filter({ hasText: duplicateSubject });
  await otherTodayRow.waitFor();
  const findSubject = page.getByLabel('Filter by subject');
  const findSearch = page.getByLabel('Search manual deadlines');
  const draftInput = page.locator('#draft-form').getByLabel('Title');
  // The agenda fixture just took this active tab offline. Re-establish the
  // healthy layout before checking the exact ready-state first fold.
  await page.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
  await page.locator('#offline-local-help').waitFor();
  await page.getByRole('button', { name: 'Recheck Worker status', exact: true }).press('Enter');
  await page.getByText('Worker connected', { exact: true }).waitFor();
  assert.equal(await page.locator('#offline-local-help').isVisible(), false);
  const findViewport = page.viewportSize();
  const findRequests = [];
  const observeFind = request => findRequests.push(request.method());
  const findStorage = await page.evaluateHandle(() => {
    const open = IDBFactory.prototype.open;
    const tx = IDBDatabase.prototype.transaction;
    let count = 0;
    IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
    IDBDatabase.prototype.transaction = function (...args) { count++; return tx.apply(this, args); };
    return { count: () => count, restore: () => {
      IDBFactory.prototype.open = open;
      IDBDatabase.prototype.transaction = tx;
    } };
  });
  page.on('request', observeFind);
  try {
    const aboutSuggestion = nextStudy.locator('summary');
    await page.setViewportSize({ width: 1360, height: 1000 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const wideLayout = () => nextStudy.evaluate(section => {
      const box = element => element.getBoundingClientRect();
      const status = box(section.querySelector('#next-study-status'));
      const controls = box(section.querySelector('.desk-next-controls'));
      const refresh = box(section.querySelector('#next-study-refresh'));
      const about = box(section.querySelector('.desk-next-about summary'));
      const card = box(section.closest('.desk-action-panel'));
      const workspace = box(document.querySelector('.desk-workspace-cards'));
      const recent = box(document.querySelector('[aria-labelledby="desk-recent-checks-heading"]'));
      return { controlsBeside: controls.left >= status.right, secondaryRow: about.top < refresh.bottom &&
          refresh.top < about.bottom, card: [card.top, card.height], workspaceHeight: workspace.height, recentTop: recent.top,
        controlWidths: [controls.width, refresh.width, about.width], font: getComputedStyle(section).fontFamily };
    });
    const assertWideDensity = layout => {
      assert.equal(layout.controlsBeside && layout.secondaryRow, true, JSON.stringify(layout));
      assert.ok(layout.card[0] >= 295 && layout.card[0] <= 310 && layout.card[1] <= 250 &&
        layout.workspaceHeight <= 180 && layout.recentTop <= 825, JSON.stringify(layout));
    };
    const wide = await wideLayout();
    assertWideDensity(wide);
    const priorFont = await page.evaluate(() => {
      const style = document.documentElement.style;
      const previous = style.fontFamily;
      style.fontFamily = 'DejaVu Sans, system-ui, sans-serif';
      return previous;
    });
    try {
      await page.evaluate(() => document.fonts.ready);
      assertWideDensity(await wideLayout());
    } finally {
      await page.evaluate(font => { document.documentElement.style.fontFamily = font; }, priorFont);
    }
    await findDeadline.focus();
    await page.keyboard.press('Tab');
    await assertFocused(refreshNextStudy);
    await page.keyboard.press('Tab');
    await assertFocused(aboutSuggestion);
    await aboutSuggestion.press('Space');
    await nextChecked.waitFor();
    const openHeight = await nextStudy.evaluate(section => section.closest('.desk-action-panel').getBoundingClientRect().height);
    assert.ok(openHeight > wide.card[1], 'Opened explanatory content must stay in flow.');
    const rootSize = await page.evaluate(() => {
      const style = document.documentElement.style;
      const previous = style.fontSize;
      style.fontSize = '200%';
      return previous;
    });
    try {
      await nextStudy.getByText(overdueSuggestion, { exact: true }).waitFor();
      await nextStudy.getByText('Based only on manual deadlines and study blocks loaded in this browser, across all subjects.',
        { exact: true }).waitFor();
      assert.equal(await nextStudy.evaluate(section => section.clientWidth >= section.scrollWidth &&
        getComputedStyle(section).overflowX === 'visible' &&
        section.closest('.desk-action-panel').getBoundingClientRect().height > 250), true,
      'Large-text title, controls and opened guidance must wrap without clipping.');
    } finally {
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, rootSize);
    }
    await aboutSuggestion.press('Space');
    assert.equal(await nextChecked.isVisible(), false);

    await page.setViewportSize({ width: 320, height: 780 });
    assert.equal(await nextChecked.isVisible(), false);
    await aboutSuggestion.press('Space');
    await nextChecked.waitFor();
    assert.match(await nextChecked.textContent(), /^Checked /);
    await assertFocused(aboutSuggestion);
    await page.emulateMedia({ colorScheme: 'dark' });
    await assertNarrowOwnerReflow(page, [nextStudy, aboutSuggestion]);
    await aboutSuggestion.press('Space');
    assert.equal(await nextChecked.isVisible(), false);
    await page.emulateMedia({ colorScheme: 'light' });
    await draftInput.fill('Synthetic unsaved Today draft');
    await findDeadline.press('Enter');
    await assertFocused(target);
    await page.keyboard.press('Tab');
    await assertFocused(matchingRow.getByRole('button', { name: 'Edit: ' + title, exact: true }));
    await findSubject.selectOption(duplicateSubject);
    await findDeadline.press('Enter');
    await assertFocused(findDeadline);
    const masked = 'This deadline is hidden by your manual planner filters or search.';
    await findStatus.getByText(masked, { exact: true }).waitFor();
    assert.equal(await findSubject.inputValue(), duplicateSubject);
    assert.equal(await otherTodayRow.isVisible(), true);
    await findSubject.selectOption({ label: 'All subjects' });
    await findSearch.fill('Synthetic no matching deadline');
    await findDeadline.press('Enter');
    await assertFocused(findDeadline);
    await findStatus.getByText(masked, { exact: true }).waitFor();
    assert.equal(await findSearch.inputValue(), 'Synthetic no matching deadline');
    assert.equal(await draftInput.inputValue(), 'Synthetic unsaved Today draft');
    await assertNarrowOwnerReflow(page, [nextStudy, findStatus]);
    await page.getByRole('button', { name: 'Clear deadline search', exact: true }).press('Enter');
    await matchingRow.getByRole('button', { name: 'Edit: ' + title, exact: true }).press('Enter');
    const editor = page.locator('#draft-edit-form');
    const dirtyEdit = editor.getByLabel('Title', { exact: true });
    await dirtyEdit.fill('Synthetic unsaved Today edit');
    await findDeadline.press('Enter');
    await assertFocused(findDeadline);
    await findStatus.getByText('Finish what you are doing in the manual planner before finding a deadline.',
      { exact: true }).waitFor();
    assert.equal(await dirtyEdit.inputValue(), 'Synthetic unsaved Today edit');
    await editor.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');
    const staleTodayFind = await findDeadline.elementHandle();
    assert.ok(staleTodayFind);
    await refreshNextStudy.press('Enter');
    await staleTodayFind.evaluate(button => button.click());
    await staleTodayFind.dispose();
    await assertFocused(refreshNextStudy);
    assert.equal(await findStatus.textContent(), '');
    await findDeadline.press('Enter');
    await assertFocused(target);
    assert.equal(await draftInput.inputValue(), 'Synthetic unsaved Today draft');
    await draftInput.fill('');
    assert.equal(await findStorage.evaluate(probe => probe.count()), 0);
    assert.deepEqual(findRequests, []);
  } finally {
    page.off('request', observeFind);
    await findStorage.evaluate(probe => probe.restore());
    await findStorage.dispose();
    await page.emulateMedia({ colorScheme: 'light' });
    if (findViewport) await page.setViewportSize(findViewport);
  }
  page.once('dialog', dialog => dialog.accept());
  await otherTodayRow.getByRole('button', { name: 'Remove: ' + title, exact: true }).press('Enter');
  await otherTodayRow.waitFor({ state: 'detached' });
  console.log('Browser Today deadline Find: 320px keyboard exact row, filter refusal, preserved drafts, stale guard, zero HTTP/IDB.');

  await page.reload();
  await page.getByText(title, { exact: false }).first().waitFor();
  await page.getByLabel('Filter by subject').selectOption('Maths');
  // Leave the rendered button untouched across midnight.
  await page.clock.setFixedTime(new Date('2027-03-11T00:01:00Z'));
  await page.getByRole('button', { name: `Snooze until tomorrow: ${title}` }).click();
  await page.getByRole('heading', { name: 'Snoozed' }).waitFor();
  await page.getByText('Snoozed until 2027-03-12').waitFor();
  const maths = subjectRow('Subject: Maths');
  await maths.getByText(counts(0, 0, 1, 0), { exact: true }).waitFor();
  assert.equal(await maths.locator('time').count(), 0);
  await nextStudy.getByText(`${firstBlock} · This is your next timed plan: 2027-03-12, 16:00–17:00.`,
    { exact: true }).waitFor();
  assert.equal(await nextStatus.locator('plain').count(), 0);
  await page.clock.setFixedTime(new Date('2027-03-12T00:01:00Z'));
  // Exercise the handler used when the already-open document becomes visible.
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await page.locator('#draft-groups').getByRole('heading', { name: 'Due today or overdue', exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Snoozed' }).count(), 0);
  assert.equal(await agendaDates.first().getAttribute('datetime'), '2027-03-12');
  assert.equal(await agendaDates.last().getAttribute('datetime'), '2027-03-18');
  await maths.getByText(counts(1, 0, 0, 0), { exact: true }).waitFor();
  assert.equal(await maths.locator('time').getAttribute('datetime'), '2024-08-11');
  await nextStudy.getByText(overdueSuggestion, { exact: true }).waitFor();
  await page.getByRole('button', { name: `Mark done: ${title}` }).click();
  await page.getByRole('heading', { name: 'Completed' }).waitFor();

  // Refresh a loaded snapshot, then update the same-day check on tab return without fetching.
  assert.equal(await nextChecked.getAttribute('datetime'), '2027-03-12T00:01');
  page.on('request', trackBlocks);
  await page.clock.setFixedTime(new Date('2027-03-12T16:25:00Z'));
  await refreshNextStudy.click();
  await nextStudy.getByText('Review your study blocks. More than one saved block is in progress now.',
    { exact: true }).waitFor();
  assert.equal(await nextChecked.getAttribute('datetime'), '2027-03-12T16:25');
  assert.equal(await nextStudy.getByRole('link', { name: 'Go to study blocks' }).getAttribute('href'), '#study-blocks');
  assert.equal(await findDeadline.count(), 0);
  await page.clock.setFixedTime(new Date('2027-03-12T17:00:00Z'));
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await nextStudy.getByText(`${adjacentBlock} · Your saved study block is in progress: 2027-03-12, 17:00–18:00.`,
    { exact: true }).waitFor();
  assert.equal(await nextChecked.getAttribute('datetime'), '2027-03-12T17:00');
  await page.clock.setFixedTime(new Date('2027-03-12T18:05:01Z'));
  await refreshPreferred.press('Enter');
  await agendaFriday.getByText(estimate(24), { exact: true }).waitFor();
  assert.equal(await preferredStatus.textContent(), 'Preferred time checked 2027-03-12 at 18:05 local time.');
  assert.equal(await nextChecked.getAttribute('datetime'), '2027-03-12T17:00');
  await page.clock.setFixedTime(new Date('2027-03-12T17:00:00Z'));
  await refreshPreferred.press('Enter');
  await agendaFriday.getByText(estimate(30), { exact: true }).waitFor();
  page.off('request', trackBlocks);
  assert.deepEqual(blockRequests, [], 'Rechecking the local suggestion must not make network requests.');

  const fit = '2027-03-12 · 18:00–18:30 local time. Checked 2027-03-12 at 17:00. Nothing was added.';
  page.on('request', trackBlocks);
  await slotDuration.fill('30');
  await slotDate.fill('2027-03-12');
  assert.equal(await slotStatus.textContent(), '');
  await findSlot.click();
  await slot.getByText(fit, { exact: true }).waitFor();
  assert.equal(await slot.getByRole('link', { name: 'Go to manual study blocks' }).getAttribute('href'), '#study-blocks');
  assert.equal(await blockForm.getByLabel('Block title').inputValue(), '');
  assert.equal(await blockForm.getByLabel('Block start').inputValue(), '');
  assert.equal(await blockForm.getByLabel('Block end').inputValue(), '');
  assert.equal(await blocks.locator('#study-block-list li').count(), 3);
  await slotDuration.fill('31');
  assert.equal(await slotStatus.textContent(), '');
  await findSlot.click();
  await slot.getByText('No slot fits your saved hours, study blocks and selected dates in the next seven days.',
    { exact: true }).waitFor();
  assert.equal(await useSlot.isVisible(), false);
  await slotDuration.fill('30');
  await findSlot.click();
  await slot.getByText(fit, { exact: true }).waitFor();

  const blockTitle = blockForm.getByLabel('Block title');
  const blockDay = blockForm.getByLabel('Block date');
  const blockStart = blockForm.getByLabel('Block start');
  const blockEnd = blockForm.getByLabel('Block end');
  const savedBlockRows = blocks.locator('#study-block-list li');
  const initialBlockDay = await blockDay.inputValue();
  await page.clock.setFixedTime(new Date('2027-03-12T18:01:00Z'));
  await useSlot.press('Enter');
  await slot.getByText('This suggestion is no longer current. Find a slot again. Nothing was added.',
    { exact: true }).waitFor();
  assert.equal(await useSlot.isVisible(), false);
  assert.equal(await blockDay.inputValue(), initialBlockDay);
  assert.equal(await blockStart.inputValue(), '');
  assert.equal(await blockEnd.inputValue(), '');
  assert.equal(await savedBlockRows.count(), 3);
  await page.clock.setFixedTime(new Date('2027-03-12T17:00:00Z'));

  await findSlot.click();
  await slot.getByText(fit, { exact: true }).waitFor();
  await blockTitle.fill('Unsaved manual block');
  await blockDay.fill('2027-03-14');
  await blockEnd.fill('13:00');
  await useSlot.press('Enter');
  await slot.getByText('Your manual form already has unsaved changes. Nothing was changed. Finish or clear it, then find a slot again.',
    { exact: true }).waitFor();
  assert.equal(await useSlot.isVisible(), false);
  assert.equal(await blockTitle.inputValue(), 'Unsaved manual block');
  assert.equal(await blockDay.inputValue(), '2027-03-14');
  assert.equal(await blockStart.inputValue(), '');
  assert.equal(await blockEnd.inputValue(), '13:00');
  assert.equal(await savedBlockRows.count(), 3);

  await blockTitle.fill('');
  await blockDay.fill(initialBlockDay);
  await blockEnd.fill('');
  await findSlot.click();
  await slot.getByText(fit, { exact: true }).waitFor();
  await useSlot.press('Enter');
  await slot.getByText('Times copied to the manual form. Nothing was added.', { exact: true }).waitFor();
  assert.equal(await blockTitle.evaluate(element => document.activeElement === element), true);
  assert.equal(await blockTitle.inputValue(), '');
  assert.equal(await blockDay.inputValue(), '2027-03-12');
  assert.equal(await blockStart.inputValue(), '18:00');
  assert.equal(await blockEnd.inputValue(), '18:30');
  assert.equal(await savedBlockRows.count(), 3);

  await blockTitle.fill('Synthetic reviewed slot');
  await blockForm.getByRole('button', { name: 'Add study block' }).press('Enter');
  const addedSlot = blocks.getByText('Synthetic reviewed slot · 2027-03-12 · 18:00–18:30', { exact: true });
  await addedSlot.waitFor();
  assert.equal(await savedBlockRows.count(), 4);
  page.once('dialog', dialog => dialog.accept());
  await blocks.getByRole('button', { name: 'Remove study block: Synthetic reviewed slot · 2027-03-12 · 18:00–18:30',
    exact: true }).click();
  await addedSlot.waitFor({ state: 'detached' });

  // Leave an unsaved transfer open for the real sign-out privacy check below.
  await findSlot.click();
  await slot.getByText(fit, { exact: true }).waitFor();
  await useSlot.press('Enter');
  assert.equal(await blockStart.inputValue(), '18:00');
  assert.equal(await blockEnd.inputValue(), '18:30');
  assert.equal(await savedBlockRows.count(), 3);
  page.off('request', trackBlocks);
  assert.deepEqual(blockRequests, [], 'Finding, reviewing or explicitly adding a local slot must not make requests.');

  // Hold one already-started goal read and one live sign-out response. The
  // response marker fires only after the browser has decoded the old body.
  let releaseOldGoal;
  const oldGoalHeld = new Promise(resolve => { releaseOldGoal = resolve; });
  let releaseSignOut;
  const signOutHeld = new Promise(resolve => { releaseSignOut = resolve; });
  await page.evaluate(() => {
    const readJSON = Response.prototype.json;
    Response.prototype.json = async function () {
      const data = await readJSON.call(this);
      if (this.headers.get('x-symind-old-goal-fixture') === '1') {
        Response.prototype.json = readJSON;
        requestAnimationFrame(() => { document.documentElement.dataset.oldGoalDecoded = 'yes'; });
      }
      return data;
    };
  });
  // Keep both handlers registered while their concurrent requests are held.
  // Expiring them on match can disable page interception after the first
  // completes, forwarding the second before its release gate.
  let capturedOldGoal = false;
  let capturedSignOut = false;
  await page.route(origin + goalApi, async route => {
    if (capturedOldGoal || route.request().method() !== 'GET') return route.fallback();
    capturedOldGoal = true;
    await oldGoalHeld;
    await route.fulfill({ status: 200, headers: { 'x-symind-old-goal-fixture': '1' }, json: {
      sourceReady: true, dispatchEnabled: false,
      goal: { localTime: '04:57', timeZone: 'Asia/Tokyo', status: 'active', nextRunAt: null },
    } });
  });
  await page.route(origin + '/api/owner/logout', async route => {
    if (capturedSignOut || route.request().method() !== 'POST') return route.fallback();
    capturedSignOut = true;
    await signOutHeld;
    await route.continue();
  });
  try {
    const oldGoalRequest = page.waitForRequest(req => req.url() === origin + goalApi && req.method() === 'GET');
    await page.evaluate(() => { document.dispatchEvent(new Event('symind-canvas-settings')); });
    await oldGoalRequest;
    const departure = page.waitForRequest(origin + '/api/owner/logout');
    await page.getByRole('button', { name: 'Sign out' }).press('Enter');
    await departure;
    await page.getByText(pendingSignOutMessage, { exact: true }).waitFor();
    await assertFocused(ownerHeading);
    assert.equal(await page.getByRole('button', { name: 'Sign out' }).isDisabled(), true);
    assert.equal(await page.locator('#owner-login').isVisible(), false);
    await assertOwnerPresentationCleared(page);

    releaseOldGoal();
    await page.locator('html[data-old-goal-decoded="yes"]').waitFor({ state: 'attached' });
    await assertOwnerPresentationCleared(page);
    assert.equal(await page.locator('#goal-time').inputValue(), '08:00');
    await page.getByText(pendingSignOutMessage, { exact: true }).waitFor();
  } finally {
    releaseOldGoal();
    releaseSignOut();
    // The main page has no other page routes. Let both handlers settle before
    // removing them; the existing context-level guard remains in place.
    await page.unrouteAll({ behavior: 'wait' });
  }
  await page.getByText('Signed out.').waitFor();
  await assertFocused(ownerHeading);
  await page.keyboard.press('Tab');
  await assertFocused(ownerToken);
  await assertOwnerPresentationCleared(page);
  assert.equal(await page.locator('#planner').isVisible(), false);
  assert.equal(await page.locator('#draft-groups').textContent(), '');
  assert.equal(await agenda.isVisible(), false);
  assert.equal(await page.locator('#weekly-agenda-days').textContent(), '');
  assert.equal(await page.locator('#weekly-preferred-status').textContent(), '');
  assert.equal(await page.locator('#weekly-preferred-refresh').isDisabled(), true);
  assert.equal(await subjects.isVisible(), false);
  assert.equal(await page.locator('#subjects-summary').textContent(), '');
  assert.equal(await page.locator('#subjects-status').textContent(), '');
  console.log('Browser Subjects: local grouping, text, dropdown navigation, rollover and sign-out clearing passed.');
  assert.equal(await nextStudy.isVisible(), false);
  assert.equal(await page.locator('#next-study-status').textContent(), '');
  assert.equal(await page.locator('#next-study-checked').textContent(), '');
  assert.equal(await page.locator('#next-study-checked').getAttribute('datetime'), null);
  assert.equal(await page.locator('#next-study-details').getAttribute('href'), null);
  assert.equal(await page.locator('#next-study-refresh').isDisabled(), true);
  console.log('Browser next study action: transparent priorities, no requests, and sign-out clearing passed.');
  assert.equal(await hours.isVisible(), false);
  assert.equal(await page.locator('#study-hours-form [name=start]').inputValue(), '');
  assert.equal(await page.locator('#study-hours-form [name=end]').inputValue(), '');
  assert.equal(await page.locator('#study-hours-status').textContent(), '');
  assert.equal(await slot.isVisible(), false);
  assert.equal(await slotStatus.textContent(), '');
  assert.equal(await page.locator('#study-slot-details').isVisible(), false);
  assert.equal(await page.locator('#study-slot-use').isVisible(), false);
  assert.equal(await blocks.isVisible(), false);
  assert.equal(await page.locator('#study-block-list').textContent(), '');
  assert.equal(await page.locator('#study-block-status').textContent(), '');
  assert.equal(await page.locator('#study-block-form [name=title]').inputValue(), '');
  assert.equal(await page.locator('#study-block-form [name=day]').inputValue(), '');
  assert.equal(await page.locator('#study-block-form [name=start]').inputValue(), '');
  assert.equal(await page.locator('#study-block-form [name=end]').inputValue(), '');
  assert.equal(await calendar.isVisible(), false);
  assert.equal(await savedCalendar.textContent(), '');
  assert.equal(await inbox.isVisible(), false);
  assert.equal(await activity.isVisible(), false);
  assert.equal(await activity.locator('#activity-items').textContent(), '');
  assert.equal((await context.request.get(origin + activityApi)).status(), 401);
  console.log('Browser Activity: recent quiet check, refresh and private sign-out passed.');
  assert.equal(await inbox.locator('#inbox-items').textContent(), '');
  assert.equal((await context.request.get(origin + inboxApi)).status(), 401);
  assert.equal((await context.request.get(origin + todayApi)).status(), 401);

  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await savedCalendar.getByText('Replacement calendar import', { exact: false }).waitFor();
  await page.locator('#draft-groups').getByText(title, { exact: false }).waitFor();
  await page.getByRole('heading', { name: 'Completed', exact: true }).waitFor();
  console.log('Browser owner lock: held success and stale goal response kept presentation cleared; explicit sign-in reopened saved records.');
  await page.locator('#study-hours-clear:not([disabled])').waitFor();
  assert.equal(await start.inputValue(), '16:15');
  assert.equal(await end.inputValue(), '18:30');
  await findSlot.click();
  await slot.getByText('2027-03-12 · 18:00–18:25 local time. Checked 2027-03-12 at 17:00. Nothing was added.',
    { exact: true }).waitFor();
  assert.equal(await slotDate.inputValue(), '');
  page.on('request', trackHours);
  await clearHours.click();
  await hours.getByText('Preferred study hours cleared from this browser.').waitFor();
  page.off('request', trackHours);
  assert.deepEqual(hourRequests, [], 'Clearing preferred hours must not make requests.');
  assert.equal(await clearHours.isDisabled(), true);
  await agenda.getByText('Save preferred study hours to see unallocated time.', { exact: true }).waitFor();
  assert.equal(await agenda.getByRole('button', { name: 'Refresh agenda dates', exact: true }).isEnabled(), true);
  assert.equal(await agenda.getByText(/Unallocated preferred time:/).count(), 0);
  await slot.getByText('Save preferred study hours above to search for a slot.', { exact: true }).waitFor();
  assert.equal(await findSlot.isDisabled(), true);
  assert.equal(await slot.getByRole('link', { name: 'Go to manual study blocks' }).isVisible(), false);
  console.log('Browser study slot: exact fit, reviewed prefill, dirty/stale protection, explicit Add and sign-out passed.');
  await warnings.first().waitFor();
  assert.deepEqual(await warnings.allTextContents(), overlapWarnings);
  const removeOverlap = blocks.getByRole('button', { name: /^Remove study block: Synthetic overlapping/ });
  page.on('request', trackBlocks);
  page.once('dialog', dialog => dialog.accept());
  await removeOverlap.click();
  await blocks.getByText('Study block removed from this browser.', { exact: true }).waitFor();
  page.off('request', trackBlocks);
  assert.deepEqual(blockRequests, [], 'Removing a study block must not make requests.');
  assert.equal(await warnings.count(), 0);
  assert.equal(await agenda.getByText(overlapBlock, { exact: false }).count(), 0);
  const removeCalendar = calendar.getByRole('button', { name: 'Remove saved calendar', exact: true });
  const removalCard = calendar.locator('#calendar-remove-review');
  const confirmCalendarRemoval = removalCard.getByRole('button', { name: 'Confirm removal' });
  const cancelCalendarRemoval = removalCard.getByRole('button', { name: 'Cancel removal' });
  const reviewedCalendarDate = await calendar.locator('#calendar-saved-meta time').getAttribute('datetime');
  assert.ok(reviewedCalendarDate);
  const removalRequests = [];
  const observeRemoval = request => removalRequests.push(request.method());
  page.on('request', observeRemoval);
  try {
    await loadCalendar('Synthetic preview retained during removal decisions', '20270313');
    await removeCalendar.press('Enter');
    await assertFocused(cancelCalendarRemoval);
    await cancelCalendarRemoval.press('Enter');
    await calendar.getByText('Removal canceled. Saved calendar unchanged.', { exact: true }).waitFor();
    assert.equal(await removalCard.isVisible(), false);
    await assertFocused(removeCalendar);
    await savedCalendar.getByText('Replacement calendar import', { exact: false }).waitFor();
    await calendarPreview.getByText('Synthetic preview retained during removal decisions', { exact: false }).waitFor();
    await removeCalendar.press('Enter');
    const calendarOtherTab = await context.newPage();
    try {
      await calendarOtherTab.clock.setFixedTime(new Date(reviewedCalendarDate));
      await calendarOtherTab.goto(origin);
      const otherSaved = calendarOtherTab.locator('#calendar-saved-items');
      await otherSaved.getByText('Replacement calendar import', { exact: false }).waitFor();
      await calendarOtherTab.getByLabel('Choose a calendar export').setInputFiles({ name: 'synthetic-other.ics',
        mimeType: 'text/calendar', buffer: calendarFixture('Synthetic newer copy saved by another tab', '20270314') });
      await calendarOtherTab.getByRole('button', { name: 'Replace saved calendar' }).click();
      await otherSaved.getByText('Synthetic newer copy saved by another tab', { exact: false }).waitFor();
      assert.equal(await calendarOtherTab.locator('#calendar-saved-meta time').getAttribute('datetime'), reviewedCalendarDate);
    } finally {
      await calendarOtherTab.close();
    }
    await confirmCalendarRemoval.press('Enter');
    await calendar.getByText('The saved calendar changed in another tab. This tab did not remove anything.',
      { exact: true }).waitFor();
    await savedCalendar.getByText('Synthetic newer copy saved by another tab', { exact: false }).waitFor();
    assert.equal(await removalCard.isVisible(), false);
    await calendarPreview.getByText('Synthetic preview retained during removal decisions', { exact: false }).waitFor();
    assert.deepEqual(removalRequests, [], 'Canceling or refusing stale removal must stay local.');
  } finally {
    page.off('request', observeRemoval);
  }

  await page.reload();
  await savedCalendar.getByText('Synthetic newer copy saved by another tab', { exact: false }).waitFor();
  await removeCalendar.press('Enter');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByText('Signed out.', { exact: true }).waitFor();
  assert.equal(await removalCard.isVisible(), false);
  await page.locator('#calendar-remove-confirm').dispatchEvent('click');
  await assertOwnerPresentationCleared(page);
  await page.getByLabel('Owner access token').fill(token);
  const calendarReopened = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
    const response = await page.waitForResponse(candidate =>
      candidate.url() === origin + path && candidate.request().method() === 'GET');
    assert.equal(response.status(), 200);
    assert.equal(await response.finished(), null);
  });
  await Promise.all([...calendarReopened, page.getByRole('button', { name: 'Sign in' }).click()]);
  await savedCalendar.getByText('Synthetic newer copy saved by another tab', { exact: false }).waitFor();
  assert.equal(await removalCard.isVisible(), false);
  page.on('request', observeRemoval);
  try {
    await loadCalendar('Synthetic preview kept after deleting saved copy', '20270315');
    await removeCalendar.press('Enter');
    await confirmCalendarRemoval.press('Enter');
    await calendar.getByText('Saved calendar removed.', { exact: true }).waitFor();
    assert.equal(await savedCalendar.textContent(), '');
    await calendarPreview.getByText('Synthetic preview kept after deleting saved copy', { exact: false }).waitFor();
    assert.deepEqual(removalRequests, [], 'Confirmed local removal must not send a request.');
  } finally {
    page.off('request', observeRemoval);
  }
  console.log('Browser calendar removal: cancel, same-timestamp stale tab, sign-out and explicit deletion passed.');
  await page.reload();
  await calendar.getByText('No calendar saved in this browser.').waitFor();
  assert.equal(await savedCalendar.textContent(), '');
  await page.locator('#study-hours-form fieldset:not([disabled])').waitFor();
  assert.equal(await start.inputValue(), '');
  assert.equal(await end.inputValue(), '');
  await blocks.getByText(firstBlock, { exact: false }).first().waitFor();
  assert.equal(await blocks.locator('#study-block-list li').count(), 2);
  assert.equal(await warnings.count(), 0);
  console.log('Browser weekly agenda: combined local records, date rollover, updates and sign-out clearing passed.');
  console.log('Browser study blocks: nonblocking overlap warnings, adjacent times, local persistence and privacy passed.');
  console.log('Browser preferred study hours: saved locally, invalid edit preserved, hidden at sign-out and explicitly cleared.');
  console.log('Browser calendar: preview without saving, local import, replacement, sign-out, and deletion passed.');
  await page.getByRole('heading', { name: 'Completed' }).waitFor();
  await page.getByRole('button', { name: `Reopen: ${title}` }).click();
  await page.locator('#draft-groups').getByRole('heading', { name: 'Due today or overdue', exact: true }).waitFor();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: `Remove: ${title}` }).click();
  await page.getByText('Draft removed from this browser.').waitFor();
  await page.reload();
  await page.getByText('No drafts yet.').waitFor();
  await page.getByText('No private feed is saved.').waitFor();
  await page.getByText('No Canvas feed connected. Add one in Connections.').waitFor();
  const syntheticFeed = 'https://symind-fixture.instructure.com/feeds/calendars/synthetic-only_123456.ics';
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: 'https://other.example.test' }, data: { action: 'save', url: syntheticFeed },
  })).status(), 403);
  assert.equal((await context.request.post(origin + canvasApi, {
    headers: { Origin: origin }, data: { action: 'save', url: syntheticFeed.replace('symind-fixture', 'other-fixture') },
  })).status(), 400);

  const feedInput = page.getByLabel('Private Canvas calendar feed URL');
  await feedInput.fill(syntheticFeed);
  await page.getByRole('button', { name: 'Save private feed' }).click();
  await page.getByText('Private feed saved. Manage automatic checks in Goals.').waitFor();
  assert.equal(await feedInput.inputValue(), '');
  const canvasToday = page.getByRole('region', { name: 'Canvas deadlines', exact: true });
  const goalsPanel = page.getByRole('region', { name: 'School-day deadline check', exact: true });
  const disabledSchedule = 'Weekday schedule saved. Automatic Canvas checks are disabled for this deployment.';
  const unscheduledFirstSync = 'Nothing has synced yet.';
  await canvasToday.getByText(unscheduledFirstSync, { exact: true }).waitFor();
  await canvasToday.getByText('No next Canvas check is scheduled.', { exact: true }).waitFor();
  const metadata = await context.request.get(origin + canvasApi);
  assert.equal(metadata.headers()['cache-control'], 'no-store');
  assert.deepEqual(await metadata.json(), { available: true, saved: true, ready: true });
  const goal = async () => (await context.request.get(origin + goalApi)).json();
  const reviewButton = goalsPanel.getByRole('button', { name: 'Review weekday schedule', exact: true });
  const goalReview = goalsPanel.getByRole('region', { name: 'Review weekday schedule', exact: true });
  const reviewCancel = goalReview.getByRole('button', { name: 'Cancel review', exact: true });
  const reviewConfirm = page.locator('#school-goal #goal-review-confirm');
  const canvasHistoryLink = goalsPanel.getByRole('link', { name: 'View Canvas check history', exact: true });
  const canvasScheduleLink = activity.getByRole('link', { name: 'Back to Canvas schedule', exact: true });
  const historyFilter = activity.getByLabel('Filter scheduled checks', { exact: true });
  const followCanvasLink = async (link, hash, target) => {
    assert.equal(await link.getAttribute('href'), hash);
    await link.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(url => url.hash === hash);
    await assertFocused(target);
  };
  const goalTime = goalsPanel.getByLabel('Check time');
  const goalZone = goalsPanel.getByLabel('Time zone (for example, Australia/Sydney)');
  const reviewSchedule = async action => {
    await reviewButton.press('Enter');
    await goalReview.getByRole('button', { name: action, exact: true }).waitFor();
    await assertFocused(reviewCancel);
  };
  const scheduleWrites = [];
  const recordScheduleWrite = request => {
    if (request.url() === origin + goalApi && request.method() === 'POST') {
      scheduleWrites.push(request.postDataJSON());
    }
  };
  page.on('request', recordScheduleWrite);

  // The real local database seeds a paused Canvas goal to exercise Activity.
  // Check the no-goal Arm presentation separately without changing seeded state.
  await page.route(origin + goalApi, route => route.fulfill({
    headers: { 'X-Symind-Goal-Review': 'v1.1.none' },
    json: { sourceReady: true, dispatchEnabled: false, goal: null },
  }), { times: 1 });
  await page.reload();
  await page.getByText('Private feed saved. Manage automatic checks in Goals.').waitFor();
  await goalsPanel.getByText('No weekday schedule is saved. Automatic Canvas checks are disabled for this deployment.',
    { exact: true }).waitFor();
  assert.equal(await reviewButton.isEnabled(), true);
  assert.equal(await goalReview.isVisible(), false);
  await reviewSchedule('Arm weekday schedule');
  await goalReview.getByText('Automatic checks are currently disabled for this deployment. Saving only records the schedule.',
    { exact: true }).waitFor();
  assert.match((await goalReview.locator('#goal-review-source').textContent()).replace(/\s+/g, ' '),
    /reads the approved Canvas feed.*add deadline updates to Inbox.*does not change Canvas or your calendar/);
  await reviewCancel.press('Enter');
  await assertFocused(reviewButton);
  assert.equal(await goalReview.isVisible(), false);
  assert.equal(await goalsPanel.getByRole('button', { name: 'Pause schedule', exact: true }).count(), 0);
  assert.deepEqual(scheduleWrites, []);
  const seeded = await goal();
  assert.equal(seeded.sourceReady, true);
  assert.equal(seeded.dispatchEnabled, false);
  assert.equal(seeded.goal.status, 'paused');
  assert.equal(seeded.goal.nextRunAt, null);

  // Use the existing feed-change event to restore the real goal presentation.
  await page.evaluate(() => { document.dispatchEvent(new Event('symind-canvas-settings')); });
  await goalsPanel.getByText('Schedule paused.', { exact: false }).waitFor();
  const create = { action: 'save', localTime: '07:45', timeZone: 'America/New_York' };
  assert.equal((await context.request.post(origin + goalApi, {
    headers: { Origin: 'https://other.example.test' }, data: create,
  })).status(), 403);
  await goalTime.fill(create.localTime);
  await goalZone.fill('Synthetic/InvalidZone');
  await reviewButton.press('Enter');
  await goalsPanel.getByText('Use a valid time and time zone, such as Australia/Sydney.', { exact: true }).waitFor();
  assert.equal(await goalReview.isVisible(), false);
  await goalZone.fill(create.timeZone);
  await reviewSchedule('Resume weekday schedule');
  await goalReview.getByText('Monday to Friday at 07:45 in America/New_York. School holidays are not skipped.',
    { exact: true }).waitFor();

  // Switching between the existing private panes is native navigation,
  // not a request to refresh the source or write in the planner.
  const priorHistoryViewport = page.viewportSize();
  const historyRequests = [];
  const observeHistory = request => historyRequests.push(request.method());
  const historyProbe = await page.evaluateHandle(() => {
    const open = IDBFactory.prototype.open;
    const transaction = IDBDatabase.prototype.transaction;
    let count = 0;
    IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
    IDBDatabase.prototype.transaction = function (...args) { count++; return transaction.apply(this, args); };
    return {
      count: () => count,
      restore: () => {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      },
    };
  });
  page.on('request', observeHistory);
  try {
    const connection = page.getByRole('region', { name: 'Canvas calendar', exact: true });
    const settingsNav = page.getByRole('navigation', { name: 'Study desk', exact: true });
    const settings = [[goalsPanel, 'Goals'], [connection, 'Connections']];
    const sampleSettings = async (width, colorScheme, surface) => {
      await page.setViewportSize({ width, height: 840 });
      await page.emulateMedia({ colorScheme });
      for (const [region, heading] of settings) {
        assert.equal(await region.getByRole('heading', { name: heading, exact: true }).isVisible(), true);
        const card = region.locator('.desk-settings-card');
        assert.equal(await card.count(), 1);
        const sample = await card.evaluate(element => {
          const grid = element.parentElement.getBoundingClientRect();
          const card = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return { gridWidth: grid.width, cardWidth: card.width, inset: card.left - grid.left,
            borderRadius: style.borderTopLeftRadius, surface: style.backgroundColor };
        });
        assert.equal(sample.inset, 0);
        assert.equal(sample.borderRadius, '8px');
        assert.equal(sample.surface, surface);
        assert.equal(sample.cardWidth, width === 320 ? sample.gridWidth : (sample.gridWidth - 14) / 2);
        if (width === 320) await assertNarrowOwnerReflow(page, [region, card]);
      }
    };
    await sampleSettings(1360, 'light', 'rgb(255, 255, 255)');
    await followCanvasLink(canvasHistoryLink, '#activity', activity);
    await assertWorkspaceRoute(page, activity);
    await followCanvasLink(canvasScheduleLink, '#school-goal', goalsPanel);
    await assertWorkspaceRoute(page, goalsPanel);
    assert.equal(await goalReview.isVisible(), true);
    await sampleSettings(320, 'dark', 'rgb(27, 32, 41)');
    await followCanvasLink(settingsNav.getByRole('link', { name: 'Connections', exact: true }), '#canvas-connection', connection);
    await page.keyboard.press('Tab');
    await assertFocused(feedInput);
    assert.equal(await feedInput.getAttribute('aria-describedby'), 'canvas-help');
    assert.equal(await feedInput.inputValue(), '');
    assert.equal(await connection.getByText('Private feed saved. Manage automatic checks in Goals.', { exact: true }).isVisible(), true);
    await followCanvasLink(settingsNav.getByRole('link', { name: 'Goals', exact: true }), '#school-goal', goalsPanel);
    await page.keyboard.press('Tab');
    await assertFocused(canvasHistoryLink);
    assert.equal(await goalReview.isVisible(), true);
    assert.deepEqual([await goalTime.inputValue(), await goalZone.inputValue()], [create.localTime, create.timeZone]);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 320, height: 780 });
    await followCanvasLink(canvasHistoryLink, '#activity', activity);
    await page.keyboard.press('Tab');
    await assertFocused(activity.getByRole('button', { name: 'Refresh activity', exact: true }));
    await activity.getByText('No deadline changes', { exact: true }).waitFor();
    await historyFilter.selectOption('problems');
    assert.equal(await activity.getByText('No deadline changes', { exact: true }).count(), 0);
    await followCanvasLink(canvasScheduleLink, '#school-goal', goalsPanel);
    assert.equal(await goalReview.getByRole('button', { name: 'Resume weekday schedule', exact: true }).isVisible(), true);
    assert.equal(await goalTime.inputValue(), create.localTime);
    assert.equal(await goalZone.inputValue(), create.timeZone);
    await followCanvasLink(canvasHistoryLink, '#activity', activity);
    assert.equal(await historyFilter.inputValue(), 'problems');
    assert.equal(await activity.getByText('No deadline changes', { exact: true }).count(), 0);
    await assertNarrowOwnerReflow(page, [activity]);
    await historyFilter.selectOption('all');
    await activity.getByText('No deadline changes', { exact: true }).waitFor();
    await followCanvasLink(canvasScheduleLink, '#school-goal', goalsPanel);
    assert.equal(await goalReview.isVisible(), true);
    assert.equal(await historyProbe.evaluate(probe => probe.count()), 0);
    assert.deepEqual(historyRequests, []);
    assert.deepEqual(scheduleWrites, []);
    console.log('Browser Lab settings: one real Canvas card per view; desktop/light, narrow/dark, keyboard and no added I/O.');
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
    page.off('request', observeHistory);
    await historyProbe.evaluate(probe => probe.restore());
    await historyProbe.dispose();
    await page.setViewportSize(priorHistoryViewport);
  }
  await reviewCancel.press('Enter');
  assert.equal(await goalTime.inputValue(), create.localTime);
  assert.equal(await goalZone.inputValue(), create.timeZone);
  assert.deepEqual(scheduleWrites, []);

  await reviewSchedule('Resume weekday schedule');
  await goalTime.evaluate(input => { input.value = '08:15'; }); // No change event: Confirm must compare even then.
  await reviewConfirm.dispatchEvent('click');
  await goalsPanel.getByText('Draft changed. Review the schedule again before saving.', { exact: true }).waitFor();
  assert.equal(await goalReview.isVisible(), false);
  assert.deepEqual(scheduleWrites, []);
  await goalTime.fill(create.localTime);
  await reviewSchedule('Resume weekday schedule');
  await reviewConfirm.press('Enter');
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  assert.equal(await goalsPanel.getByText('Next planned check:', { exact: false }).count(), 0);
  await canvasToday.getByText('No Canvas snapshot has synced yet.', { exact: true }).waitFor();
  await canvasToday.getByText('Canvas schedule saved. Automatic checks are disabled here.', { exact: true }).waitFor();
  const active = await goal();
  assert.equal(active.dispatchEnabled, false);
  assert.equal(active.goal.status, 'active');
  assert.equal(active.goal.localTime, '07:45');
  assert.equal(active.goal.revision, seeded.goal.revision + 1);
  assert.equal(typeof active.goal.nextRunAt, 'number');
  const pause = goalsPanel.getByRole('button', { name: 'Pause schedule' });
  assert.equal(await pause.getAttribute('aria-describedby'), 'goal-pause-help');
  const pauseHelp = (await goalsPanel.locator('#goal-pause-help').textContent()).replace(/\s+/g, ' ');
  assert.match(pauseHelp, /keeps the feed and previous Inbox and Activity entries/);
  assert.match(pauseHelp, /does not undo a completed check or cancel a fetch already in progress/);
  await pause.click();
  await goalsPanel.getByText('Schedule paused.', { exact: false }).waitFor();
  await canvasToday.getByText(unscheduledFirstSync, { exact: true }).waitFor();
  await canvasToday.getByText('Canvas schedule paused. No new automatic checks will start.', { exact: true }).waitFor();
  const paused = await goal();
  assert.equal(paused.goal.status, 'paused');
  assert.equal(paused.goal.nextRunAt, null);
  assert.equal(paused.goal.revision, active.goal.revision + 1);

  // A saved snapshot is independent from the schedule. Use one synthetic
  // response to exercise its display; the goal's real local state is unchanged.
  await page.route(origin + todayApi, route => route.fulfill({ json: {
    state: 'paused', schedule: 'paused', timeZone: 'UTC', nextCheckAt: null, lastSuccess: Date.parse('2027-03-12T12:00:00Z'),
    deadlines: [{ title: 'Synthetic paused snapshot', due: { kind: 'date', value: '2027-03-13' }, sourceUrl: null }],
  } }), { times: 1 });
  await canvasToday.getByRole('button', { name: 'Refresh from Symind' }).click();
  await canvasToday.getByText('Showing the last successful snapshot.', { exact: true }).waitFor();
  assert.equal(await canvasToday.getByText('Synthetic paused snapshot', { exact: true }).count(), 1);
  assert.match(await canvasToday.locator('#today-canvas-freshness').textContent(), /^Last synced /);

  await reviewSchedule('Resume weekday schedule');
  await reviewConfirm.press('Enter');
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  await canvasToday.getByText('No Canvas snapshot has synced yet.', { exact: true }).waitFor();
  assert.equal(await canvasToday.getByText('Synthetic paused snapshot', { exact: true }).count(), 0);
  assert.equal(await reviewButton.isEnabled(), true);
  const resumed = await goal();
  assert.equal(resumed.goal.status, 'active');
  assert.equal(resumed.goal.revision, paused.goal.revision + 1);
  assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create]);

  const update = { ...create, localTime: '07:55' };
  await goalTime.fill(update.localTime);
  await reviewSchedule('Update weekday schedule');
  await goalReview.getByText('Monday to Friday at 07:55 in America/New_York. School holidays are not skipped.',
    { exact: true }).waitFor();
  await reviewConfirm.click();
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  const updated = await goal();
  assert.equal(updated.goal.localTime, update.localTime);
  assert.equal(updated.goal.revision, resumed.goal.revision + 1);
  assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create, update]);

  // Inspect the enabled review projection using only an intercepted local GET.
  const refreshGoal = () => page.evaluate(() => { document.dispatchEvent(new Event('symind-canvas-settings')); });
  const reviewHeader = 'X-Symind-Goal-Review';
  const savedVersion = (await context.request.get(origin + goalApi)).headers()[reviewHeader.toLowerCase()];
  assert.ok(savedVersion);
  await page.route(origin + goalApi, route => {
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ headers: { [reviewHeader]: savedVersion }, json: { ...updated, dispatchEnabled: true } });
  }, { times: 1 });
  const enabledToday = page.waitForResponse(response => response.url() === origin + todayApi);
  await refreshGoal();
  assert.equal((await enabledToday).status(), 200);
  await goalsPanel.getByText('Schedule armed. Next planned check:', { exact: false }).waitFor();

  const planStatus = goalsPanel.locator('#goal-status');
  const planned = await planStatus.textContent();
  const noChange = ' No change from the last loaded weekday schedule. Nothing was saved.';
  const noChangeRequests = [];
  const watchNoChange = request => noChangeRequests.push(request.method());
  const noChangeStorage = await page.evaluateHandle(() => {
    let count = 0;
    const undo = [];
    for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = proto[name];
        proto[name] = function (...args) { count++; return original.apply(this, args); };
        undo.push(() => { proto[name] = original; });
      }
    }
    return { count: () => count, restore: () => { for (const restore of undo) restore(); } };
  });
  const previousScheduleViewport = page.viewportSize();
  page.on('request', watchNoChange);
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    for (const equivalentZone of [update.timeZone, ' america/new_york ']) {
      await goalZone.fill(equivalentZone);
      await reviewButton.press('Enter');
      await assertFocused(reviewButton);
      assert.equal(await planStatus.textContent(), planned + noChange);
      assert.equal(await goalReview.isVisible(), false);
      assert.equal(await reviewConfirm.isVisible(), false);
      assert.equal(await goalTime.inputValue(), update.localTime);
      assert.equal(await goalZone.inputValue(), equivalentZone);
      await reviewConfirm.dispatchEvent('click');
      assert.equal(await planStatus.textContent(), planned + noChange);
    }
    await goalZone.fill('America/Chicago');
    assert.equal(await planStatus.textContent(), planned);
    await reviewSchedule('Update weekday schedule');
    await goalReview.getByText('Monday to Friday at 07:55 in America/Chicago. School holidays are not skipped.', { exact: true }).waitFor();
    await reviewCancel.press('Enter');
    await goalZone.fill(update.timeZone);
    await goalTime.fill('08:05');
    await reviewSchedule('Update weekday schedule');
    await goalReview.getByText('Monday to Friday at 08:05 in America/New_York. School holidays are not skipped.', { exact: true }).waitFor();
    assert.deepEqual(noChangeRequests, []);
    assert.equal(await noChangeStorage.evaluate(probe => probe.count()), 0);
    assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create, update]);
  } finally {
    page.off('request', watchNoChange);
    await noChangeStorage.evaluate(probe => probe.restore());
    await noChangeStorage.dispose();
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize(previousScheduleViewport);
  }
  assert.deepEqual(await goal(), updated); // Independent read: same revision and scheduled occurrence.
  console.log('Browser Canvas schedule: unchanged active time/zone stops without review or I/O, real time and zone edits still preview.');

  await goalReview.getByText('This deployment allows automatic checks. Saving the schedule does not run a check now.',
    { exact: true }).waitFor();
  await page.route(origin + goalApi, route => {
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ status: 503, json: {} });
  }, { times: 1 });
  await refreshGoal();
  await goalsPanel.getByText('Goal settings are unavailable. Reload this page before reviewing another schedule change.',
    { exact: true }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await pause.isEnabled(), true, 'Pause remains available even when a refresh fails.');
  assert.equal(await goalReview.isVisible(), false);
  await reviewConfirm.dispatchEvent('click');
  assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create, update]);

  await refreshGoal();
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  await goalTime.fill('08:05');
  await reviewSchedule('Update weekday schedule');
  await page.route(origin + goalApi, route => {
    assert.equal(route.request().method(), 'GET');
    return route.fulfill({ json: { sourceReady: false, dispatchEnabled: false, goal: null } });
  }, { times: 1 });
  await refreshGoal();
  await goalsPanel.getByText('Save an approved Canvas feed first. Automatic Canvas checks are disabled for this deployment.',
    { exact: true }).waitFor();
  assert.equal(await goalReview.isVisible(), false);
  assert.equal(await reviewButton.isDisabled(), true);
  await reviewConfirm.dispatchEvent('click');
  assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create, update]);

  await refreshGoal();
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  await goalTime.fill('08:05');
  await reviewSchedule('Update weekday schedule');
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await assertOwnerPresentationCleared(page);
  assert.equal(await goalReview.isVisible(), false);
  assert.equal(await reviewConfirm.textContent(), 'Confirm schedule');
  assert.equal(await canvasHistoryLink.count(), 0);
  assert.equal(await canvasScheduleLink.count(), 0);
  await reviewConfirm.dispatchEvent('click');
  assert.deepEqual(scheduleWrites, [create, { action: 'pause' }, create, update]);
  page.off('request', recordScheduleWrite);
  await ownerToken.fill(token);
  await ownerToken.press('Enter');
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  assert.equal(await goalReview.isVisible(), false);
  console.log('Browser Canvas schedule: exact review, no writes until confirm, update, pause, stale error and lock passed.');

  // An older projection without reviewed metadata may be displayed but cannot
  // authorize a review or Save on the new client.
  await page.route(origin + goalApi, route => route.fulfill({ json: updated }), { times: 1 });
  await refreshGoal();
  await goalsPanel.getByText('Schedule review is unavailable. Reload before changing it.', { exact: false }).waitFor();
  assert.equal(await reviewButton.isDisabled(), true);
  assert.equal(await goalReview.isVisible(), false);
  await refreshGoal();
  await goalsPanel.getByText(disabledSchedule, { exact: true }).waitFor();
  assert.equal(await reviewButton.isEnabled(), true);

  // Exercise UI recovery from a simulated normal precondition failure. The
  // rejected POST never reaches Workerd; SQLite guards are tested separately.
  await page.route(origin + goalApi, route => {
    assert.equal(route.request().method(), 'POST');
    assert.equal(route.request().headers()[reviewHeader.toLowerCase()], savedVersion);
    return route.fulfill({ status: 412, json: { error: 'schedule_review_stale' } });
  }, { times: 1 });
  const goalCalls = [];
  const observeGoal = request => {
    if (request.url() === origin + goalApi) goalCalls.push(request.method());
  };
  page.on('request', observeGoal);
  const priorGoalViewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const draft = { localTime: '10:25', timeZone: ' Pacific/Auckland ' };
    await goalTime.fill(draft.localTime);
    await goalZone.fill(draft.timeZone);
    await reviewSchedule('Update weekday schedule');
    assert.deepEqual(goalCalls, []);
    await reviewConfirm.press('Enter');
    const reload = goalsPanel.getByRole('button', { name: 'Reload saved goal settings', exact: true });
    await reload.waitFor();
    await reload.scrollIntoViewIfNeeded();
    assert.equal(await reload.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && button.scrollWidth <= button.clientWidth &&
        button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }), true);
    assert.equal(await goalReview.isVisible(), false);
    assert.equal(await reviewButton.isDisabled(), true);
    assert.equal(await goalTime.inputValue(), draft.localTime);
    assert.equal(await goalZone.inputValue(), draft.timeZone);
    await reviewConfirm.dispatchEvent('click');
    assert.deepEqual(goalCalls, ['POST']);
    await reload.press('Enter');
    await goalsPanel.getByText('Your draft was kept. Review it again before saving.', { exact: false }).waitFor();
    assert.equal(await reload.isVisible(), false);
    assert.equal(await goalReview.isVisible(), false);
    assert.equal(await goalTime.inputValue(), draft.localTime);
    assert.equal(await goalZone.inputValue(), draft.timeZone);
    await reviewSchedule('Update weekday schedule');
    await goalReview.getByText('Monday to Friday at 10:25 in Pacific/Auckland. School holidays are not skipped.', { exact: true }).waitFor();
    await reviewCancel.press('Enter');
    assert.deepEqual(goalCalls, ['POST', 'GET']);
    assert.deepEqual(await goal(), updated);
  } finally {
    page.off('request', observeGoal);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize(priorGoalViewport);
  }
  console.log('Browser Canvas schedule: a 412 keeps the private draft; one explicit reread and fresh review do not save.');

  const disconnect = page.getByRole('button', { name: 'Disconnect Canvas' });
  const disconnectHelp = page.locator('#canvas-disconnect-help');
  await disconnectHelp.waitFor();
  assert.equal(await disconnect.getAttribute('aria-describedby'), 'canvas-disconnect-help');
  const disclosed = (await disconnectHelp.textContent()).replace(/\s+/g, ' ');
  assert.match(disclosed, /removes the saved private feed link from Symind and clears synced deadlines from Today/);
  assert.match(disclosed, /Any active Canvas schedule is paused/);
  assert.match(disclosed, /Previous Inbox notices and recent Activity remain under the usual retention rules/);
  assert.match(disclosed, /does not revoke the link in Canvas or remove local drafts or calendar imports/);

  const retainedActivity = await (await context.request.get(origin + activityApi)).json();
  assert(retainedActivity.entries.length > 0);
  let cancelledPost = false;
  const trackDisconnect = request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === canvasApi) cancelledPost = true;
  };
  page.on('request', trackDisconnect);
  let cancelMessage = '';
  page.once('dialog', async dialog => { cancelMessage = dialog.message(); await dialog.dismiss(); });
  await disconnect.click();
  assert.match(cancelMessage, /Disconnect Canvas from Symind\?/);
  assert.match(cancelMessage, /Cancel keeps the connection/);
  assert.equal((await goal()).goal.status, 'active');
  assert.deepEqual(await (await context.request.get(origin + canvasApi)).json(),
    { available: true, saved: true, ready: true });
  page.off('request', trackDisconnect);
  assert.equal(cancelledPost, false, 'Cancelling disconnect must not send a Canvas POST.');

  page.once('dialog', dialog => dialog.accept());
  await disconnect.click();
  await page.getByText('Save an approved Canvas feed first.').waitFor();
  assert.equal((await goal()).goal.status, 'paused');
  assert.equal((await goal()).goal.nextRunAt, null);
  console.log('Browser Goals: private schedule, pause, resume and disconnect guard passed.');
  await page.getByText('Canvas disconnected. Synced deadlines were cleared from Today. Previous Inbox notices are kept.').waitFor();
  await page.getByText('The saved link was removed, any active Canvas schedule was paused, and recent Activity remains.').waitFor();
  assert.equal(await disconnectHelp.isVisible(), false);
  await page.getByText('No Canvas feed connected. Add one in Connections.').waitFor();
  assert.equal(await inbox.getByRole('heading', { name: 'Deadline moved: <em>Synthetic maths</em>' }).count(), 1);
  const [refreshedActivity] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + activityApi && response.request().method() === 'GET'),
    activity.getByRole('button', { name: 'Refresh activity' }).click(),
  ]);
  assert.equal(refreshedActivity.status(), 200);
  assert.deepEqual(await refreshedActivity.json(), retainedActivity);
  await activity.getByText('No deadline changes', { exact: true }).waitFor();
  page.on('request', observeHistory);
  try {
    await followCanvasLink(canvasHistoryLink, '#activity', activity);
    await activity.getByText('No deadline changes', { exact: true }).waitFor();
    await followCanvasLink(canvasScheduleLink, '#school-goal', goalsPanel);
    await goalsPanel.getByText('Save an approved Canvas feed first.', { exact: false }).waitFor();
    assert.deepEqual(historyRequests, []);
  } finally { page.off('request', observeHistory); }
  console.log('Browser Today: disconnect explanation, cancel without POST, and retained Inbox and refreshed Activity passed.');
  console.log('Browser Canvas History: keyboard fragments and focus, preserved review/filter, paused and disconnected history, lock visibility and zero I/O passed.');
  assert.deepEqual(await (await context.request.get(origin + canvasApi)).json(),
    { available: true, saved: false, ready: false });
  console.log('Browser Canvas: guarded local save, reload, status redaction and disconnect passed.');

  assert.deepEqual(blocked, [], 'The planner must not send draft data or call an external origin.');
  assert.deepEqual(errors, [], 'The compiled browser app must not throw.');
  console.log('Browser planner: sign-in, local persistence, filter, snooze, completion, reopening, and removal passed.');

  // Separate fresh profile: prior planner assertions deliberately keep service workers blocked.
  console.log('Browser offline fallback setup: Chrome runtime version %s.', browser.version());
  const offline = await browser.newContext({ serviceWorkers: 'allow', timezoneId: 'UTC' });
  try {
    const scriptURL = `${origin}/symind-sw.js`;
    const scope = `${origin}/`;
    const workerAsset = await offline.request.get(scriptURL);
    assert.equal(workerAsset.status(), 200);
    assert.match(workerAsset.headers()['content-type'], /javascript/);

    const offlinePage = await offline.newPage();
    offlinePage.setDefaultTimeout(8_000);
    await offlinePage.clock.install();

    const requireRootController = async (phase, documentResponse) => {
      const response = {
        urlMatches: documentResponse?.url() === scope,
        status: documentResponse?.status() ?? null,
        fromServiceWorker: documentResponse?.fromServiceWorker() ?? false,
      };
      try {
        await offlinePage.waitForFunction(({ scriptURL, scope }) => {
          const controller = navigator.serviceWorker.controller;
          return location.href === scope && controller?.scriptURL === scriptURL && controller.state === 'activated';
        }, { scriptURL, scope }, { timeout: 8_000 });
      } catch (error) {
        const readiness = await offlinePage.evaluate(async ({ scriptURL, scope }) => {
          const container = navigator.serviceWorker;
          const registration = await container.getRegistration();
          return {
            atExactRoot: location.href === scope,
            scopeMatches: registration?.scope === scope,
            activeMatches: registration?.active?.scriptURL === scriptURL,
            activeState: registration?.active?.state ?? 'missing',
            controllerMatches: container.controller?.scriptURL === scriptURL,
            controllerState: container.controller?.state ?? 'missing',
          };
        }, { scriptURL, scope });
        throw new Error(`Exact root controller not ready during ${phase}: ${JSON.stringify({ response, readiness })}`, { cause: error });
      }
      return response;
    };

    const firstVisit = await offlinePage.goto(scope);
    const firstDocument = await requireRootController('first visit', firstVisit);
    assert.deepEqual(firstDocument, { urlMatches: true, status: 200, fromServiceWorker: false },
      'The first network document must gain the exact controller before any reload.');
    console.log('Browser offline fallback setup: first root document claimed without a reload.');

    const controlledDocument = await offlinePage.reload();
    assert.deepEqual(await requireRootController('controlled reload', controlledDocument),
      { urlMatches: true, status: 200, fromServiceWorker: true },
      'The claimed root client must reload through the exact service worker.');
    console.log('Browser offline fallback setup: controlled root was served through the exact worker.');

    // Exercise the query exclusion in another tab without replacing the
    // claimed document that will test offline and reconnection behavior.
    const queryPage = await offline.newPage();
    try {
      const probe = await queryPage.goto(`${scope}?sw-controller-probe=1`, { timeout: 8_000 });
      assert.equal(probe?.status(), 200);
      assert.equal(probe?.fromServiceWorker(), false, 'A query-bearing navigation must bypass the root fallback.');
    } finally {
      await queryPage.close();
    }
    await offlinePage.getByText('Worker connected', { exact: true }).waitFor();
    const offlineHelp = offlinePage.locator('#offline-local-help');
    const offlineReason = offlineHelp.locator('#offline-local-reason');
    const localTimer = offlineHelp.getByRole('link', { name: 'Focus timer', exact: true });
    const localDraft = offlineHelp.getByRole('link', { name: 'Manual deadline editor', exact: true });
    const disconnected = 'This browser is offline. Keep this tab open; an offline reload will not reopen private views.';
    const unverified = 'The browser is back online, but this tab has not rechecked the Worker.';
    const unavailable = 'This tab could not reach or verify the Worker.';
    assert.equal(await offlineHelp.isVisible(), false);
    await offlinePage.getByLabel('Owner access token').fill(token);
    const offlineStartup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await offlinePage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...offlineStartup, offlinePage.getByRole('button', { name: 'Sign in' }).click()]);
    await offlinePage.getByText('Signed in as the owner.', { exact: true }).waitFor();
    const offlineDraft = 'Synthetic draft kept through offline fallback';
    const editedOfflineDraft = 'Synthetic draft edited while actually offline';
    const offlineDraftForm = offlinePage.locator('#draft-form');
    await offlineDraftForm.getByLabel('Title').fill(offlineDraft);
    await offlineDraftForm.getByLabel('Due date').fill('2024-08-11');
    await offlineDraftForm.getByRole('button', { name: 'Add draft' }).click();
    await offlinePage.locator('#draft-groups').getByText(offlineDraft, { exact: false }).first().waitFor();
    const signedInSession = await offline.request.get(`${origin}/api/owner/session`);
    assert.equal(signedInSession.status(), 200);
    assert.equal((await signedInSession.json()).authenticated, true);
    assert.equal(signedInSession.headers()['cache-control'], 'no-store');
    assert.deepEqual(await offlinePage.evaluate(() => caches.keys()), []);

    const offlineRequests = [];
    const observeOfflineWork = request => offlineRequests.push(request.method());
    offlinePage.on('request', observeOfflineWork);
    try {
      await offline.setOffline(true);
      await offlinePage.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await offlinePage.evaluate(() => navigator.onLine), false);
      await offlineHelp.getByText(disconnected, { exact: true }).waitFor();
      const size = offlinePage.viewportSize();
      const localProbe = await offlinePage.evaluateHandle(() => {
        let calls = 0;
        const methods = [[IDBFactory.prototype, 'open'], [IDBDatabase.prototype, 'transaction'],
          [Storage.prototype, 'getItem'], [Storage.prototype, 'setItem'], [Storage.prototype, 'removeItem']];
        const undo = methods.map(([proto, name]) => {
          const original = proto[name];
          proto[name] = function (...args) { calls++; return original.apply(this, args); };
          return () => { proto[name] = original; };
        });
        return { get calls() { return calls; }, restore() { for (const fn of undo) fn(); } };
      });
      const draftTitle = offlineDraftForm.getByLabel('Title', { exact: true });
      await draftTitle.fill('Synthetic unsaved draft during local jumps');
      try {
        await offlinePage.setViewportSize({ width: 320, height: 740 });
        await offlinePage.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        const palette = [];
        for (const colorScheme of ['light', 'dark']) {
          await offlinePage.emulateMedia({ colorScheme });
          const card = await offlineHelp.evaluate(node => ({
            bg: getComputedStyle(node).backgroundColor,
            reflow: node.scrollWidth <= node.clientWidth && [...node.querySelectorAll('a')].every(link =>
              link.getBoundingClientRect().right <= node.getBoundingClientRect().right &&
              link.scrollWidth <= link.clientWidth && link.getBoundingClientRect().height >= 39),
          }));
          assert.equal(card.reflow, true);
          palette.push(card.bg);
        }
        assert.notEqual(palette[0], palette[1]);
        await localTimer.press('Enter');
        await assertFocused(offlinePage.locator('#focus-timer'));
        await localDraft.press('Enter');
        await assertFocused(offlineDraftForm);
        assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved draft during local jumps');
        assert.equal(await localProbe.evaluate(probe => probe.calls), 0);
        assert.deepEqual(offlineRequests, []);
      } finally {
        await localProbe.evaluate(probe => probe.restore());
        await localProbe.dispose();
        await offlinePage.evaluate(() => {
          document.documentElement.style.removeProperty('font-size');
          history.replaceState(null, '', '/');
        });
        await offlinePage.emulateMedia({ colorScheme: 'light' });
        await offlinePage.setViewportSize(size);
      }
      const edit = offlinePage.getByRole('form', { name: 'Edit a manual deadline' });
      await offlinePage.getByRole('button', { name: 'Edit: ' + offlineDraft, exact: true }).press('Enter');
      await edit.getByLabel('Title', { exact: true }).fill(editedOfflineDraft);
      await edit.getByRole('button', { name: 'Save changes' }).press('Enter');
      const draftRows = offlinePage.locator('#draft-groups');
      await draftRows.getByText(editedOfflineDraft + ' · Due 2024-08-11', { exact: true }).waitFor();
      assert.equal(await draftRows.getByText(offlineDraft, { exact: false }).count(), 0);
      await offline.setOffline(false);
      await offlinePage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
      await offlineHelp.getByText(unverified, { exact: true }).waitFor();
      assert.deepEqual(offlineRequests, [], 'Offline edits and browser connectivity changes must not send requests.');
      const checkWorker = offlinePage.getByRole('button', { name: 'Recheck Worker status', exact: true });
      await checkWorker.waitFor();
      const dirty = offlineDraftForm.getByLabel('Title', { exact: true });
      await dirty.fill('Synthetic unsaved draft during Worker recheck');
      assert.ok((await offline.cookies([origin])).some(cookie => cookie.httpOnly), 'Fixture has an owner cookie to omit.');
      const api = origin + '/api/health';
      const healthRequests = [];
      let failHealth = true;
      const handleHealth = async route => {
        const request = route.request();
        healthRequests.push(request.method());
        assert.equal((await request.allHeaders()).cookie, undefined, 'Public rechecks must omit the owner cookie.');
        assert.equal((await request.allHeaders()).authorization, undefined);
        return failHealth ? route.fulfill({ status: 503, json: {} }) : route.continue();
      };
      await offlinePage.route(api, handleHealth);
      await offlinePage.evaluate(() => {
        const native = window.fetch;
        const transaction = IDBDatabase.prototype.transaction;
        const probe = { calls: [], signals: [], operations: 0, hold: false, release: null,
          restore() { window.fetch = native; IDBDatabase.prototype.transaction = transaction; } };
        window.healthRecheckProbe = probe;
        IDBDatabase.prototype.transaction = function (...args) {
          probe.operations++;
          return transaction.apply(this, args);
        };
        window.fetch = async (input, init) => {
          if (input !== '/api/health') return native(input, init);
          probe.calls.push([init?.credentials, init?.cache, init?.mode, init?.redirect]);
          probe.signals.push(init?.signal);
          const held = probe.hold;
          probe.hold = false;
          const reply = await native(input, init);
          if (!held) return reply;
          // Capture a real healthy response before taking the browser offline.
          // The controlled delivery ignores AbortSignal to exercise the UI fence.
          const body = await reply.text();
          const response = new Response(body, { status: reply.status, headers: reply.headers });
          return new Promise(resolve => { probe.release = () => resolve(response); });
        };
      });
      try {
        await checkWorker.press('Enter');
        await offlinePage.getByText('Worker unavailable', { exact: true }).waitFor();
        await offlineHelp.getByText(unavailable, { exact: true }).waitFor();
        await assertFocused(checkWorker);
        failHealth = false;
        await offlinePage.evaluate(() => { window.healthRecheckProbe.hold = true; });
        await checkWorker.press('Enter');
        await offlinePage.waitForFunction(() => typeof window.healthRecheckProbe.release === 'function');
        assert.equal(await checkWorker.getAttribute('aria-disabled'), 'true');
        assert.equal(await offlineReason.textContent(), unavailable);
        await checkWorker.dispatchEvent('click');
        assert.deepEqual(healthRequests, ['GET', 'GET']);
        await offline.setOffline(true);
        await offlinePage.getByText('Browser offline', { exact: true }).waitFor();
        assert.equal(await checkWorker.isVisible(), false);
        await offline.setOffline(false);
        await offlinePage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
        await offlinePage.evaluate(async () => {
          window.healthRecheckProbe.release();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await offlinePage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
        assert.deepEqual(healthRequests, ['GET', 'GET'], 'Connectivity changes do not retry health.');

        await offlinePage.evaluate(() => {
          window.healthRecheckProbe.hold = true;
          window.healthRecheckProbe.release = null;
        });
        await checkWorker.press('Enter');
        await offlinePage.waitForFunction(() => typeof window.healthRecheckProbe.release === 'function');
        assert.equal(await checkWorker.getAttribute('aria-disabled'), 'true');
        await offlinePage.clock.fastForward(8_000);
        await offlinePage.getByText('Worker unavailable', { exact: true }).waitFor();
        assert.equal(await checkWorker.getAttribute('aria-disabled'), null);
        await assertFocused(checkWorker);
        assert.equal(await offlinePage.evaluate(() => window.healthRecheckProbe.signals[2].aborted), true);
        await offlinePage.evaluate(async () => {
          window.healthRecheckProbe.release();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await offlinePage.getByText('Worker unavailable', { exact: true }).waitFor();
        await offlinePage.clock.fastForward(8_000);
        assert.deepEqual(healthRequests, ['GET', 'GET', 'GET'], 'A deadline and late successful response must not retry health.');

        await checkWorker.press('Enter');
        await offlinePage.getByText('Worker connected', { exact: true }).waitFor();
        await assertFocused(offlinePage.locator('#service-status'));
        assert.equal(await checkWorker.isVisible(), false);
        assert.equal(await offlineHelp.isVisible(), false);
        assert.equal(await offlineReason.textContent(), '');
        assert.equal(await dirty.inputValue(), 'Synthetic unsaved draft during Worker recheck');
        assert.equal(await draftRows.getByText(editedOfflineDraft + ' · Due 2024-08-11', { exact: true }).count(), 1);
        assert.deepEqual(await offlinePage.evaluate(() => ({
          calls: window.healthRecheckProbe.calls, operations: window.healthRecheckProbe.operations,
        })), { calls: Array(4).fill(['omit', 'no-store', 'same-origin', 'error']), operations: 0 });
        assert.deepEqual(healthRequests, ['GET', 'GET', 'GET', 'GET']);
        assert.deepEqual(offlineRequests, healthRequests, 'Exactly four explicit public health GETs; no session, owner or other calls.');
      } finally {
        await offlinePage.evaluate(() => window.healthRecheckProbe.restore());
        await offlinePage.unroute(api, handleHealth);
      }
      console.log('Browser public Worker recheck: failed/real recovered health, deadline and stale responses rejected, no credentials/I/O beyond exact public GETs, draft saved and dirty inputs kept.');

    } finally {
      offlinePage.off('request', observeOfflineWork);
    }

    await offline.setOffline(true);
    await offlinePage.getByText('Browser offline', { exact: true }).waitFor();
    assert.equal(await offlinePage.evaluate(async () => {
      try { await fetch('/api/owner/session', { cache: 'no-store' }); return false; }
      catch { return true; }
    }), true, 'The installed service worker must not answer the owner API offline.');
    const fallback = await offlinePage.reload();
    assert.equal(fallback?.status(), 503);
    assert.equal(fallback?.fromServiceWorker(), true);
    assert.equal(fallback?.headers()['cache-control'], 'no-store');
    await offlinePage.getByRole('heading', { name: 'Symind is offline' }).waitFor();
    assert.equal(await offlinePage.locator('script, form, input, #planner').count(), 0);
    const publicText = await offlinePage.locator('body').innerText();
    assert.equal(publicText.includes(offlineDraft), false);
    assert.equal(publicText.includes(editedOfflineDraft), false);
    assert.deepEqual(await offlinePage.evaluate(() => caches.keys()), []);

    await offline.setOffline(false);
    const recovered = await offlinePage.reload();
    assert.equal(recovered?.status(), 200);
    await offlinePage.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await offlinePage.locator('#draft-groups').getByText(editedOfflineDraft + ' · Due 2024-08-11', { exact: true }).waitFor();
    await offline.setOffline(true);
    await offlineHelp.getByText(disconnected, { exact: true }).waitFor();
    const lockRequests = [];
    offlinePage.on('request', request => lockRequests.push(request.method()));
    const stale = await localDraft.elementHandle();
    assert.ok(stale);
    const beforeLock = await offlinePage.evaluate(() => location.href);
    await offlinePage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await offlineHelp.isVisible(), false);
    assert.equal(await offlineReason.textContent(), '');
    await assertFocused(offlinePage.getByLabel('Owner access token'));
    await stale.evaluate(link => link.click());
    await stale.dispose();
    assert.equal(offlinePage.url(), beforeLock);
    assert.deepEqual(lockRequests, []);
    console.log('Browser local continuity: real offline, unverified reconnect and failed Worker, UI Lab themes at 320px/200%, native shortcuts without IO, and lock/verified clear.');
    console.log('Browser offline: draft edits persisted; reload stayed public, owner API network-only, no caching.');
  } finally {
    await offline.close();
  }

  // Use a separate signed-in browser context and virtual monotonic clock for
  // the in-tab timer so the existing planner and offline fixtures are unchanged.
  const timerContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 360, height: 780 },
  });
  try {
    const timerPage = await timerContext.newPage();
    timerPage.setDefaultTimeout(8_000);
    await timerPage.clock.install({ time: new Date('2027-03-10T12:00:00Z') });
    await timerPage.goto(origin);
    const focus = timerPage.getByRole('region', { name: 'Focus timer' });
    const jumps = timerPage.getByRole('navigation', { name: 'Local study tools', exact: true });
    assert.equal(await timerPage.locator('#focus-timer').isVisible(), false);
    assert.equal(await jumps.count(), 0);
    await timerPage.getByLabel('Owner access token').fill(token);
    await timerPage.getByRole('button', { name: 'Sign in' }).click();
    await focus.waitFor();
    await timerPage.getByText('Worker connected', { exact: true }).waitFor();
    await timerPage.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
    const time = focus.getByRole('timer');
    const minutes = focus.getByLabel('Focus minutes');
    const start = focus.getByRole('button', { name: 'Start focus timer', exact: true });
    const pause = focus.getByRole('button', { name: 'Pause focus timer' });
    const reset = focus.getByRole('button', { name: 'Reset focus timer', exact: true });
    const breakControls = focus.getByRole('form', { name: 'Optional break controls' });
    const breakMinutes = focus.getByRole('spinbutton', { name: 'Break minutes (1–30)', exact: true });
    const startBreak = focus.getByRole('button', { name: 'Start break timer', exact: true });
    const pauseBreak = focus.getByRole('button', { name: 'Pause break timer', exact: true });
    const resumeBreak = focus.getByRole('button', { name: 'Resume break timer', exact: true });
    const nextFocus = focus.getByRole('button', { name: 'Start another focus session', exact: true });
    const timerRequests = [];
    const recordTimerRequest = request => timerRequests.push(request.method());
    timerPage.on('request', recordTimerRequest);
    assert.equal(await time.textContent(), '25:00');
    assert.equal(await breakControls.isVisible(), false);

    const blockForm = timerPage.getByRole('form', { name: 'Add a study block', exact: true });
    const blockTitle = blockForm.getByLabel('Block title', { exact: true });
    const blockStart = blockForm.getByLabel('Block start', { exact: true });
    const addBlock = blockForm.getByRole('button', { name: 'Add study block', exact: true });
    const seedBlock = async (title, from, to) => {
      await blockTitle.fill(title);
      await blockForm.getByLabel('Block date', { exact: true }).fill('2027-03-10');
      await blockStart.fill(from);
      await blockForm.getByLabel('Block end', { exact: true }).fill(to);
      await addBlock.press('Enter');
      await timerPage.getByRole('button', {
        name: `Edit study block: ${title} · 2027-03-10 · ${from}–${to}`, exact: true,
      }).waitFor();
    };
    const blocks = timerPage.locator('#study-block-list');
    const useDuration = blocks.getByRole('button', {
      name: 'Use 35 minutes in Focus timer: Synthetic focus block · 2027-03-10 · 09:00–09:35', exact: true,
    });
    await seedBlock('Synthetic focus block', '09:00', '09:35');
    const detachedDuration = await useDuration.elementHandle();
    await seedBlock('Synthetic oversized block', '11:00', '13:01');
    assert.equal(await blocks.getByRole('button', { name: /Use .* in Focus timer/ }).count(), 1);
    assert.equal(await detachedDuration.evaluate(el => el.isConnected), false);
    const unchangedBlocks = await blocks.getByRole('listitem').allTextContents();
    await blockTitle.fill('Synthetic still-unsaved block');
    await blockStart.fill('08:30');
    await timerPage.setViewportSize({ width: 320, height: 780 });

    await timerContext.setOffline(true);
    await timerPage.getByText('Browser offline', { exact: true }).waitFor();
    const durationTrace = await timerPage.evaluateHandle(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const open = IDBFactory.prototype.open;
      const calls = [];
      IDBDatabase.prototype.transaction = function (...args) { calls.push('transaction'); return transaction.apply(this, args); };
      IDBFactory.prototype.open = function (...args) { calls.push('open'); return open.apply(this, args); };
      return { calls: () => [...calls], restore: () => {
        IDBDatabase.prototype.transaction = transaction;
        IDBFactory.prototype.open = open;
      } };
    });
    try {
      await blockTitle.focus();
      await detachedDuration.evaluate(el => el.click());
      await assertFocused(blockTitle);
      assert.equal(await time.textContent(), '25:00');
      await useDuration.press('Enter');
      await assertFocused(minutes);
      assert.equal(await minutes.inputValue(), '35');
      assert.equal(await time.textContent(), '35:00');
      assert.equal(await start.isEnabled(), true);
      assert.equal(await pause.isEnabled(), false);
      await timerPage.getByText('Block length prepared in Focus timer. Choose Start there when ready.', { exact: true }).waitFor();
      await timerPage.clock.fastForward(2_000);
      assert.equal(await time.textContent(), '35:00', 'Preparing a saved duration must not start the timer.');
      assert.equal(await timerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      for (const card of [focus, blocks]) {
        assert.equal(await card.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      }

      await start.press('Enter');
      await timerPage.clock.fastForward(5_000);

      // These are genuine native fragment jumps used offline while the timer
      // keeps running and both editors have unsent local input.
      const originalURL = timerPage.url();
      const reviewInput = timerPage.locator('#quick-review-input');
      await reviewInput.fill('Synthetic unsent question | Synthetic unsent answer');
      await assertNarrowOwnerReflow(timerPage, [jumps]);
      const sections = [
        ['Focus timer', '#focus-timer', '#focus-pause'],
        ['Practice target', '#practice-target', '#practice-target-title'],
        ['Quick review', '#quick-review', '#quick-review-editor-switch'],
      ];
      for (const [label, target, first] of sections) {
        await jumps.getByRole('link', { name: label, exact: true }).press('Enter');
        await timerPage.waitForURL(url => url.hash === target);
        const section = timerPage.locator(target);
        assert.equal(await section.getAttribute('tabindex'), '-1');
        await assertFocused(section);
        await timerPage.keyboard.press('Tab');
        await assertFocused(section.locator(first));
        assert.equal(await time.textContent(), '34:55');
        assert.equal(await pause.isEnabled(), true);
        assert.equal(await blockTitle.inputValue(), 'Synthetic still-unsaved block');
        assert.equal(await reviewInput.inputValue(), 'Synthetic unsent question | Synthetic unsent answer');
      }
      // Restore the original test location before continuing the timer checks.
      await timerPage.evaluate(url => history.replaceState(history.state, '', url), originalURL);
      assert.deepEqual(await durationTrace.evaluate(trace => trace.calls()), []);
      assert.deepEqual(timerRequests, []);
      console.log('Browser local study tool jumps: offline at 320px, native focus and Tab, running timer and unsent inputs kept, zero I/O.');

      await useDuration.press('Enter');
      await assertFocused(useDuration);
      await timerPage.getByText('Focus timer is not ready. Finish or reset the existing session first.', { exact: true }).waitFor();
      assert.equal(await time.textContent(), '34:55');
      await pause.press('Enter');
      await useDuration.press('Enter');
      await assertFocused(useDuration);
      assert.equal(await focus.getByRole('button', { name: 'Resume focus timer' }).isEnabled(), true);
      assert.equal(await time.textContent(), '34:55');
      await focus.getByRole('button', { name: 'Resume focus timer' }).press('Enter');
      await timerPage.clock.fastForward(35 * 60_000);
      await useDuration.press('Enter');
      await assertFocused(useDuration);
      await focus.getByText('Focus session complete.', { exact: true }).waitFor();
      assert.equal(await time.textContent(), '00:00');
      assert.equal(await breakControls.isVisible(), true);
      assert.equal(await breakMinutes.inputValue(), '5');
      assert.equal(await blockTitle.inputValue(), 'Synthetic still-unsaved block');
      assert.equal(await blockStart.inputValue(), '08:30');
      assert.deepEqual(await blocks.getByRole('listitem').allTextContents(), unchangedBlocks);
      assert.deepEqual(await durationTrace.evaluate(trace => trace.calls()), []);
      assert.deepEqual(timerRequests, []);
    } finally {
      await durationTrace.evaluate(trace => trace.restore());
      await durationTrace.dispose();
      await detachedDuration.dispose();
      await timerContext.setOffline(false);
      await timerPage.setViewportSize({ width: 360, height: 780 });
    }
    const durationBeforeLock = await useDuration.elementHandle();
    console.log('Browser block duration handoff: explicit keyboard at 320px, offline ready-only, stale/active refusal, drafts unchanged and zero requests/database operations.');
    await minutes.fill('1');
    assert.equal(await time.textContent(), '01:00');
    await start.click();
    await timerPage.clock.fastForward(30_000);
    assert.equal(await time.textContent(), '00:30');
    await pause.click();
    await timerPage.clock.fastForward(35_000);
    assert.equal(await time.textContent(), '00:30');
    await focus.getByRole('button', { name: 'Resume focus timer' }).click();
    await timerPage.clock.fastForward(31_000);
    await focus.getByText('Focus session complete.', { exact: true }).waitFor();
    assert.equal(await time.textContent(), '00:00');
    await breakControls.waitFor();
    assert.equal(await breakMinutes.inputValue(), '5');
    assert.equal(await focus.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await timerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await timerPage.clock.fastForward(5 * 60_000);
    assert.equal(await time.textContent(), '00:00', 'Completed focus must not start a break.');
    await breakMinutes.fill('31');
    await startBreak.press('Enter');
    assert.equal(await time.textContent(), '00:00');
    assert.equal(await breakControls.isVisible(), true);
    await breakMinutes.fill('2');
    await startBreak.press('Enter');
    assert.equal(await breakControls.isVisible(), false);
    assert.equal(await focus.getByRole('timer', { name: 'Break time remaining', exact: true }).textContent(), '02:00');
    await assertFocused(pauseBreak);
    assert.equal(await minutes.inputValue(), '1');

    await timerPage.clock.fastForward(35_000);
    assert.equal(await time.textContent(), '01:25');
    await pauseBreak.press('Enter');
    await assertFocused(resumeBreak);
    await timerPage.clock.fastForward(3 * 60_000);
    assert.equal(await time.textContent(), '01:25');
    await resumeBreak.press('Enter');
    await assertFocused(pauseBreak);
    await timerPage.clock.fastForward(86_000);
    await focus.getByText('Break complete.', { exact: true }).waitFor();
    await assertFocused(nextFocus);
    await timerPage.clock.fastForward(5 * 60_000);
    assert.equal(await time.textContent(), '00:00', 'Completed break must not start another focus session.');
    assert.equal(await breakControls.isVisible(), false);
    await nextFocus.press('Enter');
    assert.equal(await focus.getByRole('timer', { name: 'Time remaining', exact: true }).textContent(), '01:00');
    await reset.click();
    assert.equal(await time.textContent(), '01:00');
    assert.equal(await focus.getByRole('status').textContent(), '');
    await start.click();
    await timerPage.clock.fastForward(61_000);
    await startBreak.press('Enter');
    assert.equal(await time.textContent(), '02:00');
    await focus.getByRole('button', { name: 'Reset to focus timer', exact: true }).click();
    assert.equal(await time.textContent(), '01:00');
    await start.click();
    await timerPage.clock.fastForward(61_000);
    await startBreak.press('Enter');
    await timerPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(timerPage);
    assert.equal(await jumps.count(), 0);
    assert.equal(await timerPage.locator('#study-tool-jumps').isVisible(), false);
    assert.equal(await durationBeforeLock.evaluate(el => el.isConnected), false);
    await durationBeforeLock.evaluate(el => el.click());
    await durationBeforeLock.dispose();
    assert.equal(await timerPage.locator('#focus-minutes').inputValue(), '25');
    assert.equal(await timerPage.locator('#focus-break-minutes').inputValue(), '5');
    assert.equal(await timerPage.locator('#focus-time').textContent(), '25:00');
    timerPage.off('request', recordTimerRequest);
    assert.deepEqual(timerRequests, [], 'Focus, break and lock controls must not make network requests.');
    await timerPage.getByLabel('Owner access token').fill(token);
    await timerPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await focus.waitFor();
    assert.equal(await time.textContent(), '25:00');
    assert.equal(await breakControls.isVisible(), false);
    await minutes.fill('1');
    await start.click();
    await timerPage.clock.fastForward(61_000);
    await startBreak.press('Enter');
    assert.equal(await time.textContent(), '05:00');
    await timerPage.reload();
    await focus.waitFor();
    assert.equal(await time.textContent(), '25:00');
    assert.equal(await breakControls.isVisible(), false);
    await start.click();

    // Hold only this synthetic logout response; the timer must hide before it
    // resolves and stay reset if the server cannot sign the owner out.
    let finishFailedLogout;
    const heldLogout = new Promise(resolve => { finishFailedLogout = resolve; });
    await timerPage.route('**/api/owner/logout', async route => {
      await heldLogout;
      await route.fulfill({ status: 503 });
    }, { times: 1 });
    const logoutRequest = timerPage.waitForRequest(`${origin}/api/owner/logout`);
    try {
      await timerPage.getByRole('button', { name: 'Sign out' }).press('Enter');
      await logoutRequest;
      await assertFocused(timerPage.getByRole('heading', { name: 'Owner access', exact: true }));
      assert.equal(await timerPage.locator('#focus-timer').isVisible(), false);
      assert.equal(await timerPage.locator('#focus-status').textContent(), '');
    } finally {
      finishFailedLogout();
    }
    await timerPage.getByText(lockedTabMessage, { exact: true }).waitFor();
    await assertOwnerPresentationCleared(timerPage);
    const timerRetry = timerPage.getByRole('button', { name: 'Retry sign-out' });
    assert.equal(await timerRetry.isEnabled(), true);
    await assertFocused(timerRetry);
    await timerPage.getByLabel('Owner access token').fill(token);
    await timerPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await focus.waitFor();
    assert.equal(await time.textContent(), '25:00');
    await start.click();
    await timerPage.getByRole('button', { name: 'Sign out' }).click();
    await timerPage.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await timerPage.locator('#focus-timer').isVisible(), false);
    await timerPage.clock.fastForward(26 * 60_000);
    assert.equal(await timerPage.locator('#focus-status').textContent(), '');
    console.log('Browser focus timer: explicit break, keyboard, 360px, no requests and reset on lock/reload/sign-out passed.');
  } finally {
    await timerContext.close();
  }

  const snoozeContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const externalRequests = [];
    await snoozeContext.route('**/*', route => {
      const { origin: requestOrigin } = new URL(route.request().url());
      if (requestOrigin === origin) return route.continue();
      externalRequests.push(requestOrigin);
      return route.abort();
    });
    const snoozePage = await snoozeContext.newPage();
    snoozePage.setDefaultTimeout(8_000);
    const setSnoozeTime = timestamp => snoozePage.clock.setFixedTime(new Date(timestamp));
    await setSnoozeTime('2027-03-12T23:58:00Z'); // Friday
    await snoozePage.goto(origin);
    await snoozePage.getByText('Worker connected', { exact: true }).waitFor();
    await snoozePage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await snoozePage.getByLabel('Owner access token').fill(token);
    const allOwnerReads = () => [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await snoozePage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    const signIn = snoozePage.getByRole('button', { name: 'Sign in', exact: true });
    await Promise.all([...allOwnerReads(), signIn.click()]);
    const form = snoozePage.getByRole('form', { name: 'Add a manual deadline' });
    const custom = snoozePage.locator('#draft-snooze-form');
    const date = custom.getByLabel('Show again on');
    const submit = custom.getByRole('button', { name: 'Save snooze date' });
    const cancel = custom.getByRole('button', { name: 'Cancel snooze' });
    const groups = snoozePage.locator('#draft-groups');
    const title = 'Synthetic Friday due date';
    const dueLine = title + ' · Due 2027-03-12';
    const snoozedLine = dueLine + ' · Snoozed until 2027-03-15';
    const snooze = groups.getByRole('button', { name: 'Snooze to date: ' + title, exact: true });
    const quick = groups.getByRole('button', { name: 'Snooze until tomorrow: ' + title, exact: true });
    const requests = [];
    const observe = request => requests.push(request.method());
    snoozePage.on('request', observe);
    await form.getByLabel('Title', { exact: true }).fill(title);
    await form.getByLabel('Due date', { exact: true }).fill('2027-03-12');
    await form.getByRole('button', { name: 'Add draft' }).click();
    await snooze.waitFor();
    assert.equal(await quick.isVisible(), true);

    await snooze.press('Enter');
    assert.equal(await date.evaluate(element => document.activeElement === element), true);
    assert.equal(await date.inputValue(), '2027-03-13');
    assert.equal(await date.getAttribute('min'), '2027-03-13');
    await date.fill('2027-03-15');
    await cancel.press('Enter');
    assert.equal(await custom.isVisible(), false);
    assert.equal(await date.inputValue(), '');
    assert.equal(await snooze.evaluate(element => document.activeElement === element), true);
    await groups.getByText(dueLine, { exact: true }).waitFor();
    assert.equal(await groups.getByRole('heading', { name: 'Snoozed' }).count(), 0);

    await snooze.press('Enter');
    await date.fill('2027-03-15');
    await submit.press('Enter');
    await snoozePage.getByText('Snoozed until 2027-03-15 in this browser.', { exact: true }).waitFor();
    await groups.getByText(snoozedLine, { exact: true }).waitFor();
    assert.equal(await snooze.evaluate(element => document.activeElement === element), true);
    assert.equal(await quick.isVisible(), false);
    assert.deepEqual(requests, [], 'Creating, canceling and saving a local snooze must not make requests.');
    snoozePage.off('request', observe);

    await Promise.all([...allOwnerReads(), snoozePage.reload()]);
    await groups.getByText(snoozedLine, { exact: true }).waitFor();
    snoozePage.on('request', observe);
    await snooze.press('Enter');
    assert.equal(await date.inputValue(), '2027-03-15');
    await date.fill('2027-03-13');
    await setSnoozeTime('2027-03-13T00:01:00Z');
    await submit.press('Enter');
    await snoozePage.getByText('Choose a snooze date after today. Nothing was changed.', { exact: true }).waitFor();
    assert.equal(await date.inputValue(), '2027-03-13');
    assert.equal(await date.getAttribute('min'), '2027-03-14');
    assert.equal(await date.evaluate(element => document.activeElement === element), true);
    await groups.getByText(snoozedLine, { exact: true }).waitFor();
    await cancel.press('Enter');

    await setSnoozeTime('2027-03-15T08:00:00Z'); // Monday
    await snoozePage.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await groups.getByRole('heading', { name: 'Due today or overdue' }).waitFor();
    await groups.getByText(dueLine, { exact: true }).waitFor();
    assert.equal(await groups.getByRole('heading', { name: 'Snoozed' }).count(), 0);
    await quick.waitFor();
    await snooze.press('Enter');
    await date.fill('2027-03-17');
    assert.deepEqual(requests, [], 'Local midnight validation and return-to-Today must not make requests.');
    snoozePage.off('request', observe);

    let releaseLogout;
    const logoutHeld = new Promise(resolve => { releaseLogout = resolve; });
    const logoutPath = origin + '/api/owner/logout';
    await snoozePage.route(logoutPath, async route => {
      await logoutHeld;
      return route.continue();
    });
    try {
      await snoozePage.getByRole('button', { name: 'Sign out', exact: true }).click();
      await snoozePage.getByText(pendingSignOutMessage, { exact: true }).waitFor();
      assert.equal(await custom.isVisible(), false);
      assert.equal(await date.inputValue(), '');
      assert.equal(await date.getAttribute('min'), null);
      assert.equal(await snoozePage.locator('#draft-snooze-title').textContent(), '');
      await custom.dispatchEvent('submit');
    } finally {
      releaseLogout();
      await snoozePage.unrouteAll({ behavior: 'wait' });
    }
    await snoozePage.getByText('Signed out.', { exact: true }).waitFor();
    await snoozePage.getByLabel('Owner access token').fill(token);
    await Promise.all([...allOwnerReads(), signIn.click()]);
    await groups.getByText(dueLine, { exact: true }).waitFor();
    assert.equal(await groups.getByRole('heading', { name: 'Snoozed' }).count(), 0);
    assert.deepEqual(externalRequests, []);
    console.log('Browser manual snooze: Friday to Monday, midnight validation, due date and lock preserved.');
  } finally {
    await snoozeContext.close();
  }

  const blockEditContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const externalRequests = [];
    await blockEditContext.route('**/*', route => {
      const { origin: requestOrigin } = new URL(route.request().url());
      if (requestOrigin === origin) return route.continue();
      externalRequests.push(requestOrigin);
      return route.abort();
    });
    const blockPage = await blockEditContext.newPage();
    blockPage.setDefaultTimeout(8_000);
    await blockPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await blockPage.goto(origin);
    await blockPage.getByText('Worker connected', { exact: true }).waitFor();
    await blockPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await blockPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await blockPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, blockPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const hours = blockPage.getByRole('form', { name: 'Preferred study hours' });
    const form = blockPage.getByRole('form', { name: 'Add a study block' });
    const edit = blockPage.locator('#study-block-edit-form');
    const status = blockPage.locator('#study-block-status');
    const title = edit.getByLabel('Block title');
    const date = edit.getByLabel('Block date');
    const start = edit.getByLabel('Block start');
    const end = edit.getByLabel('Block end');
    const save = edit.getByRole('button', { name: 'Save block changes' });
    const cancel = edit.getByRole('button', { name: 'Cancel block edit' });
    const list = blockPage.locator('#study-block-list');
    const warnings = list.locator('.study-block-warning');
    const agenda = blockPage.getByRole('region', { name: 'Next 7 days', exact: true });
    const agendaDate = date => agenda.locator('section').filter({ has: blockPage.locator('time[datetime="' + date + '"]') });
    const estimate = (date, minutes) =>
      agendaDate(date).getByText('Unallocated preferred time: ' + minutes + ' wall-clock minutes.', { exact: true });
    const requests = [];
    const observe = request => requests.push(request.method());
    blockPage.on('request', observe);

    await hours.getByLabel('Start time').fill('14:00');
    await hours.getByLabel('End time').fill('17:00');
    await hours.getByRole('button', { name: 'Save study hours' }).click();
    await hours.getByText('Preferred study hours saved in this browser.').waitFor();
    const addRow = async (name, start, end, result) => {
      await form.getByLabel('Block title').fill(name);
      await form.getByLabel('Block date').fill('2027-03-11');
      await form.getByLabel('Block start').fill(start);
      await form.getByLabel('Block end').fill(end);
      await form.getByRole('button', { name: 'Add study block' }).click();
      await blockPage.getByText(result, { exact: true }).waitFor();
    };
    await addRow('Synthetic first block', '14:30', '15:30', 'Study block saved in this browser.');
    await addRow('Synthetic moved block', '15:00', '16:00', 'Study block saved with an overlap.');
    const old = list.getByRole('button', {
      name: 'Edit study block: Synthetic moved block · 2027-03-11 · 15:00–16:00', exact: true,
    });
    const moved = list.getByRole('button', {
      name: 'Edit study block: Synthetic revised block · 2027-03-12 · 16:00–16:30', exact: true,
    });
    await estimate('2027-03-11', 90).waitFor();
    assert.equal(await warnings.count(), 2);
    await form.getByLabel('Block title').fill('Unsaved Add block');
    await form.getByLabel('Block start').fill('10:00');

    await old.press('Enter');
    await assertFocused(title);
    assert.equal(await start.inputValue(), '15:00');
    await title.fill('Canceled block title');
    await cancel.press('Enter');
    assert.equal(await edit.isVisible(), false);
    await assertFocused(old);
    assert.equal(await title.inputValue(), '');
    assert.equal(await warnings.count(), 2);
    await estimate('2027-03-11', 90).waitFor();

    await old.press('Enter');
    await start.fill('23:00');
    await save.press('Enter');
    await blockPage.getByText('Choose a start time before the end time on the same day.', { exact: true }).waitFor();
    assert.equal(await warnings.count(), 2);
    await old.waitFor();
    await title.fill('Synthetic revised block');
    await date.fill('2027-03-12');
    await start.fill('16:00');
    await end.fill('16:30');
    await save.press('Enter');
    await blockPage.getByText('Study block updated in this browser.', { exact: true }).waitFor();
    assert.equal(await status.textContent(), 'Study block updated in this browser.');
    assert.equal(await edit.isVisible(), false);
    await assertFocused(moved);
    assert.equal(await old.count(), 0);
    assert.equal(await list.locator('li').count(), 2);
    assert.equal(await warnings.count(), 0);
    assert.equal(await form.getByLabel('Block title').inputValue(), 'Unsaved Add block');
    assert.equal(await form.getByLabel('Block start').inputValue(), '10:00');
    await estimate('2027-03-11', 120).waitFor();
    await estimate('2027-03-12', 150).waitFor();
    assert.deepEqual(requests, [], 'Manual study block editing may not make network requests.');
    blockPage.off('request', observe);

    await blockPage.reload();
    await moved.waitFor();
    await estimate('2027-03-12', 150).waitFor();
    assert.equal(await list.locator('li').count(), 2);
    await moved.press('Enter');
    await title.fill('Unsubmitted private block edit');
    await blockPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await blockPage.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await edit.isVisible(), false);
    for (const input of [title, date, start, end]) assert.equal(await input.inputValue(), '');
    await assertOwnerPresentationCleared(blockPage);
    assert.deepEqual(externalRequests, []);
    console.log('Browser study block edits: explicit save, cancel, overlap/estimate updates, reload and privacy passed.');
  } finally {
    await blockEditContext.close();
  }

  const blockCopyContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const outside = [];
    await blockCopyContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      outside.push(requestOrigin);
      return route.abort();
    });
    const copyPage = await blockCopyContext.newPage();
    copyPage.setDefaultTimeout(8_000);
    await copyPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await copyPage.goto(origin);
    await copyPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = () => [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await copyPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await copyPage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup(), copyPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const other = await blockCopyContext.newPage();
    await other.goto(origin);
    await other.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await copyPage.bringToFront();

    const blockTitle = 'Synthetic block <copy>';
    const sourceDay = '2027-03-11';
    const targetDay = '2027-03-12';
    const clock = '15:00–16:00';
    const copyButton = day => copyPage.getByRole('button', {
      name: `Copy to another date: ${blockTitle} · ${day} · ${clock}`, exact: true,
    });
    const sourceCopy = copyButton(sourceDay);
    const copiedCopy = copyButton(targetDay);
    const calendarSource = copyPage.getByRole('button', {
      name: `Prepare calendar file: ${blockTitle} · ${sourceDay} · ${clock}`, exact: true,
    });
    const calendarReview = copyPage.getByRole('region', { name: 'Review the study block calendar file', exact: true });
    const calendarDownload = calendarReview.getByRole('link', { name: 'Download study block calendar file', exact: true });
    const discardCalendar = calendarReview.getByRole('button', { name: 'Discard study block calendar file', exact: true });
    const rawCalendarLink = copyPage.locator('#study-block-calendar-download');
    const confirmForm = copyPage.getByRole('form', { name: 'Copy a study block to another date', exact: true });
    const copyDate = confirmForm.getByLabel('Copy date', { exact: true });
    const confirm = confirmForm.getByRole('button', { name: 'Copy study block', exact: true });
    const cancel = confirmForm.getByRole('button', { name: 'Cancel copy', exact: true });
    const copyCount = confirmForm.getByRole('combobox', { name: 'Number of copies', exact: true });
    const previewWeekly = confirmForm.getByRole('button', { name: 'Preview weekly copies', exact: true });
    const weeklyCopy = confirmForm.getByRole('region', { name: 'Review weekly copies', exact: true });
    const confirmWeekly = weeklyCopy.getByRole('button', { name: 'Add listed weekly copies', exact: true });
    const form = copyPage.getByRole('form', { name: 'Add a study block', exact: true });
    const title = form.getByLabel('Block title', { exact: true });
    const start = form.getByLabel('Block start', { exact: true });
    const end = form.getByLabel('Block end', { exact: true });
    const add = form.getByRole('button', { name: 'Add study block', exact: true });
    const edit = copyPage.getByRole('form', { name: 'Edit a study block', exact: true });
    const editTitle = edit.getByLabel('Block title', { exact: true });
    const read = () => other.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Synthetic study blocks unavailable.'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readonly');
        const request = tx.objectStore('planner').get('study-blocks');
        tx.oncomplete = () => { db.close(); resolve(request.result ?? []); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic study block read aborted.')); };
      };
    }));
    const seed = async (label, date, from, to) => {
      await title.fill(label);
      await form.getByLabel('Block date').fill(date);
      await start.fill(from);
      await end.fill(to);
      await add.press('Enter');
      await copyPage.getByRole('button', { name: `Edit study block: ${label} · ${date} · ${from}–${to}`, exact: true }).waitFor();
      assert.equal(await title.inputValue(), '');
    };
    const requests = [];
    const observe = request => requests.push(request.method());
    await add.waitFor();
    copyPage.on('request', observe);
    let expectedLockSource;
    try {
      await seed(blockTitle, sourceDay, '15:00', '16:00');
      await seed('Synthetic neighbor block', targetDay, '15:30', '16:30');
      const before = await read();
      const original = before.find(block => block.title === blockTitle);
      assert(original);
      await title.fill('Synthetic unsubmitted Add block');
      await start.fill('10:00');

      await copyPage.getByRole('button', { name: `Edit study block: ${blockTitle} · ${sourceDay} · ${clock}`, exact: true }).press('Enter');
      await editTitle.fill('Synthetic unsubmitted Edit block');
      await sourceCopy.press('Enter');
      await copyPage.getByText('Save or cancel the open study block edit before copying.', { exact: true }).waitFor();
      await assertFocused(editTitle);
      assert.equal(await editTitle.inputValue(), 'Synthetic unsubmitted Edit block');
      await edit.getByRole('button', { name: 'Cancel block edit', exact: true }).press('Enter');
      await sourceCopy.press('Enter');
      await assertFocused(copyDate);
      assert.equal(await copyDate.inputValue(), '');
      const reviewed = confirmForm.locator('#study-block-copy-source');
      assert.equal(await reviewed.textContent(), `${blockTitle} · ${sourceDay} · ${clock}`);
      assert.equal(await reviewed.locator('copy').count(), 0);
      await copyDate.fill(sourceDay);
      await confirm.press('Enter');
      await copyPage.getByText('Choose a different valid date. Nothing was copied.', { exact: true }).waitFor();
      await cancel.press('Enter');
      await assertFocused(sourceCopy);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
      assert.deepEqual(await read(), before);

      await sourceCopy.press('Enter');
      await copyDate.fill(targetDay);
      await confirm.press('Enter');
      await copyPage.getByText('Study block copied with an overlap. The original is unchanged.', { exact: true }).waitFor();
      await assertFocused(copiedCopy);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
      assert.equal(await start.inputValue(), '10:00');
      assert.equal(await copyPage.locator('#study-block-list .study-block-warning').count(), 2);
      const after = await read();
      const copied = after.find(block => block.title === blockTitle && block.day === targetDay);
      assert(copied && copied.id !== original.id);
      assert.deepEqual(after, [...before, { ...original, id: copied.id, day: targetDay }]);
      await sourceCopy.press('Enter');
      await copyDate.fill(targetDay);
      await confirm.press('Enter');
      await copyPage.getByText('This study block already exists on that date. Nothing was copied.', { exact: true }).waitFor();
      assert.deepEqual(await read(), after);
      await cancel.press('Enter');

      const oldViewport = copyPage.viewportSize();
      await copyPage.setViewportSize({ width: 320, height: 780 });
      const trace = await copyPage.evaluateHandle(() => {
        const transaction = IDBDatabase.prototype.transaction;
        const open = IDBFactory.prototype.open;
        const revoke = URL.revokeObjectURL;
        const revoked = [];
        URL.revokeObjectURL = function (url) { revoked.push(url); return revoke.call(this, url); };
        const counts = [];
        IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
          counts.push(mode ?? 'readonly'); return transaction.call(this, stores, mode, ...args);
        };
        IDBFactory.prototype.open = function (...args) { counts.push('open'); return open.apply(this, args); };
        return { counts: () => [...counts], revoked: url => revoked.includes(url),
          reset: () => { counts.length = 0; }, restore: () => {
            IDBDatabase.prototype.transaction = transaction;
            IDBFactory.prototype.open = open;
            URL.revokeObjectURL = revoke;
          } };
      });
      const expectedDates = ['2027-03-19', '2027-03-26', '2027-04-02'];
      const weeklyPreview = async () => {
        await copyDate.fill(expectedDates[0]);
        await previewWeekly.press('Enter');
        assert.deepEqual(await weeklyCopy.getByRole('listitem').allTextContents(),
          expectedDates.map(day => `${day} · ${clock} local time`));
      };
      let afterWeekly = after;
      try {
        await calendarSource.press('Enter');
        await assertFocused(discardCalendar);
        await calendarReview.getByText(`${blockTitle} · ${sourceDay} · ${clock} · UTC`, { exact: true }).waitFor();
        const exportWarning = calendarReview.getByText(
          'This file contains the title and times for one event. It doesn’t sync with your calendar. Importing it again can create a duplicate.',
          { exact: true },
        );
        await exportWarning.waitFor({ state: 'visible' });
        await assertNarrowOwnerReflow(copyPage, [calendarReview, exportWarning, calendarDownload]);
        let prevented = await rawCalendarLink.evaluate(link =>
          !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        assert.equal(prevented, true);
        await discardCalendar.press('Enter');
        await assertFocused(calendarSource);
        assert.equal(await rawCalendarLink.getAttribute('href'), null);
        await calendarSource.press('Enter');
        const [file] = await Promise.all([copyPage.waitForEvent('download'), calendarDownload.press('Enter')]);
        assert.equal(file.suggestedFilename(), 'symind-study-block.ics');
        assert.equal(await file.failure(), null);
        const bytes = await readFile(await file.path(), 'utf8');
        assert.match(bytes, /DTSTART:20270311T150000Z\r\nDTEND:20270311T160000Z\r\nTRANSP:OPAQUE\r\n/);
        assert.match(bytes, /SUMMARY:Synthetic block <copy>\r\n/);
        assert.ok(!bytes.includes(original.id) && !bytes.includes(copied.id));
        assert.doesNotMatch(bytes, /Synthetic neighbor block|Unsaved block|ATTENDEE|DESCRIPTION/);
        const blockFilter = copyPage.locator('#study-block-filter');
        const activeBlob = await rawCalendarLink.getAttribute('href');
        assert.match(activeBlob, /^blob:/);
        await blockFilter.selectOption('past');
        assert.equal(await trace.evaluate((log, blob) => log.revoked(blob), activeBlob), true);
        assert.equal(await calendarReview.isVisible(), false);
        assert.equal(await rawCalendarLink.getAttribute('href'), null);
        prevented = await rawCalendarLink.evaluate(link =>
          !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        assert.equal(prevented, true);
        await blockFilter.selectOption('all');
        assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
        assert.deepEqual(await trace.evaluate(log => log.counts()), []);
        assert.deepEqual(await read(), after);
        assert.deepEqual(requests, []);
        await sourceCopy.press('Enter');
        await copyCount.selectOption('3');
        await weeklyPreview();
        await assertFocused(cancel);
        assert.equal(await confirm.isVisible(), false);
        await assertNarrowOwnerReflow(copyPage, [confirmForm, weeklyCopy]);
        await copyDate.evaluate(date => { date.value = '2027-03-20'; });
        await confirmWeekly.press('Enter');
        await copyPage.getByText('Copy choices changed. Preview the weekly dates again. Nothing was copied.', { exact: true }).waitFor();
        assert.equal(await weeklyCopy.isVisible(), false);
        await assertFocused(copyDate);
        assert.deepEqual(await trace.evaluate(log => log.counts()), []);
        await weeklyPreview();
        await cancel.press('Enter');
        await assertFocused(sourceCopy);
        assert.deepEqual(await trace.evaluate(log => log.counts()), []);
        assert.deepEqual(await read(), after);

        await sourceCopy.press('Enter');
        assert.equal(await cancel.getAttribute('aria-keyshortcuts'), null, 'No shortcut before the weekly review.');
        await copyCount.selectOption('3');
        await weeklyPreview();
        assert.equal(await cancel.getAttribute('aria-keyshortcuts'), 'Escape');
        await previewWeekly.focus();
        await copyPage.keyboard.press('Escape');
        assert.equal(await weeklyCopy.isVisible(), true, 'A focused choice outside the review does not cancel.');
        await assertFocused(previewWeekly);
        await confirmWeekly.focus();
        await copyPage.keyboard.press('Shift+Escape');
        assert.equal(await weeklyCopy.isVisible(), true);
        assert.equal(await confirmWeekly.evaluate(button => button.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', bubbles: true, cancelable: true, isComposing: true,
        }))), true, 'A composing/synthetic Escape is not consumed.');
        assert.equal(await weeklyCopy.isVisible(), true);

        const replayKey = await blockCopyContext.newCDPSession(copyPage);
        const escapeKey = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 };
        await confirmWeekly.evaluate(button => {
          delete button.dataset.escapeRepeat;
          button.addEventListener('keydown', event => {
            button.dataset.escapeRepeat = `${event.key}:${event.isTrusted}:${event.repeat}`;
          }, { capture: true, once: true });
        });
        try {
          await replayKey.send('Input.dispatchKeyEvent', { ...escapeKey, type: 'keyDown', autoRepeat: true });
          await replayKey.send('Input.dispatchKeyEvent', { ...escapeKey, type: 'keyUp' });
        } finally { await replayKey.detach(); }
        assert.equal(await confirmWeekly.getAttribute('data-escape-repeat'), 'Escape:true:true');
        assert.equal(await weeklyCopy.isVisible(), true, 'A trusted repeat is not a new deliberate Escape.');
        await assertFocused(confirmWeekly);
        await copyPage.keyboard.press('Escape');
        await copyPage.getByText('Copy canceled. Nothing was copied.', { exact: true }).waitFor();
        await assertFocused(sourceCopy);
        assert.equal(await confirmForm.isVisible(), false);
        assert.equal(await copyPage.locator('#study-block-copy-cancel').getAttribute('aria-keyshortcuts'), null);
        await copyPage.locator('#study-block-copy-weekly-confirm').dispatchEvent('click');
        assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
        assert.equal(await start.inputValue(), '10:00');
        assert.deepEqual(await trace.evaluate(log => log.counts()), []);
        assert.deepEqual(await read(), after);
        assert.deepEqual(requests, []);

        await sourceCopy.press('Enter');
        await copyCount.selectOption('3');
        await weeklyPreview();
        const conflict = { ...original, id: 'synthetic-later-weekly-overlap', title: 'Synthetic later-week conflict',
          day: expectedDates[2], start: '15:30' };
        const setConflict = addConflict => other.evaluate(({ conflict, addConflict }) => new Promise((resolve, reject) => {
          const open = indexedDB.open('symind-browser-drafts', 1);
          open.onerror = () => reject(new Error('Synthetic other-tab blocks unavailable.'));
          open.onsuccess = () => {
            const db = open.result, tx = db.transaction('planner', 'readwrite');
            const table = tx.objectStore('planner'), request = table.get('study-blocks');
            request.onsuccess = () => table.put(addConflict ? [...request.result, conflict] :
              request.result.filter(block => block.id !== conflict.id), 'study-blocks');
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => { db.close(); reject(new Error('Synthetic cross-tab weekly conflict aborted.')); };
          };
        }), { conflict, addConflict });
        await setConflict(true);
        await confirmWeekly.press('Enter');
        await copyPage.getByText('A weekly copy overlaps an existing manual study block. None were added.', { exact: true }).waitFor();
        assert.deepEqual(await read(), [...after, conflict]);
        assert.deepEqual(await trace.evaluate(log => log.counts()), ['readwrite']);
        await setConflict(false);
        await trace.evaluate(log => log.reset());

        await weeklyPreview();
        assert.deepEqual(await trace.evaluate(log => log.counts()), []);
        await confirmWeekly.press('Enter');
        await copyPage.getByText('Added 3 weekly copies in this browser. The original is unchanged.', { exact: true }).waitFor();
        await assertFocused(copyButton(expectedDates[0]));
        afterWeekly = await read();
        const added = afterWeekly.slice(after.length);
        assert.equal(new Set(added.map(block => block.id)).size, 3);
        assert.deepEqual(added.map(({ title, day, start, end }) => ({ title, day, start, end })),
          expectedDates.map(day => ({ title: blockTitle, day, start: '15:00', end: '16:00' })));
        assert.deepEqual(afterWeekly.slice(0, after.length), after);
        assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
        assert.equal(await start.inputValue(), '10:00');
        assert.deepEqual(await trace.evaluate(log => log.counts()), ['readwrite']);
        assert.deepEqual(requests, []);
      } finally {
        await trace.evaluate(log => log.restore());
        await trace.dispose();
        if (oldViewport) await copyPage.setViewportSize(oldViewport);
      }

      await sourceCopy.press('Enter');
      await copyDate.fill('2027-03-13');
      const newerTitle = 'Synthetic newer source in another tab';
      await other.evaluate(({ id, title }) => new Promise((resolve, reject) => {
        const open = indexedDB.open('symind-browser-drafts', 1);
        open.onerror = () => reject(new Error('Synthetic second tab could not open study blocks.'));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          const get = table.get('study-blocks');
          get.onsuccess = () => table.put(get.result.map(block => block.id === id ? { ...block, title } : block), 'study-blocks');
          tx.oncomplete = () => { db.close(); resolve(undefined); };
          tx.onabort = () => { db.close(); reject(new Error('Synthetic source edit aborted.')); };
        };
      }), { id: original.id, title: newerTitle });
      await confirm.press('Enter');
      await copyPage.getByText('The reviewed study block changed or is no longer available. Nothing was copied. Reload and review again.',
        { exact: true }).waitFor();
      expectedLockSource = { ...original, title: newerTitle };
      assert.deepEqual(await read(), afterWeekly.map(block => block.id === original.id ? expectedLockSource : block));
      assert.deepEqual(requests, []);
    } finally {
      copyPage.off('request', observe);
    }

    await Promise.all([...startup(), copyPage.reload()]);
    await copiedCopy.waitFor();
    const persisted = await read();
    await copiedCopy.press('Enter');
    await copyDate.fill('2027-03-13');
    await copyCount.selectOption('2');
    await previewWeekly.press('Enter');
    await weeklyCopy.waitFor();
    requests.length = 0;
    copyPage.on('request', observe);
    try {
      await copyPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(copyPage);
      assert.equal(await copyPage.locator('#study-block-copy-date').inputValue(), '');
      await copyPage.locator('#study-block-copy-form').dispatchEvent('submit');
      await copyPage.locator('#study-block-copy-weekly-confirm').dispatchEvent('click');
      assert.equal(await copyPage.locator('#study-block-copy-count').inputValue(), '1');
      assert.deepEqual(await read(), persisted);
      assert.deepEqual(requests, []);
    } finally {
      copyPage.off('request', observe);
    }
    await Promise.all([...startup(), copyPage.reload()]);
    assert.ok(expectedLockSource);
    const lockSource = persisted.find(block => block.id === expectedLockSource.id);
    assert.deepEqual(lockSource, expectedLockSource);
    const lockLabel = `${lockSource.title} · ${lockSource.day} · ${lockSource.start}–${lockSource.end}`;
    await copyPage.getByRole('button', { name: `Prepare calendar file: ${lockLabel}`, exact: true }).press('Enter');
    await calendarReview.getByText(`${lockLabel} · UTC`, { exact: true }).waitFor();
    await calendarDownload.waitFor();
    requests.length = 0;
    copyPage.on('request', observe);
    try {
      await copyPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      assert.equal(await calendarReview.isVisible(), false);
      assert.equal(await rawCalendarLink.getAttribute('href'), null);
      const prevented = await rawCalendarLink.evaluate(link =>
        !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      assert.equal(prevented, true);
      assert.deepEqual(await read(), persisted);
      assert.deepEqual(requests, []);
    } finally {
      copyPage.off('request', observe);
    }
    assert.deepEqual(outside, []);
    console.log('Browser study block copy and explicit one-event calendar export: explicit date, original/unsaved inputs kept, overlap, stale/duplicate guards, reload and lock.');
  } finally {
    await blockCopyContext.close();
  }

  const removeBlockContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 },
  });
  try {
    const target = await removeBlockContext.newPage();
    target.setDefaultTimeout(8_000);
    await target.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await target.goto(origin);
    await target.getByText('Worker connected', { exact: true }).waitFor();
    await target.getByLabel('Owner access token').fill(token);
    await target.getByRole('button', { name: 'Sign in', exact: true }).click();
    const form = target.getByRole('form', { name: 'Add a study block', exact: true });
    const title = form.getByLabel('Block title', { exact: true });
    const starts = form.getByLabel('Block start', { exact: true });
    const undo = target.getByRole('button', { name: 'Undo last study block removal', exact: true });
    const original = 'Synthetic reviewed study block';
    const edited = 'Synthetic changed study block';
    const unrelated = 'Synthetic unrelated study block';
    const day = '2027-03-10';
    const button = (page, action, name, times) => page.getByRole('button', {
      name: `${action} study block: ${name} · ${day} · ${times}`, exact: true,
    });
    const seed = async (name, from, to) => {
      await title.fill(name);
      await form.getByLabel('Block date', { exact: true }).fill(day);
      await starts.fill(from);
      await form.getByLabel('Block end', { exact: true }).fill(to);
      await form.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      await button(target, 'Edit', name, from + '–' + to).waitFor();
      assert.equal(await title.inputValue(), '');
    };
    await seed(original, '14:00', '15:00');
    await seed(unrelated, '11:00', '12:00');
    const other = await removeBlockContext.newPage();
    await other.goto(origin);
    await other.getByText('Worker connected', { exact: true }).waitFor();
    await button(other, 'Edit', original, '14:00–15:00').waitFor();
    await target.bringToFront();
    const read = () => other.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('symind-browser-drafts', 1);
      req.onerror = () => reject(new Error('Synthetic block list unavailable.'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('planner', 'readonly');
        const get = tx.objectStore('planner').get('study-blocks');
        tx.oncomplete = () => { db.close(); resolve(get.result); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic block read aborted.')); };
      };
    }));
    const before = await read();
    await title.fill('Synthetic unsubmitted Add block');
    await starts.fill('09:30');

    const trace = page => page.evaluateHandle(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const put = IDBObjectStore.prototype.put;
      const records = new WeakMap();
      const calls = [];
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        const record = { mode: tx.mode, keys: [] };
        records.set(tx, record);
        calls.push(record);
        return tx;
      };
      IDBObjectStore.prototype.put = function (value, key) {
        records.get(this.transaction)?.keys.push(key);
        return put.call(this, value, key);
      };
      return { calls: () => [...calls], restore: () => {
        IDBDatabase.prototype.transaction = transaction;
        IDBObjectStore.prototype.put = put;
      } };
    });
    const ask = async (page, control, selected, times, accept) => {
      const dialogReady = page.waitForEvent('dialog');
      const press = control.press('Enter');
      const dialog = await dialogReady;
      const type = dialog.type();
      const message = dialog.message();
      await (accept ? dialog.accept() : dialog.dismiss());
      await press;
      assert.equal(type, 'confirm');
      assert.equal(message, `Remove this saved study block from this browser?\n\n${selected} · ${day} · ${times} local time`);
    };
    await removeBlockContext.setOffline(true);
    await target.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    const observe = request => requests.push(request.method());
    target.on('request', observe);
    const stale = button(target, 'Remove', original, '14:00–15:00');
    const targetTrace = await trace(target);
    try {
      await ask(target, stale, original, '14:00–15:00', false);
      assert.equal(await undo.isVisible(), false);
      assert.deepEqual(await targetTrace.evaluate(log => log.calls()), []);
      assert.deepEqual(await read(), before);

      await other.bringToFront();
      await button(other, 'Edit', original, '14:00–15:00').press('Enter');
      const edit = other.getByRole('form', { name: 'Edit a study block', exact: true });
      await edit.getByLabel('Block title', { exact: true }).fill(edited);
      await edit.getByLabel('Block end', { exact: true }).fill('15:30');
      await edit.getByRole('button', { name: 'Save block changes', exact: true }).press('Enter');
      await button(other, 'Remove', edited, '14:00–15:30').waitFor();
      await target.bringToFront();
      const changed = before.map(row => row.title === original ? { ...row, title: edited, end: '15:30' } : row);
      assert.deepEqual(await read(), changed);

      await ask(target, stale, original, '14:00–15:00', true);
      await target.getByText('The reviewed study block changed or is no longer available. Reload and review it again. Nothing was removed.',
        { exact: true }).waitFor();
      assert.deepEqual(await read(), changed);
      assert.deepEqual(await targetTrace.evaluate(log => log.calls()), [{ mode: 'readwrite', keys: [] }]);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted Add block');
      assert.equal(await starts.inputValue(), '09:30');
      assert.deepEqual(requests, []);

      const staleHandle = await stale.elementHandle();
      const unexpected = [];
      const cancelUnexpected = async dialog => { unexpected.push(dialog.type()); await dialog.dismiss(); };
      target.on('dialog', cancelUnexpected);
      try {
        await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        await assertOwnerPresentationCleared(target);
        assert.equal(await staleHandle.evaluate(el => el.isConnected), false);
        await staleHandle.dispatchEvent('click');
        assert.deepEqual(unexpected, []);
        assert.deepEqual(await targetTrace.evaluate(log => log.calls()), [{ mode: 'readwrite', keys: [] }]);
        assert.deepEqual(await read(), changed);
        assert.deepEqual(requests, []);
      } finally {
        target.off('dialog', cancelUnexpected);
        await staleHandle.dispose();
      }
    } finally {
      target.off('request', observe);
      await targetTrace.evaluate(log => log.restore());
      await targetTrace.dispose();
      await removeBlockContext.setOffline(false);
    }

    await target.reload();
    const fresh = button(target, 'Remove', edited, '14:00–15:30');
    await fresh.waitFor();
    await title.fill('Synthetic unsubmitted after reload');
    await starts.fill('09:45');
    await removeBlockContext.setOffline(true);
    await target.getByText('Browser offline', { exact: true }).waitFor();
    const finalCalls = [];
    const observeFinal = request => finalCalls.push(request.method());
    target.on('request', observeFinal);
    const currentTrace = await trace(target);
    try {
      await ask(target, fresh, edited, '14:00–15:30', true);
      await target.getByText('Study block removed from this browser.', { exact: true }).waitFor();
      assert.equal(await fresh.count(), 0);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted after reload');
      assert.equal(await starts.inputValue(), '09:45');
      assert.deepEqual(await read(), before.filter(row => row.title === unrelated));
      assert.deepEqual(await currentTrace.evaluate(log => log.calls()), [{ mode: 'readwrite', keys: ['study-blocks'] }]);
      assert.deepEqual(finalCalls, []);
      await undo.waitFor();
      for (const colorScheme of ['light', 'dark']) {
        await target.emulateMedia({ colorScheme });
        await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        await assertNarrowOwnerReflow(target, [target.locator('#study-blocks'), undo]);
      }
      assert.deepEqual(await currentTrace.evaluate(log => log.calls()), [{ mode: 'readwrite', keys: ['study-blocks'] }]);

      const removed = before.find(row => row.title === original);
      const expected = { ...removed, title: edited, end: '15:30' };
      await undo.press('Enter');
      await target.getByText('Study block restored in this browser.', { exact: true }).waitFor();
      await assertFocused(button(target, 'Edit', edited, '14:00–15:30'));
      const retained = before.filter(row => row.title === unrelated);
      assert.deepEqual(await read(), [...retained, expected]);
      assert.equal(await undo.isVisible(), false);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted after reload');
      assert.equal(await starts.inputValue(), '09:45');

      await ask(target, fresh, edited, '14:00–15:30', true);
      await undo.waitFor();
      // One explicit synthetic same-device write in the peer tab witnesses
      // a new identity with equal details. The active Undo tab stays visible.
      const peer = { ...expected, id: 'synthetic-peer-study-block' };
      await other.evaluate(block => new Promise((resolve, reject) => {
        const request = indexedDB.open('symind-browser-drafts', 1);
        request.onerror = () => reject(new Error('Synthetic study block store unavailable.'));
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('planner', 'readwrite');
          const store = tx.objectStore('planner');
          const current = store.get('study-blocks');
          current.onsuccess = () => store.put([...current.result, block], 'study-blocks');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onabort = () => { db.close(); reject(new Error('Synthetic peer replacement aborted.')); };
        };
      }), peer);
      await undo.press('Enter');
      await target.getByText('This study block is already present or cannot be restored exactly. Nothing was restored.',
        { exact: true }).waitFor();
      assert.deepEqual(await read(), [...retained, peer]);
      assert.equal(await undo.isVisible(), false);
      assert.equal(await title.inputValue(), 'Synthetic unsubmitted after reload');
      assert.equal(await starts.inputValue(), '09:45');

      await ask(target, button(target, 'Remove', unrelated, '11:00–12:00'), unrelated, '11:00–12:00', true);
      await undo.waitFor();
      const staleUndo = await undo.elementHandle();
      try {
        await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        await assertOwnerPresentationCleared(target);
        await staleUndo.evaluate(control => control.click());
        assert.equal(await undo.isVisible(), false);
        assert.deepEqual(await read(), [peer]);
        assert.deepEqual(await currentTrace.evaluate(log => log.calls()), [
          { mode: 'readwrite', keys: ['study-blocks'] },
          { mode: 'readwrite', keys: ['study-blocks'] },
          { mode: 'readwrite', keys: ['study-blocks'] },
          { mode: 'readwrite', keys: [] },
          { mode: 'readwrite', keys: ['study-blocks'] },
        ]);
        assert.deepEqual(finalCalls, []);
      } finally {
        await staleUndo.dispose();
      }
    } finally {
      target.off('request', observeFinal);
      await currentTrace.evaluate(log => log.restore());
      await currentTrace.dispose();
    }
    console.log('Browser study block removal: native exact review, Cancel and locked stale row quiet, changed row safely refused and exact offline Undo, peer duplicate refused, and locked Undo cleared.');
  } finally {
    await removeBlockContext.close();
  }

  const hoursReviewContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 },
  });
  try {
    const target = await hoursReviewContext.newPage();
    target.setDefaultTimeout(8_000);
    await target.clock.setFixedTime(new Date('2027-03-10T08:00:00Z'));
    await target.goto(origin);
    await target.getByText('Worker connected', { exact: true }).waitFor();
    await target.getByLabel('Owner access token').fill(token);
    await target.getByRole('button', { name: 'Sign in', exact: true }).click();
    const controls = page => {
      const form = page.getByRole('form', { name: 'Preferred study hours', exact: true });
      return { form, start: form.getByLabel('Start time', { exact: true }), end: form.getByLabel('End time', { exact: true }),
        save: form.getByRole('button', { name: 'Save study hours', exact: true }),
        clear: form.getByRole('button', { name: 'Clear study hours', exact: true }), status: form.getByRole('status') };
    };
    const here = controls(target);
    const typeHours = async ({ start, end }, from, to) => { await start.fill(from); await end.fill(to); };
    const saveHours = async (fields, from, to) => {
      await typeHours(fields, from, to);
      await fields.save.press('Enter');
      await fields.status.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    };
    await saveHours(here, '09:00', '11:00');
    const draft = target.getByRole('form', { name: 'Add a manual deadline', exact: true });
    await draft.getByLabel('Title', { exact: true }).fill('Synthetic deadline stays independent of study hours');
    await draft.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    await target.getByRole('button', { name: 'Mark done: Synthetic deadline stays independent of study hours', exact: true }).waitFor();
    const block = target.getByRole('form', { name: 'Add a study block', exact: true });
    await block.getByLabel('Block title', { exact: true }).fill('Synthetic study block stays independent');
    await block.getByLabel('Block date', { exact: true }).fill('2027-03-10');
    await block.getByLabel('Block start', { exact: true }).fill('17:00');
    await block.getByLabel('Block end', { exact: true }).fill('18:00');
    await block.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await target.getByRole('button', { name: /^Edit study block: Synthetic study block stays independent/ }).waitFor();

    const other = await hoursReviewContext.newPage();
    await other.goto(origin);
    await other.getByText('Worker connected', { exact: true }).waitFor();
    const there = controls(other);
    await there.clear.waitFor();
    await other.waitForFunction(() => document.querySelector('#study-hours-clear:enabled') !== null);
    assert.equal(await there.start.inputValue(), '09:00');
    const read = () => other.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('symind-browser-drafts', 1);
      req.onerror = () => reject(new Error('Synthetic study-hours snapshot unavailable.'));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('planner', 'readonly');
        const table = tx.objectStore('planner');
        const hours = table.get('study-hours'), drafts = table.get('drafts'), blocks = table.get('study-blocks');
        tx.oncomplete = () => { db.close(); resolve({ hours: hours.result, drafts: drafts.result, blocks: blocks.result }); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic study-hours snapshot aborted.')); };
      };
    }));
    const original = await read();
    assert.equal(original.drafts.length, 1);
    assert.equal(original.blocks.length, 1);
    await hoursReviewContext.setOffline(true);
    await other.getByText('Browser offline', { exact: true }).waitFor();
    await saveHours(there, '12:00', '14:00');
    await target.bringToFront();
    await target.getByText('Browser offline', { exact: true }).waitFor();
    await typeHours(here, '09:30', '11:30');
    const trace = await target.evaluateHandle(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const openCursor = IDBObjectStore.prototype.openCursor;
      const put = IDBObjectStore.prototype.put;
      const del = IDBObjectStore.prototype.delete;
      const records = new WeakMap();
      const calls = [];
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        const record = { name: this.name, mode: tx.mode, read: [], changes: [] };
        records.set(tx, record);
        calls.push(record);
        return tx;
      };
      IDBObjectStore.prototype.openCursor = function (key, ...args) {
        records.get(this.transaction)?.read.push(key);
        return openCursor.call(this, key, ...args);
      };
      IDBObjectStore.prototype.put = function (value, key) {
        records.get(this.transaction)?.changes.push(['put', key]);
        return put.call(this, value, key);
      };
      IDBObjectStore.prototype.delete = function (key) {
        records.get(this.transaction)?.changes.push(['delete', key]);
        return del.call(this, key);
      };
      return { calls: () => [...calls], restore: () => {
        IDBDatabase.prototype.transaction = transaction;
        IDBObjectStore.prototype.openCursor = openCursor;
        IDBObjectStore.prototype.put = put;
        IDBObjectStore.prototype.delete = del;
      } };
    });
    const record = changes => ({ name: 'symind-browser-drafts', mode: 'readwrite', read: ['study-hours'], changes });
    const ops = () => trace.evaluate(capture => capture.calls());
    const requests = [];
    const observe = request => requests.push(request.method());
    target.on('request', observe);
    const conflict = range => `Saved study hours changed in another tab: ${range}. Nothing was changed here. ` +
      'Your typed times are unchanged. Review the current window before choosing Save or Clear again.';
    const typedUnchanged = async () => {
      assert.equal(await here.start.inputValue(), '09:30');
      assert.equal(await here.end.inputValue(), '11:30');
    };
    const slot = target.getByRole('region', { name: 'Find a study slot', exact: true });
    const search = slot.getByRole('button', { name: 'Find slot', exact: true });
    const assertSlot = async (from, to) => {
      await search.press('Enter');
      await slot.getByText(`2027-03-10 · ${from}–${to} local time. Checked 2027-03-10 at 08:00. Nothing was added.`,
        { exact: true }).waitFor();
    };
    try {
      await here.save.press('Enter');
      await here.status.getByText(conflict('12:00–14:00'), { exact: true }).waitFor();
      await typedUnchanged();
      assert.deepEqual(await read(), { ...original, hours: { start: '12:00', end: '14:00' } });
      await assertSlot('12:00', '12:25');
      assert.deepEqual(await ops(), [record([])]);

      await other.bringToFront();
      await saveHours(there, '14:00', '16:00');
      await target.bringToFront();
      await here.clear.press('Enter');
      await here.status.getByText(conflict('14:00–16:00'), { exact: true }).waitFor();
      await typedUnchanged();
      assert.deepEqual(await read(), { ...original, hours: { start: '14:00', end: '16:00' } });
      await assertSlot('14:00', '14:25');
      assert.deepEqual(await ops(), [record([]), record([])]);

      await here.clear.press('Enter');
      await here.status.getByText('Preferred study hours cleared from this browser.', { exact: true }).waitFor();
      assert.equal(await search.isDisabled(), true);
      assert.deepEqual(await read(), { ...original, hours: undefined });
      await saveHours(here, '10:15', '11:45');
      await assertSlot('10:15', '10:40');
      const expected = [record([]), record([]), record([['delete', 'study-hours']]), record([['put', 'study-hours']])];
      assert.deepEqual(await ops(), expected);

      const oldSave = await here.save.elementHandle();
      try {
        await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        await assertOwnerPresentationCleared(target);
        assert.equal(await oldSave.evaluate(el => el.matches(':disabled')), true);
        await oldSave.evaluate(el => el.form.dispatchEvent(new Event('submit', { cancelable: true })));
        await target.locator('#study-hours-clear').dispatchEvent('click');
      } finally { await oldSave.dispose(); }
      assert.deepEqual(await ops(), expected);
      assert.deepEqual(await read(), { ...original, hours: { start: '10:15', end: '11:45' } });
      assert.deepEqual(requests, []);
    } finally {
      target.off('request', observe);
      await trace.evaluate(capture => capture.restore());
      await trace.dispose();
      await hoursReviewContext.setOffline(false);
    }

    await target.reload();
    await target.waitForFunction(() => document.querySelector('#study-hours-clear:enabled') !== null);
    assert.equal(await here.start.inputValue(), '10:15');
    assert.equal(await here.end.inputValue(), '11:45');
    await assertSlot('10:15', '10:40');
    console.log('Browser preferred hours review: genuine offline two-tab conflict on Save/Clear, same-transaction projection, dirty inputs and separate data intact, lock and reload.');
  } finally {
    await hoursReviewContext.close();
  }

  const blockFilterContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'America/Los_Angeles', viewport: { width: 320, height: 780 },
  });
  try {
    const page = await blockFilterContext.newPage();
    page.setDefaultTimeout(8_000);
    // UTC is already Mar 11, but the browser's local date is still Mar 10.
    await page.clock.setFixedTime(new Date('2027-03-11T07:55:00Z'));
    await page.goto(origin);
    await page.getByText('Worker connected', { exact: true }).waitFor();
    await page.getByLabel('Owner access token').fill(token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    const blocks = page.getByRole('region', { name: 'Study blocks on this browser', exact: true });
    const filter = blocks.getByRole('combobox', { name: 'Show saved study blocks', exact: true });
    const view = blocks.locator('#study-block-filter-status');
    const titleSearch = blocks.getByRole('searchbox', { name: 'Find study blocks by title', exact: true });
    const clearTitleSearch = blocks.getByRole('button', { name: 'Clear study block title search', exact: true });
    const rows = blocks.locator('#study-block-list');
    const form = blocks.getByRole('form', { name: 'Add a study block', exact: true });
    const title = form.getByLabel('Block title', { exact: true });
    const from = form.getByLabel('Block start', { exact: true });
    const seed = async (name, day, start, end) => {
      await title.fill(name);
      await form.getByLabel('Block date', { exact: true }).fill(day);
      await from.fill(start);
      await form.getByLabel('Block end', { exact: true }).fill(end);
      await form.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      await rows.getByRole('button', { name: `Edit study block: ${name} · ${day} · ${start}–${end}`, exact: true }).waitFor();
    };
    const past = 'Synthetic earlier study block';
    const today = 'Synthetic Café [today] block';
    const overlap = 'Synthetic same-day overlapping block';
    const future = 'Synthetic later study block';
    await seed(past, '2027-03-09', '08:00', '08:30');
    await seed(today, '2027-03-10', '08:00', '08:30');
    await seed(overlap, '2027-03-10', '08:15', '08:45');
    await seed(future, '2027-03-11', '08:00', '08:30');
    const hours = page.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('08:00');
    await hours.getByLabel('End time', { exact: true }).fill('10:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await hours.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const upcomingAgenda = page.locator('#weekly-agenda-days');
    const agendaBefore = await upcomingAgenda.textContent();
    assert.match(agendaBefore, /Synthetic later study block/);
    const capacity = blocks.locator('#study-block-capacity');
    const capacityBefore = await capacity.textContent();
    assert.match(capacityBefore, /4 of 100 saved/);
    assert.equal(await filter.inputValue(), 'all');
    assert.equal(await rows.getByRole('listitem').count(), 4);
    await title.fill('Synthetic dirty Add block kept through date filter');
    await from.fill('09:35');
    const oldPast = rows.getByRole('listitem').filter({ hasText: past });
    const detachedControls = await oldPast.getByRole('button').elementHandles();
    assert.equal(await oldPast.getByRole('button', { name: `Prepare calendar file: ${past} · 2027-03-09 · 08:00–08:30`, exact: true }).count(), 1);
    assert.equal(detachedControls.length, 5);
    await blockFilterContext.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    const dialogs = [];
    const observe = request => requests.push(request.method());
    const rejectUnexpected = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
    page.on('request', observe);
    page.on('dialog', rejectUnexpected);
    const trace = await page.evaluateHandle(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const open = IDBFactory.prototype.open;
      const calls = [];
      IDBDatabase.prototype.transaction = function (...args) { calls.push('transaction'); return transaction.apply(this, args); };
      IDBFactory.prototype.open = function (...args) { calls.push('open'); return open.apply(this, args); };
      return { calls: () => [...calls], restore: () => {
        IDBDatabase.prototype.transaction = transaction;
        IDBFactory.prototype.open = open;
      } };
    });
    const rowNames = async () => rows.getByRole('listitem').locator('span').allTextContents();
    const edit = blocks.getByRole('form', { name: 'Edit a study block', exact: true });
    const copy = blocks.getByRole('form', { name: 'Copy a study block to another date', exact: true });
    const forcePast = () => filter.evaluate(el => { el.value = 'past'; el.dispatchEvent(new Event('change')); });
    const assertDirty = async () => {
      assert.equal(await title.inputValue(), 'Synthetic dirty Add block kept through date filter');
      assert.equal(await from.inputValue(), '09:35');
    };
    try {
      await filter.press('ArrowDown');
      await assertFocused(filter);
      assert.equal(await filter.inputValue(), 'upcoming');
      await view.getByText('Showing 3 of 4 saved study blocks. Local date: 2027-03-10.', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(), [
        today + ' · 2027-03-10 · 08:00–08:30', overlap + ' · 2027-03-10 · 08:15–08:45',
        future + ' · 2027-03-11 · 08:00–08:30',
      ]);
      for (const old of detachedControls) {
        assert.equal(await old.evaluate(el => el.isConnected), false);
        await old.dispatchEvent('click');
      }
      assert.equal(await edit.isVisible(), false);
      assert.equal(await copy.isVisible(), false);
      assert.equal(await page.locator('#study-block-calendar-review').isVisible(), false);
      assert.equal(await page.locator('#study-block-calendar-download').getAttribute('href'), null);
      assert.equal(await page.locator('#focus-time').textContent(), '25:00');
      assert.deepEqual(dialogs, []);
      assert.deepEqual(await rows.locator('.study-block-warning').allTextContents(), ['Overlaps ' + overlap, 'Overlaps ' + today]);

      await titleSearch.fill('CAFE\u0301 [TODAY]');
      assert.equal(await view.textContent(), 'Showing 1 of 3 saved study blocks in this date range by title.');
      assert.deepEqual(await rowNames(), [today + ' · 2027-03-10 · 08:00–08:30']);
      assert.deepEqual(await rows.locator('.study-block-warning').allTextContents(), ['Overlaps ' + overlap]);
      const overlapHandoff = upcomingAgenda.getByRole('button', {
        name: `Study block: 08:15–08:45 · ${overlap} · 2027-03-10 · Find in Study Blocks`, exact: true,
      });
      await overlapHandoff.press('Enter');
      assert.equal(await page.locator('#weekly-agenda-navigation-status').textContent(),
        'This study block is hidden by your Study Blocks title search.');
      assert.equal(await titleSearch.inputValue(), 'CAFE\u0301 [TODAY]');
      await titleSearch.fill('earlier');
      assert.equal(await view.textContent(), 'Showing 0 of 3 saved study blocks in this date range by title.');
      assert.equal(await rows.getByText('No saved study blocks match this title in the selected date range.', { exact: true }).count(), 1);
      await clearTitleSearch.press('Enter');
      await assertFocused(titleSearch);
      assert.equal(await titleSearch.inputValue(), '');
      assert.equal(await rows.getByRole('listitem').count(), 3);

      const todayEdit = rows.getByRole('button', { name: 'Edit study block: ' + today + ' · 2027-03-10 · 08:00–08:30', exact: true });
      await todayEdit.press('Enter');
      const editTitle = edit.getByLabel('Block title', { exact: true });
      await editTitle.fill('Synthetic pending edited title');
      assert.equal(await filter.isDisabled(), true);
      assert.equal(await titleSearch.isDisabled(), true);
      await titleSearch.evaluate(el => { el.value = 'Injected filter'; el.dispatchEvent(new Event('input')); });
      assert.equal(await titleSearch.inputValue(), '');
      await forcePast();
      assert.equal(await filter.inputValue(), 'upcoming');
      assert.equal(await editTitle.inputValue(), 'Synthetic pending edited title');
      await edit.getByRole('button', { name: 'Cancel block edit', exact: true }).press('Enter');
      await assertFocused(todayEdit);
      const todayCopy = rows.getByRole('button', { name: 'Copy to another date: ' + today + ' · 2027-03-10 · 08:00–08:30', exact: true });
      await todayCopy.press('Enter');
      const copyDate = copy.getByLabel('Copy date', { exact: true });
      await copyDate.fill('2027-03-12');
      assert.equal(await filter.isDisabled(), true);
      await forcePast();
      assert.equal(await filter.inputValue(), 'upcoming');
      assert.equal(await copyDate.inputValue(), '2027-03-12');
      await copy.getByRole('button', { name: 'Cancel copy', exact: true }).press('Enter');
      await assertFocused(todayCopy);

      await filter.press('ArrowDown');
      assert.equal(await filter.inputValue(), 'past');
      await view.getByText('Showing 1 of 4 saved study blocks. Local date: 2027-03-10.', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(), [past + ' · 2027-03-09 · 08:00–08:30']);
      assert.equal(await upcomingAgenda.textContent(), agendaBefore);
      assert.equal(await capacity.textContent(), capacityBefore);
      const slot = page.getByRole('region', { name: 'Find a study slot', exact: true });
      await slot.getByRole('button', { name: 'Find slot', exact: true }).press('Enter');
      await slot.getByText('2027-03-11 · 08:30–08:55 local time. Checked 2027-03-10 at 23:55. Nothing was added.',
        { exact: true }).waitFor();
      await assertDirty();

      await page.clock.setFixedTime(new Date('2027-03-11T08:01:00Z'));
      await page.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
      await view.getByText('Showing 3 of 4 saved study blocks. Local date: 2027-03-11.', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(), [
        past + ' · 2027-03-09 · 08:00–08:30', today + ' · 2027-03-10 · 08:00–08:30',
        overlap + ' · 2027-03-10 · 08:15–08:45',
      ]);
      await filter.press('Home');
      assert.equal(await filter.inputValue(), 'all');
      assert.equal(await rows.getByRole('listitem').count(), 4);
      await filter.press('ArrowDown');
      await view.getByText('Showing 1 of 4 saved study blocks. Local date: 2027-03-11.', { exact: true }).waitFor();
      assert.deepEqual(await rowNames(), [future + ' · 2027-03-11 · 08:00–08:30']);
      await assertNarrowOwnerReflow(page, [blocks, rows, view]);
      await page.clock.setFixedTime(new Date('2027-03-12T08:01:00Z'));
      await page.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
      await view.getByText('Showing 0 of 4 saved study blocks. Local date: 2027-03-12.', { exact: true }).waitFor();
      await rows.getByText('No saved study blocks match this date range.', { exact: true }).waitFor();
      await titleSearch.fill('later study block');
      assert.equal(await titleSearch.inputValue(), 'later study block');
      await assertDirty();
      assert.deepEqual(await trace.evaluate(log => log.calls()), []);
      assert.deepEqual(requests, []);

      await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(page);
      const hiddenFilter = page.locator('#study-block-filter');
      assert.equal(await hiddenFilter.inputValue(), 'all');
      assert.equal(await hiddenFilter.isDisabled(), true);
      const hiddenSearch = page.locator('#study-block-title-search');
      assert.equal(await hiddenSearch.inputValue(), '');
      assert.equal(await hiddenSearch.isDisabled(), true);
      await hiddenFilter.evaluate(el => { el.value = 'past'; el.dispatchEvent(new Event('change')); });
      assert.equal(await hiddenFilter.inputValue(), 'all');
      assert.equal(await page.locator('#study-block-filter-status').textContent(), '');
      assert.deepEqual(await trace.evaluate(log => log.calls()), []);
      assert.deepEqual(requests, []);
    } finally {
      page.off('request', observe);
      page.off('dialog', rejectUnexpected);
      await trace.evaluate(log => log.restore());
      await trace.dispose();
      for (const old of detachedControls) await old.dispose();
    }
    console.log('Browser study-block filters: offline title and date, Unicode, hidden overlap/handoff, pending actions and Lock, with no changes to agenda, drafts, storage or network.');
  } finally {
    await blockFilterContext.close();
  }

  const editContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const externalRequests = [];
    await editContext.route('**/*', route => {
      const { origin: requestOrigin } = new URL(route.request().url());
      if (requestOrigin === origin) return route.continue();
      externalRequests.push(requestOrigin);
      return route.abort();
    });
    const editPage = await editContext.newPage();
    editPage.setDefaultTimeout(8_000);
    await editPage.clock.setFixedTime(new Date('2027-03-10T10:00:00Z'));
    await editPage.goto(origin);
    await editPage.getByText('Worker connected', { exact: true }).waitFor();
    await editPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await editPage.locator('#draft-edit-form').isVisible(), false);
    await editPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await editPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, editPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const form = editPage.getByRole('form', { name: 'Add a manual deadline' });
    const edit = editPage.locator('#draft-edit-form');
    const title = edit.getByLabel('Title', { exact: true });
    const subject = edit.getByLabel('Subject (optional)', { exact: true });
    const due = edit.getByLabel('Due date', { exact: true });
    const filter = editPage.getByLabel('Filter by subject');
    const draftStatus = editPage.locator('#draft-status');
    const oldTitle = 'Synthetic deadline original';
    const newTitle = 'Synthetic deadline corrected';
    const originalEdit = editPage.getByRole('button', { name: 'Edit: ' + oldTitle, exact: true });
    const newEdit = editPage.getByRole('button', { name: 'Edit: ' + newTitle, exact: true });
    const requests = [];
    const observe = request => requests.push(request.method());
    editPage.on('request', observe);

    await form.getByLabel('Title', { exact: true }).fill(oldTitle);
    await form.getByLabel('Subject (optional)', { exact: true }).fill('Synthetic original subject');
    await form.getByLabel('Due date', { exact: true }).fill('2027-03-10');
    await form.getByRole('button', { name: 'Add draft' }).click();
    await originalEdit.waitFor();
    const subjects = editPage.locator('#subjects-summary');
    const originalSubject = subjects.getByRole('listitem').filter({
      has: editPage.getByRole('heading', { name: 'Subject: Synthetic original subject', exact: true }),
    });
    await originalSubject.getByText('Due today or overdue: 1 · Upcoming: 0 · Snoozed: 0 · Completed: 0',
      { exact: true }).waitFor();
    assert.equal(await originalSubject.locator('time').getAttribute('datetime'), '2027-03-10');
    await editPage.getByRole('button', { name: 'Mark done: ' + oldTitle, exact: true }).click();
    await editPage.getByRole('button', { name: 'Reopen: ' + oldTitle, exact: true }).waitFor();
    await form.getByLabel('Title', { exact: true }).fill('Unsaved Add field');
    await filter.selectOption('Synthetic original subject');

    await originalEdit.focus();
    await editPage.keyboard.press('Enter');
    assert.equal(await title.evaluate(element => document.activeElement === element), true);
    assert.equal(await title.inputValue(), oldTitle);
    await title.fill('Canceled change');
    await edit.getByRole('button', { name: 'Cancel edit' }).press('Enter');
    assert.equal(await edit.isVisible(), false);
    assert.equal(await title.inputValue(), '');
    assert.equal(await originalEdit.evaluate(element => document.activeElement === element), true);

    await originalEdit.press('Enter');
    assert.equal(await title.inputValue(), oldTitle);
    await title.fill(newTitle);
    await subject.fill('Synthetic corrected subject');
    await due.fill('2027-03-12');
    await edit.getByRole('button', { name: 'Save changes' }).press('Enter');
    await editPage.getByText('Deadline updated in this browser.', { exact: true }).waitFor();
    assert.equal(await draftStatus.textContent(), 'Deadline updated in this browser.');
    assert.equal(await filter.inputValue(), 'Synthetic original subject');
    assert.equal(await filter.evaluate(element => document.activeElement === element), true);
    assert.equal(await edit.isVisible(), false);
    assert.equal(await form.getByLabel('Title', { exact: true }).inputValue(), 'Unsaved Add field');
    await filter.selectOption('');
    const draftGroups = editPage.locator('#draft-groups');
    const updatedLine = newTitle + ' · Due 2027-03-12 · Synthetic corrected subject';
    await draftGroups.getByText(updatedLine, { exact: true }).waitFor();
    await editPage.getByRole('button', { name: 'Reopen: ' + newTitle, exact: true }).waitFor();
    const correctedSubject = subjects.getByRole('listitem').filter({
      has: editPage.getByRole('heading', { name: 'Subject: Synthetic corrected subject', exact: true }),
    });
    await correctedSubject.getByText('Due today or overdue: 0 · Upcoming: 0 · Snoozed: 0 · Completed: 1',
      { exact: true }).waitFor();
    assert.equal(await correctedSubject.getByText('No active deadlines.', { exact: true }).isVisible(), true);
    assert.equal(await correctedSubject.locator('time').count(), 0);
    assert.equal(await originalSubject.count(), 0);
    assert.deepEqual(requests, [], 'Manual deadline add, completion, edit and cancel must not send requests.');
    editPage.off('request', observe);

    await editPage.reload();
    await draftGroups.getByText(updatedLine, { exact: true }).waitFor();
    await editPage.getByRole('button', { name: 'Reopen: ' + newTitle, exact: true }).waitFor();
    await newEdit.press('Enter');
    await title.fill('Unsaved private edit field');
    await editPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await editPage.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await edit.isVisible(), false);
    for (const input of [title, subject, due]) assert.equal(await input.inputValue(), '');
    await assertOwnerPresentationCleared(editPage);
    assert.deepEqual(externalRequests, []);
    console.log('Browser manual deadlines: edit, cancel, keyboard focus, reload persistence and sign-out privacy passed.');
  } finally {
    await editContext.close();
  }

  const prepContext = await browser.newContext({ timezoneId: 'UTC', serviceWorkers: 'block' });
  try {
    const outside = [];
    await prepContext.route('**/*', route => {
      const candidate = new URL(route.request().url()).origin;
      if (candidate === origin) return route.continue();
      outside.push(candidate);
      return route.abort();
    });
    const prepPage = await prepContext.newPage();
    prepPage.setDefaultTimeout(8_000);
    await prepPage.clock.setFixedTime(new Date('2027-03-10T09:30:00Z'));
    await prepPage.goto(origin);
    await prepPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await prepPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await prepPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, prepPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const prep = prepPage.getByRole('region', { name: 'Preview prep sessions for a deadline', exact: true });
    const prepForm = prep.getByRole('form', { name: 'Manual deadline prep preview', exact: true });
    const deadline = prepForm.locator('select[name="deadline"]');
    const minutes = prep.getByLabel('Session length (minutes)', { exact: true });
    const count = prepForm.locator('select[name="sessions"]');
    const run = prep.getByRole('button', { name: 'Preview prep sessions', exact: true });
    const status = prep.getByRole('status');
    const results = prep.getByRole('listitem');
    const title = 'Synthetic manual deadline <prep> '.padEnd(160, 'W');
    const completed = 'Synthetic completed deadline not for prep';
    const manual = prepPage.getByRole('form', { name: 'Add a manual deadline' });
    const seed = async label => {
      await manual.getByLabel('Title', { exact: true }).fill(label);
      await manual.getByLabel('Due date', { exact: true }).fill('2027-03-13');
      await manual.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await prepPage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
    };
    await seed(title);
    await seed(completed);
    await prepPage.getByRole('button', { name: 'Mark done: ' + completed, exact: true }).press('Enter');
    await prepPage.getByRole('button', { name: 'Reopen: ' + completed, exact: true }).waitFor();
    await status.getByText('Save preferred study hours before previewing prep sessions.', { exact: true }).waitFor();
    assert.equal(title.length, 160);
    const hours = prepPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('09:00');
    await hours.getByLabel('End time', { exact: true }).fill('11:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await prepPage.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const blocks = prepPage.getByRole('form', { name: 'Add a study block', exact: true });
    await blocks.getByLabel('Block title', { exact: true }).fill('Synthetic busy Wednesday-plus-one');
    await blocks.getByLabel('Block date', { exact: true }).fill('2027-03-11');
    await blocks.getByLabel('Block start', { exact: true }).fill('09:00');
    await blocks.getByLabel('Block end', { exact: true }).fill('11:00');
    await blocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await prepPage.locator('#study-block-status').getByText('Study block saved in this browser.', { exact: true }).waitFor();
    const single = prepPage.getByRole('region', { name: 'Find a study slot', exact: true });
    await single.getByRole('button', { name: 'Find slot', exact: true }).press('Enter');
    await single.getByRole('button', { name: 'Use these times', exact: true }).waitFor();
    const singleBefore = await single.getByRole('status').textContent();
    const blockTitle = blocks.getByLabel('Block title', { exact: true });
    const blockDate = blocks.getByLabel('Block date', { exact: true });
    const blockStart = blocks.getByLabel('Block start', { exact: true });
    const blockEnd = blocks.getByLabel('Block end', { exact: true });
    const blankDay = await blockDate.inputValue();
    await blockTitle.fill('Synthetic unsaved block remains');
    const requests = [];
    const observe = request => requests.push(request.method());
    prepPage.on('request', observe);
    await prepPage.evaluate(() => {
      const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
      window.prepTrace = { calls: [], restore: () => {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
      IDBFactory.prototype.open = function (...args) {
        window.prepTrace.calls.push('open');
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.prepTrace.calls.push('transaction');
        return transaction.apply(this, args);
      };
    });
    try {
      await prepContext.setOffline(true);
      await prepPage.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await prepPage.evaluate(() => navigator.onLine), false);
      assert.equal(await deadline.getByRole('option', { name: new RegExp(completed) }).count(), 0);
      await prepPage.setViewportSize({ width: 320, height: 780 });
      const deadlineLabel = prep.locator('label').filter({ has: prepPage.locator('select[name="deadline"]') });
      await assertNarrowOwnerReflow(prepPage, [prep, prep.locator('fieldset'), deadlineLabel]);
      for (const [control, name] of [[deadline, 'Manual deadline'], [count, 'Number of sessions']]) {
        assert.deepEqual(await control.evaluate(element => Array.from(element.labels ?? [], label =>
          [...label.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim())),
        [name], 'Native select must retain its associated label.');
      }
      assert.equal(await deadline.evaluate(element => {
        const control = element.getBoundingClientRect();
        const labelBounds = element.closest('label').getBoundingClientRect();
        return control.width > 0 && control.left >= labelBounds.left && control.right <= labelBounds.right + 1;
      }), true, 'The native deadline control must fit inside its label.');
      const choiceLabel = title + ' · Due 2027-03-13';
      assert.ok((await deadline.locator('option').allTextContents()).includes(choiceLabel));
      await deadline.press('Home');
      await deadline.press('ArrowDown');
      assert.equal(await deadline.evaluate(element => element.selectedOptions[0]?.textContent), choiceLabel);
      await deadline.press('Tab');
      await assertFocused(minutes);
      await minutes.fill('30');
      await count.selectOption('3');
      await run.press('Enter');
      await status.getByText('Found 2 of 3 requested sessions before 2027-03-13. 1 did not fit in the date window. Nothing was added.',
        { exact: true }).waitFor();
      assert.deepEqual(await results.locator('span').allTextContents(), [
        '2027-03-10 · 09:30–10:00 local time', '2027-03-12 · 09:00–09:30 local time',
      ]);
      const first = prep.getByRole('button', { name: 'Use these times: 2027-03-10 · 09:30–10:00 local time', exact: true });
      const second = prep.getByRole('button', { name: 'Use these times: 2027-03-12 · 09:00–09:30 local time', exact: true });
      await assertNarrowOwnerReflow(prepPage, [prep, results.first(), results.last()]);
      const secondBox = await second.boundingBox();
      assert.ok(secondBox && secondBox.x >= 0 && secondBox.x + secondBox.width <= 320);
      await run.focus();
      await prepPage.keyboard.press('Tab');
      await assertFocused(first);
      await prepPage.keyboard.press('Tab');
      await assertFocused(second);
      await prepPage.keyboard.press('Enter');
      await status.getByText('The study block form has unsaved changes. Nothing was changed.', { exact: true }).waitFor();
      await assertFocused(second);
      assert.equal(await blockTitle.inputValue(), 'Synthetic unsaved block remains');
      assert.deepEqual(await Promise.all([blockDate.inputValue(), blockStart.inputValue(), blockEnd.inputValue()]), [blankDay, '', '']);
      await blockTitle.fill('');
      await second.press('Enter');
      await status.getByText('Times copied to the manual study block form. Nothing was added.', { exact: true }).waitFor();
      await assertFocused(blockTitle);
      assert.deepEqual(await Promise.all([blockTitle.inputValue(), blockDate.inputValue(), blockStart.inputValue(), blockEnd.inputValue()]),
        ['', '2027-03-12', '09:00', '09:30']);
      assert.equal(await prepPage.locator('#study-block-list li').count(), 1);
      assert.equal(await single.getByRole('status').textContent(), singleBefore);
      await blockDate.fill(blankDay);
      await blockStart.fill('');
      await blockEnd.fill('');

      await prepPage.clock.setFixedTime(new Date('2027-03-10T10:01:00Z'));
      await first.press('Enter');
      await status.getByText('This prep session is no longer current. Preview again. Nothing was added.', { exact: true }).waitFor();
      await assertFocused(first);
      assert.deepEqual(await Promise.all([blockDate.inputValue(), blockStart.inputValue(), blockEnd.inputValue()]), [blankDay, '', '']);
      await prepPage.clock.setFixedTime(new Date('2027-03-10T09:30:00Z'));
      const stale = await second.elementHandle();
      assert.ok(stale);
      await minutes.fill('35');
      assert.equal(await results.count(), 0);
      await stale.evaluate(button => button.click());
      await stale.dispose();
      await assertFocused(minutes);
      assert.deepEqual(await Promise.all([blockDate.inputValue(), blockStart.inputValue(), blockEnd.inputValue()]), [blankDay, '', '']);
      await run.press('Enter');
      await results.first().waitFor();
      await prepPage.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
      assert.equal(await results.count(), 0);
      assert.deepEqual(await prepPage.evaluate(() => window.prepTrace.calls), []);
      assert.deepEqual(requests, [], 'Preview, refresh and handoff must not use IndexedDB or HTTP.');
    } finally {
      prepPage.off('request', observe);
      await prepContext.setOffline(false);
      await prepPage.evaluate(() => { window.prepTrace.restore(); delete window.prepTrace; });
    }

    await run.press('Enter');
    await results.first().waitFor();
    await prepPage.getByRole('button', { name: 'Mark done: ' + title, exact: true }).press('Enter');
    await status.getByText('Add a future, open manual deadline that is not snoozed.', { exact: true }).waitFor();
    assert.equal(await results.count(), 0);
    await prepPage.getByRole('button', { name: 'Reopen: ' + title, exact: true }).press('Enter');
    await deadline.selectOption({ label: title + ' · Due 2027-03-13' });
    await run.press('Enter');
    await results.first().waitFor();
    const beforeLock = await results.first().getByRole('button', { name: /^Use these times:/ }).elementHandle();
    assert.ok(beforeLock);
    const lock = prepPage.getByRole('button', { name: 'Lock this tab', exact: true });
    await lock.press('Enter');
    await assertOwnerPresentationCleared(prepPage);
    await beforeLock.evaluate(button => button.click());
    await beforeLock.dispose();
    assert.equal(await prepPage.locator('#deadline-prep-results button').count(), 0);
    assert.equal(await prepPage.locator('#study-block-form [name=start]').inputValue(), '');
    assert.equal(await prepPage.locator('#study-block-form [name=end]').inputValue(), '');
    await prepPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await prepPage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(prepPage);
    assert.equal((await prepPage.locator('#deadline-prep-form select[name=deadline]').textContent()).includes(title), false);
    assert.deepEqual(outside, []);
    console.log('Browser prep preview: exact bounded slots and shortfall, offline 320px row handoff, dirty/stale/lock guards, no I/O, unchanged single slot.');
  } finally {
    await prepContext.close();
  }

  const weekContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 } });
  try {
    const outside = [];
    await weekContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      outside.push(requestOrigin);
      return route.abort();
    });
    const weekPage = await weekContext.newPage();
    weekPage.setDefaultTimeout(8_000);
    await weekPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await weekPage.goto(origin);
    await weekPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await weekPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await weekPage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup, weekPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);

    const week = weekPage.getByRole('region', { name: 'Preview a manual study week', exact: true });
    const preview = week.getByRole('button', { name: 'Preview manual week', exact: true });
    const options = week.locator('#manual-week-choices').getByRole('checkbox');
    const minutes = week.getByRole('spinbutton', { name: 'Minutes per deadline (5–120)', exact: true });
    const effort = week.getByRole('region', { name: 'Optional time per deadline', exact: true });
    const efforts = effort.getByRole('spinbutton');
    const skipDate = week.getByRole('combobox', { name: 'Skip a date', exact: true });
    const status = week.locator('#manual-week-status');
    const search = week.getByRole('searchbox', { name: 'Find a deadline to plan', exact: true });
    const searchStatus = week.locator('#manual-week-search-status');
    const clearSearch = week.getByRole('button', { name: 'Clear deadline filter', exact: true });
    const rows = week.getByRole('list', { name: 'Manual weekly suggestions', exact: true }).getByRole('listitem');
    const explain = week.getByRole('button', { name: 'Explain sessions that didn’t fit', exact: true });
    const reasons = week.getByRole('region', { name: 'Why sessions didn’t fit', exact: true });
    const reviewOpen = week.getByRole('button', { name: 'Review adding these sessions', exact: true });
    const review = week.getByRole('region', { name: 'Review adding manual study sessions', exact: true });
    const cancel = review.getByRole('button', { name: 'Cancel adding sessions', exact: true });
    const confirm = review.getByRole('button', { name: 'Add reviewed sessions', exact: true });
    const long = 'Synthetic long deadline <weekly> '.padEnd(160, 'W');
    const completed = 'Synthetic completed weekly deadline';
    const deferred = 'Synthetic postponed weekly deadline';
    const manual = weekPage.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const seed = async (title, due = '2027-03-11') => {
      await manual.getByLabel('Title', { exact: true }).fill(title);
      await manual.getByLabel('Due date', { exact: true }).fill(due);
      await manual.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await weekPage.getByRole('button', { name: 'Mark done: ' + title, exact: true }).waitFor();
    };
    await seed(long);
    await seed('Synthetic second weekly deadline');
    await seed('Synthetic third weekly deadline');
    await seed(completed);
    await seed(deferred);
    await seed('Synthetic same-day weekly deadline', '2027-03-10');
    await seed('Synthetic beyond-window weekly deadline', '2027-03-17');
    await weekPage.getByRole('button', { name: 'Mark done: ' + completed, exact: true }).press('Enter');
    await weekPage.getByRole('button', { name: 'Reopen: ' + completed, exact: true }).waitFor();
    await weekPage.getByRole('button', { name: 'Snooze until tomorrow: ' + deferred, exact: true }).press('Enter');
    await weekPage.getByRole('button', { name: 'Unsnooze: ' + deferred, exact: true }).waitFor();
    const hours = weekPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('09:00');
    await hours.getByLabel('End time', { exact: true }).fill('10:30');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await weekPage.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const block = weekPage.getByRole('form', { name: 'Add a study block', exact: true });
    const title = block.getByLabel('Block title', { exact: true });
    await title.fill('Synthetic shared busy gap');
    await block.getByLabel('Block date', { exact: true }).fill('2027-03-10');
    await block.getByLabel('Block start', { exact: true }).fill('09:25');
    await block.getByLabel('Block end', { exact: true }).fill('09:30');
    await block.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await weekPage.locator('#study-block-status').getByText('Study block saved in this browser.', { exact: true }).waitFor();
    await title.fill('Synthetic unsaved manual block');
    const solo = weekPage.getByRole('region', { name: 'Find a study slot', exact: true });
    await solo.getByRole('button', { name: 'Find slot', exact: true }).press('Enter');
    await solo.getByRole('button', { name: 'Use these times', exact: true }).waitFor();
    const soloResult = await solo.getByRole('status').textContent();

    const duplicate = 'Synthetic duplicate [practice]';
    const accented = 'Café [1]';
    const secondSubject = 'Algebra .';
    const duplicateOption = subject => week.getByRole('checkbox', {
      name: `${duplicate} · Due 2027-03-11 · ${subject}`, exact: true,
    });
    const duplicateRow = subject => weekPage.locator('#draft-groups').getByRole('listitem').filter({
      hasText: `${duplicate} · Due 2027-03-11 · ${subject}`,
    });
    for (const subject of [accented, secondSubject]) {
      await manual.getByLabel('Title', { exact: true }).fill(duplicate);
      await manual.getByLabel('Subject (optional)', { exact: true }).fill(subject);
      await manual.getByLabel('Due date', { exact: true }).fill('2027-03-11');
      await manual.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await duplicateOption(subject).waitFor();
    }
    const filterRequests = [];
    const observeFilter = request => filterRequests.push(request.method());
    const filterProbe = await weekPage.evaluateHandle(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      let count = 0;
      IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (...args) { count++; return transaction.apply(this, args); };
      return { count: () => count, restore() {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
    });
    weekPage.on('request', observeFilter);
    try {
      await weekContext.setOffline(true);
      await weekPage.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await weekPage.evaluate(() => navigator.onLine), false);
      const labels = week.locator('#manual-week-choices li label');
      const original = await labels.allTextContents();
      const retained = await duplicateOption(secondSubject).elementHandle();
      assert.ok(retained);

      await search.fill('[PRACTICE]');
      await searchStatus.getByText('2 matching deadlines.', { exact: true }).waitFor();
      assert.equal(await options.count(), 2);
      assert.equal(await duplicateOption(accented).isChecked(), false);
      assert.equal(await duplicateOption(secondSubject).isChecked(), false);
      await search.fill('CAFE\u0301 [1]');
      await searchStatus.getByText('1 matching deadline.', { exact: true }).waitFor();
      assert.equal(await options.count(), 1);
      assert.equal(await duplicateOption(accented).isChecked(), false);
      await retained.evaluate(input => {
        input.click();
        input.checked = true;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      assert.equal(await retained.evaluate(input => input.checked), false);
      await duplicateOption(accented).press('Space');
      await efforts.first().fill('20');
      await search.fill('algebra .');
      await searchStatus.getByText('1 matching deadline. 1 selected deadline stays visible.', { exact: true }).waitFor();
      assert.equal(await duplicateOption(accented).isChecked(), true);
      assert.equal(await duplicateOption(secondSubject).isChecked(), false);
      assert.equal(await efforts.first().inputValue(), '20');
      await duplicateOption(secondSubject).press('Space');
      assert.deepEqual(await labels.allTextContents(), original);
      const shortcut = weekPage.locator('#desk-weekly-review');
      const resume = shortcut.getByRole('button', { name: 'Resume weekly review', exact: true });
      const shortcutCount = shortcut.locator('#desk-weekly-review-count');
      const desk = weekPage.getByRole('navigation', { name: 'Study desk', exact: true });
      await weekPage.clock.setFixedTime(new Date('2027-03-10T08:30:00Z'));
      assert.equal(await shortcut.isVisible(), false);
      await preview.press('Enter');
      assert.equal(await shortcut.isVisible(), false, 'A preview alone does not put an action on the overview.');
      await reviewOpen.press('Enter');
      assert.equal(await shortcutCount.textContent(), '2 sessions ready for your review. Nothing was saved.');
      const pendingRows = await review.getByRole('listitem').allTextContents();
      assert.equal(pendingRows.length, 2);
      for (const colorScheme of ['light', 'dark']) {
        await weekPage.emulateMedia({ colorScheme });
        await weekPage.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        await desk.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
        await weekPage.waitForURL(url => url.hash === '#inbox');
        await desk.getByRole('link', { name: 'Today', exact: true }).press('Enter');
        await weekPage.waitForURL(url => url.hash === '#planner');
        await assertNarrowOwnerReflow(weekPage, [shortcut, resume, shortcutCount]);
        await resume.press('Enter');
        await assertFocused(cancel);
        assert.deepEqual(await review.getByRole('listitem').allTextContents(), pendingRows);
        assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
        if (colorScheme === 'light') {
          await cancel.press('Enter');
          assert.equal(await shortcut.isVisible(), false);
          assert.equal(await shortcutCount.textContent(), '');
          await reviewOpen.press('Enter');
          assert.equal(await shortcutCount.textContent(), '2 sessions ready for your review. Nothing was saved.');
        }
      }
      await weekPage.evaluate(() => { document.documentElement.style.fontSize = ''; });
      await weekPage.emulateMedia({ colorScheme: 'light' });
      const oldResume = await resume.elementHandle();
      assert.ok(oldResume);
      await weekPage.clock.setFixedTime(new Date('2027-03-10T11:00:00Z'));
      await resume.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      await assertFocused(status);
      assert.equal(await shortcut.isVisible(), false);
      assert.equal(await shortcutCount.textContent(), '');
      await oldResume.evaluate(button => button.click());
      await oldResume.dispose();
      assert.equal(await review.isVisible(), false);
      assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');

      await weekPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
      await preview.press('Enter');
      assert.equal(await rows.count(), 2);
      const fitted = week.locator('#manual-week-results').getByRole('checkbox');
      const firstSubjectResult = fitted.and(week.getByRole('checkbox', { name: / · Café \[1\] · / }));
      const secondSubjectResult = fitted.and(week.getByRole('checkbox', { name: / · Algebra \. · / }));
      const firstSuggestion = await firstSubjectResult.getAttribute('aria-label');
      const secondSuggestion = await secondSubjectResult.getAttribute('aria-label');
      assert.ok(firstSuggestion?.startsWith(`Keep suggested session: ${duplicate} · Due 2027-03-11 · ${accented} · `));
      assert.ok(secondSuggestion?.startsWith(`Keep suggested session: ${duplicate} · Due 2027-03-11 · ${secondSubject} · `));
      assert.match(secondSuggestion, /2027-03-10 · \d{2}:\d{2}–\d{2}:\d{2} local time/);
      await reviewOpen.press('Enter');
      const reviewBefore = await review.getByRole('listitem').allTextContents();
      await search.fill('no literal [.*] match');
      await searchStatus.getByText('0 matching deadlines. 2 selected deadlines stay visible.', { exact: true }).waitFor();
      assert.equal(await options.count(), 2);
      assert.equal(await duplicateOption(accented).isChecked(), true);
      assert.equal(await duplicateOption(secondSubject).isChecked(), true);
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), reviewBefore);
      const currentEffort = await efforts.evaluateAll(inputs => inputs.map(input => input.value).sort());
      assert.deepEqual(currentEffort, ['', '20']);
      await assertNarrowOwnerReflow(weekPage, [week, searchStatus]);
      await clearSearch.press('Enter');
      await assertFocused(search);
      assert.equal(await search.inputValue(), '');
      assert.equal(await searchStatus.textContent(), '');
      assert.equal(await options.count(), original.length);
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), reviewBefore);
      await cancel.press('Enter');
      await firstSubjectResult.press('Space');
      await reviewOpen.press('Enter');
      await assertFocused(cancel);
      assert.deepEqual(await review.getByRole('listitem').allTextContents(),
        [secondSuggestion.replace('Keep suggested session: ', '')]);
      assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
      await assertNarrowOwnerReflow(weekPage, [review, review.getByRole('listitem').first()]);
      await cancel.press('Enter');
      await assertFocused(reviewOpen);
      assert.equal(await review.isVisible(), false);
      assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
      await duplicateOption(accented).press('Space');
      await duplicateOption(secondSubject).press('Space');
      await retained.dispose();
      assert.equal(await filterProbe.evaluate(probe => probe.count()), 0);
      assert.deepEqual(filterRequests, [], 'The weekly chooser filter and preview must not use HTTP.');
    } finally {
      weekPage.off('request', observeFilter);
      await filterProbe.evaluate(probe => probe.restore());
      await filterProbe.dispose();
      await weekContext.setOffline(false);
    }
    for (const subject of [accented, secondSubject]) {
      weekPage.once('dialog', dialog => dialog.accept());
      await duplicateRow(subject).getByRole('button', { name: 'Remove: ' + duplicate, exact: true }).press('Enter');
      await duplicateRow(subject).waitFor({ state: 'detached' });
    }

    const requests = [];
    const observe = request => requests.push(request.method());
    weekPage.on('request', observe);
    await weekPage.evaluate(() => {
      const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
      window.weekTrace = { calls: [], restore() {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
      IDBFactory.prototype.open = function (...args) {
        window.weekTrace.calls.push('open');
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.weekTrace.calls.push('transaction');
        return transaction.apply(this, args);
      };
    });
    try {
      assert.equal(await options.count(), 3);
      assert.equal(await week.getByRole('checkbox', { name: long + ' · Due 2027-03-11', exact: true }).count(), 1);
      const orderedLabels = await week.locator('#manual-week-choices li label').evaluateAll(labels =>
        labels.map(label => label.textContent.trim()));
      await preview.press('Enter');
      await status.getByText('Choose one to five manual deadlines.', { exact: true }).waitFor();
      await assertFocused(status);
      for (const index of [2, 0, 1]) {
        await options.nth(index).press('Space');
        assert.equal(await options.nth(index).isChecked(), true);
      }
      await minutes.fill('30');
      await preview.press('Enter');
      await status.getByText('Suggested 2 of 3 sessions. 1 did not fit. Checked 2027-03-10 at 09:00 local time. Nothing was added.',
        { exact: true }).waitFor();
      await assertFocused(status);
      assert.deepEqual(await rows.allTextContents(), [
        orderedLabels[0] + ' · 2027-03-10 · 09:30–10:00 local time',
        orderedLabels[1] + ' · 2027-03-10 · 10:00–10:30 local time',
        orderedLabels[2] + ' · No session fit before the due date.',
      ]);
      assert.equal(await rows.locator('weekly').count(), 0);
      await assertNarrowOwnerReflow(weekPage, [week, week.locator('fieldset'), week.locator('#manual-week-choices'), rows.first()]);
      assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
      assert.equal(await weekPage.locator('#study-block-list li').count(), 1);
      assert.equal(await solo.getByRole('status').textContent(), soloResult);
      assert.equal(await skipDate.inputValue(), '');
      assert.deepEqual(await skipDate.getByRole('option').allTextContents(), [
        'None', '2027-03-10', '2027-03-11', '2027-03-12', '2027-03-13', '2027-03-14', '2027-03-15', '2027-03-16',
      ]);
      await assertNarrowOwnerReflow(weekPage, [
        week.locator('label[for="manual-week-skip-date"]'), week.locator('#manual-week-skip-help'),
      ]);
      await minutes.focus();
      await weekPage.keyboard.press('Tab');
      await assertFocused(skipDate);
      // A native select can compute overflow: clip independently of its rendered bounds.
      const skipBounds = await skipDate.evaluate(element => {
        const { left, right } = element.getBoundingClientRect();
        return { left, right, width: innerWidth, client: element.clientWidth, scroll: element.scrollWidth };
      });
      assert.ok(skipBounds.client > 0 && skipBounds.scroll <= skipBounds.client &&
        skipBounds.left >= 0 && skipBounds.right <= skipBounds.width, 'The complete date control must fit at 320px.');
      assert.equal(await efforts.count(), 3);
      await weekPage.keyboard.press('Tab');
      await assertFocused(efforts.first());
      await assertNarrowOwnerReflow(weekPage, [effort, effort.locator('li').first()]);
      await efforts.nth(0).fill('15');
      await efforts.nth(1).fill('45');
      await preview.press('Enter');
      assert.deepEqual(await rows.allTextContents(), [
        orderedLabels[0] + ' · 2027-03-10 · 09:00–09:15 local time · Requested 15 min',
        orderedLabels[1] + ' · 2027-03-10 · 09:30–10:15 local time · Requested 45 min',
        orderedLabels[2] + ' · No session fit before the due date. · Requested 30 min',
      ]);
      assert.equal(await reasons.isVisible(), false);
      await explain.press('Enter');
      await assertFocused(reasons.getByRole('heading', { name: 'Why sessions didn’t fit', exact: true }));
      assert.deepEqual(await reasons.getByRole('listitem').allTextContents(), [
        orderedLabels[2] + ' · 30 min · A session would fit without the earlier suggestions in this preview.',
      ]);
      assert.doesNotMatch(await reasons.textContent(), /Synthetic shared busy gap|\d{2}:\d{2}/);
      await assertNarrowOwnerReflow(weekPage, [week, reasons, reasons.getByRole('listitem').first()]);
      assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
      assert.deepEqual(await weekPage.evaluate(() => window.weekTrace.calls), []);
      assert.deepEqual(requests, []);
      await reviewOpen.press('Enter');
      assert.match(await review.getByRole('listitem').nth(1).textContent(), /09:30–10:15 local time · Requested 45 min$/);
      await efforts.nth(1).evaluate(input => { input.value = '46'; });
      await confirm.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
      assert.equal(await reasons.isVisible(), false);
      await efforts.nth(1).fill('121');
      await preview.press('Enter');
      assert.equal(await rows.count(), 0);
      assert.equal(await efforts.nth(1).evaluate(input => input.validity.rangeOverflow), true);
      await efforts.nth(0).fill('');
      await efforts.nth(1).fill('');
      assert.deepEqual(await weekPage.evaluate(() => window.weekTrace.calls), []);
      assert.deepEqual(requests, []);

      await skipDate.selectOption('2027-03-11');
      assert.equal(await rows.count(), 0);
      await preview.press('Enter');
      await reviewOpen.press('Enter');
      await review.getByText(/Skipped 2027-03-11 for this preview\./).waitFor();
      await skipDate.evaluate(select => { select.value = '2027-03-10'; });
      await confirm.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);

      await skipDate.selectOption('2027-03-11');
      await preview.press('Enter');
      await reviewOpen.press('Enter');
      await skipDate.selectOption('2027-03-10');
      await review.waitFor({ state: 'hidden' });
      await weekPage.locator('#manual-week-review-confirm').dispatchEvent('click');
      assert.equal(await rows.count(), 0);
      await preview.press('Enter');
      await status.getByText(/Suggested 0 of 3 sessions\. 3 did not fit\. Skipped 2027-03-10\./).waitFor();
      assert.deepEqual(await rows.allTextContents(), orderedLabels.map(label => label + ' · No session fit before the due date.'));
      assert.equal(await reviewOpen.isVisible(), false);
      await explain.press('Enter');
      assert.equal(await reasons.getByText(/would fit if you did not skip the selected date/).count(), 3);
      await skipDate.evaluate(select => { select.value = ''; });
      await explain.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      assert.equal(await reasons.isVisible(), false);
      assert.deepEqual(await weekPage.evaluate(() => window.weekTrace.calls), []);
      assert.deepEqual(requests, []);
      await skipDate.selectOption('');
      await preview.press('Enter');
      await reviewOpen.press('Enter');
      await assertFocused(cancel);
      await review.getByText('Add 2 manual study block(s) to this browser only. 1 requested session(s) that did not fit will not be added.',
        { exact: true }).waitFor();
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), [
        orderedLabels[0] + ' · 2027-03-10 · 09:30–10:00 local time',
        orderedLabels[1] + ' · 2027-03-10 · 10:00–10:30 local time',
      ]);
      await assertNarrowOwnerReflow(weekPage, [review, review.getByRole('listitem').first()]);
      await cancel.press('Enter');
      await assertFocused(reviewOpen);
      assert.equal(await rows.count(), 3);
      await reviewOpen.press('Enter');
      await weekPage.clock.setFixedTime(new Date('2027-03-10T09:35:01Z'));
      await confirm.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
      assert.deepEqual(await weekPage.evaluate(() => window.weekTrace.calls), []);
      await weekPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
      await minutes.fill('35');
      assert.equal(await rows.count(), 0);
      await preview.press('Enter');
      await rows.first().waitFor();
      await weekPage.getByRole('button', { name: 'Refresh preferred time estimates', exact: true }).press('Enter');
      assert.equal(await rows.count(), 0);
      assert.deepEqual(await weekPage.evaluate(() => window.weekTrace.calls), []);
      assert.deepEqual(requests, []);
    } finally {
      weekPage.off('request', observe);
      await weekPage.evaluate(() => { window.weekTrace.restore(); delete window.weekTrace; });
    }

    await preview.press('Enter');
    await rows.first().waitFor();
    await weekPage.getByRole('button', { name: 'Mark done: ' + long, exact: true }).press('Enter');
    await weekPage.getByRole('button', { name: 'Reopen: ' + long, exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    assert.equal(await options.count(), 2);
    await minutes.fill('30');
    await preview.press('Enter');
    await reviewOpen.press('Enter');
    await confirm.press('Enter');
    await status.getByText('Finish or cancel other planner edits, then review again. Nothing was added.', { exact: true }).waitFor();
    assert.equal(await title.inputValue(), 'Synthetic unsaved manual block');
    assert.equal(await weekPage.locator('#study-block-list li').count(), 1);
    await title.fill('');

    const competing = await weekContext.newPage();
    await competing.goto(origin);
    await competing.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await weekPage.bringToFront();
    await preview.press('Enter');
    await reviewOpen.press('Enter');
    await competing.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Synthetic other-tab planner is unavailable.'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readwrite');
        tx.oncomplete = () => { db.close(); resolve(undefined); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic hours update aborted.')); };
        tx.objectStore('planner').put({ start: '09:00', end: '10:45' }, 'study-hours');
      };
    }));
    await confirm.press('Enter');
    await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
    assert.equal(await weekPage.locator('#study-block-list li').count(), 1);

    const reloadOwnerPage = async () => {
      const reads = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
        const response = await weekPage.waitForResponse(candidate =>
          candidate.url() === origin + path && candidate.request().method() === 'GET');
        assert.equal(response.status(), 200);
        assert.equal(await response.finished(), null);
      });
      await Promise.all([...reads, weekPage.reload()]);
      await weekPage.getByText('Signed in as the owner.', { exact: true }).waitFor();
    };
    await reloadOwnerPage();
    const chooseAll = async () => {
      await options.first().waitFor();
      assert.equal(await options.count(), 2);
      for (const option of await options.all()) await option.check();
    };
    await chooseAll();
    requests.length = 0;
    weekPage.on('request', observe);
    await weekPage.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      window.weekCommitTrace = { modes: [], restore() { IDBDatabase.prototype.transaction = transaction; } };
      IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
        window.weekCommitTrace.modes.push(mode ?? 'readonly');
        return transaction.call(this, stores, mode, ...args);
      };
    });
    try {
      await minutes.fill('30');
      await skipDate.selectOption('2027-03-11');
      await efforts.nth(0).fill('15');
      await efforts.nth(1).fill('45');
      await preview.press('Enter');
      await reviewOpen.press('Enter');
      await review.getByText(/Skipped 2027-03-11 for this preview\./).waitFor();
      assert.deepEqual(await weekPage.evaluate(() => window.weekCommitTrace.modes), []);
      await confirm.press('Enter');
      await status.getByText('Added 2 manual study block(s) in this browser. No calendar was changed.', { exact: true }).waitFor();
      const batch = week.getByRole('list', { name: 'Study sessions just saved in this browser', exact: true });
      assert.equal(await batch.getByRole('listitem').count(), 2);
      assert.equal(await weekPage.locator('#study-block-list li').count(), 3);
      await weekPage.locator('#study-block-list').getByText(/09:00–09:15/).waitFor();
      await weekPage.locator('#study-block-list').getByText(/09:30–10:15/).waitFor();
      const prepareWeekCalendar = week.getByRole('button', { name: 'Prepare saved sessions calendar file', exact: true });
      const downloadWeekCalendar = week.getByRole('link', { name: 'Download saved sessions calendar file', exact: true });
      assert.equal(await downloadWeekCalendar.count(), 0, 'Saving is not consent to create a calendar file.');
      await prepareWeekCalendar.dispatchEvent('click');
      assert.equal(await downloadWeekCalendar.count(), 0);
      await prepareWeekCalendar.press('Enter');
      const savedCalendarHelp = week.locator('#manual-week-saved-status');
      await savedCalendarHelp.getByText(
        'Prepared 2 saved study session(s) using UTC. Review the sessions above before downloading. ' +
        'No calendar was changed. This file does not sync with your calendar. ' +
        'Importing it again can create duplicate events.',
        { exact: true },
      ).waitFor({ state: 'visible' });
      assert.equal(await downloadWeekCalendar.getAttribute('aria-describedby'), 'manual-week-saved-status');
      const [savedWeekDownload] = await Promise.all([weekPage.waitForEvent('download'), downloadWeekCalendar.press('Enter')]);
      assert.equal(savedWeekDownload.suggestedFilename(), 'symind-saved-study-sessions.ics');
      const calendar = await readFile(await savedWeekDownload.path(), 'utf8');
      assert.equal((calendar.match(/BEGIN:VEVENT/g) ?? []).length, 2);
      assert.match(calendar, /DTSTART:20270310T090000Z\r\nDTEND:20270310T091500Z/);
      assert.match(calendar, /DTSTART:20270310T093000Z\r\nDTEND:20270310T101500Z/);
      assert.doesNotMatch(calendar, /Synthetic shared busy gap|URL:/);
      await week.getByRole('button', { name: 'Discard saved sessions calendar file', exact: true }).press('Enter');
      assert.equal(await downloadWeekCalendar.count(), 0);
      assert.equal(await week.locator('#manual-week-calendar-download').getAttribute('href'), null);
      assert.equal(await weekPage.locator('#study-block-list li').count(), 3);
      assert.deepEqual(await weekPage.evaluate(() => window.weekCommitTrace.modes), ['readwrite']);
      assert.deepEqual(requests, []);
    } finally {
      weekPage.off('request', observe);
      await weekPage.evaluate(() => { window.weekCommitTrace.restore(); delete window.weekCommitTrace; });
    }
    await reloadOwnerPage();
    await chooseAll();
    assert.equal(await week.locator('#manual-week-saved-sessions button').count(), 0, 'Saved-block receipt does not survive reload.');
    assert.equal(await weekPage.locator('#study-block-list li').count(), 3);
    assert.equal(await skipDate.inputValue(), '', 'Reload does not keep the reviewed exclusion.');
    assert.deepEqual(await efforts.evaluateAll(inputs => inputs.map(input => input.value)), ['', '']);
    // Preserve the all-same-date tests above. Give only the kept-subset fixture
    // distinct due dates, so its exact order cannot depend on generated UUIDs.
    await weekPage.getByRole('button', { name: 'Edit: Synthetic third weekly deadline', exact: true }).press('Enter');
    const laterDeadline = weekPage.getByRole('form', { name: 'Edit a manual deadline', exact: true });
    await laterDeadline.getByLabel('Due date', { exact: true }).fill('2027-03-12');
    await laterDeadline.getByRole('button', { name: 'Save changes', exact: true }).press('Enter');
    await weekPage.getByText('Deadline updated in this browser.', { exact: true }).waitFor();
    await laterDeadline.waitFor({ state: 'hidden' });
    await weekPage.locator('#draft-groups').getByText('Synthetic third weekly deadline · Due 2027-03-12', { exact: true }).waitFor();
    await chooseAll();
    await weekContext.setOffline(true);
    await weekPage.getByText('Browser offline', { exact: true }).waitFor();
    assert.equal(await weekPage.evaluate(() => navigator.onLine), false);
    const kept = week.locator('#manual-week-results').getByRole('checkbox');
    const keptStatus = week.locator('#manual-week-kept-status');
    const receipt = week.getByRole('list', { name: 'Study sessions just saved in this browser', exact: true });
    const savedDescription = 'Synthetic third weekly deadline · 2027-03-10 · 10:15–10:25';
    const findSaved = receipt.getByRole('button', { name: 'Find saved session in Study Blocks: ' + savedDescription, exact: true });
    const findFeedback = week.locator('#manual-week-saved-status');
    requests.length = 0;
    weekPage.on('request', observe);
    const keepTrace = await weekPage.evaluateHandle(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      const calls = [];
      IDBFactory.prototype.open = function (...args) { calls.push('open'); return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (target, mode, ...args) {
        calls.push(mode ?? 'readonly');
        return transaction.call(this, target, mode, ...args);
      };
      return { calls, restore() {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
    });
    try {
      await minutes.fill('10');
      await title.fill('Synthetic unsaved block while choosing sessions');
      await preview.press('Enter');
      await assertFocused(status);
      await weekPage.keyboard.press('Tab');
      await assertFocused(kept.first());
      const promised = [
        'Synthetic second weekly deadline · Due 2027-03-11 · 2027-03-10 · 09:15–09:25 local time',
        'Synthetic third weekly deadline · Due 2027-03-12 · 2027-03-10 · 10:15–10:25 local time',
      ];
      assert.deepEqual(await rows.allTextContents(), promised);
      assert.deepEqual(await kept.evaluateAll(inputs => inputs.map(input => input.checked)), [true, true]);
      assert.equal(await kept.first().getAttribute('aria-label'), 'Keep suggested session: ' + promised[0]);
      await assertNarrowOwnerReflow(weekPage, [week, rows.first(), keptStatus]);
      const oldChoice = await kept.first().elementHandle();
      assert.ok(oldChoice);

      await kept.first().press('Space');
      await kept.last().press('Space');
      await keptStatus.getByText('Select at least one fitted session to review. Nothing was added.', { exact: true }).waitFor();
      assert.equal(await reviewOpen.isDisabled(), true);
      await reviewOpen.dispatchEvent('click');
      assert.equal(await review.isVisible(), false);
      assert.deepEqual(await rows.allTextContents(), promised);

      await kept.last().press('Space');
      await reviewOpen.press('Enter');
      await assertFocused(cancel);
      const reviewedText = promised[1];
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), [reviewedText]);
      await review.getByText(/1 fitted suggestion\(s\) left unchecked will not be added\./).waitFor();
      await kept.first().press('Space');
      await assertFocused(kept.first());
      assert.equal(await review.isVisible(), false);
      await weekPage.locator('#manual-week-review-confirm').dispatchEvent('click');
      assert.equal(await title.inputValue(), 'Synthetic unsaved block while choosing sessions');

      await preview.press('Enter');
      await oldChoice.evaluate(input => input.click());
      await oldChoice.dispose();
      assert.deepEqual(await kept.evaluateAll(inputs => inputs.map(input => input.checked)), [true, true]);
      await kept.first().press('Space');
      await reviewOpen.press('Enter');
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), [reviewedText]);
      await kept.first().evaluate(input => { input.checked = true; });
      await confirm.press('Enter');
      await status.getByText('The reviewed plan is no longer current. Nothing was added. Preview it again.', { exact: true }).waitFor();
      assert.equal(await rows.count(), 0);
      assert.equal(await receipt.isVisible(), false);
      assert.deepEqual(await keepTrace.evaluate(trace => trace.calls), []);

      await title.fill('');
      await preview.press('Enter');
      await kept.first().press('Space');
      await reviewOpen.press('Enter');
      assert.deepEqual(await review.getByRole('listitem').allTextContents(), [reviewedText]);
      assert.deepEqual(await keepTrace.evaluate(trace => trace.calls), []);
      await confirm.press('Enter');
      await status.getByText('Added 1 manual study block(s) in this browser. No calendar was changed.', { exact: true }).waitFor();
      const saved = weekPage.locator('#study-block-list');
      assert.equal(await saved.locator('li').count(), 4);
      const target = saved.getByText(savedDescription, { exact: true });
      await target.waitFor();
      assert.equal(await saved.getByText(/09:15–09:25/).count(), 0);
      assert.equal(await saved.locator('li > span').filter({ hasText: /^Synthetic third weekly deadline ·/ }).count(), 2);
      assert.equal(await receipt.getByRole('listitem').count(), 1);
      await assertNarrowOwnerReflow(weekPage, [receipt, receipt.getByRole('listitem')]);
      const blockFilter = weekPage.locator('#study-block-filter');
      await blockFilter.selectOption('past');
      await title.fill('Synthetic unsaved block while finding a saved session');
      await findSaved.press('Enter');
      await findFeedback.getByText('This study block is hidden by your Study Blocks date filter.', { exact: true }).waitFor();
      await assertFocused(findSaved);
      assert.equal(await blockFilter.inputValue(), 'past');
      assert.equal(await title.inputValue(), 'Synthetic unsaved block while finding a saved session');
      await blockFilter.selectOption('all');
      await findSaved.press('Enter');
      await assertFocused(target);
      assert.equal(await findFeedback.textContent(), '');
      assert.equal(await blockFilter.inputValue(), 'all');
      assert.equal(await title.inputValue(), 'Synthetic unsaved block while finding a saved session');
      await title.fill('');
      assert.deepEqual(await keepTrace.evaluate(trace => trace.calls), ['readwrite']);
      assert.deepEqual(requests, []);
    } finally {
      weekPage.off('request', observe);
      await keepTrace.evaluate(trace => trace.restore());
      await keepTrace.dispose();
      await weekContext.setOffline(false);
    }
    const retiredSession = await findSaved.elementHandle();
    assert.ok(retiredSession);
    await weekPage.clock.setFixedTime(new Date('2027-03-10T08:30:00Z'));
    await skipDate.selectOption('2027-03-11');
    await minutes.fill('5');
    await efforts.nth(0).fill('10');
    await preview.press('Enter');
    assert.equal(await receipt.isVisible(), false);
    await retiredSession.evaluate(button => button.click());
    await assertFocused(status);
    await kept.first().press('Space');
    await reviewOpen.press('Enter');
    {
      await search.fill('synthetic private filter');
      assert.equal(await review.isVisible(), true);
      const resumeBeforeLock = await weekPage.getByRole('button', { name: 'Resume weekly review', exact: true }).elementHandle();
      assert.ok(resumeBeforeLock);
      const beforeKeepLock = await kept.last().elementHandle();
      assert.ok(beforeKeepLock);
      const beforeLock = await options.first().elementHandle();
      assert.ok(beforeLock);
      requests.length = 0;
      weekPage.on('request', observe);
      try {
        await weekPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        await beforeLock.evaluate(input => input.click());
        await beforeLock.dispose();
        await beforeKeepLock.evaluate(input => input.click());
        await beforeKeepLock.dispose();
        await resumeBeforeLock.evaluate(button => button.click());
        await resumeBeforeLock.dispose();
        assert.equal(await weekPage.locator('#desk-weekly-review').evaluate(element => element.hidden), true);
        assert.equal(await weekPage.locator('#manual-week-search').inputValue(), '');
        assert.equal(await weekPage.locator('#manual-week-choices input:checked').count(), 0);
        await weekPage.locator('#manual-week-review-confirm').dispatchEvent('click');
        await weekPage.locator('#manual-week-explain').dispatchEvent('click');
        await assertOwnerPresentationCleared(weekPage);
        assert.equal(await weekPage.locator('#manual-week-explanation').evaluate(element => element.hidden), true);
        assert.equal(await weekPage.locator('#manual-week-results input').count(), 0);
        assert.equal(await weekPage.locator('#manual-week-kept-status').textContent(), '');
        await retiredSession.evaluate(button => button.click());
        await retiredSession.dispose();
        // The accessible region is hidden after Lock; inspect cleared raw DOM.
        const retiredReceipt = weekPage.locator('#manual-week-saved-sessions');
        assert.equal(await retiredReceipt.evaluate(element => element.hidden), true);
        assert.equal(await retiredReceipt.textContent(), '');
        assert.equal(await weekPage.locator('#manual-week-saved-status').textContent(), '');
        assert.equal(await weekPage.locator('#manual-week-minutes').inputValue(), '25');
        assert.equal(await weekPage.locator('#manual-week-skip-date').inputValue(), '');
        assert.deepEqual(requests, []);
      } finally {
        weekPage.off('request', observe);
      }
    }
    assert.deepEqual(outside, []);
    console.log('Browser manual weekly plan: zero I/O for preview/review/cancel, expiry and cross-tab refusal, atomic local add, reload and lock.');
  } finally {
    await weekContext.close();
  }

  const cleanupContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const offOrigin = [];
    await cleanupContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      offOrigin.push(requestOrigin);
      return route.abort();
    });
    const cleanupPage = await cleanupContext.newPage();
    cleanupPage.setDefaultTimeout(8_000);
    await cleanupPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await cleanupPage.goto(origin);
    await cleanupPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await cleanupPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await cleanupPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, cleanupPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);

    const form = cleanupPage.getByRole('form', { name: 'Add a manual deadline' });
    const title = form.getByLabel('Title', { exact: true });
    const subject = form.getByLabel('Subject (optional)', { exact: true });
    const add = form.getByRole('button', { name: 'Add draft', exact: true });
    const filter = cleanupPage.getByLabel('Filter by subject', { exact: true });
    const trigger = cleanupPage.getByRole('button', { name: 'Review completed deadlines for removal', exact: true });
    const review = cleanupPage.getByRole('region', { name: 'Review removal of completed deadlines', exact: true });
    const cancel = review.getByRole('button', { name: 'Cancel removal', exact: true });
    const confirm = review.getByRole('button', { name: 'Permanently remove listed deadlines', exact: true });
    const items = review.getByRole('listitem');
    const localRequests = [];
    const observe = request => localRequests.push(request.method());
    await add.waitFor();
    cleanupPage.on('request', observe);
    const seed = async (label, group, done) => {
      await title.fill(label);
      if (group) await subject.fill(group);
      await add.click();
      const mark = cleanupPage.getByRole('button', { name: 'Mark done: ' + label, exact: true });
      await mark.waitFor();
      if (done) {
        await mark.press('Enter');
        await cleanupPage.getByRole('button', { name: 'Reopen: ' + label, exact: true }).waitFor();
      }
    };
    const first = 'Synthetic cleanup <first>';
    const second = 'Synthetic cleanup second';
    const another = 'Synthetic completed elsewhere';
    const unassigned = 'Synthetic completed without subject';
    const active = 'Synthetic still active';
    const otherActive = 'Synthetic to complete in another tab';
    await seed(first, 'Cleanup A', true);
    await seed(second, 'Cleanup A', true);
    await seed(another, 'Cleanup B', true);
    await seed(unassigned, '', true);
    await seed(active, 'Cleanup A', false);
    await seed(otherActive, 'Cleanup A', false);
    await filter.selectOption('Cleanup A');
    await title.fill('Synthetic unsaved input');
    await trigger.press('Enter');
    await assertFocused(cancel);
    assert.equal(await items.count(), 2);
    assert.deepEqual(await items.allTextContents(), [first, second].map(name => name + ' · Due 2027-03-10 · Cleanup A'));
    assert.equal(await items.locator('first').count(), 0);
    await review.getByText('2 completed manual deadline(s). Subject: Cleanup A.', { exact: true }).waitFor();
    await cancel.press('Enter');
    await assertFocused(trigger);
    assert.equal(await title.inputValue(), 'Synthetic unsaved input');
    await cleanupPage.getByRole('button', { name: 'Reopen: ' + first, exact: true }).waitFor();

    await trigger.press('Enter');
    const other = await cleanupContext.newPage();
    try {
      await other.goto(origin);
      await other.getByRole('button', { name: 'Reopen: ' + second, exact: true }).press('Enter');
      await other.getByRole('button', { name: 'Mark done: ' + second, exact: true }).waitFor();
      await confirm.press('Enter');
      await cleanupPage.getByText('The reviewed completed deadlines changed. Nothing was removed. Reload and review again.',
        { exact: true }).waitFor();
      assert.equal(await title.inputValue(), 'Synthetic unsaved input');
      await other.getByRole('button', { name: 'Reopen: ' + first, exact: true }).waitFor();
    } finally {
      await other.close();
    }
    assert.deepEqual(localRequests, [], 'Review, cancellation and stale rejection are browser-local.');
    cleanupPage.off('request', observe);

    await cleanupPage.reload();
    await cleanupPage.getByRole('button', { name: 'Mark done: ' + second, exact: true }).waitFor();
    localRequests.length = 0;
    cleanupPage.on('request', observe);
    await filter.selectOption('Cleanup A');
    await title.fill('Synthetic unsaved input after refresh');
    await trigger.press('Enter');
    assert.deepEqual(await items.allTextContents(), [first + ' · Due 2027-03-10 · Cleanup A']);
    const concurrent = await cleanupContext.newPage();
    try {
      await concurrent.goto(origin);
      await concurrent.getByRole('button', { name: 'Mark done: ' + otherActive, exact: true }).press('Enter');
      await concurrent.getByRole('button', { name: 'Reopen: ' + otherActive, exact: true }).waitFor();
    } finally {
      await concurrent.close();
    }
    await confirm.press('Enter');
    await cleanupPage.getByText('Removed 1 completed deadline(s) from this browser.', { exact: true }).waitFor();
    await assertFocused(filter);
    assert.equal(await title.inputValue(), 'Synthetic unsaved input after refresh');
    assert.equal(await cleanupPage.locator('#draft-groups').getByText(first, { exact: false }).count(), 0);
    await cleanupPage.getByRole('button', { name: 'Reopen: ' + otherActive, exact: true }).waitFor();
    await cleanupPage.getByRole('button', { name: 'Mark done: ' + active, exact: true }).waitFor();
    assert.deepEqual(localRequests, [], 'Confirmed cleanup must not contact the Worker or another site.');
    cleanupPage.off('request', observe);

    await cleanupPage.reload();
    await cleanupPage.getByRole('button', { name: 'Reopen: ' + another, exact: true }).waitFor();
    await cleanupPage.getByRole('button', { name: 'Mark done: ' + second, exact: true }).waitFor();
    assert.equal(await cleanupPage.locator('#draft-groups').getByText(first, { exact: false }).count(), 0);
    await cleanupPage.getByText('Manual deadlines in this browser: 5 of 200 saved, including completed and snoozed. Last loaded count.',
      { exact: true }).waitFor();
    await trigger.press('Enter');
    await review.getByText('3 completed manual deadline(s). All subjects, including deadlines without a subject.',
      { exact: true }).waitFor();
    await items.getByText(unassigned + ' · Due 2027-03-10 · No subject', { exact: true }).waitFor();
    await cleanupPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await cleanupPage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(cleanupPage);
    assert.deepEqual(offOrigin, []);
    console.log('Browser completed deadline cleanup: explicit local review, cancellation, stale-tab atomicity, scoped removal and lock passed.');
  } finally {
    await cleanupContext.close();
  }


  const editRecoveryContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
    viewport: { width: 320, height: 780 } });
  try {
    await editRecoveryContext.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const left = await editRecoveryContext.newPage();
    left.setDefaultTimeout(8_000);
    await left.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await left.goto(origin);
    await left.getByLabel('Owner access token').fill(token);
    await left.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    const openEdit = (tab, name) => tab.getByRole('button', { name: 'Edit: ' + name, exact: true });
    const editor = tab => tab.getByRole('form', { name: 'Edit a manual deadline', exact: true });
    const save = tab => editor(tab).getByRole('button', { name: 'Save changes', exact: true });
    const title = tab => editor(tab).getByLabel('Title', { exact: true });
    const subject = tab => editor(tab).getByLabel('Subject (optional)', { exact: true });
    const due = tab => editor(tab).getByLabel('Due date', { exact: true });
    const formAdd = tab => tab.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const add = async (tab, name) => {
      await formAdd(tab).getByLabel('Title', { exact: true }).fill(name);
      await formAdd(tab).getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await openEdit(tab, name).waitFor();
    };
    const original = 'Synthetic deadline for edit recovery';
    const proposed = 'Synthetic proposed deadline';
    const removed = 'Synthetic deleted and recreated deadline';
    await add(left, original);
    await add(left, removed);
    const right = await editRecoveryContext.newPage();
    right.setDefaultTimeout(8_000);
    await right.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await right.goto(origin);
    await openEdit(right, original).waitFor();
    await right.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await left.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await editRecoveryContext.setOffline(true);
    await left.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    for (const tab of [left, right]) tab.on('request', request => requests.push(request.method()));
    await left.evaluate(() => {
      window.recoveryTrace = [];
      const tx = IDBDatabase.prototype.transaction;
      const put = IDBObjectStore.prototype.put;
      IDBDatabase.prototype.transaction = function (store, mode, options) {
        if (this.name === 'symind-browser-drafts') window.recoveryTrace.push(mode);
        return tx.call(this, store, mode, options);
      };
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name === 'symind-browser-drafts') window.recoveryTrace.push('put');
        return put.call(this, value, key);
      };
    });
    const trace = () => left.evaluate(() => window.recoveryTrace);
    const activate = async tab => {
      await tab.bringToFront();
      await tab.waitForFunction(() => document.visibilityState === 'visible');
    };
    await activate(left);
    await openEdit(left, original).press('Enter');
    await title(left).fill(proposed);
    await subject(left).fill('Synthetic proposed subject');
    await due(left).fill('2027-03-20');
    const exactDraft = () => Promise.all([title(left).inputValue(), subject(left).inputValue(), due(left).inputValue()]);
    const expectedDraft = [proposed, 'Synthetic proposed subject', '2027-03-20'];
    const review = editor(left).getByRole('button', { name: 'Review saved deadline', exact: true });
    const summary = left.locator('#draft-edit-review-summary');

    await activate(right);
    await openEdit(right, original).press('Enter');
    await subject(right).fill('Synthetic saved subject');
    await due(right).fill('2027-03-14');
    await save(right).press('Enter');
    await right.getByText('Deadline updated in this browser.', { exact: true }).waitFor();
    await right.getByRole('button', { name: 'Snooze until tomorrow: ' + original, exact: true }).press('Enter');
    await right.getByRole('button', { name: 'Unsnooze: ' + original, exact: true }).waitFor();
    await activate(left);
    await save(left).press('Enter');
    await review.waitFor();
    await assertFocused(review);
    assert.equal(await save(left).isDisabled(), true);
    assert.deepEqual(await exactDraft(), expectedDraft);
    assert.deepEqual(await trace(), ['readwrite']);
    await review.press('Enter');
    await summary.getByText('Current saved deadline: ' + original + ' · Due 2027-03-14 · Synthetic saved subject.', { exact: true }).waitFor();
    await assertFocused(title(left));
    assert.equal(await save(left).isDisabled(), false);
    assert.deepEqual(await exactDraft(), expectedDraft);
    assert.deepEqual(await trace(), ['readwrite', 'readonly']);
    await left.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await assertNarrowOwnerReflow(left, [editor(left), summary]);
    await left.evaluate(() => { document.documentElement.style.fontSize = ''; });

    await activate(right);
    await openEdit(right, original).press('Enter');
    await due(right).fill('2027-03-15');
    await save(right).press('Enter');
    await right.getByText('Deadline updated in this browser.', { exact: true }).waitFor();
    await activate(left);
    await save(left).press('Enter');
    await review.waitFor();
    assert.equal(await summary.isVisible(), false);
    assert.deepEqual(await exactDraft(), expectedDraft);
    assert.deepEqual(await trace(), ['readwrite', 'readonly', 'readwrite']);
    await review.press('Enter');
    await summary.getByText('Current saved deadline: ' + original + ' · Due 2027-03-15 · Synthetic saved subject.', { exact: true }).waitFor();
    assert.deepEqual(await trace(), ['readwrite', 'readonly', 'readwrite', 'readonly']);
    assert.deepEqual(await exactDraft(), expectedDraft);
    await save(left).press('Enter');
    await left.getByRole('button', { name: 'Unsnooze: ' + proposed, exact: true }).waitFor();
    await assertFocused(openEdit(left, proposed));
    assert.deepEqual(await trace(), ['readwrite', 'readonly', 'readwrite', 'readonly', 'readwrite', 'put']);

    await openEdit(left, removed).press('Enter');
    await title(left).fill('Do not overwrite recreated copy');
    await activate(right);
    const dialog = right.waitForEvent('dialog').then(prompt => prompt.accept());
    await Promise.all([dialog, right.getByRole('button', { name: 'Remove: ' + removed, exact: true }).press('Enter')]);
    await right.getByText('Draft removed from this browser.', { exact: true }).waitFor();
    await add(right, removed);
    await activate(left);
    await save(left).press('Enter');
    await review.waitFor();
    await review.press('Enter');
    await left.getByText('The saved deadline is no longer available. Nothing was saved. Cancel to close the editor.', { exact: true }).waitFor();
    await assertFocused(editor(left).getByRole('button', { name: 'Cancel edit', exact: true }));
    assert.equal(await save(left).isDisabled(), true);
    assert.equal(await title(left).inputValue(), 'Do not overwrite recreated copy');
    assert.deepEqual(await trace(), ['readwrite', 'readonly', 'readwrite', 'readonly', 'readwrite', 'put', 'readwrite', 'readonly']);
    assert.equal(await openEdit(right, removed).isVisible(), true);
    assert.equal(await openEdit(right, 'Do not overwrite recreated copy').count(), 0);

    await left.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(left);
    assert.equal(await summary.textContent(), '');
    assert.equal(await left.locator('#draft-edit-form [name=title]').inputValue(), '');
    assert.deepEqual(requests, []);
    console.log('Offline Chromium deadline-edit recovery: reviewed exact local identity, kept proposed entries, explicit write only, repeated conflict, same-title replacement and Lock.');
  } finally {
    await editRecoveryContext.close();
  }

  const removeContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    await removeContext.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const stale = await removeContext.newPage();
    stale.setDefaultTimeout(8_000);
    await stale.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await stale.goto(origin);
    await stale.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await stale.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await stale.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, stale.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const form = stale.getByRole('form', { name: 'Add a manual deadline' });
    const title = form.getByLabel('Title', { exact: true });
    const subject = form.getByLabel('Subject (optional)', { exact: true });
    const due = form.getByLabel('Due date', { exact: true });
    const target = 'Synthetic exact single removal';
    const retained = 'Synthetic separate retained deadline';
    const remove = (name, page = stale) => page.getByRole('button', { name: 'Remove: ' + name, exact: true });
    for (const name of [target, retained]) {
      await title.fill(name);
      await subject.fill('Synthetic old subject');
      await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await remove(name).waitFor();
    }
    await stale.locator('#study-block-capacity').getByText(/Last loaded count/).waitFor();
    await stale.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();

    const concurrent = await removeContext.newPage();
    concurrent.setDefaultTimeout(8_000);
    await concurrent.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await concurrent.goto(origin);
    await concurrent.getByRole('button', { name: 'Edit: ' + target, exact: true }).press('Enter');
    const edit = concurrent.locator('#draft-edit-form');
    await edit.getByLabel('Due date', { exact: true }).fill('2027-03-14');
    await edit.getByLabel('Subject (optional)', { exact: true }).fill('Synthetic newer subject');
    await edit.getByRole('button', { name: 'Save changes', exact: true }).press('Enter');
    await concurrent.getByText('Deadline updated in this browser.', { exact: true }).waitFor();
    await concurrent.getByRole('button', { name: 'Snooze until tomorrow: ' + target, exact: true }).press('Enter');
    await concurrent.getByRole('button', { name: 'Unsnooze: ' + target, exact: true }).waitFor();
    await stale.bringToFront();
    await stale.waitForFunction(() => document.visibilityState === 'visible');

    const requests = [];
    const capture = request => requests.push(request.method());
    const instrument = async () => stale.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const read = IDBObjectStore.prototype.get;
      const write = IDBObjectStore.prototype.put;
      window.singleRemovalTrace = { tx: 0, puts: 0, aborts: 0 };
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        const result = transaction.call(this, stores, mode, options);
        if (this.name === 'symind-browser-drafts' && mode === 'readwrite') {
          window.singleRemovalTrace.tx++;
          result.addEventListener('abort', () => { window.singleRemovalTrace.aborts++; });
        }
        return result;
      };
      IDBObjectStore.prototype.get = function (key) {
        const request = read.call(this, key);
        if (this.transaction.db.name === 'symind-browser-drafts' && this.transaction.mode === 'readwrite' &&
            key === 'drafts' && window.lockBeforeSingleRemovalRead) {
          window.lockBeforeSingleRemovalRead = false;
          queueMicrotask(() => document.getElementById('owner-lock')?.click());
        }
        return request;
      };
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name === 'symind-browser-drafts' && key === 'drafts') window.singleRemovalTrace.puts++;
        return write.call(this, value, key);
      };
    });
    const trace = () => stale.evaluate(() => window.singleRemovalTrace);
    const dirty = async () => {
      await title.fill('Synthetic unsaved title');
      await subject.fill('Synthetic unsaved subject');
      await due.fill('2027-03-20');
    };
    const assertDirty = async () => assert.deepEqual(await Promise.all([title.inputValue(), subject.inputValue(), due.inputValue()]),
      ['Synthetic unsaved title', 'Synthetic unsaved subject', '2027-03-20']);
    const confirmRemoval = async (name, accept, detail) => {
      const dialog = stale.waitForEvent('dialog').then(async prompt => {
        const message = prompt.message();
        if (accept) await prompt.accept();
        else await prompt.dismiss();
        assert.equal(prompt.type(), 'confirm');
        assert.match(message, detail);
      });
      await Promise.all([dialog, remove(name).press('Enter')]);
    };
    const receipts = stale.locator('#manual-deadline-activity-items li');
    const restoreRemoval = stale.getByRole('button', { name: 'Restore removed deadline', exact: true });
    const restoreDetails = stale.locator('#draft-undo-removal-details');
    await instrument();
    stale.on('request', capture);
    await dirty();
    const original = /Synthetic exact single removal\nDue: 2027-03-10\nSubject: Synthetic old subject\nNot completed/;
    await confirmRemoval(target, false, original);
    assert.deepEqual(await trace(), { tx: 0, puts: 0, aborts: 0 });
    assert.equal(await restoreRemoval.count(), 0);
    await assertDirty();
    await confirmRemoval(target, true, original);
    await stale.getByText('The reviewed deadline changed or is gone. Nothing was removed. Reload and review again.',
      { exact: true }).waitFor();
    await stale.waitForFunction(() => window.singleRemovalTrace.aborts === 1);
    assert.deepEqual(await trace(), { tx: 1, puts: 0, aborts: 1 });
    assert.equal(await restoreRemoval.count(), 0);
    assert.deepEqual(await receipts.allTextContents(), ['Add deadline', 'Add deadline']);
    await assertDirty();
    assert.deepEqual(requests, []);
    stale.off('request', capture);

    await stale.reload();
    await stale.getByText(target + ' · Due 2027-03-14 · Synthetic newer subject · Snoozed until 2027-03-11',
      { exact: true }).waitFor();
    await stale.locator('#study-block-capacity').getByText(/Last loaded count/).waitFor();
    await stale.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await instrument();
    stale.on('request', capture);
    await dirty();
    const targetRow = stale.locator('[data-deadline-row]').filter({
      hasText: target + ' · Due 2027-03-14 · Synthetic newer subject · Snoozed until 2027-03-11',
    });
    const exactId = await targetRow.getAttribute('data-deadline-row');
    assert.ok(exactId);
    await confirmRemoval(target, true,
      /Synthetic exact single removal\nDue: 2027-03-14\nSubject: Synthetic newer subject\nNot completed\nSnooze date: 2027-03-11/);
    await stale.getByText('Draft removed from this browser.', { exact: true }).waitFor();
    assert.equal(await remove(target).count(), 0);
    await remove(retained).waitFor();
    await assertDirty();
    assert.deepEqual(await trace(), { tx: 1, puts: 1, aborts: 0 });
    assert.deepEqual(await receipts.allTextContents(), ['Remove deadline']);
    await restoreRemoval.waitFor();
    assert.equal(await restoreDetails.textContent(),
      target + ' · Due 2027-03-14 · Synthetic newer subject · Not completed · Snooze date: 2027-03-11');
    await restoreRemoval.dispatchEvent('click');
    assert.deepEqual(await trace(), { tx: 1, puts: 1, aborts: 0 }, 'An untrusted click cannot restore a removed deadline.');
    await restoreRemoval.press('Enter');
    await stale.getByText('Removed deadline restored in this browser.', { exact: true }).waitFor();
    await targetRow.waitFor();
    assert.equal(await targetRow.getAttribute('data-deadline-row'), exactId);
    assert.equal(await restoreRemoval.count(), 0);
    assert.equal(await restoreDetails.textContent(), '');
    assert.deepEqual(await trace(), { tx: 2, puts: 2, aborts: 0 });
    await assertDirty();
    assert.deepEqual(await receipts.allTextContents(), ['Restore removed deadline', 'Remove deadline']);

    // Remove it once more so the existing Lock proof still detects late writes.
    await confirmRemoval(target, true, /Synthetic exact single removal/);
    await restoreRemoval.waitFor();
    await stale.evaluate(() => { window.lockBeforeSingleRemovalRead = true; });
    await confirmRemoval(retained, true, /Synthetic separate retained deadline/);
    await assertOwnerPresentationCleared(stale);
    await stale.waitForFunction(() => window.singleRemovalTrace.aborts === 1);
    assert.deepEqual(await trace(), { tx: 4, puts: 3, aborts: 1 });
    assert.equal(await receipts.count(), 0);
    assert.equal(await restoreRemoval.count(), 0);
    assert.equal(await restoreDetails.textContent(), '');
    assert.deepEqual(requests, [], 'Confirm, cancellation, refusing stale data, and local tab lock must not send requests.');
    stale.off('request', capture);
    await stale.reload();
    await remove(retained).waitFor();
    assert.equal(await remove(target).count(), 0);
    assert.equal(await restoreRemoval.count(), 0);
    console.log('Browser single deadline removal and explicit undo: exact IDs, zero-write cancel/stale/lock, and dirty inputs kept.');
  } finally {
    await removeContext.close();
  }

  const renameContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const offOrigin = [];
    await renameContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      offOrigin.push(requestOrigin);
      return route.abort();
    });
    const renamePage = await renameContext.newPage();
    renamePage.setDefaultTimeout(8_000);
    await renamePage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await renamePage.goto(origin);
    await renamePage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = () => [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await renamePage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await renamePage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup(), renamePage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const secondTab = await renameContext.newPage();
    await secondTab.goto(origin);
    await secondTab.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await renamePage.bringToFront();

    const from = 'General science';
    const to = 'Applied science';
    const unrelated = 'Literature';
    const active = 'Synthetic active <rename>';
    const done = 'Synthetic completed rename';
    const snoozed = 'Synthetic snoozed rename';
    const elsewhere = 'Synthetic unrelated rename';
    const noSubject = 'Synthetic unassigned rename';
    const late = 'Synthetic concurrent rename join';
    const unsaved = 'Synthetic unsaved rename input';
    const form = renamePage.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const title = form.getByLabel('Title', { exact: true });
    const subject = form.getByLabel('Subject (optional)', { exact: true });
    const add = form.getByRole('button', { name: 'Add draft', exact: true });
    const filter = renamePage.getByLabel('Filter by subject', { exact: true });
    const renameForm = renamePage.getByRole('form', { name: 'Rename a manual subject', exact: true });
    const newName = renameForm.getByLabel('New subject name', { exact: true });
    const prepare = renameForm.getByRole('button', { name: 'Review subject rename', exact: true });
    const review = renamePage.getByRole('region', { name: 'Review subject rename', exact: true });
    const cancel = review.getByRole('button', { name: 'Cancel rename', exact: true });
    const confirm = review.getByRole('button', { name: 'Rename listed deadlines', exact: true });
    const items = review.getByRole('listitem');
    const readFromSecondTab = () => secondTab.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('symind-browser-drafts', 1);
      open.onerror = () => reject(new Error('Synthetic subject draft storage unavailable.'));
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('planner', 'readonly');
        const get = tx.objectStore('planner').get('drafts');
        tx.oncomplete = () => { db.close(); resolve(get.result ?? []); };
        tx.onabort = () => { db.close(); reject(new Error('Synthetic subject draft read aborted.')); };
      };
    }));

    const requestMethods = [];
    const recordRequest = request => requestMethods.push(request.method());
    const seed = async (label, group) => {
      await title.fill(label);
      await subject.fill(group);
      await add.press('Enter');
      await renamePage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
    };
    await add.waitFor();
    renamePage.on('request', recordRequest);
    try {
      assert.equal(await renameForm.isVisible(), false);
      await seed(active, from);
      await seed(done, from);
      await seed(snoozed, from);
      await seed(elsewhere, unrelated);
      await seed(noSubject, '');
      await renamePage.getByRole('button', { name: 'Mark done: ' + done, exact: true }).press('Enter');
      await renamePage.getByRole('button', { name: 'Reopen: ' + done, exact: true }).waitFor();
      await renamePage.getByRole('button', { name: 'Snooze until tomorrow: ' + snoozed, exact: true }).press('Enter');
      await renamePage.getByRole('button', { name: 'Unsnooze: ' + snoozed, exact: true }).waitFor();
      const before = await readFromSecondTab();

      const subjectCard = renamePage.getByRole('region', { name: 'Subjects', exact: true });
      await subjectCard.getByRole('button', { name: 'Show deadlines for subject: ' + from, exact: true }).press('Enter');
      await assertFocused(filter);
      assert.equal(await filter.inputValue(), from);
      await title.fill(unsaved);
      await newName.fill(unrelated);
      await prepare.press('Enter');
      await renamePage.getByText('That subject already exists. Nothing was renamed; merging is not supported.',
        { exact: true }).waitFor();
      await assertFocused(newName);
      await newName.fill(to);
      await prepare.press('Enter');
      await assertFocused(cancel);
      assert.deepEqual(await items.allTextContents(), [
        active + ' · Due 2027-03-10 · Not completed',
        done + ' · Due 2027-03-10 · Completed',
        snoozed + ' · Due 2027-03-10 · Snooze date 2027-03-11',
      ]);
      assert.equal(await items.locator('rename').count(), 0);
      await review.getByText(`Rename “${from}” to “${to}” on these 3 manual deadline(s) in this browser.`, { exact: true }).waitFor();
      await cancel.press('Enter');
      await assertFocused(newName);
      assert.equal(await newName.inputValue(), to);
      assert.equal(await title.inputValue(), unsaved);
      assert.deepEqual(await readFromSecondTab(), before);

      await prepare.press('Enter');
      await filter.selectOption(unrelated);
      await renamePage.getByText('Subject filter changed. Nothing was renamed.', { exact: true }).waitFor();
      assert.equal(await review.isVisible(), false);
      assert.deepEqual(await readFromSecondTab(), before);
      await filter.selectOption(from);
      await newName.fill(to);
      await prepare.press('Enter');
      await renamePage.locator('#subject-rename-name').evaluate(input => { input.value = 'Synthetic changed destination'; });
      await confirm.press('Enter');
      await renamePage.getByText('The selected subject or new name changed. Nothing was renamed; review again.', { exact: true }).waitFor();
      assert.deepEqual(await readFromSecondTab(), before);
      await newName.fill(to);
      await prepare.press('Enter');
      await assertFocused(cancel);
      await secondTab.evaluate(({ subject, title }) => new Promise((resolve, reject) => {
        const open = indexedDB.open('symind-browser-drafts', 1);
        open.onerror = () => reject(new Error('Synthetic concurrent storage unavailable.'));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('planner', 'readwrite');
          const table = tx.objectStore('planner');
          const get = table.get('drafts');
          get.onsuccess = () => table.put([...get.result, {
            id: 'synthetic-concurrent-source-addition', title, subject, dueDate: '2027-03-10',
            completed: false, snoozedUntil: null,
          }], 'drafts');
          tx.oncomplete = () => { db.close(); resolve(undefined); };
          tx.onabort = () => { db.close(); reject(new Error('Synthetic concurrent source addition aborted.')); };
        };
      }), { subject: from, title: late });
      const concurrent = await readFromSecondTab();
      await confirm.press('Enter');
      await renamePage.getByText('The reviewed subject changed. Nothing was renamed. Reload and review again.', { exact: true }).waitFor();
      assert.deepEqual(await readFromSecondTab(), concurrent);
      assert.equal(await title.inputValue(), unsaved);
      assert.deepEqual(requestMethods, []);
    } finally {
      renamePage.off('request', recordRequest);
    }

    await Promise.all([...startup(), renamePage.reload()]);
    await renamePage.getByRole('button', { name: 'Mark done: ' + late, exact: true }).waitFor();
    await filter.selectOption(from);
    const original = await readFromSecondTab();
    const expected = original.map(draft => draft.subject === from ? { ...draft, subject: to } : draft);
    requestMethods.length = 0;
    renamePage.on('request', recordRequest);
    try {
      await title.fill(unsaved);
      await newName.fill(to);
      await prepare.press('Enter');
      assert.equal(await items.count(), 4);
      await confirm.press('Enter');
      await renamePage.getByText('Renamed the subject on 4 manual deadline(s) in this browser.', { exact: true }).waitFor();
      await assertFocused(filter);
      assert.equal(await filter.inputValue(), to);
      assert.equal(await title.inputValue(), unsaved);
      assert.deepEqual(await readFromSecondTab(), expected);
      assert.deepEqual(requestMethods, []);
    } finally {
      renamePage.off('request', recordRequest);
    }
    await Promise.all([...startup(), renamePage.reload()]);
    await renamePage.getByRole('button', { name: 'Reopen: ' + done, exact: true }).waitFor();
    await filter.selectOption(to);
    await newName.fill('Synthetic never-confirmed rename');
    await prepare.press('Enter');
    await assertFocused(cancel);
    requestMethods.length = 0;
    renamePage.on('request', recordRequest);
    try {
      await renamePage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(renamePage);
      assert.equal(await renamePage.locator('#subject-rename-name').inputValue(), '');
      await renamePage.locator('#subject-rename-confirm').dispatchEvent('click');
      assert.deepEqual(await readFromSecondTab(), expected);
      assert.deepEqual(requestMethods, []);
    } finally {
      renamePage.off('request', recordRequest);
    }
    assert.deepEqual(offOrigin, []);
    console.log('Browser manual subject rename: full review, cancellation, atomic stale refusal, reload, lock and zero requests.');
  } finally {
    await renameContext.close();
  }

  const searchContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 } });
  try {
    const outside = [];
    await searchContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      outside.push(requestOrigin);
      return route.abort();
    });
    const searchPage = await searchContext.newPage();
    searchPage.setDefaultTimeout(8_000);
    await searchPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await searchPage.goto(origin);
    await searchPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await searchPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await searchPage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup, searchPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);

    const title = 'Synthetic Café [A]+ <test> '.padEnd(160, 'W');
    const hidden = 'Synthetic other completed science deadline';
    const completed = 'Synthetic completed language deadline';
    const snoozed = 'Synthetic snoozed language deadline';
    const science = 'General science';
    const language = 'C++';
    const unsaved = 'Synthetic unsaved deadline';
    const manual = searchPage.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const draftTitle = manual.getByLabel('Title', { exact: true });
    const seed = async (label, subject) => {
      await draftTitle.fill(label);
      await manual.getByLabel('Subject (optional)', { exact: true }).fill(subject);
      await manual.getByLabel('Due date', { exact: true }).fill('2027-03-11');
      await manual.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await searchPage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
    };
    await seed(title, science);
    await seed(hidden, science);
    await seed(completed, language);
    await seed(snoozed, language);
    for (const done of [hidden, completed]) {
      await searchPage.getByRole('button', { name: 'Mark done: ' + done, exact: true }).press('Enter');
      await searchPage.getByRole('button', { name: 'Reopen: ' + done, exact: true }).waitFor();
    }
    await searchPage.getByRole('button', { name: 'Snooze until tomorrow: ' + snoozed, exact: true }).press('Enter');
    await searchPage.getByRole('button', { name: 'Unsnooze: ' + snoozed, exact: true }).waitFor();
    await searchPage.getByLabel('Filter by subject', { exact: true }).selectOption(science);
    const hours = searchPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('09:00');
    await hours.getByLabel('End time', { exact: true }).fill('11:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await searchPage.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const week = searchPage.getByRole('region', { name: 'Preview a manual study week', exact: true });
    await week.getByRole('checkbox', { name: title + ' · Due 2027-03-11 · ' + science, exact: true }).check();
    await week.getByRole('button', { name: 'Preview manual week', exact: true }).press('Enter');
    const weekRows = week.locator('#manual-week-results').getByRole('listitem');
    await weekRows.first().waitFor();
    const weekBefore = await weekRows.allTextContents();
    const subjectsBefore = await searchPage.locator('#subjects-summary').innerText();

    const search = searchPage.getByRole('searchbox', { name: 'Search manual deadlines', exact: true });
    const clear = searchPage.getByRole('button', { name: 'Clear deadline search', exact: true });
    const searchStatus = searchPage.locator('#draft-search-status');
    const list = searchPage.locator('#draft-groups');
    const cleanupTrigger = searchPage.getByRole('button', { name: 'Review completed deadlines for removal', exact: true });
    const cleanup = searchPage.getByRole('region', { name: 'Review removal of completed deadlines', exact: true });
    const rename = searchPage.getByRole('form', { name: 'Rename a manual subject', exact: true });
    const renameInput = rename.getByLabel('New subject name', { exact: true });
    const renameTrigger = rename.getByRole('button', { name: 'Review subject rename', exact: true });
    const renameReview = searchPage.getByRole('region', { name: 'Review subject rename', exact: true });
    const edit = searchPage.getByRole('form', { name: 'Edit a manual deadline', exact: true });
    const editTitle = edit.getByLabel('Title', { exact: true });
    const filter = searchPage.getByLabel('Filter by subject', { exact: true });
    const oldButtons = await Promise.all(['Reopen: ', 'Edit: ', 'Remove: '].map(action =>
      list.getByRole('button', { name: action + hidden, exact: true }).elementHandle()));
    const requests = [];
    const dialogs = [];
    const recordRequest = request => requests.push(request.method());
    const recordDialog = async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); };
    searchPage.on('request', recordRequest);
    searchPage.on('dialog', recordDialog);
    await searchPage.evaluate(() => {
      const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
      window.deadlineSearchTrace = { calls: [], restore() {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
      IDBFactory.prototype.open = function (...args) {
        window.deadlineSearchTrace.calls.push('open');
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.deadlineSearchTrace.calls.push('transaction');
        return transaction.apply(this, args);
      };
    });
    try {
      await draftTitle.fill(unsaved);
      await renameInput.fill('Synthetic unsubmitted subject name');
      await search.fill(' cAfe\u0301 [a]+ ');
      await search.press('Enter');
      await assertFocused(search);
      assert.equal(await searchStatus.textContent(), 'Showing 1 of 2 manual deadlines in this subject view.');
      assert.equal(await list.locator('li').count(), 1);
      assert.equal(await list.getByText(title + ' · Due 2027-03-11 · ' + science, { exact: true }).count(), 1);
      assert.equal(await list.locator('test').count(), 0);
      await assertNarrowOwnerReflow(searchPage, [list, list.locator('li').first()]);
      assert.deepEqual(await weekRows.allTextContents(), weekBefore);
      assert.equal(await searchPage.locator('#subjects-summary').innerText(), subjectsBefore);
      assert.equal(await draftTitle.inputValue(), unsaved);
      assert.equal(await cleanupTrigger.isDisabled(), true);
      assert.equal(await renameTrigger.isDisabled(), true);
      await cleanupTrigger.dispatchEvent('click');
      await rename.dispatchEvent('submit');
      assert.equal(await cleanup.isVisible(), false);
      assert.equal(await renameReview.isVisible(), false);
      for (const button of oldButtons) await button.evaluate(element => {
        if (element.isConnected) throw new Error('Expected a detached old manual deadline control.');
        element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      assert.deepEqual(dialogs, []);
      assert.equal(await edit.isVisible(), false);

      await list.getByRole('button', { name: 'Edit: ' + title, exact: true }).press('Enter');
      await editTitle.fill('Synthetic unsaved local edit');
      assert.equal(await search.isDisabled(), true);
      assert.equal(await clear.isDisabled(), true);
      assert.equal(await editTitle.inputValue(), 'Synthetic unsaved local edit');
      await edit.getByRole('button', { name: 'Cancel edit', exact: true }).press('Enter');
      assert.equal(await searchStatus.textContent(), 'Showing 1 of 2 manual deadlines in this subject view.');
      await clear.press('Enter');
      await assertFocused(search);
      assert.equal(await list.locator('li').count(), 2);
      assert.equal(await renameInput.inputValue(), 'Synthetic unsubmitted subject name');

      await cleanupTrigger.press('Enter');
      await cleanup.waitFor();
      await searchPage.locator('#draft-search').evaluate(input => { input.value = 'Synthetic stale raw search'; });
      await cleanup.getByRole('button', { name: 'Permanently remove listed deadlines', exact: true }).dispatchEvent('click');
      assert.equal(await cleanup.isVisible(), true);
      await cleanup.getByRole('button', { name: 'Cancel removal', exact: true }).press('Enter');
      assert.equal(await cleanupTrigger.isDisabled(), true);
      await clear.press('Enter');
      await renameTrigger.press('Enter');
      await renameReview.waitFor();
      await searchPage.locator('#draft-search').evaluate(input => { input.value = 'Synthetic stale raw search'; });
      await renameReview.getByRole('button', { name: 'Rename listed deadlines', exact: true }).dispatchEvent('click');
      assert.equal(await renameReview.isVisible(), true);
      await renameReview.getByRole('button', { name: 'Cancel rename', exact: true }).press('Enter');
      await clear.press('Enter');

      await filter.selectOption('');
      await search.fill(' c++ ');
      assert.equal(await searchStatus.textContent(), 'Showing 2 of 4 manual deadlines in this subject view.');
      await list.getByRole('heading', { name: 'Completed', exact: true }).waitFor();
      await list.getByRole('heading', { name: 'Snoozed', exact: true }).waitFor();
      assert.deepEqual(await list.locator('li > span').allTextContents(), [
        snoozed + ' · Due 2027-03-11 · C++ · Snoozed until 2027-03-11',
        completed + ' · Due 2027-03-11 · C++',
      ]);
      await search.fill('[]? not an expression');
      assert.equal(await list.locator('li').count(), 0);
      await search.evaluate(input => {
        input.value = 'x'.repeat(161);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      assert.equal(await searchStatus.textContent(), 'Use up to 160 characters without control characters.');
      assert.equal(await cleanupTrigger.isDisabled(), true);
      await clear.press('Enter');
      assert.equal(await list.locator('li').count(), 4);
      assert.equal(await cleanupTrigger.isEnabled(), true);
      assert.equal(await draftTitle.inputValue(), unsaved);
      await search.fill('Synthetic');
      await searchPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(searchPage);
      assert.equal(await searchPage.locator('#draft-search').inputValue(), '');
      assert.deepEqual(await searchPage.evaluate(() => window.deadlineSearchTrace.calls), []);
      assert.deepEqual(requests, []);
      assert.deepEqual(dialogs, []);
    } finally {
      await Promise.all(oldButtons.map(button => button.dispose()));
      searchPage.off('request', recordRequest);
      searchPage.off('dialog', recordDialog);
      await searchPage.evaluate(() => { window.deadlineSearchTrace.restore(); delete window.deadlineSearchTrace; });
    }
    assert.deepEqual(outside, []);
    console.log('Browser manual deadline search: literal NFC/title/subject, stale control guards, keyboard, lock and zero IDB/HTTP.');
  } finally {
    await searchContext.close();
  }


  const icsContext = await browser.newContext({
    acceptDownloads: true, serviceWorkers: 'block', timezoneId: 'Pacific/Auckland',
    viewport: { width: 320, height: 760 },
  });
  try {
    const icsPage = await icsContext.newPage();
    icsPage.setDefaultTimeout(8_000);
    await icsPage.clock.setFixedTime(new Date('2027-03-10T22:30:00Z'));
    await icsPage.goto(origin);
    await icsPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await icsPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await icsPage.waitForResponse(r => r.url() === origin + path && r.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, icsPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const form = icsPage.getByRole('form', { name: 'Add a manual deadline' });
    const selected = '合🧪'.repeat(32) + ', selected; <literal> \\';
    const omitted = 'Synthetic unchecked manual deadline';
    const date = '2027-03-11';
    const otherDate = '2027-03-13';
    for (const [title, due] of [[selected, date], [omitted, date], [omitted, otherDate]]) {
      await form.getByLabel('Title', { exact: true }).fill(title);
      await form.getByLabel('Subject (optional)', { exact: true }).fill('Synthetic private subject');
      await form.locator('input[name=due]').fill(due);
      await form.getByRole('button', { name: 'Add draft', exact: true }).click();
      const saved = icsPage.getByRole('button', { name: 'Edit: ' + title, exact: true });
      if (due === otherDate) await icsPage.waitForFunction(() => document.querySelectorAll('#draft-groups button[data-edit-draft]').length === 3);
      else await saved.waitFor();
    }
    const calendar = icsPage.locator('#calendar-preview');
    await calendar.getByLabel('Choose a calendar export').setInputFiles({
      name: 'synthetic-shared.ics', mimeType: 'text/calendar', buffer: calendarFixture('Synthetic imported deadline', '20270311'),
    });
    await calendar.locator('#calendar-items').getByText(/Synthetic imported deadline/).waitFor();
    await calendar.getByRole('button', { name: /save.*browser/i }).click();
    await calendar.locator('#calendar-saved-items').getByText(/Synthetic imported deadline/).waitFor();
    await form.getByLabel('Title', { exact: true }).fill('Synthetic unsaved input');

    const exportPanel = icsPage.getByRole('region', { name: 'Export selected manual deadlines', exact: true });
    const open = exportPanel.getByRole('button', { name: 'Choose deadlines for .ics export', exact: true });
    const checkbox = exportPanel.getByRole('checkbox', { name: selected + ' · ' + date, exact: true });
    const review = exportPanel.getByRole('button', { name: 'Review selected deadlines', exact: true });
    const cancel = exportPanel.getByRole('button', { name: 'Discard calendar export', exact: true });
    const changeSelection = exportPanel.getByRole('button', { name: 'Change selected deadlines', exact: true });
    const link = exportPanel.locator('#manual-deadline-ics-download');
    const requests = [];
    let downloads = 0;
    icsPage.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.method()); });
    icsPage.on('download', () => { downloads++; });
    await icsPage.evaluate(() => {
      const native = IDBDatabase.prototype.transaction;
      window.manualDeadlineIcsIdb = [];
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        window.manualDeadlineIcsIdb.push(mode ?? 'readonly');
        return native.call(this, stores, mode, options);
      };
      const revoke = URL.revokeObjectURL;
      window.manualDeadlineIcsRevoked = [];
      URL.revokeObjectURL = function (url) {
        window.manualDeadlineIcsRevoked.push(url);
        return revoke.call(this, url);
      };
    });
    const preview = async () => {
      await open.press('Enter');
      const boxes = exportPanel.getByRole('checkbox');
      assert.equal(await boxes.count(), 3);
      await assertFocused(boxes.first());
      assert.equal(await checkbox.isChecked(), false);
      assert.equal(await review.isDisabled(), true);
      assert.equal(await link.isVisible(), false);
      await checkbox.press('Space');
      await review.press('Enter');
      await assertFocused(cancel);
      assert.equal(await exportPanel.locator('#manual-deadline-ics-summary li').textContent(), selected + ' · ' + date);
      assert.equal(await icsPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await link.isVisible(), true);
    };
    await preview();
    assert.equal(downloads, 0, 'Neither selection nor review downloads a file.');
    const canceledUrl = await link.getAttribute('href');
    await cancel.press('Enter');
    await assertFocused(open);
    assert.equal(await link.getAttribute('href'), null);
    assert.equal(await icsPage.evaluate(url => window.manualDeadlineIcsRevoked.includes(url), canceledUrl), true);
    await preview();
    const [file] = await Promise.all([icsPage.waitForEvent('download'), link.press('Enter')]);
    assert.equal(file.suggestedFilename(), 'symind-manual-deadlines.ics');
    assert.equal(await file.failure(), null);
    const bytes = await readFile(await file.path());
    const physical = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    assert.equal(physical.replaceAll('\r\n', '').includes('\n'), false);
    assert.ok(physical.split('\r\n').every(l => Buffer.byteLength(l, 'utf8') <= 75));
    const actual = physical.replaceAll('\r\n ', '');
    assert.deepEqual(actual.split('\r\n').map(line => line.split(':')[0]), [
      'BEGIN', 'VERSION', 'PRODID', 'BEGIN', 'UID', 'DTSTAMP', 'DTSTART;VALUE=DATE', 'TRANSP', 'SUMMARY', 'END', 'END', '',
    ]);
    assert.ok(actual.includes('DTSTART;VALUE=DATE:20270311\r\nTRANSP:TRANSPARENT\r\n'));
    assert.ok(actual.includes('SUMMARY:' + selected.replaceAll('\\', '\\\\').replace(/[,;]/g, c => '\\' + c) + '\r\n'));
    assert.doesNotMatch(actual, /Synthetic unchecked|Synthetic imported|Synthetic private subject|Synthetic unsaved|ATTENDEE|VALARM|TZID/);
    assert.equal(await form.getByLabel('Title', { exact: true }).inputValue(), 'Synthetic unsaved input');
    await icsPage.evaluate(() => dispatchEvent(new Event('pagehide')));
    assert.equal(await link.getAttribute('href'), null);

    const duplicateFirst = exportPanel.getByRole('checkbox', { name: omitted + ' · ' + date, exact: true });
    const duplicateOther = exportPanel.getByRole('checkbox', { name: omitted + ' · ' + otherDate, exact: true });
    const summary = exportPanel.locator('#manual-deadline-ics-summary li');
    await open.press('Enter');
    await checkbox.press('Space');
    await duplicateFirst.press('Space');
    await review.press('Enter');
    assert.deepEqual(await summary.allTextContents(), [selected + ' · ' + date, omitted + ' · ' + date]);
    const supersededUrl = await link.getAttribute('href');
    assert.ok(supersededUrl?.startsWith('blob:'));
    await changeSelection.press('Enter');
    assert.equal(await link.getAttribute('href'), null, 'Changing choices removes the prepared download.');
    assert.equal(await icsPage.evaluate(url => window.manualDeadlineIcsRevoked.includes(url), supersededUrl), true);
    assert.equal(await icsPage.evaluate(async url => {
      try { await fetch(url); return false; }
      catch { return true; }
    }, supersededUrl), true, 'The old Blob is no longer readable in its originating tab.');
    assert.deepEqual(await summary.allTextContents(), []);
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await duplicateFirst.isChecked(), true);
    assert.equal(await duplicateOther.isChecked(), false);
    await assertFocused(checkbox);
    assert.equal(downloads, 1);
    assert.deepEqual(await icsPage.evaluate(() => window.manualDeadlineIcsIdb), []);
    assert.deepEqual(requests, []);
    await duplicateFirst.press('Space');
    await duplicateOther.press('Space');
    assert.equal(await link.getAttribute('href'), null);
    await review.press('Enter');
    assert.deepEqual(await summary.allTextContents(), [selected + ' · ' + date, omitted + ' · ' + otherDate]);
    const revisedUrl = await link.getAttribute('href');
    assert.ok(revisedUrl?.startsWith('blob:') && revisedUrl !== supersededUrl);
    assert.equal(downloads, 1);
    const [revised] = await Promise.all([icsPage.waitForEvent('download'), link.press('Enter')]);
    assert.equal(await revised.failure(), null);
    const revisedText = (await readFile(await revised.path(), 'utf8')).replaceAll('\r\n ', '');
    assert.deepEqual(revisedText.match(/^DTSTART;VALUE=DATE:\d+$/gm), [
      'DTSTART;VALUE=DATE:20270311', 'DTSTART;VALUE=DATE:20270313',
    ]);
    assert.equal(revisedText.split('SUMMARY:' + omitted).length, 2);
    assert.doesNotMatch(revisedText, /Synthetic imported|Synthetic private subject|Synthetic unsaved/);
    assert.equal(await form.getByLabel('Title', { exact: true }).inputValue(), 'Synthetic unsaved input');
    await preview();
    const lockedUrl = await link.getAttribute('href');
    await icsPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await exportPanel.waitFor({ state: 'hidden' });
    // Inspect the cleared DOM after the region has left the accessibility tree.
    assert.equal(await icsPage.locator('#manual-deadline-ics-download').getAttribute('href'), null);
    assert.equal(await icsPage.locator('#manual-deadline-ics-summary li').count(), 0);
    assert.equal(await icsPage.evaluate(url => window.manualDeadlineIcsRevoked.includes(url), lockedUrl), true);
    assert.deepEqual(await icsPage.evaluate(() => window.manualDeadlineIcsIdb), []);
    assert.deepEqual(requests, []);
    assert.equal(downloads, 2);
    console.log('Browser local manual deadline calendar export: reviewed and revised files, exact dates, 320px, cancel/pagehide/lock and zero IDB/HTTP.');
  } finally {
    await icsContext.close();
  }


  const receiptsContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 760 },
  });
  try {
    const receiptPage = await receiptsContext.newPage();
    receiptPage.setDefaultTimeout(8_000);
    await receiptPage.goto(origin);
    await receiptPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await receiptPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await receiptPage.waitForResponse(r => r.url() === origin + path && r.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, receiptPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const form = receiptPage.getByRole('form', { name: 'Add a manual deadline' });
    const title = form.getByLabel('Title', { exact: true });
    const submit = form.getByRole('button', { name: 'Add draft', exact: true });
    const activity = receiptPage.getByRole('region', { name: 'Activity', exact: true });
    const localActivity = activity.getByRole('region', { name: 'Manual planner activity in this tab', exact: true });
    const localItems = localActivity.getByRole('listitem');
    const empty = localActivity.getByText('No local planner actions recorded in this tab.', { exact: true });
    const canvasFilter = activity.getByLabel('Filter scheduled checks', { exact: true });
    const draftStatus = receiptPage.locator('#draft-status');
    await receiptPage.getByText('No drafts yet. Add a deadline to get started.', { exact: true }).waitFor();
    await receiptPage.locator('#study-block-capacity').getByText(/Last loaded count/).waitFor();
    await receiptPage.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await receiptPage.waitForFunction(() => {
      const preferred = document.querySelector('#study-hours-form fieldset');
      const canvas = document.getElementById('activity-filter');
      return preferred instanceof HTMLFieldSetElement && !preferred.disabled &&
        canvas instanceof HTMLSelectElement && !canvas.disabled;
    });
    const requests = [];
    receiptPage.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.method()); });
    await receiptPage.evaluate(() => {
      const native = IDBDatabase.prototype.transaction;
      window.manualReceiptTrace = [];
      window.manualReceiptTestMode = 'observe';
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        const real = native.call(this, stores, mode, options);
        if (this.name !== 'symind-browser-drafts' || mode !== 'readwrite') {
          window.manualReceiptTrace.push(mode ?? 'readonly');
          return real;
        }
        const next = window.manualReceiptTestMode;
        window.manualReceiptTestMode = 'observe';
        window.manualReceiptTrace.push('readwrite');
        if (next === 'abort') {
          queueMicrotask(() => real.abort());
          return real;
        }
        if (next !== 'hold') return real;
        const held = { objectStore: real.objectStore.bind(real), abort: real.abort.bind(real) };
        real.oncomplete = () => { window.releaseManualReceipt = () => held.oncomplete?.(); };
        real.onabort = () => held.onabort?.();
        return held;
      };
    });
    const txModes = () => receiptPage.evaluate(() => window.manualReceiptTrace);
    const nav = receiptPage.getByRole('navigation', { name: 'Study desk', exact: true });
    const openActivity = async () => {
      await nav.getByRole('link', { name: 'Activity', exact: true }).press('Enter');
      await receiptPage.waitForURL(url => url.hash === '#activity');
      await assertFocused(activity);
      assert.equal(await receiptPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    };
    await openActivity();
    await empty.waitFor();
    assert.equal(await localItems.count(), 0);
    assert.equal(await canvasFilter.isEnabled(), true);
    await canvasFilter.selectOption('problems');
    assert.deepEqual(await txModes(), [], 'Activity navigation/filtering does not access browser storage.');

    const saved = 'Synthetic private receipt source';
    const add = async (name, wait = true) => {
      await title.fill(name);
      await submit.press('Enter');
      if (wait) await receiptPage.getByRole('button', { name: 'Edit: ' + name, exact: true }).waitFor();
    };
    await add(saved);
    await receiptPage.getByRole('button', { name: 'Mark done: ' + saved, exact: true }).press('Enter');
    await receiptPage.getByRole('button', { name: 'Reopen: ' + saved, exact: true }).waitFor();
    await receiptPage.getByRole('button', { name: 'Reopen: ' + saved, exact: true }).press('Enter');
    await receiptPage.getByRole('button', { name: 'Mark done: ' + saved, exact: true }).waitFor();
    await openActivity();
    assert.deepEqual(await localItems.allTextContents(), ['Reopen deadline', 'Mark deadline done', 'Add deadline']);
    assert.equal(await empty.isVisible(), false);
    assert.equal(await canvasFilter.inputValue(), 'problems');
    assert.doesNotMatch(await localActivity.textContent(), /Synthetic private receipt source/);
    assert.deepEqual(await txModes(), Array(3).fill('readwrite'));

    await receiptPage.evaluate(() => { window.manualReceiptTestMode = 'abort'; });
    await add('Synthetic aborted write', false);
    await draftStatus.getByText('Could not finish using browser storage. Try refreshing.', { exact: true }).waitFor();
    assert.equal(await title.inputValue(), 'Synthetic aborted write');
    assert.equal(await receiptPage.getByRole('button', { name: 'Edit: Synthetic aborted write', exact: true }).count(), 0);
    assert.deepEqual(await localItems.allTextContents(), ['Reopen deadline', 'Mark deadline done', 'Add deadline']);
    assert.deepEqual(await txModes(), Array(4).fill('readwrite'));

    for (let i = 0; i < 10; i++) await add('Synthetic additional receipt ' + i);
    await openActivity();
    assert.deepEqual(await localItems.allTextContents(), Array(10).fill('Add deadline'));
    assert.deepEqual(await txModes(), Array(14).fill('readwrite'));

    const holdAdd = async name => {
      await receiptPage.evaluate(() => {
        window.manualReceiptTestMode = 'hold';
        window.releaseManualReceipt = undefined;
      });
      await add(name, false);
      await receiptPage.waitForFunction(() => typeof window.releaseManualReceipt === 'function');
    };
    await holdAdd('Synthetic committed before page exit');
    await receiptPage.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    await empty.waitFor();
    await receiptPage.evaluate(() => window.releaseManualReceipt());
    await receiptPage.getByRole('button', { name: 'Edit: Synthetic committed before page exit', exact: true }).waitFor();
    assert.equal(await localItems.count(), 0, 'An acknowledgment pending at pagehide must not repopulate Activity.');

    await add('Synthetic fresh explicit save');
    assert.deepEqual(await localItems.allTextContents(), ['Add deadline']);
    await holdAdd('Synthetic committed before tab lock');
    await receiptPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await localActivity.waitFor({ state: 'hidden' });
    await receiptPage.evaluate(() => window.releaseManualReceipt());
    assert.equal(await receiptPage.locator('#manual-deadline-activity-items li').count(), 0);
    assert.deepEqual(await txModes(), Array(17).fill('readwrite'), 'Exactly the attempted saves may touch local storage.');
    assert.deepEqual(requests, [], 'Manual activity and the planner actions must not make HTTP requests.');

    await receiptPage.reload();
    await receiptPage.getByRole('button', { name: 'Edit: Synthetic committed before tab lock', exact: true }).waitFor();
    await empty.waitFor();
    assert.equal(await localItems.count(), 0, 'The confirmed draft survives reload; the Activity list does not.');
    console.log('Browser manual deadline activity: 320px keyboard, bounded acknowledgments, real aborted/pending saves, lock, reload and no extra storage/HTTP.');
  } finally {
    await receiptsContext.close();
  }

  const copyContext = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const offOrigin = [];
    await copyContext.route('**/*', route => {
      const candidate = new URL(route.request().url()).origin;
      if (candidate === origin) return route.continue();
      offOrigin.push(candidate);
      return route.abort();
    });
    const copyPage = await copyContext.newPage();
    copyPage.setDefaultTimeout(8_000);
    await copyPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await copyPage.goto(origin);
    await copyPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await copyPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await copyPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, copyPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const form = copyPage.getByRole('form', { name: 'Add a manual deadline' });
    const title = form.getByLabel('Title', { exact: true });
    const label = 'Synthetic private copied deadline <literal> 🧪';
    await title.fill(label);
    await form.getByLabel('Subject (optional)', { exact: true }).fill('General');
    await form.getByRole('button', { name: 'Add draft', exact: true }).click();
    await copyPage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).press('Enter');
    await copyPage.getByRole('button', { name: 'Reopen: ' + label, exact: true }).waitFor();
    const hours = copyPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('14:00');
    await hours.getByLabel('End time', { exact: true }).fill('16:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).click();
    await copyPage.locator('#study-hours-status').getByText(/saved in this browser/i).waitFor();
    await title.fill('Unsaved synthetic private draft');
    const panel = copyPage.getByRole('region', { name: 'Copy saved manual planner data', exact: true });
    const prepare = panel.getByRole('button', { name: 'Prepare local copy', exact: true });
    const download = panel.getByRole('link', { name: 'Download prepared JSON copy', exact: true });
    const preview = panel.locator('#manual-planner-copy-preview');
    const reviewContents = preview.locator('summary');
    const copyDeadlines = preview.locator('#manual-planner-copy-deadlines');
    const copyHours = preview.locator('#manual-planner-copy-hours');
    const cancel = panel.getByRole('button', { name: 'Discard prepared copy', exact: true });
    const status = panel.getByRole('status');
    const requests = [];
    let downloads = 0;
    const observe = request => { if (/^https?:/.test(request.url())) requests.push(request.method()); };
    copyPage.on('request', observe);
    copyPage.on('download', () => { downloads++; });

    await copyPage.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const get = IDBObjectStore.prototype.get;
      const transactions = new WeakMap();
      window.manualCopyTrace = [];
      window.manualCopyRevoked = [];
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = function (url) {
        const result = revoke.call(this, url);
        window.manualCopyRevoked.push(url);
        return result;
      };
      IDBDatabase.prototype.transaction = function (store, mode, options) {
        const result = transaction.call(this, store, mode, options);
        if (this.name === 'symind-browser-drafts') {
          const record = { mode: result.mode, stores: [...result.objectStoreNames], keys: [] };
          window.manualCopyTrace.push(record);
          transactions.set(result, record);
        }
        return result;
      };
      IDBObjectStore.prototype.get = function (key) {
        transactions.get(this.transaction)?.keys.push(key);
        return get.call(this, key);
      };
    });
    await prepare.press('Enter');
    await download.waitFor();
    const firstFilename = 'symind-manual-planner-2027-03-10T09-00-00.000Z.json';
    assert.equal(await download.getAttribute('download'), firstFilename);
    assert.equal(await download.getAttribute('aria-describedby'), 'manual-planner-copy-help');
    const help = await panel.locator('#manual-planner-copy-help').textContent();
    assert.match(help, /in plain text and is not encrypted/);
    assert.match(help, /locking this tab does not delete files you already downloaded/);
    await status.getByText(/Prepared 1 manual deadline\(s\), 0 study block\(s\) and saved preferred hours/).waitFor();
    assert.equal(downloads, 0, 'Preparing a copy must not start a download.');
    assert.deepEqual(await copyPage.evaluate(() => window.manualCopyTrace), [
      { mode: 'readonly', stores: ['planner'], keys: ['drafts', 'study-blocks', 'study-hours'] },
    ]);
    assert.equal(await copyDeadlines.locator('li').count(), 0, 'Prepare must not render private rows.');
    const copyViewport = copyPage.viewportSize();
    const copyRootSize = await copyPage.evaluate(() => {
      const style = document.documentElement.style;
      const previous = style.fontSize;
      style.fontSize = '200%';
      return previous;
    });
    await copyPage.setViewportSize({ width: 320, height: 760 });
    await reviewContents.press('Enter');
    await copyDeadlines.getByText(label + ' · Due 2027-03-10 · General · Completed', { exact: true }).waitFor();
    await copyHours.getByText('Preferred study hours in the file: 14:00–16:00.', { exact: true }).waitFor();
    assert.equal(await copyPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await reviewContents.press('Space');
    await copyDeadlines.locator('li').waitFor({ state: 'detached' });
    await reviewContents.press('Enter');
    await copyDeadlines.locator('li').waitFor();
    assert.equal(downloads, 0, 'Revealing the prepared contents must not start a download.');
    assert.deepEqual(requests, [], 'Preparing or reviewing the copy must not use HTTP.');
    assert.equal(await copyPage.evaluate(() => window.manualCopyTrace.length), 1);
    await cancel.press('Enter');
    await assertFocused(prepare);
    assert.equal(await preview.isVisible(), false);
    assert.equal(await preview.getAttribute('open'), null);
    assert.equal(await copyDeadlines.locator('li').count(), 0);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('href'), null);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('download'), null);
    assert.equal(downloads, 0);
    await copyPage.evaluate(value => { document.documentElement.style.fontSize = value; }, copyRootSize);
    if (copyViewport) await copyPage.setViewportSize(copyViewport);

    await copyPage.clock.setFixedTime(new Date('2027-03-10T09:00:00.041Z'));
    await prepare.press('Enter');
    await download.waitFor();
    const reviewedFilename = 'symind-manual-planner-2027-03-10T09-00-00.041Z.json';
    assert.equal(await download.getAttribute('download'), reviewedFilename);
    assert.ok(firstFilename < reviewedFilename, 'Later preparation times must sort after earlier copies.');
    await copyPage.clock.setFixedTime(new Date('2027-03-10T09:07:03.100Z'));
    const concurrent = await copyContext.newPage();
    try {
      await concurrent.goto(origin);
      await concurrent.getByRole('button', { name: 'Reopen: ' + label, exact: true }).press('Enter');
      await concurrent.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
    } finally {
      await concurrent.close();
    }
    assert.equal(await preview.getAttribute('open'), null, 'A new preparation must start closed.');
    await reviewContents.press('Enter');
    await copyDeadlines.getByText(label + ' · Due 2027-03-10 · General · Completed', { exact: true }).waitFor();
    const [file] = await Promise.all([copyPage.waitForEvent('download'), download.press('Enter')]);
    assert.equal(file.suggestedFilename(), reviewedFilename, 'The filename must stay frozen across delay and source edits.');
    assert.equal(await file.failure(), null);
    const downloadedBytes = await readFile(await file.path());
    const result = JSON.parse(downloadedBytes.toString('utf8'));
    assert.deepEqual(Object.keys(result), ['kind', 'version', 'deadlines', 'studyBlocks', 'preferredStudyHours']);
    assert.equal(result.kind, 'symind-manual-planner-copy');
    assert.equal(result.version, 1);
    assert.equal(result.deadlines.length, 1);
    const { id, ...deadline } = result.deadlines[0];
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(deadline, { title: label, subject: 'General', dueDate: '2027-03-10', completed: true, snoozedUntil: null });
    assert.deepEqual(result.studyBlocks, []);
    assert.deepEqual(result.preferredStudyHours, { start: '14:00', end: '16:00' });
    assert.equal(await title.inputValue(), 'Unsaved synthetic private draft');
    assert.deepEqual(await copyPage.evaluate(() => window.manualCopyTrace), [
      { mode: 'readonly', stores: ['planner'], keys: ['drafts', 'study-blocks', 'study-hours'] },
      { mode: 'readonly', stores: ['planner'], keys: ['drafts', 'study-blocks', 'study-hours'] },
    ]);
    assert.deepEqual(requests, [], 'Local review and download must not use HTTP.');
    const readPlannerRecords = () => copyPage.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('symind-browser-drafts', 1);
      request.onerror = () => reject(new Error('Cannot open the disposable planner database.'));
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('planner', 'readonly');
        const store = transaction.objectStore('planner');
        const keys = store.getAllKeys();
        const records = store.getAll();
        transaction.oncomplete = () => {
          db.close();
          resolve(keys.result.map((key, index) => [key, records.result[index]]));
        };
        transaction.onabort = () => { db.close(); reject(new Error('Cannot read the disposable planner database.')); };
      };
    }));
    const recordsBeforeLock = await readPlannerRecords();
    assert.ok(recordsBeforeLock.some(([key]) => key === 'drafts') &&
      recordsBeforeLock.some(([key]) => key === 'study-hours'), 'The private deadline and preferred hours must be saved.');
    await copyContext.setOffline(true);
    await copyPage.getByText('Browser offline', { exact: true }).waitFor();
    const storedReadsBeforePrepare = await copyPage.evaluate(() => window.manualCopyTrace.length);
    await prepare.press('Enter');
    await download.waitFor();
    const offlineFilename = await download.getAttribute('download');
    assert.equal(offlineFilename, 'symind-manual-planner-2027-03-10T09-07-03.100Z.json');
    const readyUrl = await download.getAttribute('href');
    assert.ok(readyUrl?.startsWith('blob:' + origin + '/'));
    const readyBlob = await copyPage.evaluate(async url => {
      let reportPolicy;
      const reported = new Promise(resolve => { reportPolicy = resolve; });
      const policy = event => {
        if (event.effectiveDirective === 'connect-src' && event.blockedURI.startsWith('blob')) reportPolicy('csp');
      };
      document.addEventListener('securitypolicyviolation', policy);
      let timeout;
      try {
        const response = await fetch(url);
        return response.ok ? { kind: 'read', data: await response.json() } : { kind: 'bad-status' };
      } catch {
        const absent = new Promise(resolve => { timeout = window.setTimeout(() => resolve('unknown'), 1_000); });
        return { kind: await Promise.race([reported, absent]) };
      } finally {
        clearTimeout(timeout);
        document.removeEventListener('securitypolicyviolation', policy);
      }
    }, readyUrl);
    // A policy-blocked positive control cannot prove native blob read denial.
    // Never change the product policy; in that case report native revocation
    // delegation, removed link and the lack of any download instead.
    assert.ok(readyBlob.kind === 'read' || readyBlob.kind === 'csp',
      'An ordinary Blob read must succeed or be demonstrably denied by the existing CSP.');
    if (readyBlob.kind === 'read') assert.deepEqual(readyBlob.data, {
      ...result, deadlines: [{ id, ...deadline, completed: false }],
    });
    const revokeReceipts = () => copyPage.evaluate(() => window.manualCopyRevoked);
    assert.equal((await revokeReceipts()).includes(readyUrl), false);
    const storedReadsWhenReady = await copyPage.evaluate(() => window.manualCopyTrace.length);
    assert.equal(storedReadsWhenReady, storedReadsBeforePrepare + 1);
    assert.equal(downloads, 1, 'The offline Prepare must not download the new copy.');
    assert.equal(await preview.getAttribute('open'), null);
    await reviewContents.press('Enter');
    await copyDeadlines.getByText(label + ' · Due 2027-03-10 · General · Open', { exact: true }).waitFor();
    await copyPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    const lockedPreview = copyPage.locator('#manual-planner-copy-preview');
    assert.equal(await lockedPreview.isVisible(), false);
    assert.equal(await lockedPreview.getAttribute('open'), null);
    assert.equal(await lockedPreview.locator('#manual-planner-copy-deadlines li').count(), 0);
    assert.equal(await lockedPreview.locator('#manual-planner-copy-hours').textContent(), '');
    await assertOwnerPresentationCleared(copyPage);
    assert.match(await copyPage.locator('#owner-status').textContent(), /locked locally/);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('href'), null);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('download'), null);
    assert.equal((await revokeReceipts()).filter(url => url === readyUrl).length, 1);
    if (readyBlob.kind === 'read') {
      assert.equal(await copyPage.evaluate(async url => {
        try { await fetch(url); return false; } catch (error) { return error instanceof TypeError; }
      }, readyUrl), true, 'The exact browser-owned object URL must no longer be readable after Lock.');
    }
    assert.equal(await copyPage.evaluate(() => window.manualCopyTrace.length), storedReadsWhenReady);
    assert.deepEqual(requests, [], 'Offline Prepare and Lock must not use HTTP.');
    assert.equal(downloads, 1, 'Lock must not download a prepared plaintext copy.');
    assert.deepEqual(await readFile(await file.path()), downloadedBytes, 'A completed download is not deleted or changed by Lock.');

    await copyContext.setOffline(false);
    await copyPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(copyPage);
    assert.deepEqual(requests, [], 'Reconnecting a locked tab must not contact the Worker.');
    copyPage.off('request', observe);
    await copyPage.getByLabel('Owner access token').fill(token);
    const reauthorizationReads = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await copyPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...reauthorizationReads, copyPage.getByRole('button', { name: 'Sign in', exact: true }).press('Enter')]);
    await copyPage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
    assert.equal(await title.inputValue(), '');
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('href'), null);
    assert.deepEqual(await readPlannerRecords(), recordsBeforeLock, 'Lock preserves exact saved planner records.');
    console.log('Browser ready plaintext copy: offline Lock revoked the exact URL, cleared the UI and made no download, HTTP or storage access; ' +
      (readyBlob.kind === 'read' ? 'native Blob reads passed before Lock and failed after.' : 'CSP blocks Blob fetch, so read denial was not independently tested.'));

    await prepare.press('Enter');
    await download.waitFor();
    await copyPage.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('href'), null);
    assert.equal(await copyPage.locator('#manual-planner-copy-status').textContent(), '');
    await copyPage.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (store, mode, options) {
        const real = transaction.call(this, store, mode, options);
        if (this.name !== 'symind-browser-drafts' || mode !== 'readonly') return real;
        IDBDatabase.prototype.transaction = transaction;
        const held = { objectStore: real.objectStore.bind(real) };
        real.oncomplete = () => { window.releasePlannerCopyRead = () => held.oncomplete?.(); };
        real.onabort = () => held.onabort?.();
        return held;
      };
    });
    await prepare.press('Enter');
    await copyPage.waitForFunction(() => typeof window.releasePlannerCopyRead === 'function');
    await copyPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await copyPage.getByText('Signed out.', { exact: true }).waitFor();
    await copyPage.evaluate(() => { window.releasePlannerCopyRead(); });
    await assertOwnerPresentationCleared(copyPage);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('href'), null);
    assert.equal(await copyPage.locator('#manual-planner-copy-download').getAttribute('download'), null);
    assert.equal(downloads, 1);
    assert.deepEqual(offOrigin, []);
    console.log('Browser manual planner copy: exact file, frozen reviewed bytes, three readonly keys, no network and lock cleanup passed.');

    const inspectContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
    try {
      const blocked = [];
      await inspectContext.route('**/*', route => {
        const candidate = new URL(route.request().url()).origin;
        if (candidate === origin) return route.continue();
        blocked.push(candidate);
        return route.abort();
      });
      const inspectPage = await inspectContext.newPage();
      inspectPage.setDefaultTimeout(8_000);
      await inspectPage.goto(origin);
      await inspectPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
      await inspectPage.getByLabel('Owner access token').fill(token);
      const initialRequests = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
        const response = await inspectPage.waitForResponse(candidate =>
          candidate.url() === origin + path && candidate.request().method() === 'GET');
        assert.equal(response.status(), 200);
        assert.equal(await response.finished(), null);
      });
      await Promise.all([...initialRequests, inspectPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
      await inspectPage.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
        { exact: true }).waitFor();
      await inspectPage.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.', { exact: true }).waitFor();
      await inspectPage.waitForFunction(() => document.querySelector('#study-hours-form fieldset:enabled') !== null);
      assert.equal(await inspectPage.locator('#study-hours-form').getByLabel('Start time', { exact: true }).inputValue(), '');
      const inspection = inspectPage.getByRole('region', { name: 'Inspect a manual planner JSON copy', exact: true });
      const chooser = inspection.getByLabel('Choose an original manual planner copy', { exact: true });
      const clear = inspection.getByRole('button', { name: 'Clear file preview', exact: true });
      const previewRows = inspection.locator('#manual-planner-inspect-deadlines');
      const copyHours = inspection.getByRole('button', { name: 'Copy hours to planner form', exact: true });
      const hoursForm = inspectPage.getByRole('form', { name: 'Preferred study hours', exact: true });
      const hoursStart = hoursForm.getByLabel('Start time', { exact: true });
      const hoursEnd = hoursForm.getByLabel('End time', { exact: true });
      const saveHours = hoursForm.getByRole('button', { name: 'Save study hours', exact: true });
      const slotSearch = inspectPage.getByRole('form', { name: 'Study slot search', exact: true });
      const findSlot = slotSearch.getByRole('button', { name: 'Find slot', exact: true });
      const slotStatus = inspectPage.locator('#study-slot-status');
      const slotFieldsetDisabled = () => slotSearch.locator('fieldset').evaluate(fieldset => fieldset.disabled);
      const noSavedHours = 'Save preferred study hours above to search for a slot.';
      const expectNoSavedHours = async () => {
        await slotStatus.getByText(noSavedHours, { exact: true }).waitFor();
        // Playwright's disabled-state helper tests native inputs/buttons and their fieldset ancestor, not the fieldset itself.
        assert.equal(await slotFieldsetDisabled(), true);
        assert.equal(await findSlot.isDisabled(), true);
      };
      const inspectTrace = () => inspectPage.evaluate(() => window.plannerInspectionIO);
      const selected = 'synthetic-file-name-not-echoed.json';
      const pick = (buffer = downloadedBytes) => chooser.setInputFiles({ name: selected, mimeType: 'application/json', buffer });
      const rowText = label + ' · Due 2027-03-10 · General · Completed';
      const localRequests = [];
      const observeInspection = request => localRequests.push(request.method());
      inspectPage.on('request', observeInspection);
      await inspectPage.evaluate(() => {
        window.plannerInspectionIO = [];
        const open = IDBFactory.prototype.open;
        const transaction = IDBDatabase.prototype.transaction;
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.transaction.db.name === 'symind-browser-drafts') window.plannerInspectionIO.push('put:' + key);
          return put.call(this, value, key);
        };
        IDBFactory.prototype.open = function (name, ...args) {
          window.plannerInspectionIO.push('open');
          return open.call(this, name, ...args);
        };
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          window.plannerInspectionIO.push(mode ?? 'readonly');
          return transaction.call(this, names, mode, options);
        };
      });

      await pick();
      await inspection.getByText('File preview: 1 deadline(s), 0 study block(s). Nothing was saved.', { exact: true }).waitFor();
      await previewRows.getByText(rowText, { exact: true }).waitFor();
      assert.equal(await previewRows.locator('literal, a').count(), 0);
      await inspection.getByText('Preferred study hours in the file: 14:00–16:00.', { exact: true }).waitFor();
      const rendered = await inspection.textContent();
      assert.equal(rendered.includes(id) || rendered.includes(selected), false);
      assert.equal(await chooser.inputValue(), '');
      assert.equal(await inspectPage.locator('#draft-groups').getByText(label, { exact: false }).count(), 0);

      const retiredHours = await copyHours.elementHandle();
      assert.ok(retiredHours);
      const encode = copy => Buffer.from(JSON.stringify(copy, null, 2) + '\n', 'utf8');
      await pick(encode({ ...result, preferredStudyHours: null }));
      await inspection.getByText('No preferred study hours in the file.', { exact: true }).waitFor();
      await retiredHours.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      await retiredHours.dispose();
      assert.equal(await copyHours.isVisible(), false);
      assert.equal(await hoursStart.inputValue(), '');
      assert.equal(await hoursEnd.inputValue(), '');

      await pick(Buffer.from('{"kind":"foreign","secret":"synthetic-invalid-marker"}'));
      await inspection.getByText('Could not read this copy. Choose an original, unedited export of 512 KiB or less.',
        { exact: true }).waitFor();
      assert.equal(await previewRows.textContent(), '');
      assert.equal((await inspection.textContent()).includes('synthetic-invalid-marker'), false);
      await clear.press('Enter');
      await assertFocused(chooser);

      await inspectPage.evaluate(() => {
        const original = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = async function () {
          const bytes = await original.call(this);
          File.prototype.arrayBuffer = original;
          return await new Promise(resolve => { window.releasePlannerInspection = () => resolve(bytes); });
        };
      });
      await pick();
      await inspectPage.waitForFunction(() => typeof window.releasePlannerInspection === 'function');
      await clear.press('Enter');
      await inspectPage.evaluate(() => { window.releasePlannerInspection(); });
      await inspection.getByText('File preview cleared.', { exact: true }).waitFor();
      assert.equal(await previewRows.textContent(), '');
      await pick();
      await previewRows.getByText(rowText, { exact: true }).waitFor();
      assert.deepEqual(await inspectPage.evaluate(() => window.plannerInspectionIO), []);
      assert.deepEqual(localRequests, [], 'Inspection must not contact the Worker, use browser storage or upload a file.');
      await inspectPage.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
      assert.equal(await previewRows.textContent(), '');
      assert.equal(await chooser.inputValue(), '');
      await pick();
      await previewRows.getByText(rowText, { exact: true }).waitFor();
      await inspectPage.setViewportSize({ width: 320, height: 780 });
      await inspectPage.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await assertNarrowOwnerReflow(inspectPage, [inspection]);
      await inspectContext.setOffline(true);
      await inspectPage.getByText('Browser offline', { exact: true }).waitFor();
      await expectNoSavedHours();
      const dirtyHours = 'Finish or clear your unsaved study hours first. Nothing was changed.';
      await hoursStart.fill('11:30');
      await copyHours.press('Enter');
      await inspection.getByText(dirtyHours, { exact: true }).waitFor();
      assert.equal(await hoursStart.inputValue(), '11:30');
      assert.equal(await hoursEnd.inputValue(), '');
      await hoursStart.focus();
      for (let i = 0; i < 3 && !await hoursStart.evaluate(input => input.validity.badInput); i++) {
        await inspectPage.keyboard.press('ArrowLeft');
        await inspectPage.keyboard.press('Backspace');
      }
      assert.deepEqual(await hoursStart.evaluate(input => [input.value, input.validity.badInput]), ['', true]);
      await copyHours.press('Enter');
      await inspection.getByText(dirtyHours, { exact: true }).waitFor();
      assert.deepEqual(await hoursStart.evaluate(input => [input.value, input.validity.badInput]), ['', true]);
      await hoursStart.fill('11:30');
      await hoursStart.fill('');
      const copiedHours = 'Copied to the Preferred study hours form. Nothing was saved.';
      await copyHours.press('Enter');
      await inspection.getByText(copiedHours, { exact: true }).waitFor();
      await assertFocused(hoursStart);
      assert.equal(await hoursStart.inputValue(), '14:00');
      assert.equal(await hoursEnd.inputValue(), '16:00');
      await expectNoSavedHours();
      assert.deepEqual(await inspectTrace(), []);
      await saveHours.press('Enter');
      await hoursForm.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
      assert.equal(await slotStatus.textContent(), '');
      assert.equal(await slotFieldsetDisabled(), false);
      assert.equal(await findSlot.isEnabled(), true);
      assert.deepEqual(await inspectTrace(), ['readwrite', 'put:study-hours']);
      await copyHours.press('Enter');
      await inspection.getByText('Those study hours are already saved in this browser. Nothing was changed.', { exact: true }).waitFor();

      await pick(encode({ ...result, preferredStudyHours: { start: '12:00', end: '13:00' } }));
      await inspection.getByText('Preferred study hours in the file: 12:00–13:00.', { exact: true }).waitFor();
      await copyHours.press('Enter');
      await inspection.getByText(copiedHours, { exact: true }).waitFor();
      assert.equal(await hoursStart.inputValue(), '12:00');
      assert.equal(await hoursEnd.inputValue(), '13:00');
      assert.deepEqual(await inspectTrace(), ['readwrite', 'put:study-hours']);
      const staleAfterLock = await copyHours.elementHandle();
      assert.ok(staleAfterLock);
      await inspectPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await inspectPage.locator('#owner-status').getByText('This tab is locked locally.', { exact: false }).waitFor();
      await assertOwnerPresentationCleared(inspectPage);
      await staleAfterLock.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      await staleAfterLock.dispose();
      assert.equal(await inspectPage.locator('#study-hours-form [name=start]').inputValue(), '');
      assert.equal(await inspectPage.locator('#study-hours-form [name=end]').inputValue(), '');
      assert.deepEqual(await inspectTrace(), ['readwrite', 'put:study-hours']);
      assert.deepEqual(localRequests, []);
      const signOut = inspectPage.getByRole('button', { name: 'Sign out', exact: true });
      assert.equal(await signOut.isEnabled(), true);
      await inspectContext.setOffline(false);
      await inspectPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
      await assertOwnerPresentationCleared(inspectPage);
      assert.deepEqual(await inspectTrace(), ['readwrite', 'put:study-hours']);
      assert.deepEqual(localRequests, [], 'Reconnecting this locked tab must not contact the Worker.');
      inspectPage.off('request', observeInspection);
      const [signedOut] = await Promise.all([
        inspectPage.waitForResponse(response =>
          response.url() === origin + '/api/owner/logout' && response.request().method() === 'POST'),
        signOut.press('Enter'),
      ]);
      assert.equal(signedOut.ok(), true);
      await inspectPage.getByText('Signed out.', { exact: true }).waitFor();
      await assertOwnerPresentationCleared(inspectPage);
      assert.deepEqual(blocked, []);
      console.log('Offline browser planner inspection: exact hours handoff, separate save, dirty/partial guards, no network or storage before Save, and stale/Lock cleanup.');
    } finally {
      await inspectContext.close();
    }

    const withRestoreTarget = async check => {
      const targetContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
      try {
        const outside = [];
        await targetContext.route('**/*', route => {
          const candidate = new URL(route.request().url()).origin;
          if (candidate === origin) return route.continue();
          outside.push(candidate);
          return route.abort();
        });
        const target = await targetContext.newPage();
        target.setDefaultTimeout(8_000);
        await target.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
        await target.goto(origin);
        await target.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
        await target.getByLabel('Owner access token').fill(token);
        const readyWorkers = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
          const response = await target.waitForResponse(candidate =>
            candidate.url() === origin + path && candidate.request().method() === 'GET');
          assert.equal(response.status(), 200);
          assert.equal(await response.finished(), null);
        });
        await Promise.all([...readyWorkers, target.getByRole('button', { name: 'Sign in', exact: true }).click()]);
        await target.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
          { exact: true }).waitFor();
        await target.waitForFunction(() => document.querySelector('#study-hours-form fieldset:enabled') !== null &&
          document.querySelector('#study-block-form fieldset:enabled') !== null);
        const restore = target.getByRole('region', { name: 'Restore into a fresh browser planner', exact: true });
        const chooser = restore.getByLabel('Choose a manual planner copy to restore', { exact: true });
        const cancel = restore.getByRole('button', { name: 'Cancel restore', exact: true });
        const confirm = restore.getByRole('button', { name: 'Restore reviewed copy in this browser', exact: true });
        const status = restore.locator('#manual-planner-restore-status');
        const destinationCheck = restore.getByRole('button', { name: 'Check this browser for saved planner data', exact: true });
        const destinationStatus = target.locator('#manual-planner-restore-check-status');
        const pick = async (buffer = downloadedBytes) => {
          await chooser.focus();
          await chooser.setInputFiles({ name: 'synthetic-owned-manual-copy.json', mimeType: 'application/json', buffer });
        };
        const form = target.getByRole('form', { name: 'Add a manual deadline', exact: true });
        await check({ targetContext, target, chooser, cancel, confirm, status, destinationCheck, destinationStatus, pick, form });
        assert.deepEqual(outside, []);
      } finally { await targetContext.close(); }
    };

    const restoreLinks = target => target.getByRole('navigation', { name: 'Restored planner sections', exact: true });
    const restoreDetails = target => ({
      deadlines: target.locator('#manual-planner-restore-deadlines'),
      moreDeadlines: target.locator('#manual-planner-restore-more-deadlines'),
      blocks: target.locator('#manual-planner-restore-blocks'),
      moreBlocks: target.locator('#manual-planner-restore-more-blocks'),
      hours: target.locator('#manual-planner-restore-hours'),
      destination: target.locator('#manual-planner-restore-check-status'),
    });
    const assertRestoreDetailsCleared = async target => {
      for (const element of Object.values(restoreDetails(target))) assert.equal(await element.textContent(), '');
    };

    // Exercise the browser controls with actual native downloads and fresh
    // IndexedDB, not a fabricated v2 file. Keep both stages offline once ready.
    const savedName = 'Synthetic 化学 subject';
    let subjectCopyBytes;
    await withRestoreTarget(async ({ targetContext, target }) => {
      await targetContext.setOffline(true);
      const calls = [];
      target.on('request', request => calls.push(request.method()));
      const shelf = target.getByRole('region', { name: 'Saved subject names', exact: true });
      await target.getByRole('button', { name: 'Saved subject names', exact: true }).press('Enter');
      await shelf.getByLabel('Subject name', { exact: true }).fill(savedName);
      await shelf.getByRole('button', { name: 'Save name', exact: true }).press('Enter');
      await shelf.getByText('Subject name saved on this browser.', { exact: true }).waitFor();

      const copyRegion = target.getByRole('region', { name: 'Copy saved manual planner data', exact: true });
      const include = copyRegion.getByRole('checkbox', { name: 'Include separately saved subject names in this plaintext copy' });
      const prepare = copyRegion.getByRole('button', { name: 'Prepare local copy', exact: true });
      const download = copyRegion.getByRole('link', { name: 'Download prepared JSON copy', exact: true });
      assert.equal(await include.isChecked(), false);
      await prepare.press('Enter');
      await download.waitFor();
      await include.press('Space');
      await download.waitFor({ state: 'hidden' });
      assert.equal(await download.count(), 0);
      const inactiveDownload = copyRegion.locator('#manual-planner-copy-download');
      assert.equal(await inactiveDownload.isHidden(), true);
      assert.equal(await inactiveDownload.getAttribute('href'), null);
      await prepare.press('Enter');
      await download.waitFor();
      await copyRegion.getByText('Review what this copy contains', { exact: true }).click();
      await copyRegion.getByText(savedName, { exact: true }).waitFor();
      const [file] = await Promise.all([target.waitForEvent('download'), download.press('Enter')]);
      subjectCopyBytes = await readFile(await file.path());
      assert.deepEqual(JSON.parse(subjectCopyBytes.toString('utf8')).savedSubjects.map(subject => subject.name), [savedName]);
      assert.deepEqual(calls, []);
    });
    await withRestoreTarget(async ({ targetContext, target, status, confirm, pick }) => {
      await targetContext.setOffline(true);
      const calls = [];
      target.on('request', request => calls.push(request.method()));
      await pick(subjectCopyBytes);
      await target.locator('#manual-planner-restore-review').getByText(savedName, { exact: true }).waitFor();
      const shelf = target.getByRole('region', { name: 'Saved subject names', exact: true });
      await target.getByRole('button', { name: 'Saved subject names', exact: true }).press('Enter');
      const name = shelf.getByLabel('Subject name', { exact: true });
      await name.fill('Unfinished synthetic subject');
      await confirm.press('Enter');
      await status.getByText(/Finish or cancel open planner edits/).waitFor();
      assert.equal(await name.inputValue(), 'Unfinished synthetic subject');
      await name.fill('');
      await confirm.press('Enter');
      await status.getByText(/Reviewed manual planner copy restored/).waitFor();
      await shelf.getByText(savedName, { exact: true }).waitFor();
      assert.deepEqual(calls, []);
    });

    const restorePager = target => target.getByRole('group', { name: 'Restore review pages', exact: true });
    let pagedRestoreBytes;
    await withRestoreTarget(async ({ targetContext, target, chooser, cancel, confirm, status, destinationCheck,
      destinationStatus, pick, form }) => {
      // Authorize and load the empty planner online; recovery itself must not
      // depend on a reachable Worker or unlock a cold offline page.
      await target.setViewportSize({ width: 320, height: 780 });
      await target.getByText('Worker connected', { exact: true }).waitFor();
      await targetContext.setOffline(true);
      await target.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await target.evaluate(() => navigator.onLine), false);
      const calls = [];
      const observe = request => calls.push(request.method());
      target.on('request', observe);
      await target.evaluate(() => {
        const native = IDBDatabase.prototype.transaction;
        const open = IDBFactory.prototype.open;
        window.manualRestoreOpens = 0;
        IDBFactory.prototype.open = function (...args) {
          window.manualRestoreOpens++;
          return open.apply(this, args);
        };
        window.manualRestoreTransactions = [];
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          const real = native.call(this, names, mode, options);
          if (this.name === 'symind-browser-drafts') window.manualRestoreTransactions.push(real.mode);
          return real;
        };
      });
      await pick();
      await status.getByText('Review: 1 deadline(s), 0 study block(s), and saved preferred hours. Nothing is restored unless you confirm.',
        { exact: true }).waitFor();
      await assertFocused(cancel);
      const details = restoreDetails(target);
      const originalLine = `${label} · Due 2027-03-10 · General · Completed`;
      assert.deepEqual(await details.deadlines.getByRole('listitem').allTextContents(), [originalLine]);
      assert.equal(await details.hours.textContent(), 'Preferred study hours in the file: 14:00–16:00.');
      const encodeRestoreFixture = copy => Buffer.from(JSON.stringify(copy, null, 2) + '\n', 'utf8');
      const hostileLooking = '<b>Synthetic different backup</b>';
      const alternative = { ...result, deadlines: [{ ...result.deadlines[0], title: hostileLooking }],
        preferredStudyHours: { start: '13:30', end: '14:30' } };
      await pick(encodeRestoreFixture(alternative));
      await details.deadlines.getByText(hostileLooking + ' · Due 2027-03-10 · General · Completed', { exact: true }).waitFor();
      assert.equal(await details.deadlines.getByText(originalLine, { exact: true }).count(), 0);
      assert.equal(await details.deadlines.locator('b').count(), 0);
      assert.equal(await details.hours.textContent(), 'Preferred study hours in the file: 13:30–14:30.');
      const large = { ...result,
        deadlines: Array.from({ length: 11 }, (_, i) => ({
          ...result.deadlines[0], id: 'restore-private-id-' + i, title: 'Synthetic bounded deadline ' + i,
          completed: false, snoozedUntil: i === 0 ? '2027-03-11' : null,
        })),
        studyBlocks: Array.from({ length: 11 }, (_, i) => ({
          id: 'restore-private-block-id-' + i, day: '2027-03-10',
          title: i === 0 ? 'W'.repeat(160) : 'Synthetic bounded time ' + i, start: '08:00', end: '09:00',
        })),
      };
      pagedRestoreBytes = encodeRestoreFixture(large);
      await pick(pagedRestoreBytes);
      await details.blocks.getByText('W'.repeat(160) + ' · 2027-03-10 · 08:00–09:00', { exact: true }).waitFor();
      assert.equal(await details.deadlines.getByRole('listitem').count(), 10);
      assert.equal(await details.blocks.getByRole('listitem').count(), 10);
      assert.equal(await details.moreDeadlines.textContent(), 'Showing deadlines 1–10 of 11.');
      assert.equal(await details.moreBlocks.textContent(), 'Showing study blocks 1–10 of 11.');
      assert.equal(await details.deadlines.getByText(/Snoozed until 2027-03-11$/).count(), 1);
      assert.doesNotMatch(await details.deadlines.innerHTML(), /restore-private-id|Synthetic bounded deadline 10/);
      assert.doesNotMatch(await details.blocks.innerHTML(), /restore-private-block-id|Synthetic bounded time 10/);
      await assertNarrowOwnerReflow(target, [details.deadlines, details.blocks, details.blocks.getByRole('listitem').first()]);
      const pager = restorePager(target);
      const previousPage = pager.getByRole('button', { name: 'Previous page', exact: true });
      const nextPage = pager.getByRole('button', { name: 'Next page', exact: true });
      const position = pager.getByRole('status');
      const fileProbe = await target.evaluateHandle(() => {
        let reads = 0;
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = function (...args) { reads++; return read.apply(this, args); };
        return { count: () => reads, restore: () => { File.prototype.arrayBuffer = read; } };
      });
      try {
        await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        await assertNarrowOwnerReflow(target, [pager, previousPage, nextPage]);
        assert.equal(await position.textContent(), 'Page 1 of 2.');
        assert.equal(await previousPage.isDisabled(), true);
        await nextPage.press('Enter');
        await assertFocused(position);
        assert.equal(await position.textContent(), 'Page 2 of 2.');
        assert.equal(await nextPage.isDisabled(), true);
        assert.deepEqual(await details.deadlines.getByRole('listitem').allTextContents(),
          ['Synthetic bounded deadline 10 · Due 2027-03-10 · General · Open']);
        assert.deepEqual(await details.blocks.getByRole('listitem').allTextContents(),
          ['Synthetic bounded time 10 · 2027-03-10 · 08:00–09:00']);
        assert.equal(await details.moreDeadlines.textContent(), 'Showing deadline 11 of 11.');
        assert.equal(await details.moreBlocks.textContent(), 'Showing study block 11 of 11.');
        assert.doesNotMatch(await details.deadlines.innerHTML(), /restore-private-id|Synthetic bounded deadline 0/);
        assert.doesNotMatch(await details.blocks.innerHTML(), /restore-private-block-id|Synthetic bounded time 9/);
        await nextPage.dispatchEvent('click');
        assert.equal(await position.textContent(), 'Page 2 of 2.');
        await previousPage.press('Enter');
        await assertFocused(position);
        assert.equal(await position.textContent(), 'Page 1 of 2.');
        assert.equal(await details.deadlines.getByRole('listitem').count(), 10);
        assert.equal(await details.blocks.getByRole('listitem').count(), 10);
        assert.equal(await fileProbe.evaluate(probe => probe.count()), 0);
      } finally {
        await fileProbe.evaluate(probe => probe.restore());
        await fileProbe.dispose();
        await target.evaluate(() => document.documentElement.style.removeProperty('font-size'));
      }
      const retiredNext = await nextPage.elementHandle();
      assert.equal(await target.evaluate(() => window.manualRestoreOpens), 0);
      assert.deepEqual(await target.evaluate(() => window.manualRestoreTransactions), []);
      assert.deepEqual(calls, []);
      await cancel.press('Enter');
      await status.getByText('Restore canceled. Nothing was saved.', { exact: true }).waitFor();
      await assertFocused(chooser);
      assert.equal(await restoreLinks(target).count(), 0);
      await assertRestoreDetailsCleared(target);
      await pick();
      await confirm.waitFor();
      assert.equal(await restorePager(target).isVisible(), false);
      assert.equal(await retiredNext.evaluate(el => el.isConnected), false);
      await retiredNext.dispatchEvent('click');
      assert.deepEqual(await details.deadlines.getByRole('listitem').allTextContents(), [originalLine]);
      await target.evaluate(() => {
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = function () {
          File.prototype.arrayBuffer = read;
          const pending = read.call(this);
          return new Promise((resolve, reject) => {
            window.releaseRestorePreview = () => pending.then(resolve, reject);
          });
        };
      });
      await pick(encodeRestoreFixture(alternative));
      await target.waitForFunction(() => typeof window.releaseRestorePreview === 'function');
      await assertRestoreDetailsCleared(target);
      await target.evaluate(async () => {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        await window.releaseRestorePreview();
        delete window.releaseRestorePreview;
      });
      await assertRestoreDetailsCleared(target);
      assert.equal(await confirm.isVisible(), false);
      await pick();
      await confirm.waitFor();
      await pick(Buffer.from('{"kind":"not-the-reviewed-copy"}'));
      await status.getByText('Could not verify this copy. Choose an original, unedited export of 512 KiB or less.',
        { exact: true }).waitFor();
      assert.equal(await confirm.isVisible(), false);
      assert.equal(await restoreLinks(target).count(), 0);
      await assertRestoreDetailsCleared(target);
      assert.deepEqual(await target.evaluate(() => window.manualRestoreTransactions), []);
      const titleInput = form.getByLabel('Title', { exact: true });
      await titleInput.fill('Synthetic unfinished draft');
      await pick();
      await confirm.press('Enter');
      await status.getByText('Finish or cancel open planner edits, or wait for pending work, then confirm again. Nothing was restored.',
        { exact: true }).waitFor();
      assert.deepEqual(await target.evaluate(() => window.manualRestoreTransactions), []);
      assert.equal(await titleInput.inputValue(), 'Synthetic unfinished draft');
      assert.deepEqual(await details.deadlines.getByRole('listitem').allTextContents(), [originalLine]);
      assert.equal(await details.hours.textContent(), 'Preferred study hours in the file: 14:00–16:00.');
      assert.equal(await target.evaluate(() => window.manualRestoreOpens), 0);
      await titleInput.fill('');
      assert.equal(await target.evaluate(() => navigator.onLine), false);
      // Checking the destination is optional, does not read values, and is
      // independent of the earlier file-only review and subsequent restore.
      assert.equal(await destinationStatus.textContent(), '');
      const readProbe = await target.evaluateHandle(() => {
        const calls = [];
        const names = ['count', 'get', 'getAll', 'openCursor', 'add', 'put', 'delete', 'clear'];
        const original = names.map(name => IDBObjectStore.prototype[name]);
        names.forEach((name, index) => {
          IDBObjectStore.prototype[name] = function (...args) {
            calls.push([name, args[0]]);
            return original[index].apply(this, args);
          };
        });
        return { calls, restore: () => names.forEach((name, i) => { IDBObjectStore.prototype[name] = original[i]; }) };
      });
      try {
        await target.bringToFront();
        await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        for (const colorScheme of ['light', 'dark']) {
          await target.emulateMedia({ colorScheme });
          await assertNarrowOwnerReflow(target, [destinationCheck]);
          await destinationCheck.press('Enter');
          await destinationStatus.getByText('Found no saved planner entries at this check.', { exact: false }).waitFor();
          await assertFocused(destinationCheck);
          assert.equal(await destinationStatus.locator('time').getAttribute('datetime'), '2027-03-10T09:00:00.000Z');
          await assertNarrowOwnerReflow(target, [destinationCheck, destinationStatus]);
        }
        assert.deepEqual(await readProbe.evaluate(probe => probe.calls), [
          ['count', 'drafts'], ['count', 'study-blocks'], ['count', 'study-hours'],
          ['count', 'drafts'], ['count', 'study-blocks'], ['count', 'study-hours'],
        ]);
        assert.deepEqual(await target.evaluate(() => window.manualRestoreTransactions), ['readonly', 'readonly']);
        assert.equal(await target.evaluate(() => window.manualRestoreOpens), 0);
      } finally {
        await readProbe.evaluate(probe => probe.restore());
        await readProbe.dispose();
        await target.emulateMedia({ colorScheme: 'light' });
        await target.evaluate(() => document.documentElement.style.removeProperty('font-size'));
      }
      assert.equal(await restoreLinks(target).count(), 0);
      await confirm.press('Enter');
      await status.getByText('Reviewed manual planner copy restored in this browser only.', { exact: true }).waitFor();
      await assertFocused(status);
      const destinations = restoreLinks(target);
      assert.deepEqual(await destinations.getByRole('link').allTextContents(), [
        'View restored deadlines', 'View restored preferred hours',
      ]);
      await target.keyboard.press('Tab');
      await assertFocused(destinations.getByRole('link', { name: 'View restored deadlines', exact: true }));
      await target.keyboard.press('Enter');
      await target.waitForURL(url => url.hash === '#draft-groups');
      await assertFocused(target.getByRole('region', { name: 'Saved manual deadlines', exact: true }));
      await assertRestoreDetailsCleared(target);
      await target.getByRole('button', { name: 'Reopen: ' + label, exact: true }).waitFor();
      const hours = target.getByRole('form', { name: 'Preferred study hours', exact: true });
      assert.equal(await hours.getByLabel('Start time', { exact: true }).inputValue(), '14:00');
      assert.equal(await hours.getByLabel('End time', { exact: true }).inputValue(), '16:00');
      assert.deepEqual(await target.evaluate(() => window.manualRestoreTransactions), ['readonly', 'readonly', 'readwrite']);
      assert.equal(await target.evaluate(() => navigator.onLine), false);
      const staleLink = await destinations.getByRole('link', { name: 'View restored preferred hours', exact: true }).elementHandle();
      assert.ok(staleLink);
      const beforeLock = target.url();
      await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      assert.equal(await restoreLinks(target).count(), 0);
      await staleLink.evaluate(link => link.click());
      await staleLink.dispose();
      assert.equal(target.url(), beforeLock);
      assert.deepEqual(calls, [], 'Selecting, checking, restoring, navigating and locking stay local while offline.');
      target.off('request', observe);
      await targetContext.setOffline(false);
      await target.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
      assert.equal(await target.evaluate(() => navigator.onLine), true);
      const reloaded = await target.reload();
      assert.equal(reloaded?.status(), 200);
      await target.getByRole('button', { name: 'Reopen: ' + label, exact: true }).waitFor();
      await target.waitForFunction(() => document.querySelector('#study-hours-form fieldset:enabled') !== null);
      assert.equal(await hours.getByLabel('Start time', { exact: true }).inputValue(), '14:00');
      assert.equal(await hours.getByLabel('End time', { exact: true }).inputValue(), '16:00');
      console.log('Browser fresh planner restore: already authorized, genuine offline file review and singleton local restore, no requests, then reconnect/reload.');
    });

    await withRestoreTarget(async ({ targetContext, target, confirm, status, destinationCheck, destinationStatus, pick, form }) => {
      await pick();
      await target.getByRole('button', { name: 'Cancel restore', exact: true }).waitFor();
      await target.bringToFront();
      await destinationCheck.press('Enter');
      await destinationStatus.getByText('Found no saved planner entries at this check.', { exact: false }).waitFor();
      const other = await targetContext.newPage();
      try {
        await other.goto(origin);
        const add = other.getByRole('form', { name: 'Add a manual deadline', exact: true });
        await add.getByLabel('Title', { exact: true }).fill('Synthetic cross-tab occupant');
        await add.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
        await other.getByRole('button', { name: 'Mark done: Synthetic cross-tab occupant', exact: true }).waitFor();
        await target.bringToFront();
        await destinationStatus.getByText('Found no saved planner entries at this check.', { exact: false }).waitFor();
        await confirm.press('Enter');
        await status.getByText('This browser planner already has saved data. Nothing was restored.', { exact: true }).waitFor();
        assert.equal(await restoreLinks(target).count(), 0);
        await assertRestoreDetailsCleared(target);
        await other.reload();
        await other.getByRole('button', { name: 'Mark done: Synthetic cross-tab occupant', exact: true }).waitFor();
        assert.equal(await other.getByRole('button', { name: 'Reopen: ' + label, exact: true }).count(), 0);
      } finally { await other.close(); }

      await pick();
      await confirm.waitFor();
      await destinationCheck.press('Enter');
      await destinationStatus.getByText('Found saved planner entries (an empty saved list still counts).', { exact: false }).waitFor();
      await target.evaluate(() => {
        const native = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          const real = native.call(this, names, mode, options);
          if (this.name !== 'symind-browser-drafts' || mode !== 'readwrite') return real;
          IDBDatabase.prototype.transaction = native;
          const held = { objectStore: real.objectStore.bind(real), abort: real.abort.bind(real) };
          real.oncomplete = () => { window.releaseManualRestoreResult = () => held.oncomplete?.(); };
          real.onabort = () => held.onabort?.();
          return held;
        };
      });
      await confirm.press('Enter');
      await target.waitForFunction(() => typeof window.releaseManualRestoreResult === 'function');
      await assertRestoreDetailsCleared(target);
      assert.equal(await form.getByRole('button', { name: 'Add draft', exact: true }).isDisabled(), true);
      await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(target);
      await target.getByRole('button', { name: 'Sign out', exact: true }).click();
      await target.getByText('Signed out.', { exact: true }).waitFor();
      await target.evaluate(() => { window.releaseManualRestoreResult(); });
      await assertOwnerPresentationCleared(target);
    });
    console.log('Browser fresh planner restore: actual reviewed download, atomic empty-only write, cross-tab refusal, no HTTP and stale result lock passed.');

    await withRestoreTarget(async ({ targetContext, target, confirm, destinationCheck, destinationStatus, pick }) => {
      await target.bringToFront();
      await targetContext.setOffline(true);
      await target.getByText('Browser offline', { exact: true }).waitFor();
      const calls = [];
      target.on('request', request => calls.push(request.method()));
      const holdRead = () => target.evaluate(() => {
        const stock = IDBDatabase.prototype.transaction;
        window.restoreDestinationReads = 0;
        delete window.releaseRestoreDestination;
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          const real = stock.call(this, names, mode, options);
          if (this.name !== 'symind-browser-drafts' || mode !== 'readonly') return real;
          window.restoreDestinationReads++;
          const held = { objectStore: real.objectStore.bind(real) };
          real.oncomplete = () => {
            window.releaseRestoreDestination = () => {
              IDBDatabase.prototype.transaction = stock;
              held.oncomplete?.();
            };
          };
          real.onabort = () => held.onabort?.();
          return held;
        };
      });
      const holdCheck = async () => {
        await holdRead();
        await destinationCheck.press('Enter');
        await target.waitForFunction(() => typeof window.releaseRestoreDestination === 'function');
        assert.equal(await destinationCheck.getAttribute('aria-disabled'), 'true');
        await destinationCheck.dispatchEvent('click');
        assert.equal(await target.evaluate(() => window.restoreDestinationReads), 1);
      };
      await pick();
      await confirm.waitFor();
      assert.equal(await destinationStatus.textContent(), '');
      await holdCheck();
      await pick();
      await confirm.waitFor();
      assert.equal(await destinationCheck.getAttribute('aria-disabled'), null);
      await target.evaluate(() => window.releaseRestoreDestination());
      assert.equal(await destinationStatus.textContent(), '');
      await pick(pagedRestoreBytes);
      await confirm.waitFor();
      const activePager = restorePager(target);
      const oldPageButton = await activePager.getByRole('button', { name: 'Next page', exact: true }).elementHandle();
      await activePager.getByRole('button', { name: 'Next page', exact: true }).press('Enter');
      assert.equal(await activePager.getByRole('status').textContent(), 'Page 2 of 2.');
      await holdCheck();
      await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      assert.equal(await oldPageButton.evaluate(el => el.isConnected), false);
      await oldPageButton.dispatchEvent('click');
      assert.equal(await activePager.isVisible(), false);
      await target.evaluate(() => window.releaseRestoreDestination());
      await assertOwnerPresentationCleared(target);
      assert.equal(await destinationStatus.textContent(), '');
      assert.equal(await destinationCheck.isVisible(), false);
      assert.deepEqual(calls, []);
      console.log('Browser restore destination: explicit read-only check, exact keys counted, no storage values or HTTP; replacement, cross-tab occupancy and late lock guarded.');
    });

    await withRestoreTarget(async ({ targetContext, target, confirm, status, pick, form }) => {
      await target.bringToFront();
      await target.setViewportSize({ width: 320, height: 780 });
      await targetContext.setOffline(true);
      await target.getByText('Browser offline', { exact: true }).waitFor();
      const requests = [];
      target.on('request', request => requests.push(request.method()));
      const copy = Buffer.from(JSON.stringify({
        ...result,
        studyBlocks: [{ id: 'synthetic-restored-navigation-block', day: '2027-03-12',
          title: 'Synthetic restored study block', start: '14:15', end: '14:45' }],
      }, null, 2) + '\n');
      await pick(copy);
      await status.getByText('Review: 1 deadline(s), 1 study block(s), and saved preferred hours. Nothing is restored unless you confirm.',
        { exact: true }).waitFor();
      assert.equal(await restoreLinks(target).count(), 0);
      await target.evaluate(() => {
        const open = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          if (this.name === 'symind-browser-drafts' && mode === 'readwrite') {
            IDBDatabase.prototype.transaction = open;
            throw new Error('Synthetic refused local restore');
          }
          return open.call(this, names, mode, options);
        };
      });
      await confirm.press('Enter');
      await status.getByText('Could not finish local restore. Nothing was restored.', { exact: true }).waitFor();
      assert.equal(await restoreLinks(target).count(), 0);

      const search = target.getByLabel('Search manual deadlines', { exact: true });
      const blockFilter = target.getByLabel('Show saved study blocks', { exact: true });
      await search.fill('synthetic');
      await blockFilter.selectOption('upcoming');
      await pick(copy);
      await confirm.waitFor();
      await target.evaluate(() => {
        const stock = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (names, mode, options) {
          const tx = stock.call(this, names, mode, options);
          if (this.name !== 'symind-browser-drafts' || mode !== 'readwrite') return tx;
          IDBDatabase.prototype.transaction = stock;
          const held = { objectStore: tx.objectStore.bind(tx), abort: tx.abort.bind(tx) };
          tx.oncomplete = () => { window.releaseRestoreNavigation = () => held.oncomplete?.(); };
          tx.onabort = () => held.onabort?.();
          return held;
        };
      });
      await confirm.press('Enter');
      await target.waitForFunction(() => typeof window.releaseRestoreNavigation === 'function');
      await assertFocused(status);
      assert.equal(await restoreLinks(target).count(), 0);
      const otherFocus = target.locator('#planner');
      await otherFocus.focus();
      await target.evaluate(() => window.releaseRestoreNavigation());
      await status.getByText('Reviewed manual planner copy restored in this browser only.', { exact: true }).waitFor();
      await assertFocused(otherFocus);
      const destinations = restoreLinks(target);
      const draftTitle = form.getByLabel('Title', { exact: true });
      await draftTitle.fill('Synthetic unsaved after restore');
      const storageProbe = await target.evaluateHandle(() => {
        let reads = 0;
        const open = IDBFactory.prototype.open;
        const transaction = IDBDatabase.prototype.transaction;
        IDBFactory.prototype.open = function (...args) { reads++; return open.apply(this, args); };
        IDBDatabase.prototype.transaction = function (...args) { reads++; return transaction.apply(this, args); };
        return { count: () => reads, restore() { IDBFactory.prototype.open = open; IDBDatabase.prototype.transaction = transaction; } };
      });
      try {
        await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        for (const colorScheme of ['light', 'dark']) {
          await target.emulateMedia({ colorScheme });
          assert.equal(await destinations.getByRole('link').count(), 3);
          await assertNarrowOwnerReflow(target, [destinations, destinations.getByRole('link').first()]);
          for (const [name, hash] of [
            ['View restored deadlines', '#draft-groups'],
            ['View restored study blocks', '#study-blocks'],
            ['View restored preferred hours', '#study-hours-form'],
          ]) {
            await destinations.getByRole('link', { name, exact: true }).press('Enter');
            await target.waitForURL(url => url.hash === hash);
            await assertFocused(target.locator(hash));
          }
          assert.equal(await search.inputValue(), 'synthetic');
          assert.equal(await blockFilter.inputValue(), 'upcoming');
          assert.equal(await draftTitle.inputValue(), 'Synthetic unsaved after restore');
          await target.locator('#draft-groups').getByText(label, { exact: false }).first().waitFor();
          await target.locator('#study-block-list').getByText('Synthetic restored study block', { exact: false }).first().waitFor();
          assert.equal(await target.locator('#study-hours-form [name=start]').inputValue(), '14:00');
        }
        assert.equal(await storageProbe.evaluate(probe => probe.count()), 0);
      } finally {
        await storageProbe.evaluate(probe => probe.restore());
        await storageProbe.dispose();
      }
      const stale = await destinations.getByRole('link', { name: 'View restored deadlines', exact: true }).elementHandle();
      assert.ok(stale);
      const beforeHide = target.url();
      await target.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await restoreLinks(target).count(), 0);
      await stale.evaluate(link => link.click());
      await stale.dispose();
      assert.equal(target.url(), beforeHide);
      assert.deepEqual(requests, []);
      console.log('Browser restore follow-up: real keyboard targets in both mobile themes, explicit success only, exact data/filters/draft preserved, no jump IO and stale pagehide ignored.');
    });

    // A second genuine UI export supplies two selected rows and a third excluded row.
    await copyPage.bringToFront();
    await copyPage.reload();
    await copyPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await copyPage.getByLabel('Owner access token').fill(token);
    await copyPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await copyPage.getByRole('button', { name: 'Mark done: ' + label, exact: true }).press('Enter');
    await copyPage.getByRole('button', { name: 'Reopen: ' + label, exact: true }).waitFor();
    const lateLabel = 'Synthetic second deadline for selected recovery';
    const excludedLabel = 'Synthetic excluded deadline from the same backup';
    const addDraft = async (page, result, item) => {
      await result.getByLabel('Title', { exact: true }).fill(item.title);
      await result.getByLabel('Subject (optional)', { exact: true }).fill(item.subject);
      await result.getByLabel('Due date', { exact: true }).fill(item.dueDate);
      await result.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await page.getByRole('button', { name: 'Mark done: ' + item.title, exact: true }).waitFor();
    };
    const late = { title: lateLabel, subject: 'Chemistry', dueDate: '2027-03-11' };
    const excluded = { title: excludedLabel, subject: 'Writing', dueDate: '2027-03-12' };
    await addDraft(copyPage, form, excluded);
    const fillerDeadlines = Array.from({ length: 8 }, (_, index) => ({
      title: `Synthetic backup deadline filler ${index + 1}`, subject: 'Backup', dueDate: '2027-03-12',
    }));
    for (const item of fillerDeadlines) await addDraft(copyPage, form, item);
    await addDraft(copyPage, form, late);
    const sourceBlock = { title: 'Synthetic study block in original copy', day: '2027-03-12', start: '14:15', end: '14:45' };
    const blockFields = view => ['Block title', 'Block date', 'Block start', 'Block end']
      .map(name => view.getByLabel(name, { exact: true }));
    const fillBlock = async (fields, values) => {
      for (const [index, field] of fields.entries()) await field.fill(values[index]);
    };
    const sourceForm = copyPage.getByRole('form', { name: 'Add a study block', exact: true });
    const lastBlock = { ...sourceBlock, day: '2027-03-22', start: '15:15', end: '15:45' };
    const fillerBlocks = Array.from({ length: 9 }, (_, index) => ({
      ...sourceBlock, title: `Synthetic backup filler ${index + 1}`, day: `2027-03-${13 + index}`,
    }));
    const sourceBlocks = [sourceBlock, ...fillerBlocks, lastBlock];
    for (const block of sourceBlocks) {
      await fillBlock(blockFields(sourceForm), Object.values(block));
      await sourceForm.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      const name = `Edit study block: ${block.title} · ${block.day} · ${block.start}–${block.end}`;
      await copyPage.getByRole('button', { name, exact: true }).waitFor();
    }
    await prepare.press('Enter');
    await download.waitFor();
    const [selectiveFile] = await Promise.all([copyPage.waitForEvent('download'), download.press('Enter')]);
    assert.equal(await selectiveFile.failure(), null);
    const selectiveBytes = await readFile(await selectiveFile.path());
    const exported = JSON.parse(selectiveBytes.toString('utf8'));
    const sourceRows = exported.deadlines;
    assert.deepEqual(sourceRows.map(row => row.title), [label, excludedLabel, ...fillerDeadlines.map(row => row.title), lateLabel]);
    assert.deepEqual(exported.studyBlocks.map(({ day, title, start, end }) => ({ title, day, start, end })), sourceBlocks);
    const lastBlockId = exported.studyBlocks[10].id;
    assert.notEqual(lastBlockId, exported.studyBlocks[0].id);

    await withRestoreTarget(async ({ targetContext, target, form }) => {
      await target.bringToFront();
      await target.setViewportSize({ width: 320, height: 780 });
      const kept = { title: 'Synthetic deadline already in this browser', subject: 'Local', dueDate: '2027-03-09' };
      await addDraft(target, form, kept);
      const targetHours = target.getByRole('form', { name: 'Preferred study hours', exact: true });
      await targetHours.getByLabel('Start time', { exact: true }).fill('10:00');
      await targetHours.getByLabel('End time', { exact: true }).fill('12:00');
      await targetHours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
      await target.locator('#study-hours-status').getByText(/saved in this browser/i).waitFor();
      const targetBlocks = target.getByRole('form', { name: 'Add a study block', exact: true });
      await targetBlocks.getByLabel('Block title', { exact: true }).fill('Synthetic retained destination block');
      await targetBlocks.getByLabel('Block date', { exact: true }).fill('2027-03-09');
      await targetBlocks.getByLabel('Block start', { exact: true }).fill('10:30');
      await targetBlocks.getByLabel('Block end', { exact: true }).fill('11:00');
      await targetBlocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
      await target.getByRole('button', { name: /^Edit study block: Synthetic retained destination block/ }).waitFor();
      const dirty = form.getByLabel('Title', { exact: true });
      await dirty.fill('Still unsaved after copying from backup');
      const other = await targetContext.newPage();
      await other.goto(origin);
      await other.getByRole('button', { name: 'Mark done: ' + kept.title, exact: true }).waitFor();
      await target.bringToFront();
      const snapshot = operation => other.evaluate(({ operation, duplicate }) => new Promise((resolve, reject) => {
        const req = indexedDB.open('symind-browser-drafts', 1);
        req.onerror = () => reject(new Error('Synthetic backup-copy storage unavailable.'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('planner', operation ? 'readwrite' : 'readonly');
          const table = tx.objectStore('planner');
          const drafts = table.get('drafts');
          const blocks = table.get('study-blocks');
          const hours = table.get('study-hours');
          drafts.onsuccess = () => {
            if (operation === 'insert') table.put([...drafts.result, duplicate], 'drafts');
            if (operation === 'remove') table.put(drafts.result.filter(row => row.id !== duplicate.id), 'drafts');
          };
          tx.oncomplete = () => {
            db.close();
            resolve({ drafts: drafts.result, blocks: blocks.result, hours: hours.result });
          };
          tx.onabort = () => { db.close(); reject(new Error('Synthetic backup-copy transaction aborted.')); };
        };
      }), { operation, duplicate: { id: 'synthetic-late-backup-duplicate', ...late, completed: true, snoozedUntil: null } });
      const before = await snapshot();
      const section = target.getByRole('region', { name: 'Inspect a manual planner JSON copy', exact: true });
      const chooser = section.getByLabel('Choose an original manual planner copy', { exact: true });
      const first = section.getByRole('checkbox', { name: `1. ${label} · Due 2027-03-10 · General`, exact: true });
      const last = section.getByRole('checkbox', { name: `11. ${lateLabel} · Due 2027-03-11 · Chemistry`, exact: true });
      const notChosen = section.getByRole('checkbox', { name: `2. ${excludedLabel} · Due 2027-03-12 · Writing`, exact: true });
      const deadlineRows = section.locator('#manual-planner-inspect-deadlines');
      const pagerDeadlines = section.getByRole('group', { name: 'Deadline preview pages', exact: true });
      const prevDeadline = pagerDeadlines.getByRole('button', { name: 'Previous deadlines', exact: true });
      const nextDeadline = pagerDeadlines.getByRole('button', { name: 'Next deadlines', exact: true });
      const preview = section.getByRole('button', { name: 'Review selected deadlines', exact: true });
      const review = section.getByRole('region', { name: 'Review new local deadlines', exact: true });
      const cancel = review.getByRole('button', { name: 'Cancel deadline copy', exact: true });
      const confirm = review.getByRole('button', { name: 'Add listed deadlines in this browser', exact: true });
      const rawConfirm = section.locator('#manual-planner-inspect-review-confirm');
      const status = section.getByRole('status');
      const calls = [];
      const observe = request => calls.push(request.method());
      target.on('request', observe);
      const trace = await target.evaluateHandle(() => {
        const transaction = IDBDatabase.prototype.transaction;
        const get = IDBObjectStore.prototype.get;
        const put = IDBObjectStore.prototype.put;
        const cursor = IDBObjectStore.prototype.openCursor;
        let retire = null;
        let retired = false;
        const markHidden = () => {
          retire = null;
          retired = true;
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new Event('visibilitychange'));
        };
        const restoreVisibility = () => {
          if (!retired) return;
          delete document.hidden;
          retired = false;
          document.dispatchEvent(new Event('visibilitychange'));
        };
        const open = IDBFactory.prototype.open;
        const fileRead = File.prototype.arrayBuffer;
        const previousFileRead = Object.getOwnPropertyDescriptor(File.prototype, 'arrayBuffer');
        let fileReads = 0;
        File.prototype.arrayBuffer = function (...args) { fileReads++; return fileRead.apply(this, args); };
        const records = new WeakMap();
        const operations = [];
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          const record = { name: this.name, mode: tx.mode, get: [], cursors: [], put: [] };
          records.set(tx, record);
          operations.push(record);
          return tx;
        };
        IDBObjectStore.prototype.get = function (key) {
          records.get(this.transaction)?.get.push(key);
          return get.call(this, key);
        };
        IDBObjectStore.prototype.put = function (value, key) {
          records.get(this.transaction)?.put.push(key);
          const request = put.call(this, value, key);
          if (retire?.key === key) {
            if (retire.stage === 'after-put') markHidden();
            else if (retire.stage === 'lock-after-put') {
              retire = null;
              document.getElementById('owner-lock')?.click();
            }
          }
          return request;
        };
        IDBObjectStore.prototype.openCursor = function (...args) {
          const request = cursor.apply(this, args);
          records.get(this.transaction)?.cursors.push(args[0]);
          if (retire?.stage === 'before-guard' && retire.key === args[0]) {
            request.addEventListener('success', markHidden, { once: true });
          }
          return request;
        };
        IDBFactory.prototype.open = function (...args) { operations.push('open'); return open.apply(this, args); };
        return { operations: () => operations.slice(), fileReads: () => fileReads,
          reset: () => { operations.length = 0; },
          retireReviewAt: (stage, key = 'study-blocks') => { retire = { stage, key }; }, retired: () => retired, restoreVisibility,
          restore: () => {
          restoreVisibility();
          IDBObjectStore.prototype.openCursor = cursor;
          IDBDatabase.prototype.transaction = transaction;
          IDBObjectStore.prototype.get = get;
          IDBObjectStore.prototype.put = put;
          IDBFactory.prototype.open = open;
          if (previousFileRead) Object.defineProperty(File.prototype, 'arrayBuffer', previousFileRead);
          else delete File.prototype.arrayBuffer;
        } };
      });
      const readOps = () => trace.evaluate(log => log.operations());
      const record = put => [{ name: 'symind-browser-drafts', mode: 'readwrite', get: [], cursors: ['drafts'], put }];
      const filler = index => section.getByRole('checkbox', {
        name: `${index + 3}. ${fillerDeadlines[index].title} · Due 2027-03-12 · Backup`, exact: true,
      });
      const pick = async () => {
        await chooser.setInputFiles({ name: 'synthetic-selective-recovery.json', mimeType: 'application/json', buffer: selectiveBytes });
        await first.waitFor();
        assert.equal(await first.isChecked(), false);
        assert.equal(await last.count(), 0);
        assert.equal(await prevDeadline.isDisabled(), true);
        assert.equal(await deadlineRows.getByRole('listitem').count(), 10);
        assert.equal(await notChosen.isChecked(), false);
        assert.equal(await preview.isDisabled(), true);
      };
      const select = async () => {
        if (await prevDeadline.isEnabled()) await prevDeadline.press('Enter');
        await first.check();
        await nextDeadline.press('Enter');
        await assertFocused(last);
        assert.equal(await deadlineRows.getByRole('listitem').count(), 1);
        assert.equal(await first.count(), 0);
        await last.check();
        await preview.press('Enter');
        await assertFocused(cancel);
        assert.deepEqual(await review.getByRole('listitem').allTextContents(),
          [`${label} · Due 2027-03-10 · General`, `${lateLabel} · Due 2027-03-11 · Chemistry`]);
      };
      try {
        const fileReadsBeforeDeadlines = await trace.evaluate(log => log.fileReads());
        await pick();
        await select();
        assert.equal(await prevDeadline.isDisabled(), true);
        await assertNarrowOwnerReflow(target, [section, pagerDeadlines, review]);
        await cancel.press('Enter');
        await assertFocused(preview);
        await rawConfirm.dispatchEvent('click');
        await prevDeadline.press('Enter');
        assert.equal(await first.isChecked(), true);
        assert.equal(await notChosen.isChecked(), false);
        const extras = await section.locator('#manual-planner-inspect-options input').all();
        for (const extra of extras.slice(1, 5)) await extra.check();
        assert.equal(await preview.isDisabled(), true, 'The five-deadline cap includes selections on other pages.');
        for (const extra of extras.slice(1, 5)) await extra.uncheck();
        assert.equal(await preview.isEnabled(), true);
        assert.equal(await trace.evaluate(log => log.fileReads()), fileReadsBeforeDeadlines + 1);
        assert.deepEqual(await readOps(), []);
        assert.deepEqual(calls, []);

        await select();
        await last.evaluate(el => { el.checked = false; });
        await confirm.press('Enter');
        await status.getByText('The selection changed. Review it again. Nothing was saved.', { exact: true }).waitFor();
        assert.equal(await review.isVisible(), false);
        assert.deepEqual(await readOps(), []);

        await select();
        await target.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
          Object.defineProperty(document, 'hidden', { configurable: true, value: true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await rawConfirm.dispatchEvent('click');
        await target.evaluate(() => {
          delete document.visibilityState;
          delete document.hidden;
          document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.equal(await review.isVisible(), false);
        assert.deepEqual(await readOps(), []);

        await select();
        await snapshot('insert');
        const withDuplicate = await snapshot();
        await confirm.press('Enter');
        await status.getByText('A matching deadline is already saved or appears twice in the selection. Nothing was added.',
          { exact: true }).waitFor();
        assert.deepEqual(await snapshot(), withDuplicate);
        assert.deepEqual(await readOps(), record([]));
        await snapshot('remove');

        await select();
        await trace.evaluate(log => log.reset());
        await confirm.press('Enter');
        await status.getByText('2 new manual deadline(s) added in this browser.', { exact: true }).waitFor();
        let after = await snapshot();
        assert.deepEqual(after.drafts.slice(0, 1), before.drafts);
        assert.deepEqual(after.drafts.slice(1).map(({ id: newId, ...task }, index) => {
          assert.match(newId, /^[0-9a-f-]{36}$/);
          assert.notEqual(newId, sourceRows[index === 0 ? 0 : 10].id);
          return task;
        }), [
          { title: label, subject: 'General', dueDate: '2027-03-10', completed: false, snoozedUntil: null },
          { ...late, completed: false, snoozedUntil: null },
        ]);
        assert.deepEqual(after.blocks, before.blocks);
        assert.deepEqual(after.hours, before.hours);
        assert.equal(await dirty.inputValue(), 'Still unsaved after copying from backup');
        assert.deepEqual(await readOps(), record(['drafts']));

        await pick();
        await filler(0).check();
        await preview.press('Enter');
        await trace.evaluate(log => { log.reset(); log.retireReviewAt('before-guard', 'drafts'); });
        await confirm.press('Enter');
        await review.waitFor({ state: 'hidden' });
        await target.waitForFunction(() => !document.querySelector('#draft-form fieldset').disabled);
        assert.equal(await trace.evaluate(log => log.retired()), true);
        assert.deepEqual(await readOps(), record([]));
        assert.deepEqual(await snapshot(), after, 'Retiring the review before the draft guard must not write.');
        await trace.evaluate(log => { log.restoreVisibility(); log.reset(); log.retireReviewAt('after-put', 'drafts'); });
        await preview.press('Enter');
        await confirm.press('Enter');
        await review.waitFor({ state: 'hidden' });
        await target.getByRole('button', { name: 'Mark done: ' + fillerDeadlines[0].title, exact: true }).waitFor();
        assert.equal(await trace.evaluate(log => log.retired()), true);
        await trace.evaluate(log => log.restoreVisibility());
        assert.doesNotMatch(await status.textContent(), /Nothing was added/);
        const recoveredDeadline = await snapshot();
        const { id: recoveredId, ...recoveredValues } = recoveredDeadline.drafts.at(-1);
        assert.match(recoveredId, /^[0-9a-f-]{36}$/);
        assert.notEqual(recoveredId, sourceRows[2].id);
        assert.deepEqual(recoveredValues, { ...fillerDeadlines[0], completed: false, snoozedUntil: null });
        assert.deepEqual({ ...recoveredDeadline, drafts: recoveredDeadline.drafts.slice(0, -1) }, after);
        assert.deepEqual(await readOps(), record(['drafts']));
        assert.equal(await dirty.inputValue(), 'Still unsaved after copying from backup');
        after = recoveredDeadline;

        // A selected block from the same genuine export can be prepared in an
        // already-populated planner, without using or weakening full Restore.
        await trace.evaluate(log => log.reset());
        await targetContext.setOffline(true);
        await target.getByText('Browser offline', { exact: true }).waitFor();
        const fields = blockFields(targetBlocks);
        const values = () => Promise.all(fields.map(field => field.inputValue()));
        const emptyValues = await values();
        const blockRows = section.locator('#manual-planner-inspect-blocks');
        const blockSummary = section.locator('#manual-planner-inspect-more-blocks');
        const hoursSummary = section.locator('#manual-planner-inspect-hours');
        const pager = section.getByRole('group', { name: 'Study block preview pages', exact: true });
        const previous = pager.getByRole('button', { name: 'Previous study blocks', exact: true });
        const next = pager.getByRole('button', { name: 'Next study blocks', exact: true });
        const blockAction = block => blockRows.getByRole('button', {
          name: `Copy to new block draft: ${block.title} · ${block.day} · ${block.start}–${block.end}`, exact: true,
        });
        const firstBlockAction = blockAction(sourceBlock);
        const shortcut = blockAction(lastBlock);
        const beforeFileReads = await trace.evaluate(log => log.fileReads());
        await pick();
        await firstBlockAction.waitFor();
        assert.equal(await trace.evaluate(log => log.fileReads()), beforeFileReads + 1);
        assert.equal(await previous.isDisabled(), true);
        assert.equal(await blockSummary.textContent(), 'Showing study blocks 1–10 of 11.');
        assert.equal(await blockRows.getByRole('listitem').count(), 10);
        assert.equal(await shortcut.count(), 0);
        const beforeHoursSummary = await hoursSummary.textContent();
        const startHour = targetHours.getByLabel('Start time', { exact: true });
        const endHour = targetHours.getByLabel('End time', { exact: true });
        const savedStartHour = await startHour.inputValue();
        await startHour.fill('10:15');
        const displayedHours = [await startHour.inputValue(), await endHour.inputValue()];
        await first.check();
        await preview.press('Enter');
        await assertFocused(cancel);
        assert.equal(await next.isDisabled(), true);
        await cancel.press('Enter');
        assert.equal(await next.isEnabled(), true);

        const firstPageBlock = await firstBlockAction.elementHandle();
        await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        for (const theme of ['light', 'dark']) {
          await target.emulateMedia({ colorScheme: theme });
          await assertNarrowOwnerReflow(target, [section, pager, next]);
          await next.press('Enter');
          await assertFocused(blockSummary);
          assert.equal(await next.isDisabled(), true);
          assert.equal(await blockSummary.textContent(), 'Showing study block 11 of 11.');
          assert.equal(await blockRows.getByRole('listitem').count(), 1);
          assert.equal(await firstBlockAction.count(), 0);
          await shortcut.waitFor();
          assert.equal(await first.isChecked(), true);
          assert.equal(await hoursSummary.textContent(), beforeHoursSummary);
          assert.deepEqual([await startHour.inputValue(), await endHour.inputValue()], displayedHours);
          assert.deepEqual(await values(), emptyValues);
          assert.deepEqual(await readOps(), []);
          assert.equal(await trace.evaluate(log => log.fileReads()), beforeFileReads + 1);
          await assertNarrowOwnerReflow(target, [section, pager, previous, shortcut]);
          if (theme === 'light') {
            await previous.press('Enter');
            await assertFocused(blockSummary);
            assert.equal(await blockSummary.textContent(), 'Showing study blocks 1–10 of 11.');
            assert.equal(await firstBlockAction.count(), 1);
          }
        }
        await firstPageBlock.evaluate(button => button.click());
        await firstPageBlock.dispose();
        await startHour.fill(savedStartHour);
        assert.deepEqual(await values(), emptyValues);

        await fields[0].fill('Synthetic unfinished block');
        await shortcut.press('Enter');
        await status.getByText('Finish or clear your study block draft first. Nothing was changed.', { exact: true }).waitFor();
        assert.deepEqual(await values(), ['Synthetic unfinished block', ...emptyValues.slice(1)]);
        await fillBlock(fields, emptyValues);
        const detachedBlock = await shortcut.elementHandle();
        await pick();
        assert.equal(await blockSummary.textContent(), 'Showing study blocks 1–10 of 11.');
        await next.press('Enter');
        await detachedBlock.evaluate(button => button.click());
        await detachedBlock.dispose();
        assert.deepEqual(await values(), emptyValues);
        for (const theme of ['light', 'dark']) {
          await target.emulateMedia({ colorScheme: theme });
          await target.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
          await assertNarrowOwnerReflow(target, [section, blockRows, shortcut]);
          await shortcut.press('Enter');
          await assertFocused(fields[0]);
          assert.deepEqual(await values(), Object.values(lastBlock));
          assert.equal(await dirty.inputValue(), 'Still unsaved after copying from backup');
          assert.deepEqual(await readOps(), []);
          assert.deepEqual(await snapshot(), after);
          if (theme === 'light') await fillBlock(fields, emptyValues);
        }
        await targetBlocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
        await target.locator('#study-block-status').getByText('Study block saved in this browser.', { exact: true }).waitFor();
        const { blocks, ...existing } = await snapshot();
        assert.deepEqual(existing, { drafts: after.drafts, hours: after.hours });
        let added;
        assert.deepEqual(blocks.filter(row => {
          if (row.title !== lastBlock.title || row.day !== lastBlock.day) return true;
          assert.equal(added, undefined);
          added = row;
          return false;
        }), after.blocks);
        assert.ok(added && added.id !== lastBlockId);
        assert.deepEqual({ ...added, id: lastBlockId }, { ...lastBlock, id: lastBlockId });
        assert.deepEqual(await readOps(), [{ name: 'symind-browser-drafts', mode: 'readwrite',
          get: ['study-blocks'], cursors: [], put: ['study-blocks'] }]);
        assert.deepEqual(await values(), ['', lastBlock.day, '', ''], 'The exact conflict fixture requires a clean block draft after Add.');
        await pick();
        const recoveryPick = block => blockRows.getByRole('button', { name: `Select block for recovery: ${block.title} · ${block.day} · ${block.start}–${block.end}`, exact: true });
        const reviewBlocks = section.getByRole('button', { name: 'Review selected study blocks', exact: true });
        const blockReview = section.getByRole('region', { name: 'Review new local study blocks', exact: true });
        const addReviewedBlocks = blockReview.getByRole('button', { name: 'Add reviewed study blocks', exact: true });
        await recoveryPick(sourceBlock).press('Enter');
        await next.press('Enter');
        await recoveryPick(lastBlock).press('Enter');
        await trace.evaluate(log => log.reset());
        await reviewBlocks.press('Enter');
        assert.equal(await blockReview.getByRole('listitem').count(), 2);
        assert.equal(await chooser.inputValue(), '', 'Inspection resets the native picker but keeps the reviewed file snapshot.');
        await assertFocused(blockReview.getByRole('button', { name: 'Cancel study block recovery', exact: true }));
        assert.equal(await addReviewedBlocks.isEnabled(), true);
        assert.deepEqual(await readOps(), []);
        await addReviewedBlocks.press('Enter');
        await blockReview.waitFor({ state: 'hidden' }).catch(async error => {
          throw new Error(`Study block conflict review did not finish. Status: ${await status.textContent()}; trace: ${JSON.stringify(await readOps())}`,
            { cause: error });
        });
        assert.equal(await status.textContent(), 'A selected block duplicates or overlaps another block. No blocks were added.',
          `Unexpected conflict outcome; trace: ${JSON.stringify(await readOps())}`);
        assert.deepEqual((await snapshot()).blocks, blocks);
        assert.deepEqual(await readOps(), [{ name: 'symind-browser-drafts', mode: 'readwrite', get: [], cursors: ['study-blocks'], put: [] }]);

        await recoveryPick(lastBlock).press('Enter');
        const currentBlockFieldset = targetBlocks.locator('fieldset');
        await trace.evaluate(log => { log.reset(); log.retireReviewAt('before-guard'); });
        await reviewBlocks.press('Enter');
        assert.deepEqual(await blockReview.getByRole('listitem').allTextContents(),
          [`${sourceBlock.title} · ${sourceBlock.day} · ${sourceBlock.start}–${sourceBlock.end}`]);
        await addReviewedBlocks.press('Enter');
        await blockReview.waitFor({ state: 'hidden' });
        await target.waitForFunction(() => !document.querySelector('#study-block-form fieldset').disabled);
        assert.equal(await currentBlockFieldset.isEnabled(), true);
        assert.equal(await trace.evaluate(log => log.retired()), true);
        assert.deepEqual((await snapshot()).blocks, blocks);
        assert.deepEqual(await readOps(), [{ name: 'symind-browser-drafts', mode: 'readwrite', get: [], cursors: ['study-blocks'], put: [] }]);
        await trace.evaluate(log => { log.restoreVisibility(); log.reset(); log.retireReviewAt('after-put'); });

        await reviewBlocks.press('Enter');
        await addReviewedBlocks.press('Enter');
        await blockReview.waitFor({ state: 'hidden' });
        const recoveredControl = target.getByRole('button', { name: `Edit study block: ${sourceBlock.title} · ${sourceBlock.day} · ${sourceBlock.start}–${sourceBlock.end}`, exact: true });
        await recoveredControl.waitFor();
        assert.equal(await trace.evaluate(log => log.retired()), true);
        await trace.evaluate(log => log.restoreVisibility());
        assert.doesNotMatch(await status.textContent(), /Nothing was added|No blocks were added/);
        const recovered = await snapshot();
        assert.deepEqual(recovered.blocks.slice(0, blocks.length), blocks);
        const restoredBlock = recovered.blocks.at(-1);
        assert.ok(restoredBlock);
        const { id: restoredId, ...restoredValues } = restoredBlock;
        assert.match(restoredId, /^[0-9a-f-]{36}$/);
        assert.deepEqual(restoredValues, sourceBlock);
        assert.deepEqual(recovered.drafts, after.drafts);
        assert.deepEqual(recovered.hours, after.hours);
        assert.equal(await dirty.inputValue(), 'Still unsaved after copying from backup');
        assert.deepEqual(await readOps(), [{ name: 'symind-browser-drafts', mode: 'readwrite', get: [], cursors: ['study-blocks'], put: ['study-blocks'] }]);
        assert.deepEqual(await readFile(await selectiveFile.path()), selectiveBytes);
        assert.deepEqual(calls, []);
        await targetContext.setOffline(false);

        await pick();
        await next.press('Enter');
        await filler(1).check();
        await preview.press('Enter');
        await trace.evaluate(log => { log.reset(); log.retireReviewAt('lock-after-put', 'drafts'); });
        const staleConfirm = await confirm.elementHandle();
        const staleBlock = await shortcut.elementHandle();
        const stalePager = await previous.elementHandle();
        try {
          await confirm.press('Enter');
          await target.getByText(/This tab is locked locally/).waitFor();
          await assertOwnerPresentationCleared(target);
          assert.deepEqual(await staleConfirm.evaluate(el => ({
            attached: el.isConnected, hidden: Boolean(el.closest('[hidden]')), disabled: el.disabled,
          })), { attached: true, hidden: true, disabled: true });
          await staleConfirm.dispatchEvent('click');
          await staleBlock.evaluate(button => button.click());
          await stalePager.evaluate(button => button.click());
          assert.equal(await pager.count(), 0);
          assert.equal(await pagerDeadlines.count(), 0);
          assert.equal(await target.locator('#study-block-form [name=title]').inputValue(), '');
        } finally {
          await staleConfirm.dispose();
          await staleBlock.dispose();
          await stalePager.dispose();
        }
        assert.deepEqual(await readOps(), record(['drafts']));
        const lockedSnapshot = await snapshot();
        const { id: lockedId, ...lockedValues } = lockedSnapshot.drafts.at(-1);
        assert.match(lockedId, /^[0-9a-f-]{36}$/);
        assert.notEqual(lockedId, sourceRows[3].id);
        assert.deepEqual(lockedValues, { ...fillerDeadlines[1], completed: false, snoozedUntil: null });
        assert.deepEqual(lockedSnapshot.drafts.slice(0, -1), after.drafts);
        assert.equal(await target.getByRole('button', { name: 'Mark done: ' + fillerDeadlines[1].title, exact: true }).count(), 0);
        assert.deepEqual(await readFile(await selectiveFile.path()), selectiveBytes);
        assert.deepEqual(calls, []);
      } finally {
        await trace.evaluate(log => log.restore());
        await trace.dispose();
        target.off('request', observe);
        await other.close();
      }
      await target.reload();
      await target.getByRole('button', { name: 'Mark done: ' + label, exact: true }).waitFor();
      await target.getByRole('button', { name: 'Mark done: ' + lateLabel, exact: true }).waitFor();
      await target.getByRole('button', { name: 'Mark done: ' + kept.title, exact: true }).waitFor();
      await target.getByRole('button', { name: 'Mark done: ' + fillerDeadlines[1].title, exact: true }).waitFor();
      assert.equal(await target.getByRole('button', { name: 'Mark done: ' + excludedLabel, exact: true }).count(), 0);
    });
    console.log('Browser selected backup data: true downloaded input, two-page deadline review/late duplicate and paged exact block draft at 320px, only explicit local writes, stale/Lock refusal, other records and source bytes retained.');

    await withRestoreTarget(async ({ targetContext, target, form }) => {
      await target.setViewportSize({ width: 320, height: 780 });
      const existing = 'Synthetic already saved deadline';
      const draft = form.getByLabel('Title', { exact: true });
      await draft.fill(existing);
      await form.getByLabel('Due date', { exact: true }).fill('2027-03-11');
      await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
      await target.getByRole('button', { name: 'Mark done: ' + existing, exact: true }).waitFor();
      await draft.fill('Unsubmitted single deadline stays intact');
      const area = target.locator('#deadline-paste');
      const summary = area.locator('summary');
      const input = area.getByRole('textbox', { name: 'Deadline rows with header', exact: true });
      const preview = area.getByRole('button', { name: 'Review pasted deadlines', exact: true });
      const review = area.getByRole('region', { name: 'Review pasted deadlines', exact: true });
      const confirm = review.getByRole('button', { name: 'Add reviewed deadlines in this browser', exact: true });
      const cancel = review.getByRole('button', { name: 'Cancel pasted deadline review', exact: true });
      const pasteStatus = area.getByRole('status');
      const headers = 'title\tdue_date\tsubject\n';
      const title = 'Synthetic <literal> café';
      const batch = headers + title + '\t2027-03-12\tScience\nSynthetic independent note\t2027-03-13\t';
      await targetContext.setOffline(true);
      await target.getByText('Browser offline', { exact: true }).waitFor();
      const calls = [];
      target.on('request', request => calls.push(request.method()));
      const trace = await target.evaluateHandle(() => {
        const open = IDBFactory.prototype.open;
        const transaction = IDBDatabase.prototype.transaction;
        const put = IDBObjectStore.prototype.put;
        const operations = [];
        IDBFactory.prototype.open = function (...args) { operations.push('open'); return open.apply(this, args); };
        IDBDatabase.prototype.transaction = function (...args) {
          operations.push(args[1] ?? 'readonly'); return transaction.apply(this, args);
        };
        IDBObjectStore.prototype.put = function (...args) { operations.push('put'); return put.apply(this, args); };
        return {
          operations: () => operations.slice(),
          clear: () => { operations.length = 0; },
          restore: () => {
            IDBFactory.prototype.open = open;
            IDBDatabase.prototype.transaction = transaction;
            IDBObjectStore.prototype.put = put;
          },
          saved: () => new Promise((resolve, reject) => {
            const opening = open.call(indexedDB, 'symind-browser-drafts', 1);
            opening.onerror = () => reject(new Error('Synthetic paste planner could not be read.'));
            opening.onsuccess = () => {
              const db = opening.result;
              const tx = transaction.call(db, 'planner', 'readonly');
              const rows = tx.objectStore('planner').get('drafts');
              tx.oncomplete = () => { db.close(); resolve(rows.result); };
              tx.onabort = () => { db.close(); reject(new Error('Synthetic paste planner read failed.')); };
            };
          }),
        };
      });
      const operations = () => trace.evaluate(log => log.operations());
      const saved = () => trace.evaluate(log => log.saved());
      try {
        const before = await saved();
        await summary.press('Enter');
        await input.fill(headers + 'Synthetic invalid\t03/12/2027\tScience');
        await preview.press('Enter');
        await pasteStatus.getByText(/Check line 2/).waitFor();
        assert.equal(await review.isVisible(), false);
        assert.equal(await input.evaluate(node => node === document.activeElement), true);
        await input.fill(batch);
        await preview.press('Enter');
        await assertNarrowOwnerReflow(target, [area, review, confirm]);
        await assertFocused(cancel);
        assert.deepEqual(await review.getByRole('listitem').allTextContents(), [
          title + ' · Due 2027-03-12 · Science', 'Synthetic independent note · Due 2027-03-13 · No subject',
        ]);
        assert.equal(await review.locator('literal').count(), 0);
        await cancel.press('Enter');
        await assertFocused(preview);
        assert.equal(await input.inputValue(), batch);
        await preview.press('Enter');
        await input.evaluate(field => { field.value += '\nSynthetic unreviewed addition\t2027-03-14\t'; });
        await confirm.press('Enter');
        await pasteStatus.getByText('The pasted text changed. Review it again. Nothing was added.', { exact: true }).waitFor();
        assert.deepEqual(await operations(), []);
        assert.deepEqual(await saved(), before);

        await input.fill(headers + 'Synthetic rejected new row\t2027-03-12\t\n' + existing + '\t2027-03-11\t');
        await preview.press('Enter');
        await confirm.press('Enter');
        await pasteStatus.getByText(/A matching deadline is already saved/).waitFor();
        assert.deepEqual(await operations(), ['readwrite']);
        assert.deepEqual(await saved(), before, 'A duplicate rejects the entire batch.');
        await trace.evaluate(log => log.clear());
        await input.fill(batch);
        await preview.press('Enter');
        await confirm.press('Enter');
        await pasteStatus.getByText('2 new manual deadline(s) added in this browser.', { exact: true }).waitFor();
        assert.equal(await input.inputValue(), '');
        const after = await saved();
        assert.deepEqual(after.slice(0, 1), before);
        assert.deepEqual(after.slice(1).map(({ id: newID, ...row }) => {
          assert.match(newID, /^[0-9a-f-]{36}$/);
          return row;
        }), [
          { title, subject: 'Science', dueDate: '2027-03-12', completed: false, snoozedUntil: null },
          { title: 'Synthetic independent note', subject: '', dueDate: '2027-03-13', completed: false, snoozedUntil: null },
        ]);
        assert.equal(await draft.inputValue(), 'Unsubmitted single deadline stays intact');
        assert.deepEqual(await operations(), ['readwrite', 'put']);

        await input.fill(batch);
        await preview.press('Enter');
        const staleConfirm = await confirm.elementHandle();
        assert.ok(staleConfirm);
        await target.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
        await staleConfirm.evaluate(button => button.click());
        await staleConfirm.dispose();
        assert.equal(await area.evaluate(node => node.open), false);
        assert.equal(await target.locator('#deadline-paste-input').inputValue(), '');
        assert.equal(await target.locator('#deadline-paste-rows').textContent(), '');
        assert.deepEqual(await operations(), ['readwrite', 'put']);
        assert.deepEqual(await saved(), after);
        assert.deepEqual(calls, []);
      } finally {
        await trace.evaluate(log => log.restore());
        await trace.dispose();
      }
    });
    console.log('Browser pasted manual deadlines: exact local review, atomic duplicate refusal, one explicit write, retained draft and Lock with no requests.');


  } finally {
    await copyContext.close();
  }

  const reviewContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const externalRequests = [];
    await reviewContext.route('**/*', route => {
      const { origin: requestOrigin } = new URL(route.request().url());
      if (requestOrigin === origin) return route.continue();
      externalRequests.push(requestOrigin);
      return route.abort();
    });
    const reviewPage = await reviewContext.newPage();
    reviewPage.setDefaultTimeout(8_000);
    await reviewPage.goto(origin);
    assert.equal(await reviewPage.locator('#quick-review').isVisible(), false);
    await reviewPage.getByText('Worker connected', { exact: true }).waitFor();
    await reviewPage.getByLabel('Owner access token').fill(token);
    // Attach the exact signed-in data waits before submitting. Unrelated
    // browser traffic cannot define readiness for the zero-request assertion.
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await reviewPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200, `Authenticated startup failed: ${path}`);
      assert.equal(await response.finished(), null, `Authenticated startup response did not finish: ${path}`);
    });
    await Promise.all([...startup, reviewPage.getByRole('button', { name: 'Sign in' }).click()]);
    const panel = reviewPage.getByRole('region', { name: 'Quick review' });
    await panel.waitFor();
    const input = reviewPage.locator('#quick-review-input');
    const prompt = reviewPage.locator('#quick-review-prompt');
    const answer = reviewPage.locator('#quick-review-answer');
    const status = reviewPage.locator('#quick-review-status');
    const body = reviewPage.locator('#quick-review-card');
    const startReview = panel.getByRole('button', { name: 'Start review' });
    const reveal = panel.getByRole('button', { name: 'Reveal answer' });
    const scoring = panel.locator('#quick-review-scoring');
    const got = reviewPage.locator('#quick-review-got');
    const needs = panel.getByRole('button', { name: 'Needs practice' });
    const keepMissed = panel.locator('#quick-review-keep-missed');
    const hints = panel.getByLabel('Optional hints', { exact: true });
    const hint = panel.locator('#quick-review-hint');
    const revealHint = panel.getByRole('button', { name: 'Reveal hint', exact: true });
    const retryMissed = panel.locator('#quick-review-retry');
    const requests = [];
    const observe = request => requests.push(request.method() + ' ' + new URL(request.url()).pathname);
    reviewPage.on('request', observe);

    async function assertScoringHidden() {
      assert.equal(await scoring.evaluate(el => getComputedStyle(el).display), 'none');
      assert.equal(await scoring.isVisible(), false);
      assert.equal(await got.isVisible(), false);
      assert.equal(await panel.getByRole('button', { name: 'Got it', exact: true }).count(), 0);
      assert.equal(await needs.count(), 0);
      assert.equal(await got.isDisabled(), true);
      assert.equal(await answer.textContent(), '');
    }

    async function revealAndTabToScoring() {
      await assertFocused(reveal);
      await reviewPage.keyboard.press('Enter');
      await assertFocused(answer);
      assert.equal(await scoring.isVisible(), true);
      assert.equal(await got.isEnabled(), true);
      assert.equal(await needs.isEnabled(), true);
      await reviewPage.keyboard.press('Tab');
      await assertFocused(got);
    }


    const initialStructured = panel.getByRole('button', { name: 'Use separate fields instead', exact: true });
    const toPaste = panel.getByRole('button', { name: 'Use pasted pairs instead', exact: true });
    const field = (name, n) => reviewPage.locator('#quick-review-structured-editor [data-review-row]').nth(n - 1)
      .locator('input[data-' + name + ']');
    const structuredFields = reviewPage.locator('#quick-review-structured-editor input');
    const assertFieldsEmpty = async () => {
      assert.deepEqual(await structuredFields.evaluateAll(fields => fields.map(input => input.value)), Array(9).fill(''));
    };
    const assertStructuredErrorCleared = async () => {
      assert.equal(await reviewPage.locator('#quick-review-structured-editor :is([aria-invalid], [aria-errormessage])').count(), 0);
      assert.equal(await status.textContent(), '');
    };
    const assertStructuredError = async invalid => {
      await assertFocused(invalid);
      assert.equal(await invalid.evaluate(el => {
        const error = el.ownerDocument.getElementById(el.getAttribute('aria-errormessage'));
        return el.getAttribute('aria-invalid') === 'true' && error?.id === 'quick-review-status' &&
          Boolean(error.textContent) && error.getClientRects().length > 0;
      }), true);
      assert.equal(await reviewPage.locator('#quick-review-structured-editor :is([aria-invalid], [aria-errormessage])').count(), 1);
      assert.equal(await body.isVisible(), false);
      assert.equal(await prompt.textContent(), '');
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
      await assertScoringHidden();
    };
    const structuredViewport = reviewPage.viewportSize();
    await reviewPage.setViewportSize({ width: 320, height: 780 });
    await reviewPage.waitForFunction(() => {
      const add = document.querySelector('#draft-form fieldset');
      const hours = document.querySelector('#study-hours-form fieldset');
      const blocks = document.querySelector('#study-block-form fieldset');
      const calendar = document.getElementById('calendar-saved-meta');
      return [add, hours, blocks].every(el => el instanceof HTMLFieldSetElement && !el.disabled) &&
        Boolean(calendar?.textContent);
    });
    const structuredStorage = await reviewPage.evaluateHandle(() => {
      const open = IDBFactory.prototype.open;
      const tx = IDBDatabase.prototype.transaction;
      let count = 0;
      IDBFactory.prototype.open = function (...args) { count++; return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (...args) { count++; return tx.apply(this, args); };
      return { count: () => count, restore: () => {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = tx;
      } };
    });
    try {
      await input.fill('Synthetic discarded pasted prompt | Synthetic discarded pasted answer');
      await initialStructured.press('Enter');
      await assertFocused(field('prompt', 1));
      assert.equal(await input.inputValue(), '');
      assert.equal(await input.isVisible(), false);
      await assertFieldsEmpty();
      await field('prompt', 1).fill('Synthetic discard this structured input');
      await startReview.press('Enter');
      await assertStructuredError(field('answer', 1));
      await toPaste.press('Enter');
      await assertFocused(input);
      await assertFieldsEmpty();
      await assertStructuredErrorCleared();
      assert.equal(await input.inputValue(), '');

      await initialStructured.press('Enter');
      const firstPrompt = 'Synthetic structured | question\tA';
      const firstAnswer = 'Synthetic structured <literal> | answer\tA';
      const firstHint = 'Synthetic structured | hint\tA';
      await field('prompt', 1).fill(firstPrompt);
      await field('answer', 1).fill(firstAnswer);
      await field('hint', 1).fill(firstHint);
      await field('prompt', 2).fill('Synthetic structured question B');
      await startReview.press('Enter');
      await status.getByText(/^Check the answer for question 2:/).waitFor();
      await assertStructuredError(field('answer', 2));
      assert.deepEqual(await structuredFields.evaluateAll(fields => fields.map(input => input.value)),
        [firstPrompt, firstAnswer, firstHint, 'Synthetic structured question B', '', '', '', '', '']);
      await field('answer', 2).fill('Synthetic structured solution B');
      await assertStructuredErrorCleared();
      await field('hint', 3).fill('Synthetic incomplete third');
      await startReview.press('Enter');
      await status.getByText(/^Check the prompt for question 3:/).waitFor();
      await assertStructuredError(field('prompt', 3));
      assert.equal(await field('hint', 3).inputValue(), 'Synthetic incomplete third');
      await field('hint', 3).fill('');
      await assertStructuredErrorCleared();
      await startReview.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), firstPrompt);
      await status.getByText('Card 1 of 2.', { exact: true }).waitFor();
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
      assert.doesNotMatch(await body.innerHTML(), /<literal>|structured \| hint/);
      await assertScoringHidden();
      await assertFieldsEmpty();
      await revealHint.press('Enter');
      await assertFocused(hint);
      assert.equal(await hint.textContent(), firstHint);
      assert.equal(await answer.textContent(), '');
      await reveal.press('Enter');
      assert.equal(await answer.textContent(), firstAnswer);
      assert.equal(await answer.locator('literal').count(), 0);
      await got.press('Enter');
      await status.getByText('Card 2 of 2.', { exact: true }).waitFor();
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
      await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
      await assertFocused(input);

      await initialStructured.press('Enter');
      for (let n = 1; n <= 3; n++) {
        await field('prompt', n).fill('Synthetic structured prompt ' + n);
        await field('answer', n).fill('Synthetic structured answer ' + n);
      }
      await startReview.press('Enter');
      await status.getByText('Card 1 of 3.', { exact: true }).waitFor();
      await assertScoringHidden();
      await reviewPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await body.isVisible(), false);
      assert.equal(await prompt.textContent(), '');
      assert.equal(await answer.textContent(), '');
      await assertFieldsEmpty();
      await initialStructured.press('Enter');
      await field('prompt', 3).fill('Synthetic unsaved before pagehide');
      await startReview.press('Enter');
      await assertStructuredError(field('prompt', 1));
      await reviewPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await input.isVisible(), true);
      await assertFieldsEmpty();
      await assertStructuredErrorCleared();
      assert.equal(await reviewPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await structuredStorage.evaluate(probe => probe.count()), 0);
      assert.deepEqual(requests, []);
    } finally {
      await structuredStorage.evaluate(probe => probe.restore());
      await structuredStorage.dispose();
      await reviewPage.setViewportSize(structuredViewport);
    }
    console.log('Browser structured Quick Review: two or three literal pairs, field-linked keyboard errors, hidden answers/hints, mode and pagehide clearing, zero IDB/HTTP.');

    const reviewViewport = reviewPage.viewportSize();
    const longPrompt = 'W'.repeat(240);
    const longAnswer = '<i>' + 'M'.repeat(233) + '</i>';
    await reviewPage.setViewportSize({ width: 320, height: 780 });
    try {
      await input.fill(longPrompt + ' | ' + longAnswer);
      await startReview.click();
      assert.equal(await prompt.textContent(), longPrompt);
      await assertScoringHidden();
      assert.doesNotMatch(await body.innerHTML(), /MMMMM/);
      await assertFocused(prompt);
      await reviewPage.keyboard.press('Tab');
      await revealAndTabToScoring();
      assert.equal(await answer.textContent(), longAnswer);
      assert.equal(await answer.locator('i').count(), 0);
      await assertNarrowOwnerReflow(reviewPage, [reviewPage.locator('#planner'), panel, body, prompt, answer, scoring]);
      await panel.getByRole('button', { name: 'Clear review', exact: true }).click();
      assert.equal(await input.inputValue(), '');
      assert.equal(await answer.textContent(), '');
    } finally {
      await reviewPage.setViewportSize(reviewViewport);
    }
    console.log('Browser Quick review: full 240-character prompt and literal answer reflow at 320px.');

    await reviewPage.setViewportSize({ width: 320, height: 780 });
    const correctionTrace = await reviewPage.evaluateHandle(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      const calls = [];
      IDBFactory.prototype.open = function (...args) { calls.push('open'); return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (...args) { calls.push('transaction'); return transaction.apply(this, args); };
      return { calls: () => [...calls], restore: () => {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
    });
    const assertCorrectableLine = async (field, unchanged, selected) => {
      await assertFocused(field);
      assert.equal(await field.getAttribute('aria-invalid'), 'true');
      assert.equal(await field.getAttribute('aria-errormessage'), 'quick-review-status');
      assert.equal(await field.inputValue(), unchanged);
      assert.equal(await field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), selected);
      assert.equal(await body.isVisible(), false);
      assert.equal(await prompt.textContent(), '');
      assert.equal(await hint.textContent(), '');
      await assertScoringHidden();
    };
    try {
      const invalidLine = '  Synthetic second 🌍 missing separator  ';
      const pasted = 'Synthetic first 🌱 | Synthetic first answer\n\n' + invalidLine + '\nSynthetic third | Synthetic third answer';
      await input.fill(pasted);
      await startReview.press('Enter');
      await panel.getByText('Check line 3: use one separator and up to 240 characters per side.', { exact: true }).waitFor();
      await assertCorrectableLine(input, pasted, invalidLine);
      assert.equal(await hints.getAttribute('aria-invalid'), null);
      await reviewPage.keyboard.insertText('Synthetic second | Synthetic second answer');
      assert.equal(await input.inputValue(), pasted.replace(invalidLine, 'Synthetic second | Synthetic second answer'));
      assert.equal(await input.getAttribute('aria-invalid'), null);
      assert.equal(await input.getAttribute('aria-errormessage'), null);
      assert.equal(await status.textContent(), '');

      const longHint = 'H'.repeat(241);
      const pastedHints = 'Synthetic first hint 🌿\n\n' + longHint;
      await hints.fill(pastedHints);
      await startReview.press('Enter');
      await panel.getByText('Check hint line 3: use up to 240 characters without control characters.', { exact: true }).waitFor();
      await assertCorrectableLine(hints, pastedHints, longHint);
      assert.equal(await input.getAttribute('aria-invalid'), null);
      await assertNarrowOwnerReflow(reviewPage, [panel, status]);
      await initialStructured.press('Enter');
      assert.equal(await hints.getAttribute('aria-invalid'), null);
      assert.equal(await hints.getAttribute('aria-errormessage'), null);
      assert.equal(await status.textContent(), '');
      await toPaste.press('Enter');

      await input.fill(invalidLine);
      await startReview.press('Enter');
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      await reviewPage.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      assert.equal(await input.inputValue(), '');
      assert.equal(await input.getAttribute('aria-invalid'), null);
      assert.equal(await input.getAttribute('aria-errormessage'), null);
      assert.equal(await status.textContent(), '');
      assert.deepEqual(await correctionTrace.evaluate(trace => trace.calls()), []);
      assert.deepEqual(requests, []);
    } finally {
      await correctionTrace.evaluate(trace => trace.restore());
      await correctionTrace.dispose();
      await reviewPage.setViewportSize(reviewViewport);
    }
    console.log('Browser Quick Review correction: literal line selection and accessible error at 320px, no early reveal, clearing and zero I/O.');

    const pairs = 'Synthetic first | <b>Literal first answer</b>\nSynthetic second\tLiteral second answer';
    await input.fill('Synthetic invalid input');
    await startReview.click();
    await panel.getByText('Check line 1: use one separator and up to 240 characters per side.', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'Synthetic invalid input');
    await input.fill(pairs);
    await startReview.click();
    assert.equal(await input.inputValue(), '');
    assert.equal(await prompt.textContent(), 'Synthetic first');
    assert.equal(await status.textContent(), 'Card 1 of 2.');
    await assertScoringHidden();
    assert.doesNotMatch(await body.innerHTML(), /Literal first answer|Literal second answer/);
    await got.dispatchEvent('click');
    assert.equal(await status.textContent(), 'Card 1 of 2.');
    await assertFocused(prompt);
    await reviewPage.keyboard.press('Tab');
    await revealAndTabToScoring();
    assert.equal(await answer.textContent(), '<b>Literal first answer</b>');
    assert.equal(await answer.locator('b').count(), 0);
    await reviewPage.keyboard.press('Enter');
    assert.equal(await status.textContent(), 'Card 2 of 2.');
    await assertFocused(prompt);
    await assertScoringHidden();
    assert.doesNotMatch(await body.innerHTML(), /Literal first answer|Literal second answer/);
    await got.dispatchEvent('click');
    assert.equal(await status.textContent(), 'Card 2 of 2.');
    await reveal.click();
    assert.equal(await answer.textContent(), 'Literal second answer');
    await needs.click();
    await panel.getByText('Review complete. Got it: 1. Needs practice: 1.', { exact: true }).waitFor();
    assert.equal(await body.isVisible(), false);
    assert.equal(await prompt.textContent(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await retryMissed.isVisible(), false);
    assert.equal(await retryMissed.isDisabled(), true);
    assert.equal(await panel.locator('#quick-review-missed-prepare').isVisible(), false);
    assert.equal(await panel.locator('#quick-review-missed-download').getAttribute('href'), null);
    await panel.getByRole('button', { name: 'Start over' }).click();
    assert.equal(await status.textContent(), '');
    assert.equal(await input.inputValue(), '');
    assert.equal(await keepMissed.isChecked(), false);

    const hintedPairs = 'Synthetic hinted | A|B\nSynthetic skipped\tX|Y';
    await input.fill(hintedPairs);
    await hints.fill('Hint with | pipe\n<em>Unopened hint</em>\nUnexpected extra hint');
    await startReview.click();
    await panel.getByText('Use at most one hint line for each pair.', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), hintedPairs);
    await assertFocused(hints);
    assert.equal(await answer.textContent(), '');
    await hints.fill('<em>Hint with | pipe</em>\n<em>Unopened hint</em>');
    await startReview.press('Enter');
    await assertFocused(prompt);
    assert.equal(await hints.inputValue(), '');
    assert.equal(await hint.textContent(), '');
    assert.equal(await answer.textContent(), '');
    assert.doesNotMatch(await panel.innerHTML(), /Hint with|Unopened hint|A\|B|X\|Y/);
    await reviewPage.keyboard.press('Tab');
    await assertFocused(revealHint);
    await revealHint.press('Enter');
    await assertFocused(hint);
    assert.equal(await hint.textContent(), '<em>Hint with | pipe</em>');
    assert.equal(await hint.locator('em').count(), 0);
    assert.equal(await answer.textContent(), '');
    await reviewPage.keyboard.press('Tab');
    await assertFocused(reveal);
    await reveal.press('Enter');
    assert.equal(await hint.textContent(), '');
    assert.equal(await answer.textContent(), 'A|B');
    await got.click();
    assert.equal(await hint.textContent(), '');
    assert.equal(await answer.textContent(), '');
    await reveal.press('Enter'); // Skip the second card's hint.
    assert.equal(await hint.textContent(), '');
    assert.equal(await revealHint.isVisible(), false);
    assert.equal(await answer.textContent(), 'X|Y');
    assert.doesNotMatch(await panel.innerHTML(), /Unopened hint/);
    await got.click();
    await panel.getByRole('button', { name: 'Start over' }).click();

    await keepMissed.check();
    await input.fill(pairs + '\nSynthetic third | Literal third answer');
    await hints.fill('Synthetic first retry cue\n\nSynthetic third retry cue');
    await startReview.click();
    assert.equal(await keepMissed.isChecked(), false);
    await revealHint.press('Enter');
    assert.equal(await hint.textContent(), 'Synthetic first retry cue');
    await reveal.click();
    await needs.click();
    await reveal.click();
    await got.click();
    await reveal.click();
    await needs.click();
    await panel.getByText('Review complete. Got it: 1. Needs practice: 2.', { exact: true }).waitFor();
    assert.equal(await answer.textContent(), '');
    assert.doesNotMatch(await panel.innerHTML(), /Literal first answer|Literal second answer|Literal third answer/);
    await assertFocused(status);
    await reviewPage.keyboard.press('Tab');
    await assertFocused(retryMissed);
    await retryMissed.press('Enter');
    await assertFocused(prompt);
    assert.equal(await status.textContent(), 'Card 1 of 2.');
    assert.equal(await prompt.textContent(), 'Synthetic first');
    await assertScoringHidden();
    assert.equal(await hint.textContent(), '');
    assert.doesNotMatch(await body.innerHTML(), /Literal first answer|Literal second answer|Literal third answer|retry cue/);
    await revealHint.press('Enter');
    assert.equal(await hint.textContent(), 'Synthetic first retry cue');
    await assertScoringHidden();
    await reveal.click();
    assert.equal(await answer.textContent(), '<b>Literal first answer</b>');
    await needs.click();
    assert.equal(await prompt.textContent(), 'Synthetic third');
    await assertScoringHidden();
    await reveal.click();
    assert.equal(await answer.textContent(), 'Literal third answer');
    await needs.click();
    await panel.getByText('Review complete. Got it: 0. Needs practice: 2.', { exact: true }).waitFor();
    assert.equal(await retryMissed.isVisible(), false);
    await retryMissed.dispatchEvent('click');
    assert.equal(await body.isVisible(), false);
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Start over' }).click();

    const finishWithOptedInMiss = async () => {
      await keepMissed.check();
      await input.fill('Synthetic retained prompt | Synthetic retained answer');
      await hints.fill('Synthetic retained optional hint');
      await startReview.click();
      await reveal.click();
      await needs.click();
      await retryMissed.waitFor();
    };
    await finishWithOptedInMiss();
    await panel.getByRole('button', { name: 'Start over' }).press('Enter');
    await assertFocused(input);
    assert.equal(await retryMissed.isVisible(), false);
    assert.equal(await keepMissed.isChecked(), false);
    await finishWithOptedInMiss();
    await panel.getByRole('button', { name: 'Prepare missed cards file', exact: true }).press('Enter');
    await panel.getByRole('link', { name: 'Download missed cards JSON', exact: true }).waitFor();
    await reviewPage.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
    assert.equal(await panel.locator('#quick-review-missed-download').getAttribute('href'), null);
    assert.equal(await panel.locator('#quick-review-missed-status').textContent(), '');
    assert.equal(await body.isVisible(), false);
    assert.equal(await prompt.textContent(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await status.textContent(), '');
    assert.equal(await input.inputValue(), '');
    assert.equal(await retryMissed.isVisible(), false);
    assert.equal(await keepMissed.isChecked(), false);
    assert.equal(await hints.inputValue(), '');
    assert.equal(await hint.textContent(), '');
    reviewPage.off('request', observe);
    assert.deepEqual(requests, [], 'Quick review must not make network requests.');

    await finishWithOptedInMiss();
    const restoredSession = reviewPage.waitForResponse(response =>
      response.url() === origin + '/api/owner/session' && response.request().method() === 'GET');
    await reviewPage.reload();
    const restoredResponse = await restoredSession;
    assert.equal(restoredResponse.status(), 200);
    assert.equal((await restoredResponse.json()).authenticated, true);
    await panel.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await retryMissed.isVisible(), false);
    assert.equal(await keepMissed.isChecked(), false);

    await keepMissed.check();
    await input.fill(pairs);
    await hints.fill('Synthetic sign-out hint\nUnrevealed sign-out hint');
    await startReview.click();
    await revealHint.press('Enter');
    await reveal.click();
    await needs.click();
    await reveal.click();
    let finishFailedLogout;
    const heldLogout = new Promise(resolve => { finishFailedLogout = resolve; });
    await reviewPage.route('**/api/owner/logout', async route => {
      await heldLogout;
      await route.fulfill({ status: 503 });
    }, { times: 1 });
    const logoutRequest = reviewPage.waitForRequest(origin + '/api/owner/logout');
    const lockedCalls = [];
    const observeLocked = request => {
      if (new URL(request.url()).pathname.startsWith('/api/owner/')) lockedCalls.push(request.method());
    };
    // A synthetic public control gives the keyboard a destination outside owner
    // access while the response is held; the result must not steal focus back.
    await reviewPage.locator('section[aria-labelledby="owner-heading"]').evaluate(owner => {
      const control = document.createElement('button');
      control.id = 'synthetic-public-focus';
      control.type = 'button';
      control.textContent = 'Synthetic public focus target';
      owner.after(control);
    });
    const publicFocus = reviewPage.locator('#synthetic-public-focus');
    try {
      await reviewPage.getByRole('button', { name: 'Sign out' }).press('Enter');
      await logoutRequest;
      reviewPage.on('request', observeLocked);
      await reviewPage.getByText(pendingSignOutMessage, { exact: true }).waitFor();
      await assertFocused(reviewPage.getByRole('heading', { name: 'Owner access', exact: true }));
      await reviewPage.keyboard.press('Tab');
      await assertFocused(publicFocus);
      await assertOwnerPresentationCleared(reviewPage);
      assert.equal(await reviewPage.locator('#quick-review').isVisible(), false);
      assert.equal(await prompt.textContent(), '');
      assert.equal(await answer.textContent(), '');
      assert.equal(await status.textContent(), '');
      assert.equal(await input.inputValue(), '');
    } finally {
      finishFailedLogout();
    }
    await reviewPage.getByText(lockedTabMessage, { exact: true }).waitFor();
    await assertOwnerPresentationCleared(reviewPage);
    assert.equal(await input.inputValue(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await reviewPage.getByRole('button', { name: 'Sign in', exact: true }).isEnabled(), true);
    const retry = reviewPage.getByRole('button', { name: 'Retry sign-out' });
    await retry.waitFor();
    await assertFocused(publicFocus);
    reviewPage.off('request', observeLocked);
    assert.deepEqual(lockedCalls, [], 'Failed sign-out must not refresh private data or retry automatically.');
    console.log('Browser owner access: keyboard focus, passive restore, confirm, retry and moved-focus protection passed.');
    await retry.click();
    await reviewPage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(reviewPage);
    assert.equal((await reviewContext.request.get(origin + inboxApi)).status(), 401);
    await reviewPage.getByLabel('Owner access token').fill(token);
    await reviewPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await panel.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await retryMissed.isVisible(), false);
    assert.equal(await keepMissed.isChecked(), false);
    assert.equal(await hints.inputValue(), '');
    assert.equal(await hint.textContent(), '');
    await input.fill('Synthetic private malformed text');
    await startReview.press('Enter');
    assert.equal(await input.getAttribute('aria-invalid'), 'true');
    await reviewPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(reviewPage);
    assert.equal(await input.inputValue(), '');
    assert.equal(await input.getAttribute('aria-invalid'), null);
    assert.equal(await input.getAttribute('aria-errormessage'), null);
    assert.equal(await status.textContent(), '');

    // The correction check locks this tab. Explicitly reopen a clean review
    // editor before the independent structured-draft lifecycle check below.
    await reviewPage.getByLabel('Owner access token').fill(token);
    await reviewPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await panel.waitFor();
    assert.equal(await input.isVisible(), true);
    assert.equal(await input.inputValue(), '');
    assert.equal(await input.getAttribute('aria-invalid'), null);
    assert.equal(await input.getAttribute('aria-errormessage'), null);
    assert.equal(await status.textContent(), '');
    console.log('Browser Quick review: literal hints and answers, opt-in retry, keyboard, privacy and lifecycle clearing passed.');

    await initialStructured.press('Enter');
    await field('prompt', 1).fill('Synthetic unsaved structured prompt before lock');
    await field('answer', 1).fill('Synthetic unsaved structured answer before lock');
    await startReview.press('Enter');
    await assertStructuredError(field('prompt', 2));
    await reviewPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await panel.waitFor({ state: 'hidden' });
    await assertFieldsEmpty();
    await assertStructuredErrorCleared();
    await reviewPage.getByLabel('Owner access token').fill(token);
    await reviewPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await panel.waitFor();
    await assertFieldsEmpty();
    assert.equal(await input.isVisible(), true);
    await input.fill('Synthetic unsent | Unsaved answer');
    await reviewPage.getByRole('button', { name: 'Sign out' }).click();
    await reviewPage.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal(await reviewPage.locator('#quick-review').isVisible(), false);
    assert.equal(await input.inputValue(), '');
    await assertFieldsEmpty();
    assert.deepEqual(externalRequests, []);
    console.log('Browser quick review: literal answers, reveal/score guards, no requests and navigation/sign-out clearing passed.');
  } finally {
    await reviewContext.close();
  }


  const prepareReviewFileBrowser = async reviewFileContext => {
    await reviewFileContext.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await reviewFileContext.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(origin);
    await page.bringToFront();
    await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    assert.equal(await page.locator('#byok-setup-preview').isVisible(), false);
    await page.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await page.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, page.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    await page.locator('#study-block-capacity').getByText(/Last loaded count/).waitFor();
    await page.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    const requests = [];
    page.on('request', request => {
      if (/^https?:/.test(request.url())) requests.push(request.method());
    });
    await page.evaluate(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      window.quickReviewFileStorage = 0;
      IDBFactory.prototype.open = function (...args) {
        window.quickReviewFileStorage++;
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.quickReviewFileStorage++;
        return transaction.apply(this, args);
      };
    });
    const panel = page.getByRole('region', { name: 'Quick review', exact: true });
    const tools = panel.locator('#quick-review-files');
    const revealTools = async () => {
      await tools.locator(':scope > summary').press('Enter');
      await tools.getByText(/A download contains the authored prompts, answers and hints as plaintext/).waitFor();
    };
    const noIo = async () => {
      assert.deepEqual(requests, [], 'Review-file operations must not send HTTP requests.');
      assert.equal(await page.evaluate(() => window.quickReviewFileStorage), 0, 'No browser database may open or start a transaction.');
    };
    return { page, panel, tools, revealTools, noIo };
  };

  const reusableCards = [
    { prompt: 'Synthetic Δ | α\tβ', answer: '<b>Literal answer</b> | 運動量', hint: 'Synthetic distinct hint' },
    { prompt: 'Synthetic secondary question', answer: 'Synthetic secondary answer' },
  ];
  let reviewFileBytes;
  const exportReviewContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', acceptDownloads: true,
    viewport: { width: 320, height: 780 } });
  try {
    const { page, panel, tools, revealTools, noIo } = await prepareReviewFileBrowser(exportReviewContext);
    await panel.getByLabel('Review pairs', { exact: true }).fill('Discarded mode prompt | Discarded mode answer');
    await panel.getByLabel('Optional hints', { exact: true }).fill('Discarded mode hint');
    await panel.getByRole('button', { name: 'Use separate fields instead', exact: true }).press('Enter');
    await panel.getByLabel('Prompt 1', { exact: true }).fill(reusableCards[0].prompt);
    await panel.getByLabel('Answer 1', { exact: true }).fill(reusableCards[0].answer);
    await panel.getByLabel('Hint 1 (optional)', { exact: true }).fill(reusableCards[0].hint);
    await panel.getByLabel('Prompt 2', { exact: true }).fill(reusableCards[1].prompt);
    await panel.getByLabel('Answer 2', { exact: true }).fill(reusableCards[1].answer);
    await panel.getByLabel('Keep missed cards in this tab for one optional retry round').check();
    await panel.getByRole('checkbox', { name: 'Swap prompts and answers', exact: true }).check();
    await revealTools();
    const prepare = tools.getByRole('button', { name: 'Prepare authored review file', exact: true });
    const link = tools.getByRole('link', { name: 'Download review JSON', exact: true });
    let downloadEvents = 0;
    page.on('download', () => { downloadEvents++; });
    assert.equal(await link.isVisible(), false);
    await prepare.press('Enter');
    await tools.getByText('2 card(s) ready to download. The JSON file is plaintext.', { exact: true }).waitFor();
    assert.equal(downloadEvents, 0);
    await assertNarrowOwnerReflow(page, [tools]);
    const [file] = await Promise.all([page.waitForEvent('download'), link.press('Enter')]);
    assert.equal(file.suggestedFilename(), 'symind-quick-review.json');
    reviewFileBytes = await readFile(await file.path());
    assert.deepEqual(JSON.parse(reviewFileBytes.toString('utf8')), {
      kind: 'symind-quick-review', version: 1, cards: reusableCards,
    });
    assert.equal(await panel.getByLabel('Answer 1', { exact: true }).inputValue(), reusableCards[0].answer);
    await panel.getByLabel('Answer 1', { exact: true }).fill('Synthetic changed answer, old file expired');
    assert.equal(await link.isVisible(), false);
    assert.equal(await tools.locator('#quick-review-file-download').getAttribute('href'), null);
    assert.equal(downloadEvents, 1);
    await noIo();

    await panel.getByRole('button', { name: 'Use pasted pairs instead', exact: true }).press('Enter');
    const pairs = panel.getByLabel('Review pairs', { exact: true });
    const keep = panel.getByRole('checkbox', { name: 'Keep missed cards in this tab for one optional retry round', exact: true });
    const start = panel.getByRole('button', { name: 'Start review', exact: true });
    const reveal = panel.getByRole('button', { name: 'Reveal answer', exact: true });
    const got = panel.getByRole('button', { name: 'Got it', exact: true });
    const needs = panel.getByRole('button', { name: 'Needs practice', exact: true });
    const missedPrepare = panel.getByRole('button', { name: 'Prepare missed cards file', exact: true });
    const missedStatus = panel.locator('#quick-review-missed-status');
    const missedLink = panel.locator('#quick-review-missed-download');
    await pairs.fill('Synthetic first recall cue | Synthetic first recall answer\n' +
      'Synthetic recalled cue | Synthetic recalled answer\nSynthetic last recall cue | Synthetic last recall answer');
    await panel.getByLabel('Optional hints', { exact: true }).fill('Synthetic first hidden hint\n\nSynthetic last hidden hint');
    await panel.getByRole('checkbox', { name: 'Swap prompts and answers', exact: true }).check();
    await keep.check();
    await start.press('Enter');
    assert.equal(await missedPrepare.isVisible(), false);
    await panel.getByRole('button', { name: 'Come back to this card', exact: true }).press('Enter');
    await reveal.press('Enter');
    await got.press('Enter');
    await reveal.press('Enter');
    await needs.press('Enter');
    await reveal.press('Enter');
    await needs.press('Enter');
    await panel.getByText('Review complete. Got it: 1. Needs practice: 2.', { exact: true }).waitFor();
    assert.equal(await missedLink.getAttribute('href'), null);
    assert.equal(downloadEvents, 1);
    await missedPrepare.press('Enter');
    await assertFocused(missedLink);
    assert.equal(await missedStatus.textContent(), 'Missed-card file ready. Nothing has been downloaded.');
    assert.equal(downloadEvents, 1);
    await assertNarrowOwnerReflow(page, [panel, panel.locator('#quick-review-missed-file'), panel.locator('#quick-review-missed-warning')]);
    const [missed] = await Promise.all([page.waitForEvent('download'), missedLink.press('Enter')]);
    assert.equal(missed.suggestedFilename(), 'symind-missed-review.json');
    const exact = JSON.parse(await readFile(await missed.path(), 'utf8'));
    assert.deepEqual(exact, { kind: 'symind-quick-review', version: 1, cards: [
      { prompt: 'Synthetic first recall answer', answer: 'Synthetic first recall cue' },
      { prompt: 'Synthetic last recall answer', answer: 'Synthetic last recall cue' },
    ] });
    assert.equal(downloadEvents, 2);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      try { document.dispatchEvent(new Event('visibilitychange')); } finally { delete document.hidden; }
    });
    assert.equal(await missedLink.getAttribute('href'), null);
    assert.equal(await missedStatus.textContent(), '');
    await missedPrepare.press('Enter');
    await panel.getByRole('button', { name: 'Retry missed cards', exact: true }).press('Enter');
    assert.equal(await missedLink.getAttribute('href'), null);
    await missedLink.dispatchEvent('click');
    assert.equal(downloadEvents, 2);
    assert.equal(await panel.locator('#quick-review-prompt').textContent(), 'Synthetic first recall answer');
    await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
    await pairs.fill('Synthetic pending cue | Synthetic pending answer');
    await keep.check();
    await start.press('Enter');
    await reveal.press('Enter');
    await needs.press('Enter');
    await missedPrepare.press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await page.locator('#quick-review-missed-download').dispatchEvent('click');
    await assertOwnerPresentationCleared(page);
    assert.equal(await page.locator('#quick-review-missed-download').getAttribute('href'), null);
    assert.equal(await page.locator('#quick-review-missed-status').textContent(), '');
    assert.equal(downloadEvents, 2);
    await noIo();
  } finally {
    await exportReviewContext.close();
  }

  const openReviewContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 } });
  try {
    const { page, panel, tools, revealTools, noIo } = await prepareReviewFileBrowser(openReviewContext);
    const authored = panel.getByLabel('Review pairs', { exact: true });
    await revealTools();
    const picker = tools.getByLabel('Open a local review file', { exact: true });
    const start = tools.getByRole('button', { name: 'Start file review', exact: true });
    const cancel = tools.getByRole('button', { name: 'Clear file preview', exact: true });
    const prompt = panel.locator('#quick-review-prompt');
    const hint = panel.locator('#quick-review-hint');
    const answer = panel.locator('#quick-review-answer');
    const invalid = tools.getByText(/Choose a valid Symind review JSON file: up to 32 KiB/);
    const tsv = { name: 'synthetic-pairs.tsv', mimeType: 'text/tab-separated-values' };
    const txt = { name: 'synthetic-pairs.TXT', mimeType: 'text/plain' };
    const textBytes = Buffer.from('Synthetic plain <cue>\tSynthetic plain <answer>\r\nSynthetic second cue | Synthetic second answer');
    const choose = async (bytes, file = { name: 'symind-quick-review.json', mimeType: 'application/json' }) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
      await chooser.setFiles({ ...file, buffer: bytes });
    };
    const ready = async () => {
      await tools.getByText('2 card(s) ready. Start when you want to review them.', { exact: true }).waitFor();
      assert.equal(await start.isVisible(), true);
      assert.equal(await authored.inputValue(), '');
      assert.equal(await prompt.textContent(), '');
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
    };
    await authored.fill('Synthetic dirty prompt | Synthetic dirty answer');
    assert.equal(await picker.isDisabled(), true);
    assert.equal(await authored.inputValue(), 'Synthetic dirty prompt | Synthetic dirty answer');
    await authored.fill('');
    await choose(Buffer.alloc(32 * 1024 + 1, ' '));
    await invalid.waitFor();
    assert.equal(await start.isVisible(), false);
    await choose(Buffer.from(JSON.stringify({ kind: 'symind-quick-review', version: 1,
      cards: [{ prompt: 'A', answer: 'B', source: 'not a recognized card field' }] })));
    await invalid.waitFor();
    assert.equal(await start.isVisible(), false);
    await choose(reviewFileBytes);
    await ready();
    await assertNarrowOwnerReflow(page, [tools]);
    await authored.fill('Synthetic dirty editor | Still unmodified');
    await tools.getByText('File preview cleared because the editor changed.', { exact: true }).waitFor();
    assert.equal(await start.isVisible(), false);
    assert.equal(await authored.inputValue(), 'Synthetic dirty editor | Still unmodified');
    await authored.fill('');

    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      window.quickReviewFileReads = 0;
      File.prototype.arrayBuffer = function () {
        window.quickReviewFileReads++;
        if (!window.holdQuickReviewFile) return read.call(this);
        window.holdQuickReviewFile = false;
        return new Promise((resolve, reject) => {
          window.releaseQuickReviewFile = () => read.call(this).then(resolve, reject);
        });
      };
    });
    const hold = async (bytes = reviewFileBytes, file) => {
      await page.evaluate(() => {
        window.holdQuickReviewFile = true;
        window.releaseQuickReviewFile = undefined;
      });
      await choose(bytes, file);
      await page.waitForFunction(() => typeof window.releaseQuickReviewFile === 'function');
      await tools.getByText('Reading the review file on this device…', { exact: true }).waitFor();
    };
    const release = () => page.evaluate(async () => {
      await window.releaseQuickReviewFile();
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    await hold();
    await cancel.press('Enter');
    await assertFocused(picker);
    await release();
    await tools.getByText('File preview cleared. No review started.', { exact: true }).waitFor();
    assert.equal(await start.isVisible(), false);

    await hold();
    await tools.locator(':scope > summary').press('Enter');
    await picker.waitFor({ state: 'hidden' });
    await release();
    await revealTools();
    assert.equal(await picker.inputValue(), '');
    assert.equal(await start.isVisible(), false);

    await choose(reviewFileBytes);
    await ready();
    await start.press('Enter');
    await assertFocused(prompt);
    assert.equal(await prompt.textContent(), reusableCards[0].prompt);
    assert.equal(await hint.textContent(), '');
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Reveal hint', exact: true }).press('Enter');
    assert.equal(await hint.textContent(), reusableCards[0].hint);
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await answer.textContent(), reusableCards[0].answer);
    assert.equal(await answer.locator('b').count(), 0);
    const clear = panel.getByRole('button', { name: 'Clear review', exact: true });
    await clear.press('Enter');

    await openReviewContext.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await revealTools();
    const rangeGroup = tools.getByRole('group', { name: 'Cards to practise', exact: true });
    const firstCard = rangeGroup.getByLabel('First card', { exact: true });
    const lastCard = rangeGroup.getByLabel('Last card', { exact: true });
    const rangeStatus = rangeGroup.locator('#quick-review-file-range-status');
    const rangedCards = Array.from({ length: 4 }, (_, i) => ({
      prompt: 'Synthetic range prompt ' + (i + 1),
      answer: 'Synthetic range answer ' + (i + 1),
      hint: 'Synthetic range hint ' + (i + 1),
    }));
    const rangedBytes = Buffer.from(JSON.stringify({ kind: 'symind-quick-review', version: 1, cards: rangedCards }));
    const readCount = () => page.evaluate(() => window.quickReviewFileReads);
    const before = await readCount();
    await choose(rangedBytes);
    await rangeStatus.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
    assert.equal(await readCount(), before + 1);
    assert.deepEqual(await firstCard.locator('option').allTextContents(), ['1', '2', '3', '4']);
    assert.deepEqual(await lastCard.locator('option').allTextContents(), ['1', '2', '3', '4']);
    assert.equal(await firstCard.inputValue(), '1');
    assert.equal(await lastCard.inputValue(), '4');
    await firstCard.press('ArrowDown');
    await page.keyboard.press('Tab');
    await assertFocused(lastCard);
    await lastCard.press('Home');
    await rangeStatus.getByText('First card must be on or before last card.', { exact: true }).waitFor();
    assert.equal(await start.isDisabled(), true);
    await start.dispatchEvent('click');
    assert.equal(await prompt.textContent(), '');
    await lastCard.press('ArrowDown');
    await lastCard.press('ArrowDown');
    await rangeStatus.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
    await assertNarrowOwnerReflow(page, [tools, rangeGroup, rangeStatus]);
    assert.doesNotMatch(await panel.innerHTML(), /Synthetic range (?:prompt|answer|hint)/);
    await page.keyboard.press('Tab');
    await assertFocused(start);
    await page.keyboard.press('Enter');
    await assertFocused(prompt);
    const reviewStatus = panel.locator('#quick-review-status');
    for (const [index, expected] of rangedCards.slice(1, 3).entries()) {
      await reviewStatus.getByText(`Card ${index + 1} of 2.`, { exact: true }).waitFor();
      assert.equal(await prompt.textContent(), expected.prompt);
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
      assert.doesNotMatch(await panel.innerHTML(), /Synthetic range (?:prompt|answer|hint) [14]/);
      await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
      assert.equal(await answer.textContent(), expected.answer);
      await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
    }
    await reviewStatus.getByText('Review complete. Got it: 2. Needs practice: 0.', { exact: true }).waitFor();
    assert.equal(await readCount(), before + 1);
    await panel.getByRole('button', { name: 'Start over', exact: true }).press('Enter');

    await revealTools();
    await choose(rangedBytes);
    await rangeStatus.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
    await firstCard.press('ArrowDown');
    await rangeStatus.getByText('3 of 4 cards selected.', { exact: true }).waitFor();
    const staleFirst = await firstCard.elementHandle();
    assert.ok(staleFirst);
    await hold();
    assert.equal(await page.locator('#quick-review-file-range select').count(), 0);
    await page.locator('#quick-review-file-start').dispatchEvent('click');
    await staleFirst.evaluate(select => {
      select.value = '3';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await staleFirst.dispose();
    await release();
    await ready();
    await rangeStatus.getByText('2 of 2 cards selected.', { exact: true }).waitFor();
    assert.equal(await firstCard.inputValue(), '1');
    assert.equal(await lastCard.inputValue(), '2');
    await cancel.press('Enter');
    await assertFocused(picker);
    assert.equal(await page.locator('#quick-review-file-range select').count(), 0);
    assert.equal(await page.locator('#quick-review-file-range-status').textContent(), '');
    await choose(Buffer.from(JSON.stringify({ kind: 'symind-quick-review', version: 1, cards: [rangedCards[0]] })));
    await tools.getByText('1 card(s) ready. Start when you want to review them.', { exact: true }).waitFor();
    assert.equal(await rangeGroup.isVisible(), false);
    assert.equal(await start.isEnabled(), true);
    await cancel.press('Enter');
    await noIo();

    // Swap applies at the file's explicit Start, not when choosing or downloading a file.
    const swap = panel.getByRole('checkbox', { name: 'Swap prompts and answers', exact: true });
    await swap.check();
    // Clearing the preceding file does not close the native disclosure.
    assert.equal(await tools.evaluate(details => details.open), true);
    await tools.getByText(/A download contains the authored prompts, answers and hints as plaintext/).waitFor();
    await choose(reviewFileBytes);
    await ready();
    await start.press('Enter');
    await assertFocused(prompt);
    assert.equal(await prompt.textContent(), reusableCards[0].answer);
    assert.equal(await answer.textContent(), '');
    assert.equal(await hint.textContent(), '');
    assert.equal(await panel.getByRole('button', { name: 'Reveal hint', exact: true }).isVisible(), false);
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await answer.textContent(), reusableCards[0].prompt);
    await clear.press('Enter');
    assert.equal(await swap.isChecked(), false);

    await revealTools();
    const invalidText = tools.getByText(/Choose a valid UTF-8 review text file/);
    await page.evaluate(() => { window.holdQuickReviewFile = true; window.releaseQuickReviewFile = undefined; });
    await choose(Buffer.alloc(15_001, ' '), txt);
    await invalidText.waitFor();
    assert.equal(await page.evaluate(() => window.holdQuickReviewFile && window.releaseQuickReviewFile === undefined), true,
      'An oversized text file must be rejected before reading any bytes.');
    await page.evaluate(() => { window.holdQuickReviewFile = false; });
    await choose(Buffer.from([0x41, 9, 0xff]), tsv);
    await invalidText.waitFor();
    assert.equal(await start.isVisible(), false);
    await choose(textBytes, tsv);
    await ready();
    assert.doesNotMatch(await panel.innerHTML(), /Synthetic plain/);
    await assertNarrowOwnerReflow(page, [tools]);
    await start.press('Enter');
    await assertFocused(prompt);
    assert.equal(await prompt.textContent(), 'Synthetic plain <cue>');
    assert.equal(await prompt.locator('cue').count(), 0);
    assert.equal(await hint.textContent(), '');
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await answer.textContent(), 'Synthetic plain <answer>');
    assert.equal(await answer.locator('answer').count(), 0);
    await clear.press('Enter');
    await revealTools();
    await choose(textBytes, tsv);
    await ready();
    await firstCard.press('End');
    await rangeStatus.getByText('1 of 2 cards selected.', { exact: true }).waitFor();
    await hold(textBytes, txt);
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await release();
    await assertOwnerPresentationCleared(page);
    // The accessibility-scoped controls above no longer resolve once the
    // owner view is hidden. Inspect the same controls in the cleared DOM.
    assert.equal(await page.locator('#quick-review-file-input').inputValue(), '');
    assert.equal(await page.locator('#quick-review-file-status').textContent(), '');
    assert.equal(await page.locator('#quick-review-file-start').evaluate(button => button.hidden), true);
    assert.equal(await page.locator('#quick-review-file-range select').count(), 0);
    assert.equal(await page.locator('#quick-review-file-range-status').textContent(), '');
    await noIo();
    console.log('Browser reusable Quick Review: explicit download and chooser, 320px offline numbered range with stale and lock guards, literal reveal and zero HTTP/IDB.');
  } finally {
    await openReviewContext.close();
  }

  const editReviewContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
    acceptDownloads: true, viewport: { width: 320, height: 780 } });
  const editReviewTemp = await mkdtemp(join(tmpdir(), 'symind-review-copy-'));
  try {
    const { page, panel, tools, revealTools, noIo } = await prepareReviewFileBrowser(editReviewContext);
    const ai = page.getByRole('region', { name: 'AI is off in this build', exact: true });
    await ai.getByText('No key is needed for the manual planner, Focus timer, or Quick Review.', { exact: true }).waitFor();
    const aiExample = ai.locator('details');
    const aiSummary = aiExample.locator('summary');
    assert.equal(await aiSummary.textContent(), 'See a future AI setup example');
    assert.equal(await aiExample.evaluate(details => details.open), false);
    assert.equal(await ai.locator('form, input, textarea, select, button, a[href], [contenteditable]').count(), 0);
    await aiSummary.press('Enter');
    await ai.getByText('These are made-up examples. No provider is connected and no study text is shown or sent.', { exact: true }).waitFor();
    assert.equal(await aiExample.evaluate(details => details.open), true);
    await assertFocused(aiSummary);
    assert.deepEqual(await aiExample.locator('code').allTextContents(), [
      'https://study-provider.example/v1/chat/completions', 'max_completion_tokens', 'max_tokens',
      'https://study-provider.example/v1/messages', 'max_tokens', 'example-study-model',
    ]);
    await assertNarrowOwnerReflow(page, [page.locator('#planner'), ai, aiExample]);
    await aiSummary.press('Enter');
    assert.equal(await aiExample.evaluate(details => details.open), false);
    await aiSummary.press('Enter');
    assert.equal(await aiExample.evaluate(details => details.open), true);
    assert.equal(await panel.isVisible(), true);
    await noIo();
    await revealTools();
    const picker = tools.getByLabel('Open a local review file', { exact: true });
    const edit = tools.getByRole('button', { name: 'Edit a copy', exact: true });
    const start = tools.getByRole('button', { name: 'Start file review', exact: true });
    const editor = tools.getByRole('region', { name: 'Edit a local review copy', exact: true });
    const link = editor.getByRole('link', { name: 'Download edited review JSON', exact: true });
    const prepare = editor.getByRole('button', { name: 'Prepare edited copy', exact: true });
    const practice = editor.getByRole('button', { name: 'Practice this edited copy', exact: true });
    const practiceButton = page.locator('#quick-review-copy-practice');
    const discard = editor.getByRole('button', { name: 'Discard copy edits', exact: true });
    const firstPrompt = editor.getByLabel('Copy prompt 1', { exact: true });
    const firstAnswer = editor.getByLabel('Copy answer 1', { exact: true });
    const copyFields = page.locator('#quick-review-copy-fields textarea');
    const copyLink = page.locator('#quick-review-copy-download');
    const realSource = join(editReviewTemp, 'symind-source-review.json');
    const choose = async path => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
      await chooser.setFiles(path);
    };
    const openEditor = async count => {
      await edit.waitFor();
      assert.equal(await copyFields.count(), 0);
      assert.equal(await start.isVisible(), true);
      assert.equal(await panel.locator('#quick-review-answer').textContent(), '');
      assert.equal(await panel.locator('#quick-review-hint').textContent(), '');
      await tools.getByText('Editing shows all answers and hints. It does not start a review or change the original file.', { exact: true }).waitFor();
      await edit.press('Enter');
      await assertFocused(firstPrompt);
      assert.equal(await start.isVisible(), false);
      assert.equal(await picker.isDisabled(), true);
      assert.equal(await panel.locator('#quick-review-form').isVisible(), false);
      assert.equal(await copyFields.count(), count * 3);
      assert.equal(await link.isVisible(), false);
    };
    const first = reusableCards[0];
    const deck = cards => ({ kind: 'symind-quick-review', version: 1, cards });
    const quizPrompt = panel.locator('#quick-review-prompt');
    const quizAnswer = panel.locator('#quick-review-answer');
    let seenDownloads = 0;
    page.on('download', () => { seenDownloads++; });
    await page.evaluate(() => {
      window.editedReviewWebStorage = 0;
      for (const method of ['getItem', 'setItem', 'removeItem', 'clear']) {
        const native = Storage.prototype[method];
        Storage.prototype[method] = function (...args) {
          window.editedReviewWebStorage++;
          return native.apply(this, args);
        };
      }
    });
    const one = Buffer.from(JSON.stringify(deck([first])));
    await writeFile(realSource, one);
    await choose(realSource);
    await openEditor(1);
    await firstAnswer.fill('');
    await prepare.press('Enter');
    await assertFocused(firstAnswer);
    assert.equal(await link.isVisible(), false);
    await practice.press('Enter');
    await assertFocused(firstAnswer);
    assert.equal(await quizPrompt.textContent(), '');
    await firstAnswer.press('Enter');
    assert.equal(await editor.isVisible(), true);
    assert.equal(await quizPrompt.textContent(), '', 'Typing Enter in the copy editor never starts a review.');
    await firstAnswer.fill('Synthetic unsaved answer for discard');
    await discard.press('Enter');
    await assertFocused(picker);
    assert.equal(await copyFields.count(), 0);
    assert.deepEqual(await readFile(realSource), one);
    assert.equal(await panel.getByLabel('Review pairs', { exact: true }).inputValue(), '');
    await practiceButton.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.equal(await quizPrompt.textContent(), '');
    assert.equal(await practiceButton.isDisabled(), true);

    await choose(realSource);
    await openEditor(1);
    await firstPrompt.fill('Synthetic changed practice prompt');
    await firstAnswer.fill('Synthetic changed practice answer');
    await practiceButton.evaluate(button => button.click());
    assert.equal(await quizPrompt.textContent(), '', 'A scripted activation cannot start this explicit practice action.');
    const previousFont = await page.evaluate(() => {
      const root = document.documentElement;
      const previous = root.style.fontSize;
      root.style.fontSize = '200%';
      return previous;
    });
    await assertNarrowOwnerReflow(page, [tools, editor]);
    await page.evaluate(previous => { document.documentElement.style.fontSize = previous; }, previousFont);
    assert.equal(await copyLink.getAttribute('href'), null, 'Practice must not need a prepared plaintext file.');
    await practice.press('Enter');
    await assertFocused(quizPrompt);
    assert.equal(await quizPrompt.textContent(), 'Synthetic changed practice prompt');
    assert.equal(await quizAnswer.textContent(), '');
    assert.equal(await copyFields.count(), 0);
    assert.equal(await tools.isVisible(), false);
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await quizAnswer.textContent(), 'Synthetic changed practice answer');
    assert.equal(seenDownloads, 0);
    assert.deepEqual(await readFile(realSource), one);
    await noIo();
    await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
    await revealTools();

    const ten = [first, ...Array.from({ length: 9 }, (_, ix) => ({
      prompt: `Synthetic question ${ix + 2}`, answer: `Synthetic answer ${ix + 2}`,
    }))];
    const original = Buffer.from(JSON.stringify(deck(ten)));
    await writeFile(realSource, original);
    await choose(realSource);
    await openEditor(10);
    assert.equal(await firstPrompt.inputValue(), first.prompt);
    assert.equal(await firstAnswer.inputValue(), first.answer);
    assert.equal(await editor.getByLabel('Optional copy hint for card 1', { exact: true }).inputValue(), first.hint);
    await assertNarrowOwnerReflow(page, [tools, editor]);
    await firstAnswer.fill('Synthetic copy update');
    await prepare.press('Enter');
    await link.waitFor();
    assert.equal(seenDownloads, 0);
    const corrected = 'Synthetic edited <b>literal</b> | 答え\tΔ';
    await firstAnswer.fill(corrected);
    assert.equal(await copyLink.getAttribute('href'), null);
    await prepare.press('Enter');
    await link.waitFor();
    assert.equal(seenDownloads, 0);
    const [saved] = await Promise.all([page.waitForEvent('download'), link.press('Enter')]);
    assert.equal(saved.suggestedFilename(), 'symind-quick-review-copy.json');
    const editedPath = join(editReviewTemp, saved.suggestedFilename());
    await saved.saveAs(editedPath);
    assert.deepEqual(JSON.parse(await readFile(editedPath, 'utf8')), deck([{ ...first, answer: corrected }, ...ten.slice(1)]));
    assert.deepEqual(await readFile(realSource), original);
    await discard.press('Enter');
    await choose(editedPath);
    await start.press('Enter');
    const quizHint = panel.locator('#quick-review-hint');
    assert.equal(await quizHint.textContent(), '');
    assert.equal(await quizAnswer.textContent(), '');
    assert.equal(await copyFields.count(), 0);
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await quizAnswer.textContent(), corrected);
    await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');

    await revealTools();
    await choose(realSource);
    await openEditor(10);
    await prepare.press('Enter');
    await link.waitFor();
    await tools.locator(':scope > summary').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('#quick-review-copy-fields textarea').length === 0);
    assert.equal(await copyLink.getAttribute('href'), null);
    await practiceButton.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.equal(await quizPrompt.textContent(), '');
    assert.equal(await practiceButton.isDisabled(), true);
    await revealTools();
    await choose(realSource);
    await openEditor(10);
    await prepare.press('Enter');
    await link.waitFor();
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(page);
    assert.equal(await copyFields.count(), 0);
    assert.equal(await copyLink.getAttribute('href'), null);
    await practiceButton.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const lockedPrompt = page.locator('#quick-review-prompt');
    assert.equal(await lockedPrompt.isVisible(), false);
    assert.equal(await lockedPrompt.textContent(), '');
    assert.equal(await practiceButton.isDisabled(), true);
    assert.equal(seenDownloads, 1);
    assert.equal(await page.evaluate(() => window.editedReviewWebStorage), 0);
    await noIo();
    console.log('Browser Quick Review edit copy: explicit direct practice and local download, original and quiz isolation, lock clearing and zero storage/HTTP.');
    console.log('Browser AI help: static examples expand by keyboard, owner-gated, 320px reflow and zero network or database work.');
  } finally {
    await editReviewContext.close();
    await rm(editReviewTemp, { recursive: true, force: true });
  }

  const practiceContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 760 },
  });
  try {
    const practicePage = await practiceContext.newPage();
    practicePage.setDefaultTimeout(8_000);
    await practicePage.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      window.practiceStorageCalls = 0;
      window.practiceEnterEvents = [];
      document.addEventListener('keydown', event => {
        const control = event.target;
        if (event.key === 'Enter' && control instanceof HTMLButtonElement && control.closest('#practice-target-controls')) {
          window.practiceEnterEvents.push([event.isTrusted, event.repeat, control.textContent.trim()]);
        }
      }, { capture: true });
      IDBFactory.prototype.open = function (...args) {
        window.practiceStorageCalls++;
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.practiceStorageCalls++;
        return transaction.apply(this, args);
      };
    });
    const outsidePractice = [];
    await practiceContext.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        outsidePractice.push(url.origin);
        return route.abort();
      }
      return route.continue();
    });

    const practice = practicePage.getByRole('region', { name: 'Practice target for this tab', exact: true });
    const form = practice.getByRole('form', { name: 'Set a practice target', exact: true });
    const activityTitle = form.getByLabel('Practice activity', { exact: true });
    const repetitions = form.getByLabel('Target repetitions (1–30)', { exact: true });
    const start = form.getByRole('button', { name: 'Start practice target', exact: true });
    const add = practice.getByRole('button', { name: 'Completed one', exact: true });
    const undo = practice.getByRole('button', { name: 'Undo one', exact: true });
    const repeat = practice.getByRole('button', { name: 'Repeat this target', exact: true });
    const repeatInDom = practicePage.locator('#practice-target-controls button').filter({ hasText: /^Repeat this target$/ });
    const meter = practice.getByRole('progressbar', { name: 'Recorded repetitions', exact: true });
    const clear = practice.getByRole('button', { name: 'Clear target', exact: true });
    const label = practicePage.locator('#practice-target-label');
    const status = practicePage.locator('#practice-target-status');
    const rounds = practicePage.locator('#practice-target-rounds');
    const expectRounds = count => rounds.getByText(`Completed rounds in this tab: ${count}.`, { exact: true }).waitFor();
    const editCount = practice.getByRole('button', { name: 'Adjust target count', exact: true });
    const adjust = practice.getByRole('form', { name: 'Adjust practice target count', exact: true });
    const adjustedCount = adjust.getByRole('spinbutton', { name: 'New target count', exact: true });
    const applyCount = adjust.getByRole('button', { name: 'Apply target count', exact: true });
    const cancelCount = adjust.getByRole('button', { name: 'Cancel target adjustment', exact: true });
    const countError = practicePage.locator('#practice-target-adjust-error');
    const titleText = '<b>' + 'W'.repeat(110) + '</b>';
    const waitForStudyReady = async () => {
      await practicePage.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
        { exact: true }).waitFor();
      await practicePage.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
        { exact: true }).waitFor();
      await practicePage.locator('#study-hours-form fieldset:enabled').waitFor();
    };
    const signPracticeIn = async () => {
      await practicePage.getByLabel('Owner access token').fill(token);
      const reads = [canvasApi, goalApi, inboxApi, todayApi, activityApi].map(path =>
        practicePage.waitForResponse(response => response.url() === origin + path && response.request().method() === 'GET')
          .then(async response => {
            assert.equal(response.status(), 200);
            assert.equal(await response.finished(), null);
          }));
      await Promise.all([...reads, practicePage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
      await waitForStudyReady();
    };
    const startTarget = async () => {
      await activityTitle.fill(titleText);
      await repetitions.fill('2');
      await start.press('Enter');
      await status.getByText('0 of 2 repetitions recorded.', { exact: true }).waitFor();
      await expectRounds(0);
    };
    const holdPracticeEnter = async (control, after, expected) => {
      const initialLabel = (await control.textContent()).trim();
      const afterLabel = (await after.textContent()).trim();
      await practicePage.evaluate(() => { window.practiceEnterEvents.length = 0; });
      await control.focus();
      try {
        await practicePage.keyboard.down('Enter');
        assert.equal(await meter.getAttribute('value'), expected);
        await assertFocused(after);
        await practicePage.keyboard.down('Enter');
        await practicePage.keyboard.down('Enter');
        assert.equal(await meter.getAttribute('value'), expected);
        await assertFocused(after);
        assert.deepEqual(await practicePage.evaluate(() => window.practiceEnterEvents), [
          [true, false, initialLabel], [true, true, afterLabel], [true, true, afterLabel],
        ]);
      } finally {
        await practicePage.keyboard.up('Enter');
      }
    };
    const assertPracticeEmpty = async () => {
      assert.equal(await practicePage.locator('#practice-target-title').inputValue(), '');
      assert.equal(await practicePage.locator('#practice-target-count').inputValue(), '5');
      assert.equal(await label.textContent(), '');
      assert.equal(await status.textContent(), '');
      assert.equal(await rounds.textContent(), '');
      assert.equal(await rounds.isVisible(), false);
      assert.equal(await practicePage.locator('#practice-target-active').isVisible(), false);
      assert.equal(await repeatInDom.count(), 0);
      assert.equal(await practicePage.locator('#practice-target-progress').getAttribute('value'), '0');
      assert.equal(await practicePage.locator('#practice-target-adjust-form').isVisible(), false);
      assert.equal(await practicePage.locator('#practice-target-adjust-count').inputValue(), '');
      assert.equal(await countError.textContent(), '');
      assert.equal(await practicePage.locator('#practice-target-edit').getAttribute('aria-expanded'), 'false');
    };

    await practicePage.goto(origin);
    assert.equal(await practice.isVisible(), false);
    await signPracticeIn();
    const countLocalWork = () => practicePage.evaluate(() => window.practiceStorageCalls);
    const existingLocalWork = await countLocalWork();
    const practiceRequests = [];
    const observePractice = request => practiceRequests.push(request.method());
    practicePage.on('request', observePractice);
    try {
      await practiceContext.setOffline(true);
      await practicePage.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await practicePage.evaluate(() => navigator.onLine), false);
      await activityTitle.fill(titleText);
      await repetitions.fill('31');
      await start.press('Enter');
      assert.equal(await practicePage.locator('#practice-target-active').isVisible(), false);
      await startTarget();
      await assertFocused(add);
      assert.equal(await label.textContent(), titleText);
      assert.equal(await label.locator('b').count(), 0);
      assert.equal(await meter.getAttribute('max'), '2');
      await assertNarrowOwnerReflow(practicePage, [practice, label, rounds]);
      assert.equal(await repeatInDom.count(), 0);
      await holdPracticeEnter(add, add, '1');
      await status.getByText('1 of 2 repetitions recorded.', { exact: true }).waitFor();
      assert.equal(await repeatInDom.count(), 0);
      await holdPracticeEnter(add, undo, '2');
      await status.getByText('2 of 2 repetitions recorded. Target reached.', { exact: true }).waitFor();
      await expectRounds(1);
      await assertFocused(undo);
      assert.equal(await add.isDisabled(), true);
      await add.dispatchEvent('click');
      assert.equal(await meter.getAttribute('value'), '2');
      const undoneRepeat = await repeat.elementHandle();
      assert.ok(undoneRepeat);
      await undo.press('Enter');
      await status.getByText('1 of 2 repetitions recorded.', { exact: true }).waitFor();
      assert.equal(await repeatInDom.count(), 0);
      await undoneRepeat.evaluate(button => button.click());
      await expectRounds(0);
      await assertFocused(undo);
      assert.equal(await meter.getAttribute('value'), '1');
      await undoneRepeat.dispose();
      await add.press('Enter');
      await status.getByText('2 of 2 repetitions recorded. Target reached.', { exact: true }).waitFor();
      await assertFocused(undo);
      await practicePage.keyboard.press('Tab');
      await assertFocused(repeat);
      await assertNarrowOwnerReflow(practicePage, [practice, label]);
      const repeatBox = await repeat.boundingBox();
      assert.ok(repeatBox && repeatBox.x >= 0 && repeatBox.x + repeatBox.width <= 320);
      const usedRepeat = await repeat.elementHandle();
      assert.ok(usedRepeat);
      await holdPracticeEnter(repeat, add, '0');
      await status.getByText('0 of 2 repetitions recorded.', { exact: true }).waitFor();
      await expectRounds(1);
      await assertFocused(add);
      assert.equal(await label.textContent(), titleText);
      assert.equal(await meter.getAttribute('max'), '2');
      assert.equal(await repeatInDom.count(), 0);
      await add.press('Enter');
      await status.getByText('1 of 2 repetitions recorded.', { exact: true }).waitFor();
      await usedRepeat.evaluate(button => button.click());
      await assertFocused(add);
      assert.equal(await meter.getAttribute('value'), '1');
      await add.press('Enter');
      await status.getByText('2 of 2 repetitions recorded. Target reached.', { exact: true }).waitFor();
      await usedRepeat.evaluate(button => button.click());
      assert.equal(await meter.getAttribute('value'), '2');
      await expectRounds(2);
      await usedRepeat.dispose();
      await holdPracticeEnter(undo, undo, '1');
      await expectRounds(1);
      await holdPracticeEnter(undo, add, '0');
      await status.getByText('0 of 2 repetitions recorded.', { exact: true }).waitFor();
      await assertFocused(add);
      assert.equal(await undo.isDisabled(), true);
      assert.equal(await practicePage.locator('#focus-time').textContent(), '25:00');
      assert.equal(await practicePage.locator('#quick-review-card').isVisible(), false);

      await add.press('Enter');
      await add.press('Enter');
      await status.getByText('2 of 2 repetitions recorded. Target reached.', { exact: true }).waitFor();
      await practicePage.keyboard.press('Tab');
      await assertFocused(repeat);
      await practicePage.keyboard.press('Tab');
      await assertFocused(editCount);
      await practicePage.keyboard.press('Enter');
      await assertFocused(adjustedCount);
      assert.equal(await editCount.getAttribute('aria-expanded'), 'true');
      assert.equal(await adjustedCount.inputValue(), '2');
      assert.equal(await adjustedCount.getAttribute('min'), '2');
      assert.equal(await undo.isDisabled(), true);
      assert.equal(await repeat.isDisabled(), true);
      await undo.dispatchEvent('click');
      await repeat.dispatchEvent('click');
      assert.equal(await meter.getAttribute('value'), '2');
      await adjustedCount.fill('1');
      await applyCount.press('Enter');
      await assertFocused(adjustedCount);
      assert.equal(await adjustedCount.getAttribute('aria-invalid'), 'true');
      assert.match(await adjustedCount.getAttribute('aria-describedby'), /practice-target-adjust-error/);
      assert.equal(await countError.textContent(), 'Enter a whole target from 2 to 30. Recorded repetitions will not change.');
      assert.equal(await meter.getAttribute('max'), '2');
      assert.equal(await meter.getAttribute('value'), '2');

      await adjustedCount.fill('4');
      await cancelCount.press('Enter');
      await assertFocused(editCount);
      assert.equal(await adjust.isVisible(), false);
      assert.equal(await meter.getAttribute('max'), '2');
      assert.equal(await meter.getAttribute('value'), '2');
      assert.equal(await countError.textContent(), '');
      await editCount.press('Enter');
      await assertNarrowOwnerReflow(practicePage, [practice, adjust]);
      assert.equal(await adjustedCount.inputValue(), '2');
      await adjustedCount.fill('4');
      await applyCount.press('Enter');
      await status.getByText('2 of 4 repetitions recorded.', { exact: true }).waitFor();
      await expectRounds(1);
      await assertFocused(editCount);
      assert.equal(await label.textContent(), titleText);
      assert.equal(await meter.getAttribute('max'), '4');
      assert.equal(await meter.getAttribute('value'), '2');
      assert.equal(await add.isEnabled(), true);
      assert.equal(await repeatInDom.count(), 0);
      await editCount.press('Enter');
      await adjustedCount.fill('2');
      await applyCount.press('Enter');
      await status.getByText('2 of 2 repetitions recorded. Target reached.', { exact: true }).waitFor();
      await assertFocused(editCount);
      assert.equal(await meter.getAttribute('value'), '2', 'Equality completes the target without recording another repetition.');
      await expectRounds(2);
      assert.equal(await add.isDisabled(), true);
      assert.equal(await repeat.isEnabled(), true);
      assert.equal(await practicePage.locator('#focus-time').textContent(), '25:00');
      assert.equal(await practicePage.locator('#quick-review-card').isVisible(), false);

      await clear.press('Enter');
      await assertPracticeEmpty();
      await assertFocused(activityTitle);
      await startTarget();
      await add.press('Enter');
      await editCount.press('Enter');
      await adjustedCount.fill('6');
      await practicePage.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
      });
      await assertPracticeEmpty();

      await startTarget();
      await add.press('Enter');
      await add.press('Enter');
      const lockedRepeat = await repeat.elementHandle();
      assert.ok(lockedRepeat);
      await editCount.press('Enter');
      await adjustedCount.fill('6');
      await practicePage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(practicePage);
      await lockedRepeat.evaluate(button => button.click());
      await lockedRepeat.dispose();
      await assertPracticeEmpty();
      assert.equal(await countLocalWork(), existingLocalWork);
      await practiceContext.setOffline(false);
      await practicePage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
      assert.equal(await practice.isVisible(), false);
      assert.deepEqual(practiceRequests, []);
    } finally {
      practicePage.off('request', observePractice);
    }

    await signPracticeIn();
    await startTarget();
    await add.press('Enter');
    const restored = practicePage.waitForResponse(response => response.url() === origin + '/api/owner/session' &&
      response.request().method() === 'GET');
    await practicePage.reload();
    const response = await restored;
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).authenticated, true);
    await practice.waitFor();
    await assertPracticeEmpty();
    await activityTitle.fill('Synthetic unsaved practice');
    await practicePage.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
    await practicePage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(practicePage);
    await assertPracticeEmpty();
    assert.deepEqual(outsidePractice, []);
    console.log('Browser practice target: 320px, offline keyboard progress, real held-Enter guards, in-tab round totals, undo, repeat and explicit target adjustment, below-progress refusal, equality, lifecycle clear, zero HTTP or IndexedDB.');
  } finally {
    await practiceContext.close();
  }

  // The document and public shell can load even when just the session
  // endpoint fails. A local draft must stay hidden until it verifies again.
  const limitedBootstrap = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const limitPage = await limitedBootstrap.newPage();
    limitPage.setDefaultTimeout(8_000);
    await limitPage.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      window.sessionDraftReads = 0;
      IDBFactory.prototype.open = function (...args) {
        window.sessionDraftReads++;
        return open.apply(this, args);
      };
      const fetchOriginal = window.fetch;
      window.fetch = async (...args) => {
        const reply = await fetchOriginal(...args);
        if (reply.headers.get('x-symind-stale-retry-fixture') === '1') {
          const decoded = await reply.json();
          reply.json = async () => decoded;
          requestAnimationFrame(() => { document.documentElement.dataset.staleRetryReturned = 'yes'; });
        }
        return reply;
      };
    });

    const limiterPath = '/api/owner/session';
    const limiterUrl = origin + limiterPath;
    const ownerReads = [canvasApi, goalApi, inboxApi, activityApi, todayApi];
    const outside = [];
    await limitedBootstrap.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname))) {
        outside.push(request.method() + ' ' + url.pathname);
        return route.abort();
      }
      return route.continue();
    });
    const attempts = [];
    let behavior = 'real';
    let healthUnavailable = false;
    const coldHealth = [];
    await limitPage.route(origin + '/api/health', async route => {
      assert.equal((await route.request().allHeaders()).cookie, undefined);
      coldHealth.push(route.request().method());
      return healthUnavailable ? route.fulfill({ status: 503, json: {} }) : route.continue();
    });
    const holdBusy = Promise.withResolvers();
    const holdStale = Promise.withResolvers();
    await limitPage.route(limiterUrl, async route => {
      const mode = behavior;
      assert.equal(route.request().method(), 'GET');
      attempts.push(mode);
      switch (mode) {
        case 'limited': return route.fulfill({ status: 429, json: {} });
        case 'busy':
          await holdBusy.promise;
          return route.fulfill({ status: 503, json: {} });
        case 'transport': return route.abort('failed');
        case 'setup': return route.fulfill({ status: 503, json: { error: 'owner_setup_required' } });
        case 'late':
          await holdStale.promise;
          return route.fulfill({ status: 200, headers: { 'x-symind-stale-retry-fixture': '1' },
            json: { authenticated: true } });
        default: return route.continue();
      }
    });

    const limitedText = 'Session checks are temporarily limited. Try again shortly.';
    const unavailableText = 'The Worker could not check your session.';
    const retrySession = limitPage.getByRole('button', { name: 'Retry session check', exact: true });
    const rawRetry = limitPage.locator('#owner-retry-session');
    const limitedDraft = 'Synthetic draft survives bootstrap limits';
    const waitForOwnerReads = () => ownerReads.map(path =>
      limitPage.waitForResponse(response => response.url() === origin + path && response.request().method() === 'GET')
        .then(async response => {
          assert.equal(response.status(), 200);
          assert.equal(await response.finished(), null);
        }));
    const signIn = async () => {
      await limitPage.getByLabel('Owner access token').fill(token);
      await Promise.all([...waitForOwnerReads(), limitPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    };
    const assertColdPrivate = async () => {
      await assertOwnerPresentationCleared(limitPage);
      assert.equal(await limitPage.locator('#owner-login').isVisible(), false);
      assert.equal(await limitPage.evaluate(() => window.sessionDraftReads), 0);
    };

    try {
      await limitPage.goto(origin);
      await signIn();
      const draftForm = limitPage.getByRole('form', { name: 'Add a manual deadline' });
      await draftForm.getByLabel('Title', { exact: true }).fill(limitedDraft);
      await draftForm.getByLabel('Due date', { exact: true }).fill('2027-03-15');
      await draftForm.getByRole('button', { name: 'Add draft', exact: true }).click();
      await limitPage.locator('#draft-groups').getByText(limitedDraft + ' · Due 2027-03-15', { exact: true }).waitFor();
      await limitPage.getByText('Worker connected', { exact: true }).waitFor();
      assert.deepEqual(attempts, ['real']);

      const ownerTraffic = [];
      const observeOwner = request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/owner/')) ownerTraffic.push(request.method() + ' ' + path);
      };
      limitPage.on('request', observeOwner);
      try {
        behavior = 'limited';
        healthUnavailable = true;
        const previousHealthChecks = coldHealth.length;
        assert.equal((await limitPage.reload())?.status(), 200);
        await limitPage.getByText(limitedText, { exact: true }).waitFor();
        await retrySession.waitFor();
        await assertColdPrivate();
        assert.equal(await limitPage.evaluate(() => navigator.onLine), true);
        await limitPage.evaluate(() => {
          window.dispatchEvent(new Event('online'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.deepEqual(ownerTraffic, ['GET ' + limiterPath]);
        await limitPage.getByText('Worker unavailable', { exact: true }).waitFor();
        assert.deepEqual(coldHealth.slice(previousHealthChecks), ['GET']);
        healthUnavailable = false;
        await limitPage.getByRole('button', { name: 'Recheck Worker status', exact: true }).press('Enter');
        await limitPage.getByText('Worker connected', { exact: true }).waitFor();
        await assertColdPrivate();
        assert.equal(await retrySession.isVisible(), true);
        assert.deepEqual(coldHealth.slice(previousHealthChecks), ['GET', 'GET']);
        assert.deepEqual(ownerTraffic, ['GET ' + limiterPath], 'Healthy public Worker must not retry or unlock an unavailable private session.');

        behavior = 'busy';
        const second = limitPage.waitForRequest(limiterUrl);
        await retrySession.press('Enter');
        await second;
        assert.equal(await retrySession.getAttribute('aria-disabled'), 'true');
        await retrySession.dispatchEvent('click');
        await retrySession.dispatchEvent('click');
        holdBusy.resolve();
        await limitPage.getByText(unavailableText, { exact: true }).waitFor();
        await assertColdPrivate();
        assert.deepEqual(attempts, ['real', 'limited', 'busy']);

        behavior = 'transport';
        await retrySession.press('Enter');
        await limitPage.getByText('Unable to contact the Worker.', { exact: true }).waitFor();
        await assertColdPrivate();
        assert.deepEqual(ownerTraffic, Array.from({ length: 3 }, () => 'GET ' + limiterPath));

        behavior = 'real';
        const proven = limitPage.waitForResponse(response =>
          response.url() === limiterUrl && response.request().method() === 'GET');
        await Promise.all([...waitForOwnerReads(), retrySession.press('Enter')]);
        const response = await proven;
        assert.equal(response.status(), 200);
        assert.equal(response.headers()['cache-control'], 'no-store');
        assert.equal((await response.json()).authenticated, true);
        await limitPage.locator('#draft-groups').getByText(limitedDraft + ' · Due 2027-03-15', { exact: true }).waitFor();
        await assertFocused(limitPage.getByRole('navigation', { name: 'Study desk' }).getByRole('link', { name: 'Today', exact: true }));
        assert.equal(await rawRetry.isVisible(), false);
        assert.deepEqual(ownerTraffic.sort(), [
          ...Array.from({ length: 4 }, () => 'GET ' + limiterPath), ...ownerReads.map(path => 'GET ' + path),
        ].sort());
      } finally { limitPage.off('request', observeOwner); }

      behavior = 'setup';
      await limitPage.reload();
      await limitPage.getByText('Owner sign-in is not configured or is unavailable.', { exact: true }).waitFor();
      assert.equal(await rawRetry.isVisible(), false);
      await assertColdPrivate();

      behavior = 'limited';
      await limitPage.reload();
      await limitPage.getByText(limitedText, { exact: true }).waitFor();
      behavior = 'late';
      const pendingRetry = limitPage.waitForRequest(limiterUrl);
      await retrySession.press('Enter');
      await pendingRetry;
      // As in the independent initial-bootstrap race, model a competing
      // explicit sign-in without replacing the genuine login/lock handlers.
      await limitPage.locator('#owner-login').evaluate(form => { form.hidden = false; });
      await signIn();
      await limitPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await assertOwnerPresentationCleared(limitPage);
      holdStale.resolve();
      await limitPage.locator('html[data-stale-retry-returned="yes"]').waitFor({ state: 'attached' });
      await assertOwnerPresentationCleared(limitPage);
      assert.equal(await rawRetry.isVisible(), false);
      const previousAttempts = attempts.length;
      await rawRetry.dispatchEvent('click');
      assert.equal(attempts.length, previousAttempts);
      assert.deepEqual(outside, []);
      console.log('Browser owner session retry: 429, 503, transport, no duplicate or automatic request, verified draft recovery and stale lock guard.');
    } finally {
      holdBusy.resolve();
      holdStale.resolve();
    }
  } finally {
    await limitedBootstrap.close();
  }

  const bootstrapRace = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const bootstrapPage = await bootstrapRace.newPage();
    bootstrapPage.setDefaultTimeout(8_000);
    let releaseBootstrap;
    const bootstrapHeld = new Promise(resolve => { releaseBootstrap = resolve; });
    await bootstrapPage.addInitScript(() => {
      const read = window.fetch;
      window.fetch = async (...args) => {
        const reply = await read(...args);
        if (reply.headers.get('x-symind-old-session-fixture') === '1') {
          const decoded = await reply.json();
          // The application sees the real response and its decoded synthetic
          // body; the frame marker runs after its fetch/JSON microtasks.
          reply.json = async () => decoded;
          requestAnimationFrame(() => { document.documentElement.dataset.oldSessionReturned = 'yes'; });
        }
        return reply;
      };
    });
    const sessionPath = origin + '/api/owner/session';
    await bootstrapPage.route(sessionPath, async route => {
      await bootstrapHeld;
      await route.fulfill({ status: 200, headers: { 'x-symind-old-session-fixture': '1' },
        json: { authenticated: true } });
    }, { times: 1 });
    try {
      const requested = bootstrapPage.waitForRequest(req => req.url() === sessionPath && req.method() === 'GET');
      await bootstrapPage.goto(origin);
      await requested;
      const ownerLogin = bootstrapPage.locator('#owner-login');
      assert.equal(await ownerLogin.isVisible(), false);
      // Model explicit owner interaction even while initial presentation is
      // waiting; the real sign-in request still has to authorize the action.
      await ownerLogin.evaluate(form => { form.hidden = false; });
      await bootstrapPage.getByLabel('Owner access token').fill(token);
      await bootstrapPage.getByRole('button', { name: 'Sign in', exact: true }).click();
      await bootstrapPage.getByText('Signed in as the owner.', { exact: true }).waitFor();
      assert.equal(await bootstrapPage.locator('#planner').isVisible(), true);
      await bootstrapPage.getByRole('button', { name: 'Sign out', exact: true }).click();
      await bootstrapPage.getByText('Signed out.', { exact: true }).waitFor();
      assert.equal((await bootstrapRace.request.get(origin + inboxApi)).status(), 401);
      releaseBootstrap();
      await bootstrapPage.locator('html[data-old-session-returned="yes"]').waitFor({ state: 'attached' });
      await assertOwnerPresentationCleared(bootstrapPage);
      await bootstrapPage.getByText('Signed out.', { exact: true }).waitFor();
      assert.equal(await ownerLogin.isVisible(), true);
      assert.equal(await bootstrapPage.locator('#owner-logout').isVisible(), false);
      console.log('Browser owner bootstrap: a late authenticated session probe cannot reopen a signed-out tab.');
    } finally {
      releaseBootstrap();
    }
  } finally {
    await bootstrapRace.close();
  }


  // Explicitly synthetic PageTransitionEvents on real Chrome. This verifies
  // Symind's privacy policy without pretending Playwright restored BFCache.
  const historyLock = 'This tab was locked when the page was suspended. Sign in to reopen it. Locking does not delete saved drafts.';
  const lifecycleEvent = (page, type, persisted) => page.evaluate(({ type, persisted }) => {
    window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
  }, { type, persisted });
  const restrictLifecycle = context => context.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const ownerHistory = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    await restrictLifecycle(ownerHistory);
    const historyPage = await ownerHistory.newPage();
    historyPage.setDefaultTimeout(8_000);
    await historyPage.goto(origin);
    await historyPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const ownerToken = historyPage.getByLabel('Owner access token', { exact: true });
    const signIn = async () => {
      await ownerToken.fill(token);
      await historyPage.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      await historyPage.getByText('Signed in as the owner.', { exact: true }).waitFor();
    };
    await signIn();
    const form = historyPage.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const titleField = historyPage.locator('#draft-form input[name="title"]');
    const saved = 'Synthetic saved across page suspension';
    await titleField.fill(saved);
    await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    const savedRow = historyPage.getByRole('button', { name: 'Edit: ' + saved, exact: true });
    await savedRow.waitFor();
    await historyPage.locator('#study-block-capacity').getByText(/Last loaded count/).waitFor();
    await historyPage.locator('#calendar-saved-meta').getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await titleField.fill('Synthetic dirty input before suspension');
    await historyPage.evaluate(() => {
      const close = IDBDatabase.prototype.close;
      const open = IDBFactory.prototype.open;
      window.ownerLifecycleStorage = { closes: 0, opens: 0 };
      IDBDatabase.prototype.close = function () {
        if (this.name === 'symind-browser-drafts') window.ownerLifecycleStorage.closes++;
        return close.call(this);
      };
      IDBFactory.prototype.open = function (...args) {
        window.ownerLifecycleStorage.opens++;
        return open.apply(this, args);
      };
    });
    const requests = [];
    const observe = request => requests.push(request.method());
    historyPage.on('request', observe);
    await lifecycleEvent(historyPage, 'pagehide', false);
    await lifecycleEvent(historyPage, 'pageshow', false);
    assert.equal(await savedRow.isVisible(), true);
    assert.equal(await titleField.inputValue(), 'Synthetic dirty input before suspension');
    assert.deepEqual(await historyPage.evaluate(() => window.ownerLifecycleStorage), { closes: 0, opens: 0 });
    await ownerHistory.setOffline(true);
    await historyPage.getByText('Browser offline', { exact: true }).waitFor();
    await lifecycleEvent(historyPage, 'pagehide', true);
    await historyPage.getByText(historyLock, { exact: true }).waitFor();
    await assertOwnerPresentationCleared(historyPage);
    assert.equal(await titleField.inputValue(), '');
    assert.equal(await ownerToken.inputValue(), '');
    assert.deepEqual(await historyPage.evaluate(() => window.ownerLifecycleStorage), { closes: 1, opens: 0 });
    await lifecycleEvent(historyPage, 'pageshow', true);
    await ownerHistory.setOffline(false);
    await historyPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    await historyPage.getByText(historyLock, { exact: true }).waitFor();
    await assertOwnerPresentationCleared(historyPage);
    assert.deepEqual(await historyPage.evaluate(() => window.ownerLifecycleStorage), { closes: 1, opens: 0 });
    assert.deepEqual(requests, [], 'Owner lifecycle and reconnect must neither recheck auth nor issue other requests.');
    historyPage.off('request', observe);

    await signIn();
    await savedRow.waitFor();
    assert.equal(await titleField.inputValue(), '');
    await historyPage.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
    await historyPage.getByText('Signed out.', { exact: true }).waitFor();
    assert.equal((await ownerHistory.request.get(origin + inboxApi)).status(), 401);
    await lifecycleEvent(historyPage, 'pagehide', true);
    await lifecycleEvent(historyPage, 'pageshow', true);
    await historyPage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(historyPage);
  } finally {
    await ownerHistory.close();
  }

  for (const kind of ['session', 'login']) {
    const pausedOwner = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
    let releasePending;
    const held = new Promise(resolve => { releasePending = resolve; });
    try {
      await restrictLifecycle(pausedOwner);
      const pendingPage = await pausedOwner.newPage();
      pendingPage.setDefaultTimeout(8_000);
      const path = '/api/owner/' + kind;
      await pendingPage.addInitScript(heldPath => {
        const read = window.fetch;
        let opted = false;
        window.fetch = async (resource, init) => {
          if (resource !== heldPath || opted) return read(resource, init);
          opted = true;
          init.signal?.addEventListener('abort', () => { document.documentElement.dataset.lifecycleAborted = 'yes'; });
          // Deliberately permit one late synthetic response even after the
          // application aborts; both cancellation and the identity fence must work.
          const reply = await read(resource, { ...init, signal: undefined });
          requestAnimationFrame(() => { document.documentElement.dataset.lifecycleResponseDelivered = 'yes'; });
          return reply;
        };
      }, path);
      await pendingPage.route(origin + path, async route => {
        await held;
        await route.fulfill({ status: 200, json: { authenticated: true } });
      }, { times: 1 });
      const pending = pendingPage.waitForRequest(request =>
        request.url() === origin + path && request.method() === (kind === 'session' ? 'GET' : 'POST'));
      await pendingPage.goto(origin);
      const ownerToken = pendingPage.locator('#owner-token');
      const signIn = pendingPage.getByRole('button', { name: 'Sign in', exact: true });
      if (kind === 'login') {
        await pendingPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
        await ownerToken.fill(token);
        await signIn.press('Enter');
        assert.equal(await signIn.isDisabled(), true);
      } else {
        await ownerToken.evaluate(input => { input.value = 'Synthetic unsubmitted owner input'; });
      }
      await pending;
      const extraRequests = [];
      pendingPage.on('request', request => extraRequests.push(request.method()));
      await lifecycleEvent(pendingPage, 'pagehide', true);
      await pendingPage.getByText(historyLock, { exact: true }).waitFor();
      await pendingPage.locator('html[data-lifecycle-aborted="yes"]').waitFor({ state: 'attached' });
      assert.equal(await ownerToken.inputValue(), '');
      assert.equal(await signIn.isEnabled(), true);
      await assertOwnerPresentationCleared(pendingPage);
      await lifecycleEvent(pendingPage, 'pageshow', true);
      releasePending();
      await pendingPage.locator('html[data-lifecycle-response-delivered="yes"]').waitFor({ state: 'attached' });
      await pendingPage.getByText(historyLock, { exact: true }).waitFor();
      await assertOwnerPresentationCleared(pendingPage);
      assert.equal(await pendingPage.locator('#owner-retry-session').isVisible(), false);
      assert.equal(await ownerToken.inputValue(), '');
      assert.deepEqual(extraRequests, [], 'Returning a held response never starts a new owner request or reads private views.');
    } finally {
      releasePending();
      await pausedOwner.close();
    }
  }
  console.log('Browser owner lifecycle fixture (synthetic events): pre-suspension lock, saved drafts, late auth fencing and no automatic requests.');

  const recallContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 },
  });
  try {
    const outside = [];
    await recallContext.route('**/*', route => {
      const requestOrigin = new URL(route.request().url()).origin;
      if (requestOrigin === origin) return route.continue();
      outside.push(requestOrigin);
      return route.abort();
    });
    const recallPage = await recallContext.newPage();
    recallPage.setDefaultTimeout(8_000);
    await recallPage.goto(origin);
    await recallPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await recallPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await recallPage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup, recallPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const review = recallPage.getByRole('region', { name: 'Quick review', exact: true });
    const input = review.getByLabel('Review pairs', { exact: true });
    const hints = review.getByLabel('Optional hints', { exact: true });
    const mode = review.getByRole('checkbox', { name: 'Try all prompts before feedback', exact: true });
    const keep = review.locator('#quick-review-keep-missed');
    const swap = review.getByRole('checkbox', { name: 'Swap prompts and answers', exact: true });
    const start = review.getByRole('button', { name: 'Start review', exact: true });
    const prompt = review.locator('#quick-review-prompt');
    const card = review.locator('#quick-review-card');
    const hint = review.locator('#quick-review-hint');
    const answer = review.locator('#quick-review-answer');
    const status = review.getByRole('status');
    const next = review.getByRole('button', { name: 'Next recall prompt', exact: true });
    const finish = review.getByRole('button', { name: 'Finish recall pass', exact: true });
    const feedback = review.getByRole('button', { name: 'Start feedback', exact: true });
    const revealHint = review.getByRole('button', { name: 'Reveal hint', exact: true });
    const reveal = review.getByRole('button', { name: 'Reveal answer', exact: true });
    const missed = review.getByRole('button', { name: 'Needs practice', exact: true });
    const got = review.getByRole('button', { name: 'Got it', exact: true });
    const retry = review.getByRole('button', { name: 'Retry missed cards', exact: true });
    const defer = review.getByRole('button', { name: 'Come back to this card', exact: true });
    const title = 'Synthetic recall <prompt> '.padEnd(240, 'W');
    const second = 'Synthetic second recall prompt';
    const secretAnswer = '<b>Synthetic feedback answer one</b>';
    const secretHint = '<em>Synthetic feedback hint one</em>';
    const assertNoFeedback = async () => {
      assert.equal(await reveal.isVisible(), false);
      assert.equal(await revealHint.isVisible(), false);
      assert.equal(await got.isVisible(), false);
      assert.equal(await missed.isVisible(), false);
      assert.equal(await retry.isVisible(), false);
      assert.equal(await review.getByRole('textbox').count(), 0);
      assert.equal(await defer.isVisible(), false);
      assert.equal(await hint.textContent(), '');
      assert.equal(await answer.textContent(), '');
      assert.doesNotMatch(await review.innerHTML(), /Synthetic feedback (?:answer|hint)/);
    };
    await start.waitFor();
    const requests = [];
    const observe = request => requests.push(request.method());
    recallPage.on('request', observe);
    await recallPage.evaluate(() => {
      const open = IDBFactory.prototype.open, transaction = IDBDatabase.prototype.transaction;
      window.recallTrace = { calls: [], restore() {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
      IDBFactory.prototype.open = function (...args) {
        window.recallTrace.calls.push('open');
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.recallTrace.calls.push('transaction');
        return transaction.apply(this, args);
      };
    });
    try {
      assert.equal(await mode.isChecked(), false);
      await input.fill(`${title} | ${secretAnswer}\n${second} | Synthetic feedback answer two`);
      await hints.fill(secretHint + '\nSynthetic feedback hint two');
      await mode.check();
      await keep.check();
      await start.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), title);
      assert.equal(await prompt.locator('prompt').count(), 0);
      assert.equal(await status.textContent(), 'Recall prompt 1 of 2.');
      assert.equal(await input.inputValue(), '');
      assert.equal(await hints.inputValue(), '');
      assert.equal(await feedback.isVisible(), false);
      await assertNoFeedback();
      for (const id of ['feedback', 'reveal-hint', 'reveal', 'got', 'needs', 'retry', 'defer']) {
        await recallPage.locator('#quick-review-' + id).dispatchEvent('click');
      }
      await assertNoFeedback();
      assert.equal(await status.textContent(), 'Recall prompt 1 of 2.');
      await assertNarrowOwnerReflow(recallPage, [review, card, prompt]);
      await recallPage.keyboard.press('Tab');
      await assertFocused(next);
      await recallPage.keyboard.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), second);
      assert.equal(await status.textContent(), 'Recall prompt 2 of 2.');
      await assertNoFeedback();
      await recallPage.keyboard.press('Tab');
      await assertFocused(finish);
      await recallPage.keyboard.press('Enter');
      await assertFocused(feedback);
      assert.equal(await status.textContent(), 'Recall pass complete. Start feedback when ready.');
      assert.equal(await prompt.textContent(), '');
      assert.equal(await card.isVisible(), false);
      await assertNoFeedback();
      await recallPage.locator('#quick-review-recall-next').dispatchEvent('click');
      assert.equal(await status.textContent(), 'Recall pass complete. Start feedback when ready.');

      await recallPage.keyboard.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), title);
      assert.equal(await status.textContent(), 'Card 1 of 2.');
      assert.equal(await answer.textContent(), '');
      assert.equal(await hint.textContent(), '');
      await recallPage.keyboard.press('Tab');
      await assertFocused(revealHint);
      await recallPage.keyboard.press('Enter');
      assert.equal(await hint.textContent(), secretHint);
      assert.equal(await hint.locator('em').count(), 0);
      assert.equal(await answer.textContent(), '');
      await reveal.press('Enter');
      assert.equal(await answer.textContent(), secretAnswer);
      assert.equal(await answer.locator('b').count(), 0);
      await missed.press('Enter');
      assert.equal(await prompt.textContent(), second);
      assert.equal(await answer.textContent(), '');
      assert.equal(await hint.textContent(), '');
      await reveal.press('Enter');
      await got.press('Enter');
      await status.getByText('Review complete. Got it: 1. Needs practice: 1.', { exact: true }).waitFor();
      await retry.press('Enter');
      assert.equal(await status.textContent(), 'Card 1 of 1.');
      assert.equal(await prompt.textContent(), title);
      assert.equal(await next.isVisible(), false);
      assert.equal(await feedback.isVisible(), false);
      assert.equal(await answer.textContent(), '');
      await review.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
      await assertFocused(input);
      assert.equal(await mode.isChecked(), false);

      await input.fill('Synthetic round first | Synthetic defer answer one\nSynthetic round second | Synthetic defer answer two');
      await hints.fill('Synthetic defer hint one');
      await start.press('Enter');
      await assertFocused(prompt);
      await assertNarrowOwnerReflow(recallPage, [review, card, prompt]);
      const deferBox = await defer.boundingBox();
      assert.ok(deferBox && deferBox.x >= 0 && deferBox.x + deferBox.width <= 320);
      await recallPage.keyboard.press('Tab');
      await assertFocused(revealHint);
      await recallPage.keyboard.press('Tab');
      await assertFocused(reveal);
      await recallPage.keyboard.press('Tab');
      await assertFocused(defer);
      await recallPage.keyboard.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), 'Synthetic round second');
      assert.equal(await status.textContent(), 'Card moved to the end of this round. Card 1 of 2.');
      assert.doesNotMatch(await review.innerHTML(), /Synthetic defer (?:answer|hint)/);
      assert.equal(await got.isVisible(), false);
      assert.equal(await missed.isVisible(), false);
      await reveal.press('Enter');
      assert.equal(await defer.isVisible(), false);
      await review.locator('#quick-review-defer').dispatchEvent('click');
      assert.equal(await prompt.textContent(), 'Synthetic round second');
      assert.equal(await answer.textContent(), 'Synthetic defer answer two');
      await got.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), 'Synthetic round first');
      assert.equal(await status.textContent(), 'Card 2 of 2.');
      assert.equal(await defer.isVisible(), false);
      assert.equal(await answer.textContent(), '');
      assert.equal(await hint.textContent(), '');
      await reveal.press('Enter');
      await missed.press('Enter');
      await assertFocused(status);
      assert.equal(await status.textContent(), 'Review complete. Got it: 1. Needs practice: 1.');
      assert.equal(await retry.isVisible(), false);
      await review.getByRole('button', { name: 'Start over', exact: true }).press('Enter');
      await assertFocused(input);

      assert.equal(await swap.isChecked(), false);
      await input.fill('Synthetic swapped target | <b>Synthetic swapped cue</b>');
      await hints.fill('Synthetic original hint excluded');
      await swap.press('Space');
      assert.equal(await swap.isChecked(), true);
      await start.press('Enter');
      await assertFocused(prompt);
      assert.equal(await prompt.textContent(), '<b>Synthetic swapped cue</b>');
      assert.equal(await prompt.locator('b').count(), 0);
      assert.doesNotMatch(await review.innerHTML(), /Synthetic swapped target|Synthetic original hint excluded/);
      assert.equal(await revealHint.isVisible(), false);
      await review.locator('#quick-review-reveal-hint').dispatchEvent('click');
      assert.equal(await hint.textContent(), '');
      await assertNarrowOwnerReflow(recallPage, [review, card, prompt]);
      await recallPage.keyboard.press('Tab');
      await assertFocused(reveal);
      await recallPage.keyboard.press('Enter');
      await assertFocused(answer);
      assert.equal(await answer.textContent(), 'Synthetic swapped target');
      await review.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
      await assertFocused(input);
      assert.equal(await swap.isChecked(), false);

      await mode.check();
      await input.fill('Synthetic prompt before page exit | Synthetic feedback answer on exit');
      await start.press('Enter');
      await finish.press('Enter');
      await feedback.waitFor();
      await recallPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await feedback.isVisible(), false);
      assert.equal(await mode.isChecked(), false);
      assert.equal(await prompt.textContent(), '');
      assert.doesNotMatch(await review.innerHTML(), /Synthetic feedback answer on exit/);
      await swap.check();
      await recallPage.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      assert.equal(await swap.isChecked(), false);

      await mode.check();
      await swap.check();
      await input.fill('Synthetic prompt before lock | Synthetic feedback answer before lock');
      await start.press('Enter');
      assert.equal(await prompt.textContent(), 'Synthetic feedback answer before lock');
      await finish.press('Enter');
      await feedback.waitFor();
      await recallPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      await recallPage.locator('#quick-review-feedback').dispatchEvent('click');
      await recallPage.locator('#quick-review-defer').dispatchEvent('click');
      await assertOwnerPresentationCleared(recallPage);
      assert.equal(await recallPage.locator('#quick-review-recall-first').isChecked(), false);
      assert.equal(await recallPage.locator('#quick-review-swap').isChecked(), false);
      assert.doesNotMatch(await recallPage.locator('#quick-review').innerHTML(), /Synthetic (?:prompt|feedback answer) before lock/);
      assert.deepEqual(await recallPage.evaluate(() => window.recallTrace.calls), []);
      assert.deepEqual(requests, []);
    } finally {
      recallPage.off('request', observe);
      await recallPage.evaluate(() => { window.recallTrace.restore(); delete window.recallTrace; });
    }
    assert.deepEqual(outside, []);
    console.log('Browser Quick Review recall-first: 320px keyboard, explicit feedback, hidden answers, retry and lifecycle, zero IDB/HTTP.');
  } finally {
    await recallContext.close();
  }

  const localLockContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const outside = [];
    await localLockContext.route('**/*', route => {
      const candidate = new URL(route.request().url()).origin;
      if (candidate === origin) return route.continue();
      outside.push(candidate);
      return route.abort();
    });
    const locker = await localLockContext.newPage();
    locker.setDefaultTimeout(8_000);
    await locker.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await locker.goto(origin);
    await locker.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const input = locker.getByLabel('Owner access token', { exact: true });
    const signIn = locker.getByRole('button', { name: 'Sign in', exact: true });
    const lock = locker.getByRole('button', { name: 'Lock this tab', exact: true });
    const lockWarning = locker.locator('#owner-lock-help');
    const localNotice = 'This tab is locked locally. You are not signed out, other tabs are unchanged, and reloading may reopen private views. ' +
      'Sign in here to reopen this tab, or choose Sign out to end the session.';
    await input.fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await locker.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, signIn.press('Enter')]);
    const form = locker.getByRole('form', { name: 'Add a manual deadline', exact: true });
    const title = form.getByLabel('Title', { exact: true });
    await title.fill('Synthetic saved draft survives lock');
    await form.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
    const retained = 'Mark done: Synthetic saved draft survives lock';
    await locker.getByRole('button', { name: retained, exact: true }).waitFor();
    const lockAgendaEntry = locker.locator('#weekly-agenda').getByRole('button', {
      name: 'Manual deadline: Synthetic saved draft survives lock · Find in manual planner', exact: true,
    });
    await lockAgendaEntry.waitFor();
    const staleAgendaEntry = await lockAgendaEntry.elementHandle();
    assert.ok(staleAgendaEntry);
    const lockAgendaDay = locker.locator('#weekly-agenda').getByRole('button', {
      name: 'Plan a study block for 2027-03-10', exact: true,
    });
    await lockAgendaDay.waitFor();
    const staleAgendaDay = await lockAgendaDay.elementHandle();
    assert.ok(staleAgendaDay);
    const lockTodayFind = locker.locator('#next-study-action').getByRole('button', { name: 'Find this deadline', exact: true });
    await lockTodayFind.waitFor();
    const staleTodayFind = await lockTodayFind.elementHandle();
    assert.ok(staleTodayFind);
    await title.fill('Synthetic unsaved input must clear');
    const quick = locker.getByRole('region', { name: 'Quick review', exact: true });
    await quick.getByLabel('Review pairs', { exact: true }).fill('Synthetic private question | Synthetic hidden answer\n' +
      'Synthetic active question | Synthetic hidden active answer');
    await quick.getByRole('button', { name: 'Start review', exact: true }).press('Enter');
    await locker.locator('#quick-review-prompt').getByText('Synthetic private question', { exact: true }).waitFor();
    await quick.getByRole('button', { name: 'Come back to this card', exact: true }).press('Enter');
    await locker.locator('#quick-review-prompt').getByText('Synthetic active question', { exact: true }).waitFor();
    assert.equal(await lockWarning.isVisible(), true);
    assert.match(await lockWarning.textContent(), /discards unsaved inputs in this tab only/);
    assert.match(await lockWarning.textContent(), /does not sign you out or lock other tabs\. Reloading may reopen private views/);
    assert.equal(await lock.getAttribute('aria-describedby'), 'owner-lock-help');

    const other = await localLockContext.newPage();
    try {
      await other.goto(origin);
      await other.getByRole('button', { name: retained, exact: true }).waitFor();
      const calls = [];
      const observe = request => calls.push(request.method());
      locker.on('request', observe);
      try {
        await locker.evaluate(() => {
          const native = IDBDatabase.prototype.transaction;
          IDBDatabase.prototype.transaction = function (names, mode, options) {
            const real = native.call(this, names, mode, options);
            if (this.name !== 'symind-browser-drafts' || mode !== 'readonly') return real;
            IDBDatabase.prototype.transaction = native;
            const held = { objectStore: real.objectStore.bind(real) };
            real.oncomplete = () => { window.releaseLocalLockRead = () => held.oncomplete?.(); };
            real.onabort = () => held.onabort?.();
            return held;
          };
        });
        await locker.getByRole('button', { name: 'Prepare local copy', exact: true }).press('Enter');
        await locker.waitForFunction(() => typeof window.releaseLocalLockRead === 'function');
        await localLockContext.setOffline(true);
        await locker.getByText('Browser offline', { exact: true }).waitFor();
        await lock.press('Enter');
        await locker.getByText(localNotice, { exact: true }).waitFor();
        await assertFocused(input);
        await assertOwnerPresentationCleared(locker);
        await staleAgendaEntry.evaluate(button => button.click());
        await staleAgendaEntry.dispose();
        await staleAgendaDay.evaluate(button => button.click());
        await staleAgendaDay.dispose();
        assert.equal(await locker.locator('#study-block-form [name=day]').inputValue(), '');
        await staleTodayFind.evaluate(button => button.click());
        await staleTodayFind.dispose();
        await assertFocused(input);
        assert.equal(await locker.locator('#next-study-find-status').textContent(), '');
        assert.equal(await locker.locator('#weekly-agenda-navigation-status').textContent(), '');
        await locker.locator('#quick-review-defer').dispatchEvent('click');
        const clearedQuick = locker.locator('#quick-review');
        assert.doesNotMatch(await clearedQuick.innerHTML(), /Synthetic (?:private question|active question|hidden (?:active )?answer)/);
        assert.equal(await clearedQuick.locator('#quick-review-prompt').textContent(), '');
        assert.equal(await locker.locator('#draft-form [name=title]').inputValue(), '');
        assert.equal(await lock.isVisible(), false);
        assert.equal(await lockWarning.isVisible(), false);
        await locker.evaluate(() => { window.releaseLocalLockRead(); });
        assert.equal(await locker.locator('#manual-planner-copy-download').getAttribute('href'), null);
        await other.getByText('Signed in as the owner.', { exact: true }).waitFor();
        await other.getByRole('button', { name: retained, exact: true }).waitFor();

        await localLockContext.setOffline(false);
        await locker.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
        await other.reload();
        await other.getByText('Signed in as the owner.', { exact: true }).waitFor();
        await other.getByRole('button', { name: retained, exact: true }).waitFor();
        await locker.getByText(localNotice, { exact: true }).waitFor();
        await assertOwnerPresentationCleared(locker);
        assert.deepEqual(calls, [], 'A local lock and reconnect must not sign out, reauthenticate, or refresh private data.');
      } finally {
        locker.off('request', observe);
        await localLockContext.setOffline(false);
      }
      const wrong = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
      await input.fill(wrong);
      await signIn.press('Enter');
      await locker.getByText('That access token is not valid. ' + localNotice, { exact: true }).waitFor();
      await assertOwnerPresentationCleared(locker);
      await input.fill(token);
      await signIn.press('Enter');
      await locker.getByRole('button', { name: retained, exact: true }).waitFor();
      assert.equal(await title.inputValue(), '');
      await lock.press('Enter');
      await locker.getByText(localNotice, { exact: true }).waitFor();
      await locker.getByRole('button', { name: 'Sign out', exact: true }).press('Enter');
      await locker.getByText('Signed out.', { exact: true }).waitFor();
      await other.reload();
      await other.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    } finally { await other.close(); }
    assert.deepEqual(outside, []);
    console.log('Browser local lock: offline clearing, late local read, reconnect, unaffected second tab and explicit session actions passed.');
  } finally {
    await localLockContext.close();
  }

  const eventEndContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const eventEndPage = await eventEndContext.newPage();
    eventEndPage.setDefaultTimeout(8_000);
    await eventEndPage.clock.setFixedTime(new Date('2027-03-10T08:00:00Z'));
    await eventEndPage.goto(origin);
    await eventEndPage.getByText('Worker connected', { exact: true }).waitFor();
    await eventEndPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await eventEndPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await eventEndPage.getByLabel('Owner access token').fill(token);
    await Promise.all([...startup, eventEndPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const region = eventEndPage.getByRole('region', { name: 'Calendar files', exact: true });
    await region.getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    const slot = eventEndPage.getByRole('region', { name: 'Find a study slot', exact: true });
    const findSlot = slot.getByRole('button', { name: 'Find slot', exact: true });
    const avoidedTime = slot.locator('#study-slot-avoided-time');
    const fit = (start, end) =>
      `2027-03-10 · ${start}–${end} local time. Checked 2027-03-10 at 08:00. Nothing was added.`;
    await slot.getByText('Save preferred study hours above to search for a slot.', { exact: true }).waitFor();
    assert.equal(await findSlot.isDisabled(), true);
    const calls = [];
    const observe = request => calls.push(request.method());
    const timedTitle = 'Synthetic event with explicit end';
    const durationTitle = 'Synthetic event with exact duration';
    const ambiguousTitle = 'Synthetic event with duplicate end';
    const allDayTitle = 'Synthetic multi-day break';
    const duplicateDateTitle = 'Synthetic duplicate date end';
    const endIso = '2027-03-11T00:15:00.000Z';
    const preview = region.locator('#calendar-items');
    const saved = region.locator('#calendar-saved-items');
    const assertSaved = async () => {
      await saved.getByText(timedTitle, { exact: false }).waitFor();
      await saved.getByText(durationTitle, { exact: false }).waitFor();
      await saved.getByText(ambiguousTitle, { exact: false }).waitFor();
      for (const title of [allDayTitle, duplicateDateTitle]) {
        await saved.getByText(`${title} · 2027-03-10 (all day)`, { exact: true }).waitFor();
      }
      assert.equal(await saved.locator('time').count(), 0);
      assert.equal((await saved.textContent()).includes(' · Ends '), false);
    };
    eventEndPage.on('request', observe);
    try {
      const bytes = Buffer.from([
        'BEGIN:VCALENDAR', 'VERSION:2.0',
        'BEGIN:VEVENT', 'UID:explicit-end', 'DTSTART:20270310T230000Z', 'DTEND:20270311T001500Z',
        `SUMMARY:${timedTitle}`, 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:duration-only', 'DTSTART:20270310T130000Z', 'DURATION:PT45M',
        `SUMMARY:${durationTitle}`, 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:ambiguous-end', 'DTSTART:20270310T230000Z', 'DTEND:20270311T001500Z', 'DTEND:20270311T003000Z',
        `SUMMARY:${ambiguousTitle}`, 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:all-day-span', 'DTSTART;VALUE=DATE:20270310', 'DTEND;VALUE=DATE:20270312',
        `SUMMARY:${allDayTitle}`, 'END:VEVENT',
        'BEGIN:VEVENT', 'UID:duplicate-date-end', 'DTSTART;VALUE=DATE:20270310',
        'DTEND;VALUE=DATE:20270312', 'DTEND;VALUE=DATE:20270313',
        `SUMMARY:${duplicateDateTitle}`, 'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n'));
      await region.getByLabel('Choose a calendar export').setInputFiles({
        name: 'synthetic-calendar-ends.ics', mimeType: 'text/calendar', buffer: bytes,
      });
      const timed = preview.getByRole('listitem').filter({ hasText: timedTitle });
      const ambiguous = preview.getByRole('listitem').filter({ hasText: ambiguousTitle });
      await timed.locator('time').waitFor();
      assert.equal(await timed.locator('time').getAttribute('datetime'), endIso);
      assert.match(await timed.textContent(), / · Ends /);
      const duration = preview.getByRole('listitem').filter({ hasText: durationTitle });
      await duration.locator('time').waitFor();
      assert.equal(await duration.locator('time').getAttribute('datetime'), '2027-03-10T13:45:00.000Z');
      assert.match(await duration.textContent(), /\(from event duration\)/);
      const avoidDuration = duration.getByRole('button', { name: 'Avoid in study slots: ' + durationTitle, exact: true });
      assert.equal(await avoidedTime.isVisible(), false);
      await avoidDuration.press('Enter');
      await region.getByText('This time cannot be used in the study-slot finder right now. Nothing was saved.',
        { exact: true }).waitFor();
      assert.equal(await avoidedTime.isVisible(), false);

      const hours = eventEndPage.getByRole('form', { name: 'Preferred study hours', exact: true });
      await hours.getByLabel('Start time', { exact: true }).fill('13:00');
      await hours.getByLabel('End time', { exact: true }).fill('15:30');
      await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
      await hours.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
      assert.equal(await findSlot.isEnabled(), true);
      await slot.getByLabel('Duration (minutes)', { exact: true }).fill('25');
      await slot.getByLabel('By date (optional)', { exact: true }).fill('2027-03-10');
      await findSlot.press('Enter');
      await slot.getByText(fit('13:00', '13:25'), { exact: true }).waitFor();
      assert.equal(await avoidedTime.isVisible(), false);

      await eventEndPage.evaluate(() => {
        const transaction = IDBDatabase.prototype.transaction;
        const observed = [];
        window.durationActionStorage = { observed, restore: () => { IDBDatabase.prototype.transaction = transaction; } };
        IDBDatabase.prototype.transaction = function (...args) {
          observed.push([this.name, args[1] ?? 'readonly']);
          return transaction.apply(this, args);
        };
      });
      try {
        await avoidDuration.press('Enter');
        await slot.getByText('Temporarily avoiding 2027-03-10 · 13:00–13:45 local time.',
          { exact: true }).waitFor();
        await findSlot.press('Enter');
        await slot.getByText(fit('13:45', '14:10'), { exact: true }).waitFor();
        assert.deepEqual(await eventEndPage.evaluate(() => window.durationActionStorage.observed), []);
      } finally {
        await eventEndPage.evaluate(() => { window.durationActionStorage.restore(); delete window.durationActionStorage; });
      }
      await ambiguous.waitFor();
      assert.equal(await ambiguous.locator('time').count(), 0);
      await preview.getByText(`${allDayTitle} · 2027-03-10 through 2027-03-11 (all day)`, { exact: true }).waitFor();
      await preview.getByText(`${duplicateDateTitle} · 2027-03-10 (all day)`, { exact: true }).waitFor();
      await region.getByRole('button', { name: 'Save calendar on this browser', exact: true }).click();
      await region.getByText('Calendar saved on this browser.', { exact: true }).waitFor();
      await assertSaved();
      assert.equal(await preview.getByRole('listitem').count(), 0);
      assert.equal(await avoidedTime.isVisible(), false);
      await findSlot.press('Enter');
      await slot.getByText(fit('13:00', '13:25'), { exact: true }).waitFor();
      assert.deepEqual(calls, [], 'Selecting, previewing and saving the local .ics file must not make requests.');
    } finally {
      eventEndPage.off('request', observe);
    }

    await eventEndPage.reload();
    await assertSaved();
    const fields = await eventEndPage.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('symind-calendar-import', 1);
      open.onerror = () => reject(new Error('Synthetic saved calendar is unavailable.'));
      open.onsuccess = () => {
        const database = open.result;
        const tx = database.transaction('imports', 'readonly');
        const get = tx.objectStore('imports').get('snapshot');
        tx.oncomplete = () => {
          database.close();
          resolve(get.result?.items.map(item => Object.keys(item).sort()));
        };
        tx.onabort = () => { database.close(); reject(new Error('Synthetic saved calendar read was aborted.')); };
      };
    }));
    assert.deepEqual(fields, Array.from({ length: 5 }, () => ['kind', 'sourceUrl', 'title', 'when']));
    console.log('Browser local calendar: explicit UTC and duration-derived ends and all-day spans were preview-only, duplicates were omitted, and the local snapshot shape and zero-request gate were unchanged.');
  } finally {
    await eventEndContext.close();
  }


  const calendarSaveContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    await calendarSaveContext.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const stale = await calendarSaveContext.newPage();
    stale.setDefaultTimeout(8_000);
    await stale.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await stale.goto(origin);
    await stale.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await stale.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await stale.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, stale.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    const region = page => page.getByRole('region', { name: 'Calendar files', exact: true });
    const savedRows = page => region(page).locator('#calendar-saved-items');
    const shown = page => region(page).locator('#calendar-saved-meta time');
    const preview = page => region(page).locator('#calendar-items');
    const picker = page => region(page).getByLabel('Choose a calendar export', { exact: true });
    const save = (page, replacement) => region(page).getByRole('button', {
      name: replacement ? 'Replace saved calendar' : 'Save calendar on this browser', exact: true,
    });
    const stage = async (page, name) => {
      const buffer = Buffer.from([
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:synthetic-current-calendar',
        'DTSTART;VALUE=DATE:20270311', 'SUMMARY:' + name, 'END:VEVENT', 'END:VCALENDAR', '',
      ].join('\r\n'));
      await picker(page).setInputFiles({ name: 'reviewed-local.ics', mimeType: 'text/calendar', buffer });
      await preview(page).getByText(name, { exact: false }).waitFor();
    };
    const empty = page => region(page).getByText('No calendar saved in this browser.', { exact: true });
    await empty(stale).waitFor();
    const writer = await calendarSaveContext.newPage();
    writer.setDefaultTimeout(8_000);
    await writer.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await writer.goto(origin);
    await empty(writer).waitFor();
    const requests = [];
    const observe = req => requests.push(req.method());
    stale.on('request', observe);
    writer.on('request', observe);

    await stale.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      const read = IDBObjectStore.prototype.get;
      const write = IDBObjectStore.prototype.put;
      window.calendarSaveTrace = { done: 0, writes: 0 };
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        const result = transaction.call(this, stores, mode, options);
        if (this.name === 'symind-calendar-import' && mode === 'readwrite') {
          result.addEventListener('complete', () => { window.calendarSaveTrace.done++; });
        }
        return result;
      };
      IDBObjectStore.prototype.get = function (key) {
        const request = read.call(this, key);
        if (this.transaction.db.name === 'symind-calendar-import' && this.transaction.mode === 'readwrite' &&
            key === 'snapshot' && window.lockBeforeCalendarRead) {
          window.lockBeforeCalendarRead = false;
          queueMicrotask(() => {
            const stillPending = request.readyState === 'pending';
            document.getElementById('owner-lock')?.click();
            window.calendarLockedBeforeResult = stillPending && document.getElementById('desk-nav')?.hidden === true &&
              document.getElementById('calendar-preview')?.hidden === true;
          });
        }
        return request;
      };
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name === 'symind-calendar-import' && key === 'snapshot') window.calendarSaveTrace.writes++;
        return write.call(this, value, key);
      };
    });
    const trace = () => stale.evaluate(() => window.calendarSaveTrace);
    const own = 'Synthetic pending calendar filename';
    const first = 'Synthetic first calendar saved elsewhere';
    const newer = 'Synthetic newer calendar with the same import time';
    const pending = 'Synthetic calendar interrupted by tab lock';
    const conflict = region(stale).getByText('The saved calendar changed in another tab. This tab did not save anything. ' +
      'Review the current saved copy and choose Save or Replace again.', { exact: true });
    const remains = async (name, attempted) => {
      await conflict.waitFor();
      await savedRows(stale).getByText(name, { exact: false }).waitFor();
      assert.equal(await savedRows(stale).getByText(own, { exact: false }).count(), 0);
      await preview(stale).getByText(own, { exact: false }).waitFor();
      assert.deepEqual(await picker(stale).evaluate(input => [...input.files].map(file => file.name)), ['reviewed-local.ics']);
      assert.equal(await save(stale, true).isEnabled(), true);
      assert.deepEqual(await trace(), { done: attempted, writes: 0 });
    };

    await stage(stale, own);
    await stage(writer, first);
    await save(writer, false).press('Enter');
    await savedRows(writer).getByText(first, { exact: false }).waitFor();
    const sameTime = await shown(writer).getAttribute('datetime');
    assert.equal(sameTime, '2027-03-10T09:00:00.000Z');
    await empty(stale).waitFor();
    await save(stale, false).press('Enter');
    await remains(first, 1);

    await stage(writer, newer);
    await save(writer, true).press('Enter');
    await savedRows(writer).getByText(newer, { exact: false }).waitFor();
    assert.equal(await shown(writer).getAttribute('datetime'), sameTime);
    assert.equal(await shown(stale).getAttribute('datetime'), sameTime);
    await savedRows(stale).getByText(first, { exact: false }).waitFor();
    await save(stale, true).press('Enter');
    await remains(newer, 2);

    await save(stale, true).press('Enter');
    await savedRows(stale).getByText(own, { exact: false }).waitFor();
    assert.equal(await preview(stale).getByRole('listitem').count(), 0);
    assert.equal(await picker(stale).inputValue(), '');
    assert.deepEqual(await trace(), { done: 3, writes: 1 });

    await stage(stale, pending);
    await stale.evaluate(() => { window.lockBeforeCalendarRead = true; });
    await save(stale, true).press('Enter');
    // This operation must open IndexedDB before reaching the hook. Keyboard
    // dispatch is not evidence that the pending read or the tab lock started.
    await stale.getByText('This tab is locked locally.', { exact: false }).waitFor();
    assert.equal(await stale.evaluate(() => window.calendarLockedBeforeResult), true,
      'The actual tab lock must synchronously clear the owner view before the calendar read result.');
    await assertOwnerPresentationCleared(stale);
    await stale.waitForFunction(() => window.calendarSaveTrace.done === 4);
    assert.deepEqual(await trace(), { done: 4, writes: 1 });
    assert.equal(await stale.locator('#calendar-storage-status').textContent(), '');
    assert.deepEqual(requests, [], 'Preview, conflicting saves, explicit reviewed retry and local lock must not send requests.');
    stale.off('request', observe);
    writer.off('request', observe);

    await stale.reload();
    await savedRows(stale).getByText(own, { exact: false }).waitFor();
    assert.equal(await savedRows(stale).getByText(pending, { exact: false }).count(), 0);
    console.log('Browser local calendar replacement: first-save and same-time stale conflicts, preserved preview, explicit retry and zero-write lock.');
  } finally {
    await calendarSaveContext.close();
  }

  const handoffContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });
  try {
    const offOrigin = [];
    await handoffContext.route('**/*', route => {
      const { origin: candidate } = new URL(route.request().url());
      if (candidate === origin) return route.continue();
      offOrigin.push(candidate);
      return route.abort();
    });
    const handoffPage = await handoffContext.newPage();
    handoffPage.setDefaultTimeout(8_000);
    await handoffPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await handoffPage.goto(origin);
    await handoffPage.getByText('Worker connected', { exact: true }).waitFor();
    await handoffPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await handoffPage.getByLabel('Owner access token').fill(token);
    const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
      const response = await handoffPage.waitForResponse(candidate =>
        candidate.url() === origin + path && candidate.request().method() === 'GET');
      assert.equal(response.status(), 200);
      assert.equal(await response.finished(), null);
    });
    await Promise.all([...startup, handoffPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);

    // Exercise a saved, repeated civil time through the actual offline planner.
    const foldBlock = 'Synthetic repeated-clock study block';
    const blockForm = handoffPage.getByRole('form', { name: 'Add a study block' });
    const next = handoffPage.getByRole('region', { name: 'Next study action', exact: true });
    const findFoldBlock = next.getByRole('button', { name: 'Find this study block', exact: true });
    const refreshNext = next.getByRole('button', { name: 'Refresh suggestion', exact: true });
    await blockForm.getByLabel('Block title').fill(foldBlock);
    await blockForm.getByLabel('Block date').fill('2027-11-07');
    await blockForm.getByLabel('Block start').fill('01:15');
    await blockForm.getByLabel('Block end').fill('01:45');
    await blockForm.getByRole('button', { name: 'Add study block', exact: true }).click();
    const savedFold = handoffPage.locator('#study-block-list')
      .getByText(`${foldBlock} · 2027-11-07 · 01:15–01:45`, { exact: true });
    await savedFold.waitFor();
    const timedSuggestionRequests = [];
    const trackSuggestionRequest = request => timedSuggestionRequests.push(request.url());
    handoffPage.on('request', trackSuggestionRequest);
    try {
      for (const instant of ['2027-11-07T08:30:00Z', '2027-11-07T09:30:00Z']) {
        await handoffPage.clock.setFixedTime(new Date(instant));
        await refreshNext.press('Enter');
        const reason = 'Review this saved time; exact timing could not be confirmed in this device’s time zone';
        await next.getByText(`${foldBlock} · ${reason}: 2027-11-07, 01:15–01:45.`, { exact: true }).waitFor();
        assert.equal(await next.getByRole('button', { name: 'Use time left in Focus timer', exact: true }).count(), 0);
        await findFoldBlock.press('Enter');
        await assertFocused(savedFold);
      }
      assert.deepEqual(timedSuggestionRequests, [], 'Reviewing an ambiguous local block must not request anything.');
    } finally {
      handoffPage.off('request', trackSuggestionRequest);
      await handoffPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
      await refreshNext.press('Enter');
    }

    const calendarRegion = browserPage => browserPage.getByRole('region', { name: 'Calendar files', exact: true });
    const handoffCalendar = calendarRegion(handoffPage);
    const manual = handoffPage.getByRole('form', { name: 'Add a manual deadline' });
    const title = manual.getByLabel('Title', { exact: true });
    const subject = manual.getByLabel('Subject (optional)', { exact: true });
    const due = manual.getByLabel('Due date', { exact: true });
    const add = manual.getByRole('button', { name: 'Add draft', exact: true });
    const draftRows = handoffPage.locator('#draft-groups');
    const saved = handoffPage.locator('#calendar-saved-items');
    const agenda = handoffPage.getByRole('region', { name: 'Saved calendar deadlines · next 7 days' });
    const agendaStatus = agenda.getByRole('status');
    const agendaItems = agenda.getByRole('list');
    const recheckDates = agenda.getByRole('button', { name: 'Recheck date window', exact: true });
    const weekly = handoffPage.getByRole('region', { name: 'Next 7 days', exact: true });
    const weeklyFileStatus = weekly.locator('#weekly-saved-file-status');
    const weeklyFile = day => weekly.locator('[data-saved-file-day="' + day + '"]');
    const weeklyDay = day => weekly.locator('section').filter({ has: handoffPage.locator('time[datetime="' + day + '"]') });
    const hours = handoffPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    await hours.getByLabel('Start time', { exact: true }).fill('14:00');
    await hours.getByLabel('End time', { exact: true }).fill('16:00');
    await hours.getByRole('button', { name: 'Save study hours', exact: true }).press('Enter');
    await handoffPage.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    const blocks = handoffPage.getByRole('form', { name: 'Add a study block', exact: true });
    const manualBlock = 'Synthetic manual study remains separate';
    await blocks.getByLabel('Block title', { exact: true }).fill(manualBlock);
    await blocks.getByLabel('Block date', { exact: true }).fill('2027-03-13');
    await blocks.getByLabel('Block start', { exact: true }).fill('14:00');
    await blocks.getByLabel('Block end', { exact: true }).fill('15:00');
    await blocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await weeklyDay('2027-03-13').getByText('Study block: 14:00–15:00 · ' + manualBlock, { exact: true }).waitFor();
    await weeklyDay('2027-03-13').getByText('Unallocated preferred time: 60 wall-clock minutes.', { exact: true }).waitFor();
    const slotButton = handoffPage.getByRole('button', { name: 'Find slot', exact: true });
    const slotStatus = handoffPage.locator('#study-slot-status');
    await slotButton.press('Enter');
    await handoffPage.getByRole('button', { name: 'Use these times', exact: true }).waitFor();
    const originalSlot = await slotStatus.textContent();
    const eligible = 'Synthetic all-day reading <literal>';
    const newer = 'Synthetic replaced all-day deadline';
    const latest = 'Synthetic copy in another tab';
    const selectUse = name => saved.getByRole('button', { name: 'Use in manual planner: ' + name, exact: true });
    const localFeed = title => Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VTODO', 'UID:all-day', 'DUE;VALUE=DATE:20270313', 'SUMMARY:' + title,
      'URL:https://example.test/calendar/local-only', 'END:VTODO',
      'BEGIN:VTODO', 'UID:timed', 'DUE:20270313T060000Z', 'SUMMARY:Synthetic timed task', 'END:VTODO',
      'BEGIN:VEVENT', 'UID:event', 'DTSTART;VALUE=DATE:20270313', 'SUMMARY:Synthetic regular event', 'END:VEVENT',
      'BEGIN:VTODO', 'UID:long', 'DUE;VALUE=DATE:20270313', 'SUMMARY:' + 'T'.repeat(161), 'END:VTODO',
      'END:VCALENDAR', '',
    ].join('\r\n'));
    const selectFile = (browserPage, text) => calendarRegion(browserPage).getByLabel('Choose a calendar export')
      .setInputFiles({ name: 'synthetic-calendar-handoff.ics', mimeType: 'text/calendar', buffer: localFeed(text) });
    const waitPreview = (browserPage, text) => browserPage.locator('#calendar-items')
      .getByText(text, { exact: false }).waitFor();
    const actions = [];
    const observe = request => actions.push(request.method());
    handoffPage.on('request', observe);
    await add.waitFor();
    await selectFile(handoffPage, eligible);
    await waitPreview(handoffPage, eligible);
    await agendaStatus.getByText('No saved calendar to show.', { exact: true }).waitFor();
    assert.equal(await weeklyFileStatus.textContent(), 'No saved calendar file. No saved-file deadline counts.');
    assert.equal(await weeklyFile('2027-03-13').isVisible(), false);
    assert.equal(await agendaItems.getByRole('listitem').count(), 0, 'An unsaved preview must not appear in Today.');
    assert.equal(await recheckDates.isDisabled(), true);
    assert.equal(await handoffPage.locator('#calendar-items').getByRole('button', { name: /Use in manual planner/ }).count(), 0);
    assert.equal(await title.inputValue(), '');
    await handoffPage.evaluate(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      window.weeklySavedFileIO = { opens: [], transactions: [], restore: () => {
        IDBFactory.prototype.open = open;
        IDBDatabase.prototype.transaction = transaction;
      } };
      IDBFactory.prototype.open = function (name, ...args) {
        window.weeklySavedFileIO.opens.push(name);
        return open.call(this, name, ...args);
      };
      IDBDatabase.prototype.transaction = function (names, mode, options) {
        window.weeklySavedFileIO.transactions.push([this.name, mode]);
        return transaction.call(this, names, mode, options);
      };
    });
    try {
      await handoffCalendar.getByRole('button', { name: 'Save calendar on this browser' }).click();
      await selectUse(eligible).waitFor();
      await weeklyFile('2027-03-12').getByText('Saved-file deadlines: 1.', { exact: true }).waitFor();
      assert.equal(await weeklyFile('2027-03-13').textContent(), 'Saved-file deadlines: 2.');
      assert.equal(await weeklyFile('2027-03-14').textContent(), 'Saved-file deadlines: 0.');
      assert.equal(await weeklyFileStatus.textContent(), 'Saved-file counts use the last-loaded copy in this tab.');
      assert.equal(await weekly.getByText(eligible, { exact: false }).count(), 0);
      assert.equal(await weeklyDay('2027-03-13').getByText('Study block: 14:00–15:00 · ' + manualBlock, { exact: true }).count(), 1);
      assert.equal(await weeklyDay('2027-03-13').getByText('Unallocated preferred time: 60 wall-clock minutes.',
        { exact: true }).count(), 1);
      await slotButton.press('Enter');
      assert.equal(await slotStatus.textContent(), originalSlot);
      const receipt = await handoffPage.evaluate(() => {
        const { opens, transactions } = window.weeklySavedFileIO;
        return { opens, transactions };
      });
      assert.deepEqual(receipt, {
        opens: ['symind-calendar-import'], transactions: [['symind-calendar-import', 'readwrite']],
      }, 'Weekly counts must reuse the existing saved-file write result without extra opens or reads.');
    } finally {
      await handoffPage.evaluate(() => { window.weeklySavedFileIO.restore(); delete window.weeklySavedFileIO; });
    }
    assert.equal(await saved.getByRole('listitem').count(), 4);
    assert.equal(await saved.getByRole('button', { name: /Use in manual planner/ }).count(), 1);
    await agendaItems.getByText(eligible + ' · Due 2027-03-13 (all day)', { exact: true }).waitFor();
    assert.equal(await agendaItems.getByRole('listitem').count(), 3);
    assert.equal(await agendaItems.getByRole('listitem').first().textContent(), 'Synthetic timed task · Due 2027-03-12 22:00');
    assert.equal(await agendaItems.getByText('Synthetic regular event', { exact: false }).count(), 0);
    assert.equal(await agendaItems.locator('literal, a').count(), 0, 'Today must render literal titles and not expose source URLs.');
    assert.equal(await draftRows.getByText(eligible, { exact: false }).count(), 0);
    assert.equal(await agenda.getByRole('link', { name: 'Open calendar files', exact: true }).getAttribute('href'), '#calendar-preview');
    assert.ok(await agenda.locator('time').getAttribute('datetime'));

    await handoffPage.evaluate(() => {
      const real = IDBFactory.prototype.open;
      window.agendaRecheckStorage = { opens: 0, restore: () => { IDBFactory.prototype.open = real; } };
      IDBFactory.prototype.open = function (...args) {
        window.agendaRecheckStorage.opens++;
        return real.apply(this, args);
      };
    });
    try {
      await handoffPage.clock.setFixedTime(new Date('2027-03-14T12:01:00Z'));
      await recheckDates.press('Enter');
      await agendaStatus.getByText('No saved calendar deadlines from 2027-03-14 through 2027-03-20.', { exact: true }).waitFor();
      assert.equal(await agendaItems.getByRole('listitem').count(), 0);
      await assertFocused(recheckDates);
      await handoffPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
      await recheckDates.press('Enter');
      await agendaItems.getByText(eligible + ' · Due 2027-03-13 (all day)', { exact: true }).waitFor();
      assert.equal(await handoffPage.evaluate(() => window.agendaRecheckStorage.opens), 0);
    } finally {
      await handoffPage.evaluate(() => { window.agendaRecheckStorage.restore(); delete window.agendaRecheckStorage; });
    }

    // Hold delivery of the committed synthetic planner write so the normal
    // app stays busy while a same-tab Calendar action is genuinely attempted.
    await handoffPage.evaluate(() => {
      const native = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (stores, mode, options) {
        const real = native.call(this, stores, mode, options);
        if (this.name !== 'symind-browser-drafts' || mode !== 'readwrite') return real;
        IDBDatabase.prototype.transaction = native;
        const held = { objectStore: real.objectStore.bind(real), abort: real.abort.bind(real) };
        real.oncomplete = () => { window.releasePlannerHandoffSave = () => held.oncomplete?.(); };
        real.onabort = () => held.onabort?.();
        return held;
      };
    });
    await title.fill('Synthetic pending manual write');
    await add.click();
    await handoffPage.waitForFunction(() => typeof window.releasePlannerHandoffSave === 'function');
    try {
      await selectUse(eligible).press('Enter');
      await handoffCalendar.getByText('The manual planner is not ready to accept this deadline. Nothing was changed.',
        { exact: true }).waitFor();
      assert.equal(await title.inputValue(), 'Synthetic pending manual write');
    } finally {
      await handoffPage.evaluate(() => { window.releasePlannerHandoffSave(); delete window.releasePlannerHandoffSave; });
    }
    await draftRows.getByText('Synthetic pending manual write · Due 2027-03-10', { exact: true }).waitFor();

    await subject.fill('Synthetic subject already typed');
    await selectUse(eligible).press('Enter');
    await handoffCalendar.getByText('Your manual planner already has unfinished input. Nothing was changed.',
      { exact: true }).waitFor();
    assert.equal(await subject.inputValue(), 'Synthetic subject already typed');
    assert.equal(await title.inputValue(), '');
    assert.equal(await due.inputValue(), '2027-03-10');
    await subject.fill('');
    const detachedSource = await selectUse(eligible).elementHandle();
    await selectUse(eligible).press('Enter');
    await handoffCalendar.getByText('Title and date copied. No draft has been saved.', { exact: true }).waitFor();
    await assertFocused(title);
    assert.equal(await title.inputValue(), eligible);
    assert.equal(await subject.inputValue(), '');
    assert.equal(await due.inputValue(), '2027-03-13');
    assert.equal(await draftRows.locator('li').count(), 1);
    await add.press('Enter');
    const manualItem = draftRows.getByRole('listitem').filter({ hasText: eligible + ' · Due 2027-03-13' });
    await manualItem.waitFor();
    assert.equal(await manualItem.getByRole('link').count(), 0);
    assert.equal(await manualItem.locator('literal').count(), 0);
    const subjectOnly = weekly.getByLabel('Manual deadlines by subject', { exact: true });
    await subjectOnly.selectOption('unassigned');
    assert.equal(await weeklyFile('2027-03-13').textContent(), 'Saved-file deadlines: 2.');
    assert.equal(await weeklyDay('2027-03-13').getByText('Unallocated preferred time: 60 wall-clock minutes.',
      { exact: true }).count(), 1);
    await subjectOnly.selectOption('all');
    await selectUse(eligible).waitFor();

    await selectFile(handoffPage, newer);
    await waitPreview(handoffPage, newer);
    await handoffCalendar.getByRole('button', { name: 'Replace saved calendar' }).click();
    await selectUse(newer).waitFor();
    await agendaItems.getByText(newer + ' · Due 2027-03-13 (all day)', { exact: true }).waitFor();
    assert.equal(await agendaItems.getByText(eligible, { exact: false }).count(), 0);
    await detachedSource.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    assert.equal(await title.inputValue(), '');
    assert.equal(await due.inputValue(), '2027-03-10');

    const other = await handoffContext.newPage();
    const rereview = handoffCalendar.getByRole('button', { name: 'Review saved calendar again', exact: true });
    const storedTime = handoffCalendar.locator('#calendar-saved-meta time');
    const savedAt = await storedTime.getAttribute('datetime');
    const pendingFile = handoffCalendar.getByLabel('Choose a calendar export', { exact: true });
    const pendingPreview = 'Synthetic preview remains separate from saved calendar review';
    const dirtyTitle = 'Synthetic unsent planner text preserved during calendar review';
    assert.equal(await rereview.isVisible(), false);
    const oldUse = await selectUse(newer).elementHandle();
    try {
      await other.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
      await other.goto(origin);
      const there = calendarRegion(other);
      await there.getByRole('button', { name: 'Use in manual planner: ' + newer, exact: true }).waitFor();
      await selectFile(other, latest);
      await waitPreview(other, latest);
      await there.getByRole('button', { name: 'Replace saved calendar' }).click();
      await there.getByRole('button', { name: 'Use in manual planner: ' + latest, exact: true }).waitFor();
      assert.equal(await there.locator('#calendar-saved-meta time').getAttribute('datetime'), savedAt);
      await handoffPage.bringToFront();
      await selectFile(handoffPage, pendingPreview);
      await waitPreview(handoffPage, pendingPreview);
      await title.fill(dirtyTitle);
      const fileName = await pendingFile.inputValue();
      const previewText = await handoffCalendar.locator('#calendar-items').textContent();
      const trace = await handoffPage.evaluateHandle(() => {
        const transaction = IDBDatabase.prototype.transaction;
        const get = IDBObjectStore.prototype.get;
        const records = new WeakMap();
        const calls = [];
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = transaction.apply(this, args);
          const record = { database: this.name, mode: tx.mode, keys: [] };
          records.set(tx, record);
          calls.push(record);
          return tx;
        };
        IDBObjectStore.prototype.get = function (key) {
          records.get(this.transaction)?.keys.push(key);
          return get.call(this, key);
        };
        return { calls: () => [...calls], reset: () => { calls.length = 0; }, restore: () => {
          IDBDatabase.prototype.transaction = transaction;
          IDBObjectStore.prototype.get = get;
        } };
      });
      const read = { database: 'symind-calendar-import', mode: 'readonly', keys: ['snapshot'] };
      const ops = () => trace.evaluate(probe => probe.calls());
      const stillDirty = async () => {
        assert.equal(await title.inputValue(), dirtyTitle);
        assert.equal(await due.inputValue(), '2027-03-10');
        assert.equal(await pendingFile.inputValue(), fileName);
        assert.equal(await handoffCalendar.locator('#calendar-items').textContent(), previewText);
      };
      const changed = 'The saved calendar changed. Review it again before copying a deadline. Nothing was copied.';
      try {
        await selectUse(newer).press('Enter');
        await handoffCalendar.getByText(changed, { exact: true }).waitFor();
        await assertFocused(rereview);
        await stillDirty();
        await agendaStatus.getByText('This tab could not verify the saved calendar. Review Calendar files.', { exact: true }).waitFor();
        assert.equal(await weeklyFileStatus.textContent(), 'This tab could not verify saved-file deadline counts.');
        assert.equal(await weeklyFile('2027-03-13').textContent(), '');
        assert.equal(await weeklyFile('2027-03-13').isVisible(), false);
        assert.equal(await agendaItems.getByRole('listitem').count(), 0);
        assert.equal(await recheckDates.isDisabled(), true);
        assert.equal(await saved.getByRole('listitem').count(), 0);
        assert.equal(await handoffCalendar.getByRole('button', { name: 'Replace saved calendar', exact: true }).isDisabled(), true);
        assert.equal(await handoffCalendar.getByRole('button', { name: 'Remove saved calendar', exact: true }).isDisabled(), true);
        assert.equal(await oldUse.evaluate(el => el.isConnected), false);
        await oldUse.dispatchEvent('click');
        assert.deepEqual(await ops(), [read]);

        await rereview.press('Enter');
        await handoffCalendar.getByText('Saved calendar reviewed. Nothing was copied or changed.', { exact: true }).waitFor();
        await assertFocused(handoffCalendar.locator('#calendar-storage-status'));
        await selectUse(latest).waitFor();
        assert.equal(await selectUse(newer).count(), 0);
        assert.equal(await rereview.isVisible(), false);
        await agendaItems.getByText(latest + ' · Due 2027-03-13 (all day)', { exact: true }).waitFor();
        assert.equal(await weeklyFile('2027-03-13').textContent(), 'Saved-file deadlines: 2.');
        assert.deepEqual(await ops(), [read, read]);
        await stillDirty();

        await other.bringToFront();
        await there.getByRole('button', { name: 'Remove saved calendar', exact: true }).press('Enter');
        await there.getByRole('button', { name: 'Confirm removal', exact: true }).press('Enter');
        await there.getByText('Saved calendar removed.', { exact: true }).waitFor();
        await other.getByRole('region', { name: 'Saved calendar deadlines · next 7 days' })
          .getByText('No saved calendar to show.', { exact: true }).waitFor();
        assert.equal(await other.locator('#weekly-saved-file-status').textContent(),
          'No saved calendar file. No saved-file deadline counts.');
        assert.equal(await other.locator('#weekly-agenda-days [data-saved-file-day]:not([hidden])').count(), 0);
        await handoffPage.bringToFront();
        await selectUse(latest).press('Enter');
        await handoffCalendar.getByText(changed, { exact: true }).waitFor();
        await rereview.waitFor();
        await stillDirty();
        assert.deepEqual(await ops(), [read, read, read]);
        await rereview.press('Enter');
        await handoffCalendar.getByText('No saved calendar remains in this browser. Nothing was copied or changed.',
          { exact: true }).waitFor();
        await agendaStatus.getByText('No saved calendar to show.', { exact: true }).waitFor();
        assert.equal(await weeklyFileStatus.textContent(), 'No saved calendar file. No saved-file deadline counts.');
        assert.equal(await saved.getByRole('listitem').count(), 0);
        assert.equal(await rereview.isVisible(), false);
        await stillDirty();
        assert.deepEqual(await ops(), [read, read, read, read]);

        // Separately seed another stale review with normal user actions.
        await handoffCalendar.getByRole('button', { name: 'Save calendar on this browser', exact: true }).press('Enter');
        await selectUse(pendingPreview).waitFor();
        await other.bringToFront();
        await other.reload();
        await there.getByRole('button', { name: 'Use in manual planner: ' + pendingPreview, exact: true }).waitFor();
        await there.getByRole('button', { name: 'Remove saved calendar', exact: true }).press('Enter');
        await there.getByRole('button', { name: 'Confirm removal', exact: true }).press('Enter');
        await there.getByText('Saved calendar removed.', { exact: true }).waitFor();
        await handoffPage.bringToFront();
        await trace.evaluate(probe => probe.reset());
        await selectUse(pendingPreview).press('Enter');
        await handoffCalendar.getByText(changed, { exact: true }).waitFor();
        assert.deepEqual(await ops(), [read]);

        // Hold the actual next readonly open so Lock and a duplicate action
        // happen before a real result can settle.
        await handoffPage.evaluate(() => {
          const open = IDBFactory.prototype.open;
          IDBFactory.prototype.open = function (name, ...args) {
            const real = open.call(this, name, ...args);
            if (name !== 'symind-calendar-import') return real;
            IDBFactory.prototype.open = open;
            const held = {};
            real.onsuccess = () => {
              const db = real.result;
              const close = db.close.bind(db);
              db.close = () => { close(); window.syntheticCalendarReviewClosed = true; };
              held.result = db;
              window.releaseSavedCalendarReview = () => held.onsuccess?.();
            };
            real.onerror = () => held.onerror?.();
            return held;
          };
        });
        const heldControl = await rereview.elementHandle();
        try {
          await rereview.press('Enter');
          await handoffPage.waitForFunction(() => typeof window.releaseSavedCalendarReview === 'function');
          assert.equal(await rereview.isDisabled(), true);
          await heldControl.dispatchEvent('click');
          assert.deepEqual(await ops(), [read]);
          await handoffPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
          await assertOwnerPresentationCleared(handoffPage);
          await heldControl.dispatchEvent('click');
          await handoffPage.evaluate(() => window.releaseSavedCalendarReview());
          await handoffPage.waitForFunction(() => window.syntheticCalendarReviewClosed === true);
          assert.deepEqual(await ops(), [read, read]);
          await assertOwnerPresentationCleared(handoffPage);
          assert.equal(await handoffPage.locator('#calendar-storage-status').textContent(), '');
          assert.equal(await handoffPage.locator('#calendar-review-saved').isVisible(), false);
          assert.equal(await handoffPage.locator('#draft-form [name=title]').inputValue(), '');
        } finally { await heldControl.dispose(); }
      } finally {
        await trace.evaluate(probe => probe.restore());
        await trace.dispose();
      }
    } finally {
      await oldUse.dispose();
      await other.close();
    }
    console.log('Browser calendar re-review: same-time replacement and removal, one explicit readonly key read each, separate previews and dirty input kept, duplicate/lock ignored.');
    assert.deepEqual(actions, [], 'Manual calendar handoff and explicit local Add must not use the network.');
    handoffPage.off('request', observe);

    // Prove no handoff into a planner whose storage cannot be opened.
    await handoffPage.addInitScript(() => {
      if (!new URLSearchParams(location.search).has('synthetic-planner-denied')) return;
      const original = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name === 'symind-browser-drafts') throw new DOMException('Synthetic storage denial', 'SecurityError');
        return original.call(this, name, ...args);
      };
    });
    await handoffPage.goto(origin + '?synthetic-planner-denied');
    await handoffCalendar.getByText('No calendar saved in this browser.', { exact: true }).waitFor();
    await handoffPage.getByText('Browser storage is unavailable. Drafts cannot be saved.', { exact: true }).waitFor();
    await selectFile(handoffPage, latest);
    await waitPreview(handoffPage, latest);
    await handoffCalendar.getByRole('button', { name: 'Save calendar on this browser' }).click();
    await selectUse(latest).press('Enter');
    await handoffCalendar.getByText('The manual planner is not ready to accept this deadline. Nothing was changed.',
      { exact: true }).waitFor();
    assert.equal(await title.inputValue(), '');

    // Hold real local source verification, sign out, then release it. The
    // stale result must neither prefill nor reopen owner presentation.
    await handoffPage.goto(origin);
    await manualItem.waitFor();
    await selectUse(latest).waitFor();
    await agendaItems.getByText(latest + ' · Due 2027-03-13 (all day)', { exact: true }).waitFor();
    await handoffPage.evaluate(() => {
      const original = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...args) {
        const real = original.call(this, name, ...args);
        if (name !== 'symind-calendar-import') return real;
        IDBFactory.prototype.open = original;
        const held = {};
        real.onsuccess = () => {
          const db = real.result;
          const close = db.close.bind(db);
          db.close = () => { close(); window.releasedHandoffReadClosed = true; };
          held.result = db;
          window.releaseCalendarHandoffRead = () => held.onsuccess?.();
        };
        real.onerror = () => held.onerror?.();
        return held;
      };
    });
    await selectUse(latest).press('Enter');
    await handoffPage.waitForFunction(() => typeof window.releaseCalendarHandoffRead === 'function');
    await handoffPage.getByRole('button', { name: 'Sign out', exact: true }).click();
    await handoffPage.getByText('Signed out.', { exact: true }).waitFor();
    await handoffPage.evaluate(() => window.releaseCalendarHandoffRead());
    await handoffPage.waitForFunction(() => window.releasedHandoffReadClosed === true);
    await assertOwnerPresentationCleared(handoffPage);
    assert.equal(await handoffPage.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await handoffPage.locator('#calendar-storage-status').textContent(), '');
    assert.deepEqual(offOrigin, []);
    console.log('Browser saved calendar handoff: supported manual copy, explicit Add, local busy/stale/locked guards and no transfer passed.');
    console.log('Browser saved calendar agenda: saved-only deadlines, local dates, recheck without IO, replacement and lock cleanup passed.');
    console.log('Browser weekly saved-file counts: source-save reuse, timezone grouping, unchanged manual time and slot, and mismatch/lock cleanup passed.');
  } finally {
    await handoffContext.close();
  }

  const deniedStorage = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const offOrigin = [];
    await deniedStorage.route('**/*', route => {
      const { origin: requestOrigin } = new URL(route.request().url());
      if (requestOrigin === origin) return route.continue();
      offOrigin.push(requestOrigin);
      return route.abort();
    });
    await deniedStorage.addInitScript(() => {
      const originalOpen = IDBFactory.prototype.open;
      const fixture = { mode: 'allow', opens: 0, staleCloses: 0, release: null };
      window.plannerStorageFixture = fixture;
      IDBFactory.prototype.open = function (name, ...args) {
        if (name !== 'symind-browser-drafts') return originalOpen.call(this, name, ...args);
        fixture.opens++;
        if (fixture.mode === 'deny') throw new DOMException('Synthetic storage denial', 'SecurityError');
        const real = originalOpen.call(this, name, ...args);
        if (fixture.mode !== 'hold') return real;
        // Open the actual existing database but hold delivery to this page
        // until after sign-out so we can verify the stale handle is closed.
        const held = {};
        real.onsuccess = () => {
          const db = real.result;
          const close = db.close.bind(db);
          db.close = () => { fixture.staleCloses++; close(); };
          held.result = db;
          fixture.release = () => held.onsuccess?.();
        };
        real.onerror = () => held.onerror?.();
        return held;
      };
    });
    const deniedPage = await deniedStorage.newPage();
    deniedPage.setDefaultTimeout(8_000);
    await deniedPage.clock.setFixedTime(new Date('2027-03-10T09:00:00Z'));
    await deniedPage.goto(origin);
    await deniedPage.getByText('Worker connected', { exact: true }).waitFor();
    await deniedPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    // Seed only disposable local IndexedDB, while the private planner is closed.
    await deniedPage.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('symind-browser-drafts', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('planner');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction('planner', 'readwrite');
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          const rows = tx.objectStore('planner');
          const otherDrafts = Array.from({ length: 199 }, (_, index) => ({
            id: 'capacity-draft-' + index, title: 'Synthetic capacity draft ' + index, subject: 'Synthetic other subject',
            dueDate: '2027-03-11', completed: index % 2 === 0, snoozedUntil: index % 2 === 0 ? null : '2027-03-16',
          }));
          rows.put([{ id: 'reopen-draft', title: 'Synthetic recovered deadline', subject: 'Synthetic local subject',
            dueDate: '2027-03-11', completed: false, snoozedUntil: null }, ...otherDrafts], 'drafts');
          rows.put({ start: '14:00', end: '17:00' }, 'study-hours');
          const otherBlocks = Array.from({ length: 99 }, (_, index) => ({
            id: 'capacity-block-' + index, title: 'Synthetic capacity block ' + index,
            day: new Date(Date.UTC(2027, 4, index + 1)).toISOString().slice(0, 10), start: '15:00', end: '16:00',
          }));
          rows.put([{ id: 'reopen-block', title: 'Synthetic recovered block', day: '2027-03-11',
            start: '15:00', end: '16:00' }, ...otherBlocks], 'study-blocks');
        });
      } finally { db.close(); }
      Object.assign(window.plannerStorageFixture, { mode: 'deny', opens: 0 });
    });
    const signIn = async () => {
      await deniedPage.getByLabel('Owner access token').fill(token);
      const startup = [canvasApi, goalApi, inboxApi, activityApi, todayApi].map(async path => {
        const response = await deniedPage.waitForResponse(candidate =>
          candidate.url() === origin + path && candidate.request().method() === 'GET');
        assert.equal(response.status(), 200);
        assert.equal(await response.finished(), null);
      });
      await Promise.all([...startup, deniedPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    };
    const unavailableSubjects = deniedPage.getByRole('region', { name: 'Subjects', exact: true });
    const subjectSummary = deniedPage.locator('#subjects-summary');
    const retry = deniedPage.getByRole('button', { name: 'Retry local planner storage' });
    const draftStatus = deniedPage.locator('#draft-status');
    const draftCapacity = deniedPage.locator('#draft-capacity');
    const blockCapacity = deniedPage.locator('#study-block-capacity');
    const opens = () => deniedPage.evaluate(() => window.plannerStorageFixture.opens);
    const setMode = mode => deniedPage.evaluate(next => { window.plannerStorageFixture.mode = next; }, mode);
    await signIn();
    await unavailableSubjects.getByText('Manual subjects could not be read from browser storage.', { exact: true }).waitFor();
    assert.equal(await subjectSummary.textContent(), '');
    assert.equal(await unavailableSubjects.getByRole('button').count(), 0);
    assert.equal(await draftCapacity.textContent(), 'Manual deadline count unavailable.');
    assert.equal(await blockCapacity.textContent(), 'Manual study block count unavailable.');
    assert.equal(await deniedPage.locator('#weekly-preferred-status').textContent(), 'Preferred time estimates are unavailable.');
    assert.equal(await deniedPage.locator('#weekly-preferred-refresh').isDisabled(), true);
    assert.equal(await opens(), 1);
    const retryRequests = [];
    const observe = request => retryRequests.push(request.method());
    deniedPage.on('request', observe);
    await retry.press('Enter');
    assert.equal(await opens(), 2);
    assert.equal(await draftStatus.textContent(), 'Browser storage is unavailable. Drafts cannot be saved.');
    assert.equal(await subjectSummary.textContent(), '');
    assert.equal(await unavailableSubjects.getByRole('button').count(), 0);
    assert.equal(await draftCapacity.textContent(), 'Manual deadline count unavailable.');
    assert.equal(await blockCapacity.textContent(), 'Manual study block count unavailable.');
    await setMode('allow');
    // Becoming visible or online must not start a background retry.
    await deniedPage.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    assert.equal(await opens(), 2);
    await retry.press('Enter');
    await deniedPage.locator('#draft-groups').getByText('Synthetic recovered deadline · Due 2027-03-11 · Synthetic local subject',
      { exact: true }).waitFor();
    await subjectSummary.getByRole('heading', { name: 'Subject: Synthetic local subject', exact: true }).waitFor();
    await deniedPage.locator('#study-block-list').getByText('Synthetic recovered block · 2027-03-11 · 15:00–16:00',
      { exact: true }).waitFor();
    await deniedPage.locator('#study-hours-clear:not([disabled])').waitFor();
    assert.equal(await deniedPage.locator('#study-hours-form [name=start]').inputValue(), '14:00');
    assert.equal(await deniedPage.locator('#study-hours-form [name=end]').inputValue(), '17:00');
    assert.equal(await opens(), 3);
    assert.equal(await retry.isVisible(), false);
    const subjectFilter = deniedPage.getByLabel('Filter by subject');
    await assertFocused(subjectFilter);
    const fullDrafts = 'Manual deadlines in this browser: 200 of 200 saved, including completed and snoozed. Last loaded count. Remove a draft to make room.';
    const fullBlocks = 'Manual study blocks in this browser: 100 of 100 saved. Last loaded count. Remove a block to make room.';
    assert.equal(await draftCapacity.textContent(), fullDrafts);
    assert.equal(await blockCapacity.textContent(), fullBlocks);
    await subjectFilter.selectOption('Synthetic local subject');
    assert.equal(await deniedPage.locator('#draft-groups li').count(), 1);
    assert.equal(await draftCapacity.textContent(), fullDrafts);

    const deadlineForm = deniedPage.getByRole('form', { name: 'Add a manual deadline' });
    await deadlineForm.getByLabel('Title', { exact: true }).fill('Synthetic over-capacity deadline');
    await deadlineForm.getByLabel('Due date', { exact: true }).fill('2027-03-11');
    await deadlineForm.getByRole('button', { name: 'Add draft' }).click();
    await deniedPage.getByText('The browser draft list is full. Remove a draft first.', { exact: true }).waitFor();
    assert.equal(await deadlineForm.getByLabel('Title', { exact: true }).inputValue(), 'Synthetic over-capacity deadline');
    assert.equal(await draftCapacity.textContent(), fullDrafts);
    deniedPage.once('dialog', dialog => dialog.accept());
    await deniedPage.getByRole('button', { name: 'Remove: Synthetic recovered deadline', exact: true }).click();
    await deniedPage.getByText('Draft removed from this browser.', { exact: true }).waitFor();
    assert.equal(await draftCapacity.textContent(),
      'Manual deadlines in this browser: 199 of 200 saved, including completed and snoozed. Last loaded count.');

    const blocksForm = deniedPage.getByRole('form', { name: 'Add a study block' });
    await blocksForm.getByLabel('Block title').fill('Synthetic over-capacity block');
    await blocksForm.getByLabel('Block date').fill('2027-03-11');
    await blocksForm.getByLabel('Block start').fill('13:00');
    await blocksForm.getByLabel('Block end').fill('14:00');
    await blocksForm.getByRole('button', { name: 'Add study block' }).click();
    await deniedPage.getByText('This browser’s study block list is full. Remove a block first.', { exact: true }).waitFor();
    assert.equal(await blocksForm.getByLabel('Block title').inputValue(), 'Synthetic over-capacity block');
    assert.equal(await blockCapacity.textContent(), fullBlocks);
    deniedPage.once('dialog', dialog => dialog.accept());
    await deniedPage.getByRole('button', {
      name: 'Remove study block: Synthetic recovered block · 2027-03-11 · 15:00–16:00', exact: true,
    }).click();
    await deniedPage.getByText('Study block removed from this browser.', { exact: true }).waitFor();
    assert.equal(await blockCapacity.textContent(),
      'Manual study blocks in this browser: 99 of 100 saved. Last loaded count.');
    assert.deepEqual(retryRequests, [], 'Local capacity checks and storage retry must not make network requests.');
    deniedPage.off('request', observe);

    await setMode('deny');
    await deniedPage.getByRole('button', { name: 'Sign out' }).click();
    await deniedPage.getByText('Signed out.', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(deniedPage);
    await signIn();
    await retry.waitFor();
    assert.equal(await opens(), 4);
    await setMode('hold');
    deniedPage.on('request', observe);
    await retry.press('Enter');
    await deniedPage.waitForFunction(() => typeof window.plannerStorageFixture.release === 'function');
    assert.equal(await retry.getAttribute('aria-disabled'), 'true');
    assert.equal(await draftCapacity.textContent(), 'Reading saved manual deadline count…');
    assert.equal(await blockCapacity.textContent(), 'Reading saved manual study block count…');
    await retry.dispatchEvent('click');
    assert.equal(await opens(), 5);
    assert.deepEqual(retryRequests, [], 'Pending and duplicate retry clicks must not make requests.');
    deniedPage.off('request', observe);
    await deniedPage.getByRole('button', { name: 'Sign out' }).click();
    await deniedPage.getByText('Signed out.', { exact: true }).waitFor();
    await deniedPage.evaluate(() => window.plannerStorageFixture.release());
    await deniedPage.waitForFunction(() => window.plannerStorageFixture.staleCloses === 1);
    await assertOwnerPresentationCleared(deniedPage);
    assert.equal(await retry.isVisible(), false);
    assert.equal(await subjectSummary.textContent(), '');
    assert.equal(await opens(), 5);
    assert.deepEqual(offOrigin, []);
    console.log('Browser local storage: retry, capacity counts and full writes, removals, and signed-out stale guard passed.');
  } finally {
    await deniedStorage.close();
  }
  const appearanceContext = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'light' });
  try {
    const themed = await appearanceContext.newPage();
    await themed.goto(origin);
    await themed.getByText('Worker connected', { exact: true }).waitFor();
    const appearance = themed.getByRole('button', { name: 'Appearance', exact: true });
    const options = themed.getByRole('group', { name: 'Theme for this tab', exact: true });
    const system = options.getByRole('radio', { name: 'System', exact: true });
    const light = options.getByRole('radio', { name: 'Light', exact: true });
    const dark = options.getByRole('radio', { name: 'Dark', exact: true });
    const owner = themed.locator('#planner');
    assert.equal(await owner.isVisible(), false);
    const expectTheme = async (effective, override) => {
      const expectedHint = effective === 'dark' ? '#12151b' : '#f3f4f6';
      // Native media query change events can follow the computed CSS update.
      await themed.waitForFunction(color => document.querySelector('meta[name="theme-color"]')?.content === color,
        expectedHint);
      const sample = await themed.evaluate(() => ({
        palette: getComputedStyle(document.body).backgroundColor,
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        override: document.documentElement.getAttribute('data-theme'),
        hint: document.querySelector('meta[name="theme-color"]').content,
        native: ['#draft-form input[type="date"]', '#study-block-filter'].map(selector => {
          const field = document.querySelector(selector);
          const style = getComputedStyle(field);
          return [style.colorScheme, style.backgroundColor, style.borderTopColor, field.matches(':enabled')];
        }),
      }));
      assert.equal(sample.palette, effective === 'dark' ? 'rgb(18, 21, 27)' : 'rgb(243, 244, 246)');
      assert.ok(sample.colorScheme.split(' ').includes(effective));
      assert.equal(sample.override, override);
      assert.equal(sample.hint, expectedHint);
      const channel = byte => {
        const unit = byte / 255;
        return unit <= .04045 ? unit / 12.92 : ((unit + .055) / 1.055) ** 2.4;
      };
      const luminance = value => value.match(/\d+/g).map(Number).map(channel)
        .reduce((sum, next, i) => sum + next * [.2126, .7152, .0722][i], 0);
      const ratio = (a, b) => {
        const [lo, hi] = [luminance(a), luminance(b)].sort((a, b) => a - b);
        return (hi + .05) / (lo + .05);
      };
      for (const [scheme, fill, border, enabled] of sample.native) {
        assert.equal(scheme, override ?? 'light dark');
        assert.equal(fill, effective === 'dark' ? 'rgb(35, 43, 55)' : 'rgb(244, 246, 249)');
        if (enabled) {
          assert.equal(border, effective === 'dark' ? 'rgb(137, 148, 165)' : 'rgb(104, 115, 134)');
          assert.ok(ratio(fill, border) >= 3 && ratio(sample.palette, border) >= 3);
        }
      }
    };
    await expectTheme('light', null);
    await themed.getByLabel('Owner access token').fill(token);
    await themed.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await themed.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await themed.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
      { exact: true }).waitFor();
    await themed.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
      { exact: true }).waitFor();
    await themed.locator('#study-hours-form fieldset:enabled').waitFor();
    await themed.locator('#draft-form input[type="date"]:enabled').waitFor();
    await themed.locator('#study-block-filter:enabled').waitFor();
    const io = await themed.evaluateHandle(() => {
      let count = 0;
      for (const [target, methods] of [
        [IDBFactory.prototype, ['open']], [IDBDatabase.prototype, ['transaction']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']],
      ]) for (const name of methods) {
        const original = target[name];
        target[name] = function (...args) { count++; return original.apply(this, args); };
      }
      return { count: () => count };
    });
    const requests = [];
    themed.on('request', event => requests.push(event.method()));
    const cookies = await appearanceContext.cookies();
    await themed.emulateMedia({ colorScheme: 'dark' });
    await expectTheme('dark', null);
    for (const width of [1360, 390, 320]) {
      await themed.setViewportSize({ width, height: 800 });
      await appearance.press('Enter');
      await system.waitFor();
      assert.equal(await appearance.getAttribute('aria-expanded'), 'true');
      assert.equal(await system.isChecked(), true);
      assert.equal(await options.getByText('Current: System (Dark)', { exact: true }).isVisible(), true);
      assert.equal(await appearance.evaluate(el => el.matches(':focus-visible')), true);
      const header = await themed.locator('.desk-topbar').evaluate(el => {
        const fits = node => {
          const { left, right } = node.getBoundingClientRect();
          return left >= 0 && right <= innerWidth && node.clientWidth >= node.scrollWidth;
        };
        return { height: el.getBoundingClientRect().height, viewportFit: document.documentElement.scrollWidth <= innerWidth,
          parts: ['#service-status', '.desk-owner-jump', '.desk-theme-button', '.desk-theme-options'].every(selector =>
            fits(document.querySelector(selector))) };
      });
      assert.deepEqual(header, { height: width === 1360 ? 67 : 58, viewportFit: true, parts: true });
      await system.press('Escape');
      assert.equal(await options.isVisible(), false);
      assert.equal(await appearance.getAttribute('aria-expanded'), 'false');
      await assertFocused(appearance);
    }
    const normalFont = await themed.evaluate(() => {
      const root = document.documentElement.style;
      const previous = root.fontSize;
      root.fontSize = '200%';
      return previous;
    });
    try {
      const topbar = themed.locator('.desk-topbar');
      const mobileDesk = themed.getByRole('navigation', { name: 'Study desk', exact: true });
      const ownerLink = topbar.getByRole('link', { name: 'Owner access', exact: true });
      const todayLink = mobileDesk.getByRole('link', { name: 'Today', exact: true });
      await themed.evaluate(() => document.fonts.ready);
      assert.equal(await topbar.evaluate(header => {
        const fits = node => {
          const { left, right } = node.getBoundingClientRect();
          return left >= 0 && right <= innerWidth && node.clientWidth >= node.scrollWidth;
        };
        const nav = document.getElementById('desk-nav');
        return innerWidth === 320 && getComputedStyle(document.documentElement).fontSize === '32px' &&
          [header, document.getElementById('service-status'), nav, ...nav.querySelectorAll('a')].every(fits);
      }), true, 'The enlarged compact header and navigation labels must wrap within the viewport.');

      await appearance.press('Enter');
      await themed.keyboard.press('Tab');
      await assertFocused(system);
      assert.equal(await options.isVisible(), true, 'Movement inside Appearance must not close it.');
      await themed.keyboard.press('Shift+Tab');
      await assertFocused(appearance);
      assert.equal(await options.isVisible(), true);
      await themed.keyboard.press('Tab');
      await assertFocused(system);
      await themed.keyboard.press('Tab');
      await assertFocused(todayLink);
      await options.waitFor({ state: 'hidden' });
      assert.equal(await appearance.getAttribute('aria-expanded'), 'false');
      assert.equal(await todayLink.evaluate(link => {
        const { left, right, top, bottom } = link.getBoundingClientRect();
        return link.matches(':focus-visible') &&
          link.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      }), true, 'The focused navigation link must not remain covered by the Appearance panel.');

      await themed.keyboard.press('Shift+Tab');
      await assertFocused(appearance);
      await themed.keyboard.press('Enter');
      await themed.keyboard.press('Shift+Tab');
      await assertFocused(ownerLink);
      await options.waitFor({ state: 'hidden' });
      assert.equal(await appearance.getAttribute('aria-expanded'), 'false');

      await appearance.click();
      await light.click();
      assert.equal(await light.isChecked(), true);
      assert.equal(await options.isVisible(), true, 'Clicking a radio inside Appearance must keep the panel open.');
      await system.click();
      assert.equal(await system.isChecked(), true);
      await system.press('Escape');
      await assertFocused(appearance);
      await options.waitFor({ state: 'hidden' });
    } finally {
      await themed.evaluate(value => { document.documentElement.style.fontSize = value; }, normalFont);
    }
    await appearance.press('Space');
    await system.press('ArrowRight');
    assert.equal(await light.isChecked(), true);
    await expectTheme('light', 'light');
    await themed.emulateMedia({ colorScheme: 'light' });
    await light.press('ArrowRight');
    assert.equal(await dark.isChecked(), true);
    await expectTheme('dark', 'dark');
    await themed.emulateMedia({ colorScheme: 'dark' });
    await themed.emulateMedia({ colorScheme: 'light' });
    await expectTheme('dark', 'dark');
    await dark.press('ArrowRight');
    assert.equal(await system.isChecked(), true);
    await expectTheme('light', null);
    await themed.emulateMedia({ colorScheme: 'dark' });
    await expectTheme('dark', null);
    assert.equal(await io.evaluate(probe => probe.count()), 0);
    await io.dispose();
    assert.deepEqual(requests, []);
    assert.deepEqual(await appearanceContext.cookies(), cookies);
    await system.press('ArrowRight');
    await expectTheme('light', 'light');
    await themed.reload();
    await appearance.waitFor();
    await expectTheme('dark', null);
    await appearance.press('Enter');
    assert.equal(await system.isChecked(), true);
    await system.press('Escape');
    await themed.locator('.desk-layout > .desk-owner').waitFor();
    await themed.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(themed);
    const lockedOwner = themed.locator('.desk-rail > .desk-owner');
    await lockedOwner.waitFor();
    const lockedToken = lockedOwner.getByLabel('Owner access token', { exact: true });
    await assertFocused(lockedToken);
    assert.equal(await lockedToken.inputValue(), '');
    console.log('Browser Appearance: system and explicit themes, mobile/desktop geometry, native radio keyboard, zero I/O, reload returns to system.');
  } finally {
    await appearanceContext.close();
  }
  const deskChecksContext = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC' });
  try {
    const deskPage = await deskChecksContext.newPage();
    deskPage.setDefaultTimeout(8_000);
    await deskPage.addInitScript(path => {
      const original = window.fetch;
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      const probe = { storage: 0, hold: false, release: null, released: false };
      window.deskChecksProbe = probe;
      IDBFactory.prototype.open = function (...args) { probe.storage++; return open.apply(this, args); };
      IDBDatabase.prototype.transaction = function (...args) { probe.storage++; return transaction.apply(this, args); };
      window.fetch = async (...args) => {
        const response = await original(...args);
        if (args[0] === path && probe.hold) {
          probe.hold = false;
          const json = response.json.bind(response);
          response.json = async () => {
            const value = await json();
            await new Promise(resolve => { probe.release = resolve; });
            probe.released = true;
            return value;
          };
        }
        return response;
      };
    }, activityApi);
    const requests = [], blocked = [];
    const scheduledAt = Date.parse('2027-03-12T12:00:00Z');
    const entries = ['quiet', 'updated', 'source_failed'].map((outcome, i) => ({
      outcome, scheduledAt: scheduledAt - i * 86_400_000, finishedAt: scheduledAt - i * 86_400_000 + 300_000,
    }));
    const rows = { status: 200, json: { entries } };
    const empty = { status: 200, json: { entries: [] } };
    let response = empty;
    await deskChecksContext.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname)) ||
          (method !== 'GET' && !(method === 'POST' && url.pathname === '/api/owner/login'))) {
        blocked.push([method, url.pathname]);
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) requests.push([method, url.pathname]);
      return url.pathname === activityApi ? route.fulfill(response) : route.continue();
    });
    await deskPage.goto(origin);
    await deskPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await deskPage.getByText('Worker connected', { exact: true }).waitFor();
    const card = deskPage.getByRole('region', { name: 'Recent Canvas checks', exact: true });
    const summaryItems = deskPage.locator('#desk-recent-checks-items');
    const summaryStatus = deskPage.locator('#desk-recent-checks-status');
    assert.equal(await card.count(), 0);
    assert.equal(await summaryItems.textContent(), '');
    assert.equal(requests.filter(([, path]) => path === activityApi).length, 0);

    const ownerReads = [canvasApi, goalApi, inboxApi, activityApi, todayApi];
    await deskPage.getByLabel('Owner access token').fill(token);
    const beforeSignIn = requests.length;
    const replies = ownerReads.map(path => deskPage.waitForResponse(reply => reply.url() === origin + path &&
      reply.request().method() === 'GET'));
    await deskPage.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    for (const reply of await Promise.all(replies)) assert.equal(await reply.finished(), null);
    await card.getByText('No scheduled Canvas checks yet.', { exact: true }).waitFor();
    await deskPage.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
      { exact: true }).waitFor();
    await deskPage.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
      { exact: true }).waitFor();
    await deskPage.locator('#study-hours-form fieldset:enabled').waitFor();
    assert.deepEqual(requests.slice(beforeSignIn).toSorted(),
      [['POST', '/api/owner/login'], ...ownerReads.map(path => ['GET', path])].toSorted());
    const storage = () => deskPage.evaluate(() => window.deskChecksProbe.storage);
    const initialStorage = await storage();
    const history = deskPage.getByRole('region', { name: 'Activity', exact: true });
    const refresh = history.getByRole('button', { name: 'Refresh activity', exact: true });
    const results = () => summaryItems.locator('li strong').allTextContents();
    const read = async (next, witness) => {
      response = next;
      const before = requests.length;
      const reply = deskPage.waitForResponse(r => r.url() === origin + activityApi && r.request().method() === 'GET');
      await refresh.press('Enter');
      assert.equal((await reply).status(), next.status);
      await witness();
      assert.deepEqual(requests.slice(before), [['GET', activityApi]]);
    };
    const noChange = 'No deadline changes';
    const updated = 'Deadline update added to Inbox';
    const present = () => card.getByText(updated, { exact: true }).waitFor();
    const unavailable = { status: 503, json: {} };
    await read(unavailable, () => card.getByText('Could not refresh. The last loaded history was empty.', { exact: true }).waitFor());
    assert.equal(await summaryItems.textContent(), '');
    await read(rows, present);
    assert.deepEqual(await results(), [noChange, updated]);
    assert.deepEqual(await summaryItems.locator('time').evaluateAll(times => times.map(time => time.dateTime)),
      entries.slice(0, 2).map(entry => new Date(entry.scheduledAt).toISOString()));
    assert.equal(await history.locator('#activity-items > li').count(), 3);
    assert.equal(await summaryStatus.textContent(), '');
    const beforeNavigation = requests.length;
    await deskPage.setViewportSize({ width: 320, height: 780 });
    await assertNarrowOwnerReflow(deskPage, [card, summaryItems]);
    await card.getByRole('link', { name: 'View all activity', exact: true }).press('Enter');
    await deskPage.waitForURL(url => url.hash === '#activity');
    await assertFocused(history);
    await history.getByLabel('Filter scheduled checks').selectOption('problems');
    assert.deepEqual(await results(), [noChange, updated]);
    assert.equal(await history.locator('#activity-items > li').count(), 1);
    assert.deepEqual(requests.slice(beforeNavigation), []);

    await read(unavailable, () => card.getByText('Could not refresh. Showing the last loaded checks.', { exact: true }).waitFor());
    assert.deepEqual(await results(), [noChange, updated]);
    await read({ status: 401, json: {} }, () =>
      card.getByText('Sign in again to see recent Canvas checks.', { exact: true }).waitFor());
    assert.equal(await summaryItems.textContent(), '');
    await read(unavailable, () => card.getByText('Could not load recent Canvas checks.', { exact: true }).waitFor());
    assert.equal(await summaryItems.textContent(), '');
    await read(rows, present);
    await deskPage.evaluate(() => { window.deskChecksProbe.hold = true; });
    const beforeHold = requests.length;
    await refresh.press('Enter');
    await deskPage.waitForFunction(() => typeof window.deskChecksProbe.release === 'function');
    assert.deepEqual(requests.slice(beforeHold), [['GET', activityApi]]);
    const beforeLock = requests.length;
    await deskPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await assertOwnerPresentationCleared(deskPage);
    await deskPage.evaluate(() => window.deskChecksProbe.release());
    await deskPage.waitForFunction(() => window.deskChecksProbe.released);
    assert.equal(await card.count(), 0);
    assert.equal(await summaryItems.textContent(), '');
    assert.equal(await summaryStatus.textContent(), '');
    assert.deepEqual(requests.slice(beforeLock), []);
    assert.deepEqual(blocked, []);
    assert.equal(await storage(), initialStorage);
    console.log('Browser Today Canvas history: bounded actual rows, native navigation, failure/401 and late-lock clearing, no new requests or storage.');
  } finally {
    await deskChecksContext.close();
  }

  const canvasTodayContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 780 },
  });
  try {
    const todayPage = await canvasTodayContext.newPage();
    todayPage.setDefaultTimeout(8_000);
    await todayPage.clock.install({ time: new Date('2027-03-12T08:00:00Z') });
    await todayPage.addInitScript(path => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      const fetchOriginal = window.fetch;
      const fixture = { storage: 0, hold: false, release: null, released: false };
      window.canvasTodayFixture = fixture;
      IDBFactory.prototype.open = function (...args) {
        fixture.storage++;
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        fixture.storage++;
        return transaction.apply(this, args);
      };
      window.fetch = async (...args) => {
        const response = await fetchOriginal(...args);
        if (args[0] === path && fixture.hold) {
          fixture.hold = false;
          // Let a response body already received by Chrome finish after the tab locks.
          const originalJSON = response.json.bind(response);
          response.json = async () => {
            const value = await originalJSON();
            await new Promise(resolve => { fixture.release = resolve; });
            fixture.released = true;
            return value;
          };
        }
        return response;
      };
    }, todayApi);
    const noSnapshot = 'Could not load Canvas deadlines.';
    const noNearby = 'No nearby Canvas deadlines in the latest sync.';
    const staleEmpty = 'Could not refresh Canvas deadlines. The last successful sync had no nearby deadlines; that may have changed.';
    const staleRows = 'Could not refresh Canvas deadlines. The list may be out of date.';
    const lastSuccess = Date.parse('2027-03-12T12:00:00Z');
    const empty = { state: 'current', schedule: 'armed', timeZone: 'UTC', lastSuccess, nextCheckAt: null, deadlines: [] };
    const title = 'Synthetic recovered Canvas deadline';
    const populated = { ...empty, deadlines: [{ title, due: { kind: 'date', value: '2027-03-13' }, sourceUrl: null }] };
    let response = { status: 503, json: {} };
    const requests = [];
    const blockedRequests = [];
    await canvasTodayContext.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname)) ||
        (method !== 'GET' && !(method === 'POST' && url.pathname === '/api/owner/login'))) {
        blockedRequests.push([method, url.pathname]);
        return route.abort();
      }
      if (url.pathname.startsWith('/api/')) requests.push([method, url.pathname]);
      if (url.pathname === todayApi) return route.fulfill(response);
      return route.continue();
    });
    await todayPage.goto(origin);
    await todayPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
    await todayPage.getByText('Worker connected', { exact: true }).waitFor();
    assert.deepEqual(requests.toSorted(), [['GET', '/api/health'], ['GET', '/api/owner/session']].toSorted());
    const waitForRead = async (path, status) => {
      const reply = await todayPage.waitForResponse(result =>
        result.url() === origin + path && result.request().method() === 'GET');
      assert.equal(reply.status(), status);
      assert.equal(await reply.finished(), null);
    };
    const signIn = async () => {
      await todayPage.getByLabel('Owner access token').fill(token);
      const before = requests.length;
      const paths = [canvasApi, goalApi, inboxApi, activityApi, todayApi];
      await Promise.all([
        ...paths.map(path => waitForRead(path, path === todayApi ? 503 : 200)),
        todayPage.getByRole('button', { name: 'Sign in', exact: true }).press('Enter'),
      ]);
      await todayPage.getByText(noSnapshot, { exact: true }).waitFor();
      assert.deepEqual(requests.slice(before).toSorted(),
        [['POST', '/api/owner/login'], ...paths.map(path => ['GET', path])].toSorted());
    };
    const region = todayPage.getByRole('region', { name: 'Canvas deadlines', exact: true });
    const freshness = todayPage.locator('#today-canvas-freshness');
    const list = todayPage.locator('#today-canvas-deadlines');
    const refresh = region.getByRole('button', { name: 'Refresh from Symind', exact: true });
    const waitStatus = value => region.getByText(value, { exact: true }).waitFor();
    const read = async (next, message, action = () => refresh.press('Enter'), paths = [todayApi]) => {
      response = next;
      const before = requests.length;
      await action();
      await waitStatus(message);
      assert.deepEqual(requests.slice(before).toSorted(), paths.map(path => ['GET', path]).toSorted());
    };
    await signIn();
    assert.equal(await freshness.textContent(), '');
    assert.equal(await list.locator('li').count(), 0);
    await todayPage.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
      { exact: true }).waitFor();
    await todayPage.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
      { exact: true }).waitFor();
    await todayPage.locator('#study-hours-form fieldset:enabled').waitFor();
    const getStorage = () => todayPage.evaluate(() => window.canvasTodayFixture.storage);
    const duplicate = 'Synthetic Canvas study planning';
    const syntheticSource = 'https://example.invalid/canvas-synthetic-slot';
    const studyRows = { status: 200, json: { ...empty, deadlines: [
      { title: duplicate, due: { kind: 'date', value: '2027-03-12' }, sourceUrl: `${syntheticSource}-first` },
      { title: duplicate, due: { kind: 'date', value: '2027-03-13' }, sourceUrl: `${syntheticSource}-second` },
      { title: 'Synthetic timed source', due: { kind: 'instant', value: '2027-03-12T09:40:01Z' }, sourceUrl: syntheticSource },
      { title: 'Synthetic timed source', due: { kind: 'instant', value: '2027-03-12T09:40:00Z' }, sourceUrl: `${syntheticSource}-equal` },
      { title: 'Synthetic date without source', due: { kind: 'date', value: '2027-03-13' }, sourceUrl: null },
    ] } };
    await read(studyRows, 'Deadlines from the last successful Canvas sync.');
    const previewNamed = date => ({ name: `Preview study time: ${duplicate} · Due ${date}`, exact: true });
    const rowFor = date => list.locator('li').filter({ has: todayPage.getByRole('button', previewNamed(date)) });
    const firstRow = rowFor('2027-03-12');
    const secondRow = rowFor('2027-03-13');
    const firstPreview = firstRow.getByRole('button', previewNamed('2027-03-12'));
    const secondPreview = secondRow.getByRole('button', previewNamed('2027-03-13'));
    const firstResult = firstRow.locator('[data-canvas-study-status]');
    const secondResult = secondRow.locator('[data-canvas-study-status]');
    const timedNamed = instant => ({ name: `Preview study time: Synthetic timed source · Due ${instant}`, exact: true });
    const timed = timedNamed('2027-03-12T09:40:01Z');
    const equal = timedNamed('2027-03-12T09:40:00Z');
    const timedRow = list.locator('li').filter({ has: todayPage.getByRole('button', timed) });
    const equalRow = list.locator('li').filter({ has: todayPage.getByRole('button', equal) });
    const timedPreview = timedRow.getByRole('button', timed);
    const equalPreview = equalRow.getByRole('button', equal);
    const timedResult = timedRow.locator('[data-canvas-study-status]');
    const equalResult = equalRow.locator('[data-canvas-study-status]');
    assert.equal(await list.locator('[data-canvas-study-preview]').count(), 4);
    assert.equal(await timedRow.getByRole('link', { name: 'Open in Canvas' }).getAttribute('href'), syntheticSource);
    assert.equal(await equalRow.getByRole('link', { name: 'Open in Canvas' }).getAttribute('href'), `${syntheticSource}-equal`);
    assert.equal(await firstRow.count(), 1);
    assert.equal(await secondRow.count(), 1);
    assert.equal(await firstRow.getByRole('link', { name: 'Open in Canvas' }).getAttribute('href'), `${syntheticSource}-first`);
    assert.equal(await secondRow.getByRole('link', { name: 'Open in Canvas' }).getAttribute('href'), `${syntheticSource}-second`);
    const beforeUnavailable = await getStorage();
    const beforeUnavailableRequests = requests.length;
    await secondPreview.press('Enter');
    assert.match(await secondResult.textContent(), /^Load saved study hours and manual blocks/);
    assert.equal(await getStorage(), beforeUnavailable);
    assert.equal(requests.length, beforeUnavailableRequests);

    const hours = todayPage.getByRole('form', { name: 'Preferred study hours', exact: true });
    const from = hours.getByLabel('Start time', { exact: true });
    const to = hours.getByLabel('End time', { exact: true });
    const saveHours = hours.getByRole('button', { name: 'Save study hours', exact: true });
    await from.fill('09:00');
    await to.fill('11:00');
    await saveHours.press('Enter');
    await todayPage.getByText('Preferred study hours saved in this browser.', { exact: true }).waitFor();
    assert.equal(await secondResult.textContent(), '', 'A new local hours snapshot clears any old estimate.');
    const blocks = todayPage.getByRole('form', { name: 'Add a study block', exact: true });
    await blocks.getByLabel('Block title', { exact: true }).fill('Synthetic busy time for Canvas');
    await blocks.getByLabel('Block date', { exact: true }).fill('2027-03-12');
    await blocks.getByLabel('Block start', { exact: true }).fill('09:00');
    await blocks.getByLabel('Block end', { exact: true }).fill('09:15');
    await blocks.getByRole('button', { name: 'Add study block', exact: true }).press('Enter');
    await todayPage.locator('#study-block-status').getByText('Study block saved in this browser.', { exact: true }).waitFor();
    const draft = todayPage.locator('#draft-form input[name="title"]');
    await draft.fill('Synthetic manual draft stays untouched');
    const beforePreviewStorage = await getStorage();
    const beforePreviewRequests = requests.length;
    await canvasTodayContext.setOffline(true);
    await todayPage.getByText('Browser offline', { exact: true }).waitFor();
    await secondPreview.press('Enter');
    await assertFocused(secondPreview);
    const stageFromSecond = secondRow.getByRole('button', { name: 'Copy title and time to block draft', exact: true });
    const studyDraftFields = ['Block title', 'Block date', 'Block start', 'Block end'].map(name => blocks.getByLabel(name, { exact: true }));
    const studyDraftValues = () => Promise.all(studyDraftFields.map(n => n.inputValue()));
    const blankBlock = await studyDraftValues();
    const retiredStage = await stageFromSecond.elementHandle();
    assert.ok(retiredStage);
    await todayPage.keyboard.press('Tab');
    await assertFocused(stageFromSecond);
    assert.match(await secondResult.textContent(), /2027-03-12 · 09:15–09:40 local time, before Canvas due date 2027-03-13/);
    assert.match(await secondResult.textContent(), /Other calendars are not checked\. Nothing was saved\./);
    assert.equal(await firstResult.textContent(), '');
    assert.equal(await firstRow.getByRole('button', { name: 'Copy title and time to block draft', exact: true }).count(), 0);
    await stageFromSecond.dispatchEvent('click');
    assert.deepEqual(await studyDraftValues(), blankBlock, 'A synthetic click may not stage a private draft.');
    await todayPage.clock.setSystemTime(new Date('2027-03-12T09:16:01Z'));
    await stageFromSecond.press('Enter');
    assert.match(await secondResult.textContent(), /^The study time changed/);
    await assertFocused(secondPreview);
    assert.equal(await stageFromSecond.count(), 0);
    assert.deepEqual(await studyDraftValues(), blankBlock);
    await todayPage.clock.setSystemTime(new Date('2027-03-12T08:01:00Z'));
    await secondPreview.press('Enter');
    await studyDraftFields[0].fill('Synthetic unsent block draft');
    const dirtyBlock = await studyDraftValues();
    await stageFromSecond.press('Enter');
    await secondRow.getByText('Finish or clear your current study block draft before copying. Nothing was changed.',
      { exact: true }).waitFor();
    assert.deepEqual(await studyDraftValues(), dirtyBlock);
    await studyDraftFields[0].fill(blankBlock[0]);
    await stageFromSecond.press('Enter');
    await secondRow.getByText('Title and time copied to the blank study block form. Nothing was added.',
      { exact: true }).waitFor();
    assert.deepEqual(await studyDraftValues(), [duplicate, '2027-03-12', '09:15', '09:40']);
    await assertFocused(studyDraftFields[0]);
    assert.equal(await stageFromSecond.count(), 0);
    assert.equal(await todayPage.locator('#study-block-list li').count(), 1);
    for (const [index, field] of studyDraftFields.entries()) await field.fill(blankBlock[index]);
    await firstPreview.press('Enter');
    assert.match(await firstResult.textContent(), /^No 25-minute study time fits/);
    assert.equal(await secondResult.textContent(), '');
    await timedPreview.press('Enter');
    await assertFocused(timedPreview);
    assert.match(await timedResult.textContent(), /2027-03-12 · 09:15–09:40 local time, before Canvas due time 2027-03-12T09:40:01Z/);
    assert.match(await timedResult.textContent(), /Other calendars are not checked\. Nothing was saved\./);
    await assertNarrowOwnerReflow(todayPage, [region, timedRow]);
    assert.equal(await equalResult.textContent(), '');
    await equalPreview.press('Enter');
    assert.match(await equalResult.textContent(), /^No 25-minute study time fits.*09:40:00Z/);
    assert.equal(await timedResult.textContent(), '');
    await timedPreview.press('Enter');
    await todayPage.clock.setSystemTime(new Date('2027-03-12T09:40:02Z'));
    await firstPreview.focus();
    assert.equal(await timedResult.textContent(), '', 'Exact timed Canvas cutoff clears the receipt without waiting for midnight.');
    await timedPreview.press('Enter');
    assert.match(await timedResult.textContent(), /^No 25-minute study time fits.*09:40:01Z/);
    await secondPreview.press('Enter');
    await todayPage.clock.setSystemTime(new Date('2027-03-13T00:00:02Z'));
    await firstPreview.focus();
    assert.equal(await secondResult.textContent(), '', 'A local calendar-day change clears the old preview.');
    await secondPreview.press('Enter');
    assert.match(await secondResult.textContent(), /^No 25-minute study time fits/);
    assert.equal(await draft.inputValue(), 'Synthetic manual draft stays untouched');
    assert.equal(await todayPage.locator('#study-block-list li').count(), 1);
    await assertNarrowOwnerReflow(todayPage, [region, secondRow]);
    assert.equal(await getStorage(), beforePreviewStorage);
    assert.equal(requests.length, beforePreviewRequests);
    await draft.fill('');
    await canvasTodayContext.setOffline(false);
    await todayPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    assert.equal(requests.length, beforePreviewRequests);

    await todayPage.clock.setSystemTime(new Date('2027-03-12T08:04:00Z'));
    const weeklyRows = { ...studyRows, json: { ...studyRows.json, deadlines: [...studyRows.json.deadlines,
      ...[1, 2, 3, 4].map(index => ({ title: 'Synthetic weekly candidate ' + index,
        due: { kind: 'date', value: '2027-03-13' }, sourceUrl: `${syntheticSource}-weekly-${index}` })),
    ] } };
    await read(weeklyRows, 'Deadlines from the last successful Canvas sync.');
    const weekRegion = region.getByRole('region', { name: 'Canvas study week preview', exact: true });
    const previewWeek = weekRegion.getByRole('button', { name: 'Preview Canvas study week', exact: true });
    const weeklySuggestions = weekRegion.getByRole('list', { name: 'Canvas weekly study suggestions', exact: true });
    const getWeeklyRows = () => weeklySuggestions.getByRole('listitem');
    const beforeWeek = { requests: requests.length, storage: await getStorage() };
    await canvasTodayContext.setOffline(true);
    await todayPage.getByText('Browser offline', { exact: true }).waitFor();
    await previewWeek.dispatchEvent('click');
    assert.equal(await weeklySuggestions.isVisible(), false);
    await previewWeek.press('Enter');
    await assertFocused(previewWeek);
    const weeklyStatus = weekRegion.getByRole('status');
    assert.match(await weeklyStatus.textContent(), /^4 of 5 Canvas deadlines fit.*UTC.*Other calendars are not checked\. Nothing was saved\./);
    assert.equal(await getWeeklyRows().count(), 5);
    assert.match(await getWeeklyRows().nth(0).textContent(), /09:40:00Z \(UTC\).*No 25-minute slot before its due time/);
    assert.match(await getWeeklyRows().nth(1).textContent(), /09:40:01Z \(UTC\).*09:15–09:40 local time/);
    assert.match(await getWeeklyRows().nth(2).textContent(), /09:40–10:05 local time/);
    assert.match(await getWeeklyRows().nth(3).textContent(), /10:05–10:30 local time/);
    assert.match(await getWeeklyRows().nth(4).textContent(), /10:30–10:55 local time/);
    assert.deepEqual(await weeklySuggestions.getByRole('link').evaluateAll(links => links.map(link => link.href)),
      [`${syntheticSource}-equal`, syntheticSource, `${syntheticSource}-second`, ...[1, 2].map(i => `${syntheticSource}-weekly-${i}`)]);
    await assertNarrowOwnerReflow(todayPage, [region, weekRegion, weeklySuggestions]);
    const firstWeekSource = getWeeklyRows().first().getByRole('link');
    await firstWeekSource.focus();
    await assertFocused(firstWeekSource);
    // The clock crosses the first scheduled start without changing the date,
    // focus or inputs. An automatic repaint must retire, not replan.
    await todayPage.clock.fastForward(71 * 60_000);
    await weeklySuggestions.waitFor({ state: 'hidden' });
    assert.equal(await weeklyStatus.textContent(), '');
    await assertFocused(previewWeek);
    await previewWeek.press('Enter');
    assert.match(await weeklyStatus.textContent(), /^3 of 5 Canvas deadlines fit/);
    assert.match(await getWeeklyRows().nth(1).textContent(), /09:40:01Z \(UTC\).*No 25-minute slot before its due time/);
    assert.match(await getWeeklyRows().nth(2).textContent(), /09:16–09:41 local time/);
    assert.doesNotMatch(await weeklySuggestions.textContent(), /09:15–09:40/);
    await todayPage.getByText('No open, unsnoozed manual deadlines are due later in these seven local dates.',
      { exact: true }).waitFor();
    const calendarWeek = todayPage.getByRole('region', { name: 'Calendar files', exact: true });
    const calendarPicker = calendarWeek.getByLabel('Choose a calendar export');
    const calendarName = 'Synthetic same-title weekly event';
    const calendarFile = Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:overlap', 'DTSTART:20270312T094500Z', 'DTEND:20270312T103000Z',
      'SUMMARY:' + calendarName, 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:second-overlap', 'DTSTART:20270312T103500Z', 'DTEND:20270312T104500Z',
      'SUMMARY:' + calendarName, 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:outside', 'DTSTART:20270312T113000Z', 'DTEND:20270312T120000Z',
      'SUMMARY:' + calendarName, 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'));
    const protectedWeek = weekRegion.getByRole('button', { name: 'Preview with calendar time', exact: true });
    assert.equal(await protectedWeek.isVisible(), false);
    await calendarPicker.setInputFiles({ name: 'synthetic-canvas-week.ics', mimeType: 'text/calendar', buffer: calendarFile });
    const previewCalendarRows = calendarWeek.locator('#calendar-items li');
    const pickCalendar = end => previewCalendarRows
      .filter({ has: todayPage.locator(`time[datetime="${end}"]`) })
      .getByRole('button', { name: 'Set aside for Canvas week: ' + calendarName, exact: true });
    const overlappingTime = pickCalendar('2027-03-12T10:30:00.000Z');
    const secondTime = pickCalendar('2027-03-12T10:45:00.000Z');
    const outsideTime = pickCalendar('2027-03-12T12:00:00.000Z');
    await outsideTime.waitFor();
    assert.equal(await protectedWeek.isVisible(), false, 'Opening a file must not implicitly apply any availability.');
    await overlappingTime.dispatchEvent('click');
    assert.equal(await overlappingTime.getAttribute('aria-pressed'), 'false');
    await overlappingTime.press('Enter');
    assert.equal(await overlappingTime.getAttribute('aria-pressed'), 'true');
    assert.equal(await outsideTime.getAttribute('aria-pressed'), 'false');
    assert.match(await weeklyStatus.textContent(), /^3 of 5 Canvas deadlines fit/);
    assert.match(await getWeeklyRows().nth(3).textContent(), /09:41–10:06 local time/);
    await protectedWeek.press('Enter');
    await assertFocused(protectedWeek);
    assert.match(await weeklyStatus.textContent(), /^2 of 5 Canvas deadlines fit.*not complete calendar availability/);
    assert.match(await getWeeklyRows().nth(2).textContent(), /09:16–09:41 local time/);
    assert.match(await getWeeklyRows().nth(3).textContent(), /10:30–10:55 local time/);
    assert.doesNotMatch(await weeklySuggestions.textContent(), /09:41–10:06/);
    await assertNarrowOwnerReflow(todayPage, [weekRegion, weeklySuggestions]);

    await secondTime.press('Enter');
    assert.equal(await secondTime.getAttribute('aria-pressed'), 'true');
    assert.equal(await overlappingTime.getAttribute('aria-pressed'), 'true');
    assert.equal(await weeklySuggestions.isVisible(), false, 'Changing the selected records revokes, not replans.');
    await protectedWeek.press('Enter');
    assert.match(await weeklyStatus.textContent(), /^1 of 5 Canvas deadlines fit.*Avoids two selected unsaved calendar times/);
    assert.match(await getWeeklyRows().nth(2).textContent(), /09:16–09:41 local time/);
    assert.doesNotMatch(await weeklySuggestions.textContent(), /09:41–10:06|10:30–10:55/);
    await outsideTime.press('Enter');
    assert.equal(await outsideTime.getAttribute('aria-pressed'), 'false');
    assert.match(await calendarWeek.locator('#calendar-status').textContent(), /Remove one before choosing another/);
    assert.equal(await weeklySuggestions.isVisible(), true, 'Rejecting a third record changes no selected times.');
    await overlappingTime.press('Enter');
    assert.equal(await overlappingTime.getAttribute('aria-pressed'), 'false');
    assert.equal(await secondTime.getAttribute('aria-pressed'), 'true');
    assert.equal(await weeklySuggestions.isVisible(), false);
    await protectedWeek.press('Enter');
    assert.match(await weeklyStatus.textContent(), /Avoids one selected unsaved calendar time/);
    assert.match(await getWeeklyRows().nth(3).textContent(), /09:41–10:06 local time/);
    await calendarWeek.getByRole('button', { name: 'Clear preview', exact: true }).press('Enter');
    assert.equal(await protectedWeek.isVisible(), false);
    assert.equal(await weeklySuggestions.isVisible(), false);
    assert.equal(await weeklyStatus.textContent(), '');
    await previewWeek.press('Enter');
    assert.match(await weeklyStatus.textContent(), /^3 of 5 Canvas deadlines fit.*Other calendars are not checked/);
    // Two exact local exports with equal-title assignments; no source URL
    // becomes an actionable link or changes the existing Canvas week.
    await calendarWeek.getByText('Compare moved all-day deadlines', { exact: true }).click();
    const comparison = calendarWeek.getByRole('form', { name: 'Compare local calendar deadline dates' });
    const snapshot = (one, two) => Buffer.from(['BEGIN:VCALENDAR', 'VERSION:2.0',
      ...[one, two].flatMap((date, index) => ['BEGIN:VTODO', 'UID:synthetic-' + index,
        'SUMMARY:Same synthetic assignment title', 'DUE;VALUE=DATE:' + date,
        'URL:https://example.invalid/private-fixture', 'END:VTODO']), 'END:VCALENDAR', '',
    ].join('\r\n'));
    const upload = (name, buffer) => ({ name, mimeType: 'text/calendar', buffer });
    const newerExport = comparison.getByLabel('Newer calendar export');
    await comparison.getByLabel('Older calendar export').setInputFiles(upload('old.ics', snapshot('20270312', '20270313')));
    await newerExport.setInputFiles(upload('new.ics', snapshot('20270314', '20270313')));
    await comparison.getByLabel('From date').fill('2027-03-12');
    await comparison.getByLabel('Through date').fill('2027-03-14');
    await comparison.getByLabel('These exports are from the same calendar').check();
    const compareDates = comparison.getByRole('button', { name: 'Compare deadline dates' });
    const movedDates = comparison.getByRole('list', { name: 'Moved all-day deadlines' });
    await compareDates.press('Enter');
    await comparison.getByRole('status').getByText('Matched 2 all-day deadline(s) in both files. 1 had a different due date. Nothing was saved.',
      { exact: true }).waitFor();
    assert.deepEqual(await movedDates.getByRole('listitem').allTextContents(),
      ['Same synthetic assignment title · 2027-03-12 → 2027-03-14']);
    assert.equal(await movedDates.getByRole('link').count(), 0);
    await newerExport.setInputFiles(upload('quiet.ics', snapshot('20270312', '20270313')));
    assert.equal(await movedDates.isVisible(), false);
    await compareDates.press('Enter');
    await comparison.getByRole('status').getByText(/0 had a different due date/).waitFor();
    assert.equal(await movedDates.isVisible(), false);
    await comparison.getByRole('button', { name: 'Clear deadline comparison' }).press('Enter');
    assert.equal(await newerExport.inputValue(), '');
    assert.equal(await comparison.getByRole('status').textContent(), '');
    assert.equal(await weeklySuggestions.isVisible(), true);
    assert.equal(await todayPage.locator('#study-block-list li').count(), 1);
    assert.deepEqual(await studyDraftValues(), blankBlock);
    await todayPage.clock.setSystemTime(new Date('2027-03-13T00:00:02Z'));
    await firstPreview.focus();
    assert.equal(await weeklySuggestions.isVisible(), false);
    assert.equal(await weeklyStatus.textContent(), '');
    assert.equal(await getStorage(), beforeWeek.storage);
    assert.equal(requests.length, beforeWeek.requests);
    await canvasTodayContext.setOffline(false);
    await todayPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();

    const retiredPreview = await secondPreview.elementHandle();
    const retiredTimed = await timedPreview.elementHandle();
    assert.ok(retiredPreview && retiredTimed);
    await read({ status: 503, json: {} }, staleRows);
    assert.equal(await previewWeek.isVisible(), false);
    assert.equal(await weeklySuggestions.isVisible(), false);
    assert.equal(await secondPreview.isDisabled(), true);
    assert.equal(await timedPreview.isDisabled(), true);
    assert.equal(await secondResult.textContent(), '');
    assert.equal(await timedResult.textContent(), '');
    const storage = await getStorage();
    const unavailable = { status: 503, json: {} };
    const syncedWithoutDeadlines = { status: 200, json: empty };
    const syncWithDeadline = { status: 200, json: populated };
    const timedTitle = 'Synthetic timed Canvas deadline';
    await read({ status: 200, json: { ...empty, deadlines: [
      { title: timedTitle, due: { kind: 'instant', value: '2027-03-13T00:10:00Z' }, sourceUrl: null },
    ] } }, 'Deadlines from the last successful Canvas sync.');
    const timedTrigger = list.getByRole('button', { name: 'Review date-only draft: ' + timedTitle, exact: true });
    const timedReview = list.getByRole('region', { name: 'Review date-only draft', exact: true });
    const timedCancel = timedReview.getByRole('button', { name: 'Cancel review', exact: true });
    const timedConfirm = timedReview.getByRole('button', { name: 'Copy date-only to draft', exact: true });
    const timedDraftTitle = todayPage.locator('#draft-form input[name="title"]');
    const timedDraftDue = todayPage.locator('#draft-form input[name="due"]');
    const draftValuesBeforeReview = await Promise.all([timedDraftTitle.inputValue(), timedDraftDue.inputValue()]);
    const beforeReview = requests.length;
    await canvasTodayContext.setOffline(true);
    await todayPage.getByText('Browser offline', { exact: true }).waitFor();
    await timedTrigger.press('Enter');
    assert.equal(await timedTrigger.getAttribute('aria-expanded'), 'true');
    assert.equal(await timedCancel.evaluate(element => element === document.activeElement), true);
    await todayPage.keyboard.press('Tab');
    assert.equal(await timedConfirm.evaluate(element => element === document.activeElement), true);
    await timedConfirm.dispatchEvent('keydown', { key: 'Escape', bubbles: true });
    assert.equal(await timedReview.isVisible(), true);
    await todayPage.keyboard.press('Escape');
    assert.equal(await timedReview.count(), 0);
    assert.equal(await timedTrigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await timedTrigger.getAttribute('aria-controls'), null);
    assert.equal(await timedTrigger.evaluate(element => element === document.activeElement), true);
    await timedTrigger.press('Enter');
    await timedCancel.press('Enter');
    assert.equal(await timedReview.count(), 0);
    assert.equal(await timedTrigger.evaluate(element => element === document.activeElement), true);
    assert.deepEqual(await Promise.all([timedDraftTitle.inputValue(), timedDraftDue.inputValue()]), draftValuesBeforeReview);
    assert.equal(await getStorage(), storage);
    assert.deepEqual(requests.slice(beforeReview), []);
    await canvasTodayContext.setOffline(false);
    await todayPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    assert.deepEqual(requests.slice(beforeReview), []);

    await read({ status: 200, json: { ...empty, state: 'waiting', schedule: 'unscheduled', lastSuccess: null } },
      'Nothing has synced yet.');
    await region.getByText('No next Canvas check is scheduled.', { exact: true }).waitFor();
    const limited = 'Canvas limited the latest check. Showing the last successful snapshot.';
    await read({ status: 200, json: { ...empty, state: 'source_limited', lastSuccess: null } },
      'Canvas limited the latest check. No snapshot has synced yet.');
    assert.equal(await freshness.locator('time').count(), 0);
    assert.equal(await list.locator('li').count(), 0);
    await read(unavailable, noSnapshot);
    await read(syncedWithoutDeadlines, noNearby);
    const lastSync = await freshness.textContent();
    assert.match(lastSync, /^Last synced /);
    await read({ status: 200, json: { ...empty, state: 'source_limited' } }, limited);
    assert.equal(await freshness.textContent(), lastSync);
    assert.equal(await list.locator('li').count(), 0);
    await read(unavailable, staleEmpty);
    assert.equal(await freshness.textContent(), lastSync);
    assert.equal(await list.locator('li').count(), 0);
    await read(syncWithDeadline, 'Deadlines from the last successful Canvas sync.');
    assert.equal(await list.locator('strong').textContent(), title);
    const copy = list.getByRole('button', { name: 'Copy to manual draft: ' + title, exact: true });
    assert.equal(await copy.isEnabled(), true);
    const draftTitle = todayPage.locator('#draft-form input[name="title"]');
    await draftTitle.fill('Synthetic unsent draft during source limit');
    await read({ status: 200, json: { ...populated, state: 'source_limited' } }, limited);
    assert.equal(await list.locator('strong').textContent(), title);
    assert.equal(await freshness.textContent(), lastSync);
    assert.equal(await copy.count(), 0);
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsent draft during source limit');
    const limitRequests = requests.length;
    await canvasTodayContext.setOffline(true);
    await todayPage.getByText('Browser offline', { exact: true }).waitFor();
    await draftTitle.press('End');
    await draftTitle.press('x');
    assert.equal(await draftTitle.inputValue(), 'Synthetic unsent draft during source limitx');
    await waitStatus(limited);
    assert.equal(await todayPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await canvasTodayContext.setOffline(false);
    await todayPage.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
    await waitStatus(limited);
    assert.deepEqual(requests.slice(limitRequests), [], 'Offline drafting and reconnect must not retry the source.');
    assert.equal(await getStorage(), storage);
    await read(unavailable, staleRows);
    assert.equal(await list.locator('strong').textContent(), title);

    await read(syncedWithoutDeadlines, noNearby);
    // A connection reset refreshes both the goal settings and the Today projection.
    await read(unavailable, noSnapshot, () => Promise.all([
      waitForRead(goalApi, 200),
      todayPage.evaluate(() => document.dispatchEvent(new Event('symind-canvas-settings'))),
    ]), [goalApi, todayApi]);
    assert.equal(await freshness.textContent(), '');
    await read(syncedWithoutDeadlines, noNearby);
    await read({ status: 401, json: {} }, 'Your session has ended. Reload and sign in to see Canvas deadlines.');
    assert.equal(await freshness.textContent(), '');
    await read(unavailable, noSnapshot);

    await read(syncedWithoutDeadlines, noNearby);
    await todayPage.evaluate(() => { window.canvasTodayFixture.hold = true; });
    response = syncWithDeadline;
    const beforeHold = requests.length;
    await refresh.press('Enter');
    await todayPage.waitForFunction(() => typeof window.canvasTodayFixture.release === 'function');
    assert.deepEqual(requests.slice(beforeHold), [['GET', todayApi]]);
    assert.equal(await getStorage(), storage);
    const beforeLock = requests.length;
    await todayPage.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await todayPage.locator('#canvas-today').waitFor({ state: 'hidden' });
    await todayPage.evaluate(() => window.canvasTodayFixture.release());
    await todayPage.waitForFunction(() => window.canvasTodayFixture.released);
    await assertOwnerPresentationCleared(todayPage);
    await retiredPreview.evaluate(button => button.click());
    await retiredPreview.dispose();
    await retiredTimed.evaluate(button => button.click());
    await retiredTimed.dispose();
    await retiredStage.evaluate(button => button.click());
    await retiredStage.dispose();
    assert.equal(await todayPage.locator('#study-block-form [name="title"]').inputValue(), '');
    assert.equal(await weekRegion.isVisible(), false);
    assert.equal(await todayPage.locator('[data-canvas-study-status]').count(), 0);
    assert.equal(await todayPage.locator('#today-canvas-status').textContent(), '');
    assert.equal(await freshness.textContent(), '');
    assert.deepEqual(requests.slice(beforeLock), []);
    response = unavailable;
    await signIn();
    assert.equal(await freshness.textContent(), '');
    assert.deepEqual(blockedRequests, []);
    console.log('Browser Canvas Today: cold, empty and populated source-limit states distinct from Worker failure; '
      + 'last sync retained, stale copy unavailable, offline dirty draft kept with no retry, and lifecycle clear passed.');
  } finally {
    await canvasTodayContext.close();
  }
  const activityContext = await browser.newContext({
    serviceWorkers: 'block', timezoneId: 'UTC', viewport: { width: 320, height: 720 },
  });
  try {
    const activityPage = await activityContext.newPage();
    activityPage.setDefaultTimeout(8_000);
    await activityPage.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      const transaction = IDBDatabase.prototype.transaction;
      window.activityStorageCalls = 0;
      IDBFactory.prototype.open = function (...args) {
        window.activityStorageCalls++;
        return open.apply(this, args);
      };
      IDBDatabase.prototype.transaction = function (...args) {
        window.activityStorageCalls++;
        return transaction.apply(this, args);
      };
    });

    const outcomes = ['quiet', 'updated', 'source_failed', 'queued', 'capacity',
      'dispatch_expired', 'workflow_failed', 'superseded', 'baseline', 'skipped', 'completed', 'started'];
    const entries = outcomes.map((outcome, index) => {
      const at = Date.UTC(2027, 2, 15 - index, 9);
      return { scheduledAt: at, finishedAt: ['queued', 'started'].includes(outcome) ? null : at + 30_000, outcome };
    });
    let statusCode = 200;
    let responseEntries = entries;
    let activityLoads = 0;
    const forbidden = [];
    await activityContext.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || (url.pathname.startsWith('/api/') && !allowed.has(url.pathname)) ||
        (!['GET', 'HEAD'].includes(request.method()) && url.pathname !== '/api/owner/login')) {
        forbidden.push(request.method() + ' ' + url.pathname);
        return route.abort();
      }
      if (url.pathname === activityApi) {
        assert.equal(request.method(), 'GET');
        activityLoads++;
        return route.fulfill({ status: statusCode, json: statusCode === 200 ? { entries: responseEntries } : {} });
      }
      return route.continue();
    });

    await activityPage.goto(origin);
    const region = activityPage.getByRole('region', { name: 'Activity', exact: true });
    const select = region.getByLabel('Filter scheduled checks', { exact: true });
    const loadStatus = activityPage.locator('#activity-status');
    const filterStatus = activityPage.locator('#activity-filter-status');
    const items = activityPage.locator('#activity-items');
    const titles = () => items.locator('strong').allTextContents();
    const resetTitles = ['No deadline changes', 'Deadline update added to Inbox', 'Canvas refresh failed',
      'Queued', 'Calendar exceeds the pilot limit', 'Check could not start or finish in time',
      'Scheduled check did not finish', 'Superseded by a schedule or connection change',
      'First snapshot saved', 'Skipped', 'Completed', 'Started'];
    const signIn = async () => {
      await activityPage.getByLabel('Owner access token').fill(token);
      const reads = [canvasApi, goalApi, inboxApi, todayApi, activityApi].map(path =>
        activityPage.waitForResponse(response => response.url() === origin + path && response.request().method() === 'GET')
          .then(async response => {
            assert.equal(response.status(), 200);
            assert.equal(await response.finished(), null);
          }));
      await Promise.all([...reads, activityPage.getByRole('button', { name: 'Sign in', exact: true }).click()]);
    };
    await signIn();
    await activityPage.getByRole('link', { name: 'Activity', exact: true }).click();
    await filterStatus.getByText('Showing 12 of 12 last-loaded checks.', { exact: true }).waitFor();
    assert.equal(activityLoads, 1);
    assert.deepEqual(await titles(), resetTitles);
    const storageCalls = () => activityPage.evaluate(() => window.activityStorageCalls);
    // Wait for the independent sign-in planner storage initialization before
    // measuring the Activity control in this clean browser context.
    await activityPage.getByText('Manual deadlines in this browser: 0 of 200 saved, including completed and snoozed. Last loaded count.',
      { exact: true }).waitFor();
    await activityPage.getByText('Manual study blocks in this browser: 0 of 100 saved. Last loaded count.',
      { exact: true }).waitFor();
    await activityPage.locator('#study-hours-form fieldset:enabled').waitFor();
    await assertNarrowOwnerReflow(activityPage, [region]);
    const requests = [];
    const observe = request => requests.push(request.method());
    activityPage.on('request', observe);
    const beforeFilter = await storageCalls();
    await region.getByRole('button', { name: 'Refresh activity', exact: true }).press('Tab');
    await assertFocused(select);
    await select.press('ArrowDown');
    await select.press('Tab');
    await filterStatus.getByText('Showing 1 of 12 last-loaded checks.', { exact: true }).waitFor();
    assert.deepEqual(await titles(), resetTitles.slice(1, 2));
    assert.deepEqual(await items.locator('time').evaluateAll(times => times.map(time => time.dateTime)),
      [new Date(entries[1].scheduledAt).toISOString(), new Date(entries[1].finishedAt).toISOString()]);
    await select.selectOption('problems');
    await filterStatus.getByText('Showing 4 of 12 last-loaded checks.', { exact: true }).waitFor();
    assert.deepEqual(await titles(), [resetTitles[2], ...resetTitles.slice(4, 7)]);
    await assertNarrowOwnerReflow(activityPage, [region]);
    assert.equal(await storageCalls(), beforeFilter);
    assert.deepEqual(requests, []);
    activityPage.off('request', observe);

    const refresh = region.getByRole('button', { name: 'Refresh activity', exact: true });
    statusCode = 503;
    await refresh.click();
    await loadStatus.getByText('Could not refresh calendar checks. The last loaded results are still shown.',
      { exact: true }).waitFor();
    assert.equal(activityLoads, 2);
    assert.deepEqual(await titles(), [resetTitles[2], ...resetTitles.slice(4, 7)]);
    assert.equal(await select.inputValue(), 'problems');

    statusCode = 200;
    responseEntries = [entries[0]];
    await refresh.click();
    await filterStatus.getByText('No matching checks. Last loaded: 1.', { exact: true }).waitFor();
    assert.equal(activityLoads, 3);
    assert.equal(await loadStatus.textContent(), '');
    assert.deepEqual(await titles(), []);
    await select.selectOption('all');
    assert.deepEqual(await titles(), [resetTitles[0]]);

    statusCode = 401;
    await refresh.click();
    await loadStatus.getByText('Sign in again to see calendar checks.', { exact: true }).waitFor();
    assert.equal(activityLoads, 4);
    assert.equal(await select.isDisabled(), true);
    assert.equal(await select.inputValue(), 'all');
    assert.equal(await filterStatus.textContent(), '');
    assert.deepEqual(await titles(), []);

    statusCode = 200;
    responseEntries = entries;
    await refresh.click();
    await filterStatus.getByText('Showing 12 of 12 last-loaded checks.', { exact: true }).waitFor();
    await select.selectOption('problems');
    await filterStatus.getByText('Showing 4 of 12 last-loaded checks.', { exact: true }).waitFor();
    await activityPage.getByRole('button', { name: 'Lock this tab', exact: true }).click();
    await assertOwnerPresentationCleared(activityPage);
    assert.equal(await activityPage.locator('#activity-filter').inputValue(), 'all');
    assert.equal(await activityPage.locator('#activity-filter').isDisabled(), true);
    assert.equal(await filterStatus.textContent(), '');
    assert.equal(await loadStatus.textContent(), '');
    assert.equal(activityLoads, 5);
    await signIn();
    await filterStatus.getByText('Showing 12 of 12 last-loaded checks.', { exact: true }).waitFor();
    assert.equal(activityLoads, 6);
    assert.deepEqual(await titles(), resetTitles);
    assert.deepEqual(forbidden, []);
    console.log('Browser Activity filters: keyboard, narrow reflow, bounded result scope, no storage or network, refresh, 401 and lock passed.');
  } finally {
    await activityContext.close();
  }
} finally {
  await browser.close();
}

// Off-the-record contexts cannot prove app eligibility; use a disposable
// regular Chrome profile here, without changing any owner/offline test state.
const appProfile = await mkdtemp(join(tmpdir(), 'symind-pwa-smoke-'));
let appBrowser;
try {
  appBrowser = await chromium.launchPersistentContext(appProfile, {
    channel: 'chrome', headless: true, timeout: 20_000,
  });
  const appPage = appBrowser.pages()[0] ?? await appBrowser.newPage();
  await appPage.goto(origin, { timeout: 8_000 });
  await appPage.waitForFunction(scriptURL => navigator.serviceWorker.getRegistration().then(registration =>
    registration?.active?.scriptURL === scriptURL && registration.active.state === 'activated'),
  `${origin}/symind-sw.js`, { timeout: 8_000 });
  const manifestCDP = await appBrowser.newCDPSession(appPage);
  try {
    const metadata = await manifestCDP.send('Page.getAppManifest');
    assert.equal(metadata.url, `${origin}/manifest.webmanifest`);
    assert.deepEqual(metadata.errors, []);
    const app = JSON.parse(metadata.data ?? '');
    assert.deepEqual(
      { name: app.name, shortName: app.short_name, id: app.id, startURL: app.start_url, scope: app.scope, display: app.display },
      { name: 'Symind', shortName: 'Symind', id: '/', startURL: '/', scope: '/', display: 'standalone' },
    );
    const expectedIcons = [192, 512].map(size => ({
      src: `/icons/symind-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any',
    }));
    assert.deepEqual(app.icons, expectedIcons);
    const dimensions = await appPage.evaluate(async icons => Promise.all(icons.map(async ({ src }) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    })), expectedIcons);
    assert.deepEqual(dimensions, [[192, 192], [512, 512]]);

    try {
      const result = await manifestCDP.send('Page.getInstallabilityErrors');
      assert.deepEqual(result.installabilityErrors, [], 'Chrome reported installability errors.');
      console.log('Browser PWA metadata: Chrome parsed the public manifest, decoded icons and reported no installability errors.');
    } catch (error) {
      // Older CDP versions may lack the experimental method. Parse and icon
      // validation above still run; real errors from supported browsers fail.
      if (!(error instanceof Error) || !/['"]Page\.getInstallabilityErrors['"] (?:wasn.t found|is not supported)/.test(error.message)) throw error;
      console.log('Browser PWA metadata: Chrome parsed the manifest and decoded icons; installability diagnostics unsupported.');
    }
  } finally {
    await manifestCDP.detach();
  }

  // Now use the same disposable regular profile for real process restart,
  // after the public metadata checks above have finished.
  const onlySyntheticOrigin = route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
  await appBrowser.route('**/*', onlySyntheticOrigin);
  appPage.setDefaultTimeout(8_000);
  await appPage.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
  await appPage.getByLabel('Owner access token').fill(token);
  await appPage.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  const savedTitle = 'Synthetic saved deadline across Chrome process restart';
  const unsentTitle = 'Synthetic unsent planner input before Chrome process restart';
  const promptText = 'Synthetic in-progress review prompt before Chrome process restart';
  const answerText = 'Synthetic revealed answer before Chrome process restart';
  const savedButton = page => page.getByRole('button', { name: 'Mark done: ' + savedTitle, exact: true });
  const addDraft = appPage.getByRole('form', { name: 'Add a manual deadline', exact: true });
  const title = addDraft.getByLabel('Title', { exact: true });
  await title.fill(savedTitle);
  await addDraft.getByLabel('Due date', { exact: true }).fill('2027-03-11');
  await addDraft.getByRole('button', { name: 'Add draft', exact: true }).press('Enter');
  await savedButton(appPage).waitFor();
  await title.fill(unsentTitle);
  const review = appPage.getByRole('region', { name: 'Quick review', exact: true });
  await review.getByLabel('Review pairs', { exact: true }).fill(promptText + ' | ' + answerText);
  await review.getByRole('button', { name: 'Start review', exact: true }).press('Enter');
  await review.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
  assert.equal(await appPage.locator('#quick-review-prompt').textContent(), promptText);
  assert.equal(await appPage.locator('#quick-review-answer').textContent(), answerText);
  assert.equal(await title.inputValue(), unsentTitle);

  // Closing a persistent context closes its browser process. Reopen this
  // profile rather than creating a fresh context or copying cookie state.
  await appBrowser.close();
  appBrowser = undefined;
  appBrowser = await chromium.launchPersistentContext(appProfile, {
    channel: 'chrome', headless: true, timeout: 20_000,
  });
  await appBrowser.route('**/*', onlySyntheticOrigin);
  for (const candidate of appBrowser.pages()) {
    assert.ok(['about:blank', 'chrome://newtab/'].includes(candidate.url()),
      'Restart fixture must begin on a public blank tab before navigating.');
  }
  await appBrowser.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    window.restartPlannerOpens = 0;
    IDBFactory.prototype.open = function (name, ...args) {
      if (name === 'symind-browser-drafts') window.restartPlannerOpens++;
      return open.call(this, name, ...args);
    };
  });
  const restarted = appBrowser.pages()[0] ?? await appBrowser.newPage();
  restarted.setDefaultTimeout(8_000);
  const sessionURL = origin + '/api/owner/session';
  const sessionGET = request => request.url() === sessionURL && request.method() === 'GET';
  let finishSession;
  const heldSession = new Promise(resolve => { finishSession = resolve; });
  await restarted.route(sessionURL, async route => {
    await heldSession;
    await route.continue();
  }, { times: 1 });
  try {
    await Promise.all([
      restarted.waitForRequest(sessionGET),
      restarted.goto(origin, { timeout: 8_000, waitUntil: 'domcontentloaded' }),
    ]);
    await restarted.getByText('Worker connected', { exact: true }).waitFor();
    await assertOwnerPresentationCleared(restarted);
    assert.equal(await restarted.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await restarted.evaluate(() => window.restartPlannerOpens), 0);

    const ownerResponse = restarted.waitForResponse(response => sessionGET(response.request()));
    finishSession();
    const verified = await ownerResponse;
    assert.equal(verified.status(), 200);
    assert.equal((await verified.json()).authenticated, true);
    await restarted.getByText('Signed in as the owner.', { exact: true }).waitFor();
    await savedButton(restarted).waitFor();
    assert.ok(await restarted.evaluate(() => window.restartPlannerOpens > 0));
    const drafts = restarted.locator('#draft-groups');
    assert.equal(await drafts.getByRole('button', { name: /^Mark done: / }).count(), 1);
    assert.equal(await drafts.getByText(unsentTitle, { exact: false }).count(), 0);
    assert.equal(await restarted.locator('#draft-form [name=title]').inputValue(), '');
    assert.equal(await restarted.locator('#quick-review-input').inputValue(), '');
    assert.equal(await restarted.locator('#quick-review-prompt').textContent(), '');
    assert.equal(await restarted.locator('#quick-review-answer').textContent(), '');
    assert.equal(await restarted.locator('#quick-review-card').isVisible(), false);
    console.log('Browser restart privacy: same disposable profile, owner gate held with no planner database open, saved deadline only after verification and no transient review or draft.');
  } finally {
    finishSession();
  }
} finally {
  try { await appBrowser?.close(); }
  finally { await rm(appProfile, { recursive: true, force: true }); }
}
