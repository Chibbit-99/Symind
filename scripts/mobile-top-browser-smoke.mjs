import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN || 'http://127.0.0.1:8787');
assert.equal(origin.origin, `http://127.0.0.1:${origin.port}`);
assert.equal(origin.pathname + origin.username + origin.password + origin.search + origin.hash, '/');
const token = process.env.SYMIND_SMOKE_TOKEN;
assert.ok(token, 'An isolated synthetic owner token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome', chromiumSandbox: true });
const destinations = ['#planner', '#subjects', '#inbox', '#activity', '#school-goal', '#canvas-connection', '#calendar-preview'];
const ownerReads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'];
const focused = locator => locator.evaluate(node => node === document.activeElement && node.matches(':focus-visible'));

const metrics = page => page.evaluate(() => {
  const header = document.querySelector('.desk-topbar');
  const nav = document.querySelector('#desk-nav');
  const links = [...nav.querySelectorAll('a')];
  const badge = document.querySelector('#service-status');
  const owner = document.querySelector('.desk-owner-jump');
  const appearance = document.querySelector('.desk-theme-button');
  const appearanceLabel = appearance.querySelector('.desk-theme-label');
  const retry = document.querySelector('#service-recheck');
  const heading = document.querySelector('.desk-overview-heading h1');
  const subtitle = header.querySelector('.brand small');
  const box = node => node.getBoundingClientRect();
  const subtitleRange = document.createRange();
  subtitleRange.selectNodeContents(subtitle);
  const subtitleParts = [...subtitleRange.getClientRects()];
  const subtitleBox = box(subtitle);
  const headerBox = box(header);
  const textFits = node => {
    const rect = box(node);
    const range = document.createRange();
    range.selectNodeContents(node);
    return [...range.getClientRects()].every(part => part.left >= rect.left - 1 && part.right <= rect.right + 1 &&
      part.top >= rect.top - 1 && part.bottom <= rect.bottom + 1);
  };
  const hit = node => {
    const r = box(node);
    return r.width > 0 && r.height > 0 && node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  };
  const luminance = text => {
    const srgb = text.match(/\d+/g).slice(0, 3).map(v => Number(v) / 255)
      .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return srgb[0] * 0.2126 + srgb[1] * 0.7152 + srgb[2] * 0.0722;
  };
  const ink = luminance(getComputedStyle(badge).color);
  const bg = luminance(getComputedStyle(header).backgroundColor);
  return {
    width: document.documentElement.scrollWidth, header: headerBox.height, nav: box(nav).height,
    subtitleText: subtitle.textContent, subtitleLines: new Set(subtitleParts.map(part => part.top)).size,
    subtitleFits: subtitleParts.length > 0 && subtitleParts.every(part =>
      part.left >= subtitleBox.left - 1 && part.right <= subtitleBox.right + 1 &&
      part.top >= headerBox.top - 1 && part.bottom <= headerBox.bottom + 1),
    headingY: box(heading).top + scrollY, navRows: new Set(links.map(link => box(link).top)).size,
    sameActionRow: Math.abs(box(owner).top - box(appearance).top) <= 2 && box(owner).right <= box(appearance).left + 1,
    distinctStatus: box(badge).bottom <= box(owner).top && box(badge).bottom <= box(appearance).top,
    hits: [owner, appearance, ...(retry.hidden ? [] : [retry]), ...links].every(hit),
    fits: [badge, owner, ...(retry.hidden ? [] : [retry]), ...links].every(textFits),
    actionHeights: [box(owner).height, box(appearance).height],
    fullAppearanceLabel: appearanceLabel.textContent === 'Appearance' && box(appearanceLabel).width > 0 &&
      textFits(appearanceLabel),
    headerBeforeNav: headerBox.bottom <= box(nav).top + 1 && box(nav).bottom <= box(heading).top + 1,
    inscribedActions: [badge, owner, appearance, ...(retry.hidden ? [] : [retry])].every(node => {
      const r = box(node);
      return r.left >= headerBox.left && r.right <= headerBox.right &&
        r.top >= headerBox.top && r.bottom <= headerBox.bottom;
    }),
    statusContrast: (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05),
    railWidth: box(document.querySelector('.desk-rail')).width,
    navInset: box(nav).x,
  };
});

try {
  for (const colorScheme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme, viewport: { width: 320, height: 850 }, serviceWorkers: 'block' });
    try {
      const blocked = [];
      let syntheticFailure = false;
      let heldHealth = null;
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin === origin.origin && request.method() === 'GET') {
          if (url.pathname === '/api/health' && syntheticFailure) {
            await heldHealth;
            return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
          }
          return route.continue();
        }
        if (url.origin === origin.origin && request.method() === 'POST' && url.pathname === '/api/owner/login') return route.continue();
        blocked.push(request.method());
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      await page.goto(origin.href);
      const nav = page.getByRole('navigation', { name: 'Study desk' });
      const owner = page.getByRole('link', { name: 'Owner access', exact: true });
      const skip = page.getByRole('link', { name: 'Skip to study workspace', exact: true });
      const planner = page.locator('#planner');
      const desktopNav = page.locator('.desk-view-tabs');
      const anyCurrent = page.locator('#desk-nav [aria-current], .desk-view-tabs [aria-current]');
      const assertCurrent = (mobile, desktop = []) => page.waitForFunction(([mobile, desktop]) => {
        const get = selector => [...document.querySelectorAll(`${selector} a[aria-current="location"]`)]
          .map(link => link.hash);
        const rails = get('#desk-nav'), tabs = get('.desk-view-tabs');
        return rails.join() === mobile.join() && tabs.join() === desktop.join();
      }, [mobile, desktop]);
      const appearance = page.getByRole('button', { name: 'Appearance', exact: true });
      const status = page.locator('#service-status');
      const retry = page.getByRole('button', { name: 'Recheck Worker status', exact: true });
      await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
      assert.equal(await nav.isVisible(), false);
      assert.equal(await owner.isVisible(), false);
      assert.equal(await skip.count(), 0, 'Signed-out users cannot tab into private workspace navigation.');
      assert.equal(await anyCurrent.count(), 0);
      const requestsReady = Promise.all(ownerReads.map(path => page.waitForResponse(origin.origin + path)));
      await page.getByLabel('Owner access token').evaluate((input, secret) => { input.value = secret; }, token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      await requestsReady;
      await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
      await page.getByText('Worker connected', { exact: true }).waitFor();
      assert.deepEqual(await nav.getByRole('link').evaluateAll(links => links.map(link => link.hash)), destinations);
      await assertCurrent(['#planner']);
      assert.equal(await desktopNav.isVisible(), false);
      const title = page.locator('#draft-form input[name="title"]');
      await title.fill('Synthetic unsaved mobile navigation draft');
      const requestHistory = [];
      page.on('request', req => requestHistory.push(req.method() + ' ' + new URL(req.url()).pathname));
      await page.evaluate(() => {
        globalThis.mobileTopIO = 0;
        for (const [object, methods] of [[IDBFactory.prototype, ['open']], [IDBDatabase.prototype, ['transaction']],
          [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
          for (const method of methods) {
            const original = object[method];
            object[method] = function (...args) {
              globalThis.mobileTopIO++;
              return original.apply(this, args);
            };
          }
        }
      });
      const layoutAt = async (width, size, font) => {
        await page.setViewportSize({ width, height: 850 });
        await page.evaluate(([size, font]) => {
          document.documentElement.style.fontSize = size + '%';
          document.documentElement.style.fontFamily = font ? `"${font}", sans-serif` : '';
          window.scrollTo(0, 0);
        }, [size, font]);
        return metrics(page);
      };
      const skipIntoWorkspace = async () => {
        await owner.press('Enter');
        await page.waitForURL(url => url.hash === '#owner-heading');
        await owner.focus();
        await page.keyboard.press('Shift+Tab');
        assert.equal(await focused(skip), true);
        const box = await skip.evaluate(node => {
          const r = node.getBoundingClientRect(), style = getComputedStyle(node);
          const luminance = text => {
            const values = text.match(/\d+/g).slice(0, 3).map(v => Number(v) / 255)
              .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
            return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
          };
          const ink = luminance(style.color), fill = luminance(style.backgroundColor);
          return {
            visible: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
              node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
            contrast: (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05),
            viewportFits: document.documentElement.scrollWidth <= innerWidth,
          };
        });
        assert.ok(box.visible && box.viewportFits && box.contrast >= 4.5, JSON.stringify(box));
        await page.keyboard.press('Enter');
        await page.waitForURL(url => url.hash === '#planner');
        assert.equal(await planner.evaluate(node => node === document.activeElement), true);
        assert.equal(await planner.evaluate(node => {
          const heading = node.querySelector('#planner-heading').getBoundingClientRect();
          const header = document.querySelector('.desk-topbar');
          const sticky = getComputedStyle(header).position === 'sticky' ? header.getBoundingClientRect().bottom : 0;
          return heading.top >= sticky && heading.bottom <= innerHeight;
        }), true, 'The workspace heading must not land behind header chrome.');
        await page.keyboard.press('Tab');
        assert.equal(await planner.evaluate(node => {
          const active = document.activeElement;
          return node.contains(active) && active !== node &&
            active.matches('a[href],button,input,select,textarea,summary,[tabindex]') && active.matches(':focus-visible');
        }), true, 'After bypassing navigation, Tab reaches an actual workspace control.');
        assert.equal(await title.inputValue(), 'Synthetic unsaved mobile navigation draft');
      };
      for (const font of ['', 'DejaVu Sans']) {
        for (const width of [320, 375, 390, 430]) {
          const m = await layoutAt(width, 100, font);
          assert.deepEqual([m.width, m.header, m.nav, m.headingY, m.navRows], [width, 58, 104, 185, 2],
            JSON.stringify({ colorScheme, width, font, m }));
          assert.ok(m.sameActionRow && m.distinctStatus && m.hits && m.fits && m.actionHeights.every(h => h >= 32));
          assert.ok(m.statusContrast >= 4.5);
          assert.ok(m.subtitleFits, JSON.stringify({ colorScheme, width, font, m }));
          if (width === 390) {
            assert.equal(m.subtitleText, 'Personal study workspace');
            assert.equal(m.subtitleLines, 1, JSON.stringify({ colorScheme, width, font, m }));
          }
        }
        const m = await layoutAt(320, 200, font);
        assert.ok(m.width === 320 && m.subtitleFits && m.distinctStatus && m.hits && m.fits && m.statusContrast >= 4.5,
          JSON.stringify({ colorScheme, font, m }));
        await skipIntoWorkspace();
        await owner.focus();
        await page.keyboard.press('Tab');
        assert.equal(await focused(appearance), true);
        await page.keyboard.press('Enter');
        const system = page.getByRole('radio', { name: 'System', exact: true });
        await system.waitFor();
        assert.equal(await system.isChecked(), true);
        assert.equal(await system.evaluate(node => {
          const r = node.closest('fieldset').getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth;
        }), true);
        await system.press('Escape');
        assert.equal(await focused(appearance), true);
        await page.keyboard.press('Tab');
        assert.equal(await focused(nav.getByRole('link', { name: 'Today', exact: true })), true);
        await page.keyboard.press('Tab');
        assert.equal(await focused(nav.getByRole('link', { name: 'Subjects', exact: true })), true);
        await page.keyboard.press('Enter');
        await page.waitForURL(url => url.hash === '#subjects');
        assert.equal(await page.locator('#subjects').evaluate(node => node === document.activeElement), true);
        await assertCurrent(['#subjects']);
        await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#planner');
        await assertCurrent(['#planner']);
        await owner.press('Enter');
        await page.waitForURL(url => url.hash === '#owner-heading');
        assert.equal(await page.locator('#owner-heading').evaluate(node => node === document.activeElement), true);
        await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#planner');
      }
      const phoneEdge = await layoutAt(580, 100, '');
      assert.deepEqual([phoneEdge.width, phoneEdge.header, phoneEdge.nav, phoneEdge.headingY, phoneEdge.navRows],
        [580, 58, 104, 185, 2]);
      assert.equal(phoneEdge.fullAppearanceLabel, false, 'The phone keeps its compact Appearance treatment.');
      for (const font of ['', 'DejaVu Sans']) {
        for (const width of [581, 650, 850]) {
          const m = await layoutAt(width, 100, font);
          assert.ok(m.width === width && m.header >= 58 && m.header <= 63 && m.headerBeforeNav &&
            m.inscribedActions && m.fullAppearanceLabel && m.distinctStatus && m.hits && m.fits &&
            m.subtitleFits && m.actionHeights[1] >= 44 && m.statusContrast >= 4.5,
          JSON.stringify({ colorScheme, width, font, m }));
          assert.ok(Math.abs(m.headingY - m.header - m.nav - 23) < 0.1, 'Header and pre-existing nav determine the heading offset.');
        }
        const m = await layoutAt(581, 200, font);
        assert.ok(m.width === 581 && m.headerBeforeNav && m.inscribedActions && m.fullAppearanceLabel &&
          m.distinctStatus && m.hits && m.fits && m.subtitleFits && m.actionHeights[1] >= 44,
        JSON.stringify({ colorScheme, font, m }));
        await owner.focus();
        await page.keyboard.press('Tab');
        assert.equal(await focused(appearance), true);
        await appearance.click();
        const system = page.getByRole('radio', { name: 'System', exact: true });
        await system.waitFor();
        assert.equal(await system.isChecked(), true);
        await system.press('Escape');
        assert.equal(await appearance.evaluate(node => node === document.activeElement), true);
        await page.keyboard.press('Tab');
        assert.equal(await focused(nav.getByRole('link', { name: 'Today', exact: true })), true);
      }
      const inboxAction = page.getByRole('region', { name: 'Study actions', exact: true })
        .getByRole('link', { name: 'View inbox', exact: true });
      for (const [width, size, font] of [[320, 100, ''], [390, 100, ''], [320, 200, 'DejaVu Sans'], [390, 200, 'DejaVu Sans']]) {
        await layoutAt(width, size, font);
        // Center even if Chromium considers the subpixel-clipped edge already visible.
        await inboxAction.evaluate(link => link.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
        const touch = await inboxAction.evaluate(link => {
          const r = link.getBoundingClientRect();
          const heading = link.parentElement.querySelector('h2').getBoundingClientRect();
          const cardTop = link.closest('section').querySelector('.desk-action-panel').getBoundingClientRect().top;
          const range = document.createRange();
          range.selectNodeContents(link);
          const text = [...range.getClientRects()];
          const x = r.left + r.width / 2, y = r.top + 2;
          return { x, y, height: r.height, fullWidth: document.documentElement.scrollWidth <= innerWidth,
            separated: (r.left >= heading.right || r.top >= heading.bottom) && r.bottom <= cardTop,
            bottom: r.bottom, viewportHeight: innerHeight,
            visible: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
            textFits: text.length > 0 && text.every(part => part.left >= r.left - 1 && part.right <= r.right + 1 &&
              part.top >= r.top - 1 && part.bottom <= r.bottom + 1),
            hitsBeyondText: text.length > 0 && text.every(part => y < part.top) &&
              link.contains(document.elementFromPoint(x, y)) };
        });
        assert.ok(touch.height >= 28 && touch.fullWidth && touch.separated && touch.visible && touch.textFits,
          JSON.stringify({ colorScheme, width, size, touch }));
        if (size === 100) {
          assert.equal(touch.hitsBeyondText, true, JSON.stringify({ colorScheme, width, touch }));
          await page.mouse.click(touch.x, touch.y);
        } else {
          await nav.getByRole('link', { name: 'Calendar files', exact: true }).focus();
          await page.keyboard.press('Tab');
          assert.equal(await focused(inboxAction), true);
          await page.keyboard.press('Enter');
        }
        await page.waitForURL(url => url.hash === '#inbox');
        assert.equal(await page.locator('#inbox').evaluate(node => node === document.activeElement), true);
        await assertCurrent(['#inbox']);
        await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
        await page.waitForURL(url => url.hash === '#planner');
      }
      for (const [width, rail] of [[851, 192], [1360, 234]]) {
        const m = await layoutAt(width, 100, '');
        assert.deepEqual([m.width, m.header, m.railWidth, m.navRows, m.headingY, m.navInset], [width, 67, rail, 7, 150, 15]);
        assert.ok(await inboxAction.evaluate(link => link.getBoundingClientRect().height < 28),
          'Desktop retains its text-height quiet link.');
        if (width === 851) {
          await skipIntoWorkspace();
          await assertCurrent(['#planner'], ['#planner']);
          await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
          await page.waitForURL(url => url.hash === '#inbox');
          await assertCurrent(['#inbox'], ['#inbox']);
          await nav.getByRole('link', { name: 'Connections', exact: true }).press('Enter');
          await page.waitForURL(url => url.hash === '#canvas-connection');
          await assertCurrent(['#canvas-connection'], ['#canvas-connection']);
          await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
          await page.waitForURL(url => url.hash === '#planner');
        }
      }
      await layoutAt(320, 200, 'DejaVu Sans');
      await assertCurrent(['#planner']);
      assert.equal(await desktopNav.isVisible(), false, 'Only the mobile rail is exposed.');
      await planner.locator('a[href="#draft-form"]').first().press('Enter');
      await page.waitForURL(url => url.hash === '#draft-form');
      await assertCurrent(['#planner']);
      await nav.getByRole('link', { name: 'Inbox', exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === '#inbox');
      await assertCurrent(['#inbox']);
      await nav.getByRole('link', { name: 'Connections', exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === '#canvas-connection');
      await assertCurrent(['#canvas-connection']);
      await page.goBack();
      await page.waitForURL(url => url.hash === '#inbox');
      await assertCurrent(['#inbox']);
      await page.goBack();
      await page.waitForURL(url => url.hash === '#draft-form');
      await assertCurrent(['#planner']);
      await page.goForward();
      await page.waitForURL(url => url.hash === '#inbox');
      await assertCurrent(['#inbox']);
      await page.evaluate(() => { location.hash = '#offline-local-heading'; });
      await page.waitForURL(url => url.hash === '#offline-local-heading');
      await assertCurrent([]);
      await nav.getByRole('link', { name: 'Today', exact: true }).press('Enter');
      await page.waitForURL(url => url.hash === '#planner');
      await assertCurrent(['#planner']);
      // Native fragment navigation scrolled to Today. Measure the top chrome
      // at the same scroll origin as the stock mobile geometry checks.
      await page.evaluate(() => scrollTo({ top: 0, left: 0, behavior: 'instant' }));
      assert.equal(await page.evaluate(() => scrollY), 0);
      await context.setOffline(true);
      await page.getByText('Browser offline', { exact: true }).waitFor();
      assert.equal(await retry.isVisible(), false);
      assert.ok((await metrics(page)).fits);
      await context.setOffline(false);
      await page.getByText('Browser online; Worker not rechecked', { exact: true }).waitFor();
      const reconnected = await metrics(page);
      assert.ok(reconnected.hits && reconnected.fits, JSON.stringify(reconnected));
      assert.equal(await title.inputValue(), 'Synthetic unsaved mobile navigation draft');
      assert.equal(await page.evaluate(() => globalThis.mobileTopIO), 0);
      assert.deepEqual(requestHistory, [], 'Navigation, appearance disclosure and connectivity must not send requests.');

      syntheticFailure = true;
      let releaseHealth;
      heldHealth = new Promise(resolve => { releaseHealth = resolve; });
      try {
        await retry.press('Enter');
        await page.getByText('Checking the Worker…', { exact: true }).waitFor();
        assert.equal(await retry.getAttribute('aria-disabled'), 'true');
        await page.evaluate(() => scrollTo(0, 0));
        assert.ok((await metrics(page)).fits);
      } finally { releaseHealth(); }
      await page.getByText('Worker unavailable', { exact: true }).waitFor();
      const unavailable = await metrics(page);
      assert.ok(unavailable.hits && unavailable.fits && unavailable.statusContrast >= 4.5, JSON.stringify(unavailable));
      syntheticFailure = false;
      await retry.press('Enter');
      await page.getByText('Worker connected', { exact: true }).waitFor();
      assert.equal(await status.evaluate(node => node === document.activeElement), true);
      assert.deepEqual(requestHistory, ['GET /api/health', 'GET /api/health']);
      assert.equal(await page.evaluate(() => globalThis.mobileTopIO), 0);
      assert.equal(await title.inputValue(), 'Synthetic unsaved mobile navigation draft');
      await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
      assert.equal(await nav.isVisible(), false);
      assert.equal(await owner.isVisible(), false);
      assert.equal(await skip.count(), 0, 'Lock removes the skip link from the accessible owner shell.');
      assert.equal(await anyCurrent.count(), 0, 'Lock also clears current-location metadata.');
      assert.equal(await appearance.isVisible(), true);
      assert.equal(await title.inputValue(), '');
      assert.deepEqual(requestHistory, ['GET /api/health', 'GET /api/health'], 'Lock is still local.');
      assert.deepEqual(blocked, []);
      console.log(`Mobile top ${colorScheme}: 320/375/390/430 two rows and y185, 320/200% System/DejaVu text fits with real keyboard targets, 851+/desktop unchanged, Worker retry explicit only, Lock local.`);
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
