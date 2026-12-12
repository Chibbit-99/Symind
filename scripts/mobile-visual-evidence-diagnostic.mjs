import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const app = 'http://127.0.0.1:8787', lab = 'http://127.0.0.1:8891';
const token = process.env.SYMIND_SMOKE_TOKEN;
assert.ok(token && /^[A-Za-z0-9_-]{43}$/.test(token));
const directory = 'visual-evidence';
await mkdir(directory);
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
const rows = [];
const snap = (page, key) => page.screenshot({
  path: directory + '/' + key + '.png',
  clip: { x: 0, y: 0, width: page.viewportSize().width, height: 300 },
});
async function metric(page, reference = false) {
  return page.evaluate(ref => {
    const q = selector => document.querySelector(selector);
    const nav = q(ref ? '#nav' : '#desk-nav');
    const box = node => node?.getBoundingClientRect();
    const visible = node => box(node)?.width > 0 && box(node)?.height > 0 && getComputedStyle(node).visibility !== 'hidden';
    const links = [...nav.querySelectorAll(ref ? 'button' : 'a')].filter(visible);
    const actions = [...document.querySelectorAll(ref ? '#theme-toggle' : '.desk-owner-jump,.desk-theme-button,#service-recheck')].filter(visible);
    const geometry = node => !node ? null : Object.fromEntries(['x','y','width','height'].map(k => [k, Math.round(box(node)[k] * 10) / 10]));
    const checks = [...actions, ...links].map(node => {
      const r = box(node), range = document.createRange();
      range.selectNodeContents(node);
      return { name: (node.getAttribute('aria-label') || node.textContent.trim()).replace(/\s+/g, ' '),
        hit: node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        fit: [...range.getClientRects()].every(p => p.left >= r.left - 1 && p.right <= r.right + 1 &&
          p.top >= r.top - 1 && p.bottom <= r.bottom + 1) };
    });
    return { viewport: innerWidth, document: document.documentElement.scrollWidth,
      header: geometry(q(ref ? '.topbar' : '.desk-topbar')),
      nav: geometry(nav), rows: new Set(links.map(node => Math.round(box(node).top))).size,
      heading: geometry(q(ref ? '#content h1' : '.desk-overview-heading h1')), checks };
  }, reference);
}
async function record(page, key, reference = false, always = true) {
  await page.evaluate(async () => { await document.fonts.ready; scrollTo(0, 0); });
  const result = await metric(page, reference);
  rows.push({ key, ...result });
  if (always || result.document > result.viewport || result.checks.some(c => !c.hit || !c.fit)) await snap(page, key);
}
try {
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ colorScheme: theme, viewport: { width: 390, height: 850 }, serviceWorkers: 'block' });
    try {
      await context.route('**/*', route => {
        const req = route.request(), url = new URL(req.url());
        const allowed = ((url.origin === app || url.origin === lab) && req.method() === 'GET') ||
          (url.origin === app && url.pathname === '/api/owner/login' && req.method() === 'POST');
        return allowed ? route.continue() : route.abort();
      });
      const reference = await context.newPage();
      await reference.goto(lab);
      await reference.locator('#content h1').waitFor();
      await record(reference, '390-lab-' + theme, true);
      const page = await context.newPage();
      await page.goto(app);
      await page.getByText('Sign in with your deployment’s access token.', { exact: true }).waitFor();
      if (theme === 'light') {
        await page.setViewportSize({ width: 320, height: 850 });
        await record(page, '320-signed-out');
      }
      const reads = Promise.all(['/api/owner/connections/canvas','/api/owner/goals/school-day','/api/owner/inbox','/api/owner/activity','/api/owner/today/canvas']
        .map(path => page.waitForResponse(app + path)));
      await page.getByLabel('Owner access token').evaluate((node, value) => { node.value = value; }, token);
      await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
      await reads;
      await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
      await page.getByText('Worker connected', { exact: true }).waitFor();
      for (const width of [320, 390, 430, 580, 581, 850, 851]) {
        await page.setViewportSize({ width, height: 850 });
        await record(page, width + '-app-' + theme, false, width === 390 || width === 430 || (width === 320 && theme === 'light'));
      }
      if (theme === 'light') {
        await page.setViewportSize({ width: 320, height: 850 });
        await page.getByRole('button', { name: 'Lock this tab', exact: true }).click();
        await page.getByText(/This tab is locked locally/).waitFor();
        await record(page, '320-locked');
      }
    } finally { await context.close(); }
  }
  await writeFile(directory + '/geometry.json', JSON.stringify({ source: process.env.VISUAL_PRODUCT_SHA, chrome: browser.version(), rows }, null, 2) + '\n');
  console.log('Sandboxed Chrome ' + browser.version() + ', product ' + process.env.VISUAL_PRODUCT_SHA);
  for (const {key, viewport, document, header, nav, rows: count, heading, checks} of rows) {
    console.log(JSON.stringify({key,viewport,document,header,nav,count,heading,failed:checks.filter(c=>!c.hit||!c.fit)}));
  }
} finally { await browser.close(); }
