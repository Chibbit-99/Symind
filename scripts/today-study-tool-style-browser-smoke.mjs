import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const origin = new URL(process.env.SYMIND_SMOKE_ORIGIN);
assert.equal(origin.origin, `http://127.0.0.1:${origin.port}`);
assert.equal(origin.pathname, '/');
assert.equal(origin.username + origin.password + origin.search + origin.hash, '');
const token = process.env.SYMIND_SMOKE_TOKEN;
if (!token) throw new Error('A synthetic local test token is required.');
const executablePath = process.env.SYMIND_SMOKE_CHROMIUM;
const browser = await chromium.launch(executablePath ? { executablePath, chromiumSandbox: true } : { channel: 'chrome' });
const paths = ['/api/owner/connections/canvas', '/api/owner/goals/school-day', '/api/owner/inbox',
  '/api/owner/activity', '/api/owner/today/canvas'];
try {
  for (const colorScheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ colorScheme, serviceWorkers: 'block', reducedMotion: 'reduce', viewport: { width: 320, height: 800 } });
    const page = await ctx.newPage();
    const blocked = [];
    await ctx.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === origin.origin && (request.method() === 'GET' ||
          request.method() === 'POST' && url.pathname === '/api/owner/login')) return route.continue();
      blocked.push(request.method());
      return route.abort();
    });
    await page.goto(origin.href);
    await page.getByText('Sign in with your deployment’s access token.', { exact:true }).waitFor();
    const nav = page.getByRole('navigation',{name:'Study desk',exact:true});
    assert.equal(await nav.isVisible(),false);
    const ready = paths.map(path => page.waitForResponse(origin.origin + path));
    await page.getByLabel('Owner access token').evaluate((e, token) => { e.value = token; }, token);
    await Promise.all([...ready, page.getByRole('button',{name:'Sign in',exact:true}).press('Enter')]);
    await page.getByText('Signed in as the owner.',{exact:true}).waitFor();
    const draft = page.getByRole('form',{name:'Add a manual deadline',exact:true}).getByLabel('Title',{exact:true});
    await draft.fill('Synthetic unsent draft');
    const tools = page.getByRole('navigation', { name: 'Local study tools', exact: true });
    const shortcuts = [
      ['Focus timer', '#focus-timer'], ['Practice target', '#practice-target'], ['Quick review', '#quick-review'],
    ];
    const add = page.getByRole('link', { name: 'Add deadline', exact: true });
    assert.equal(await tools.getByRole('link').count(), 3);
    assert.equal(await nav.getByRole('link').count(), 7);
    await page.getByText('Worker connected', { exact: true }).waitFor();

    for (const [width, zoom, font] of [[1360, 100, ''], [320, 100, ''], [320, 200, ''], [320, 200, 'DejaVu Sans']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(({ zoom, font }) => {
        document.documentElement.style.fontSize = `${zoom}%`;
        document.documentElement.style.fontFamily = font;
        window.scrollTo(0, 0);
      }, { zoom, font });
      const measure = await tools.evaluate(group => {
        const edges = group.getBoundingClientRect();
        const box = group.closest('.desk-action-panel').getBoundingClientRect();
        const links = [...group.querySelectorAll('a')].map(link => {
          const rect = link.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(link);
          const styles = getComputedStyle(link);
          return { bounds: [rect.x, rect.y, rect.width, rect.height], border: styles.borderTopWidth,
            radius: styles.borderTopLeftRadius, decoration: styles.textDecorationLine,
            foreground: styles.color, background: styles.backgroundColor,
            fits: rect.left >= edges.left - .5 && rect.right <= edges.right + .5 &&
              rect.right <= innerWidth && [...range.getClientRects()].every(r =>
                r.left >= rect.left && r.right <= rect.right && r.top >= rect.top && r.bottom <= rect.bottom),
          };
        });
        return { box: [box.x, box.y, box.width, box.height], doc: document.documentElement.scrollWidth, links };
      });
      assert.equal(measure.doc, width);
      assert.equal(measure.links.length, 3);
      for (const link of measure.links) {
        assert.equal(link.fits, true);
        assert.equal(link.border, '1px');
        assert.equal(link.radius, '6px');
        assert.equal(link.decoration, 'none');
        assert.equal(link.foreground, colorScheme === 'dark' ? 'rgb(238, 241, 246)' : 'rgb(32, 38, 49)');
        assert.equal(link.background, colorScheme === 'dark' ? 'rgb(27, 32, 41)' : 'rgb(255, 255, 255)');
        assert(link.bounds[3] >= 39);
        if (zoom === 100 && width === 1360) assert.equal(link.bounds[3], 39);
      }
      console.log(colorScheme, width, zoom, font || 'system', measure.box, measure.links.map(link => link.bounds));
    }

    await ctx.setOffline(true);
    await page.getByText('Browser offline', { exact: true }).waitFor();
    const requests = [];
    page.on('request', request => requests.push(request.method()));
    await page.evaluate(() => {
      globalThis.todayToolIO = [];
      for (const [prototype, methods] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [IDBObjectStore.prototype, ['add', 'delete', 'put', 'clear']],
        [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const method of methods) {
          const original = prototype[method];
          prototype[method] = function (...args) {
            globalThis.todayToolIO.push(method);
            return original.apply(this, args);
          };
        }
      }
    });
    for (const [index, [name, dest]] of shortcuts.entries()) {
      await add.focus();
      for (let n = 0; n <= index; n++) await page.keyboard.press('Tab');
      const shortcut = tools.getByRole('link', { name, exact: true });
      assert.equal(await shortcut.getAttribute('href'), dest);
      assert.equal(await shortcut.evaluate(link => {
        const styles = getComputedStyle(link);
        const bounds = link.getBoundingClientRect();
        return link === document.activeElement && link.matches(':focus-visible') && styles.outlineWidth === '3px' &&
          link.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      }), true);
      await page.keyboard.press('Enter');
      await page.waitForURL(url => url.hash === dest);
      assert.equal(await page.locator(dest).evaluate(section => section === document.activeElement), true);
      assert.equal(await draft.inputValue(), 'Synthetic unsent draft');
      await page.goBack();
      await page.waitForURL(url => url.hash === '');
    }
    assert.deepEqual(await page.evaluate(() => globalThis.todayToolIO), []);
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await tools.isVisible(), false);
    assert.equal(await nav.isVisible(), false);
    assert.equal(await page.locator('#draft-form [name=title]').inputValue(), '');
    assert.deepEqual(requests, []);
    assert.deepEqual(blocked, []);
    await ctx.close();
  }
} finally { await browser.close(); }
console.log('Today study actions: 320px/200%, native keyboard/hash/Back in both themes, retained draft and Lock, no additional I/O.');
