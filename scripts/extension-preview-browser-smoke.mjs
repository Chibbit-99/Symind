// Regular Chrome DOM smoke only; cannot grant the toolbar activeTab lease.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { maxSelectionLinks, maxSelectionText, readSelection } from '../apps/extension/selection.js';

const url = 'https://symind-selection.test/lesson?excluded=fixture';
const frameUrl = 'https://symind-selection.test/frame';
const popupUrl = 'https://symind-selection.test/popup.html';
const source = name => new URL(`../apps/extension/${name}`, import.meta.url);
const manifest = JSON.parse(await readFile(source('manifest.json'), 'utf8'));
const popupAssets = new Map(await Promise.all([
  ['popup.html', 'text/html'], ['popup.css', 'text/css'], ['popup.js', 'text/javascript'], ['selection.js', 'text/javascript'],
].map(async ([name, contentType]) => [new URL(name, popupUrl).href, {
  contentType, body: await readFile(source(name), 'utf8'),
  headers: name.endsWith('.html') ? { 'Content-Security-Policy': manifest.content_security_policy.extension_pages } : {},
}])));
const fixture = `
<!doctype html><meta charset="utf-8"><title>Synthetic selection fixture</title>
<p id="study">The <strong>synthetic study</strong> passage links to
  <a id="valid" href="/reference?excluded=fixture#hidden">an approved reference</a>,
  <a href="mailto:test@example.test">an email string</a> and
  <a href="https://synthetic:credential@elsewhere.test/a">a credential URL</a>.
  <a href="/reference?duplicated=1">Same reference</a>.
</p>
<p><a id="other" href="/unselected">This adjacent link is not selected.</a></p>
<p><input id="input" value="synthetic field data"><input id="password" type="password" value="synthetic dummy"></p>
<p id="edit" contenteditable="true">Synthetic editable text</p>
<div id="mixed">Plain before <span contenteditable="true">synthetic private edit</span> plain after</div>
<button id="leave-editor" type="button">Leave the editor fixture</button>
<p id="visible">Visible fixture <span style="display:none">hidden fixture</span> only.</p>
<p id="large">${'x'.repeat(5_001)}</p>
<div id="wide">${Array.from({ length: 500 }, () => '<span>x</span>').join('')}</div>
<p id="many-links">${Array.from({ length: 17 }, (_, i) => `<a href="/listed/${i}">Ref</a> `).join('')}</p>
<iframe src="${frameUrl}"></iframe>
`;
const launch = process.env.SYMIND_TEST_CHROMIUM
  ? { executablePath: process.env.SYMIND_TEST_CHROMIUM }
  : { channel: 'chrome' };
const launchStarted = performance.now();
const launchElapsed = () => Math.round(performance.now() - launchStarted);
const browser = await chromium.launch({ ...launch, headless: true, timeout: 40_000 }).catch(error => {
  console.error('Chrome DOM smoke launch failed after %d ms.', launchElapsed());
  throw error;
});
try {
  console.log('Chrome DOM smoke launch ready in %d ms; runtime %s.', launchElapsed(), browser.version());
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true,
    viewport: { width: 320, height: 720 } });
  const outside = [];
  const popupRequests = [];
  await context.route('**/*', route => {
    const request = route.request();
    if (request.method() === 'GET' && request.url() === url) return route.fulfill({ contentType: 'text/html', body: fixture });
    if (request.method() === 'GET' && request.url() === frameUrl) {
      return route.fulfill({ contentType: 'text/html', body: '<p id="frame-selection">Synthetic iframe text</p>' });
    }
    if (request.url() === 'https://symind-selection.test/favicon.ico') return route.fulfill({ status: 404 });
    const asset = popupAssets.get(request.url());
    if (asset && request.method() === 'GET') {
      popupRequests.push(request.url());
      return route.fulfill(asset);
    }
    outside.push(request.url());
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(url);
  const read = (expectedUrl = url) => page.evaluate(readSelection, {
    expectedUrl, textLimit: maxSelectionText, linkLimit: maxSelectionLinks,
  });
  const select = id => page.evaluate(selector => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(selector));
    selection.removeAllRanges();
    selection.addRange(range);
  }, id);

  assert.deepEqual(await read(), { state: 'empty' });
  await select('#study');
  const study = await read();
  assert.equal(study.state, 'ready');
  assert.match(study.text, /^The synthetic study passage links to/);
  assert.doesNotMatch(study.text, /adjacent link|synthetic private edit/);
  assert.deepEqual(study.links, ['https://symind-selection.test/reference']);
  assert.equal(study.truncated, false);
  assert.deepEqual(await read(`${url}#different`), { state: 'changed' });

  // A range entirely inside the anchor Text node should include that anchor.
  await page.evaluate(() => {
    const range = document.createRange();
    const text = document.querySelector('#valid').firstChild;
    range.setStart(text, 3);
    range.setEnd(text, 11);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  });
  assert.deepEqual(await read(), {
    state: 'ready', text: 'approved', links: ['https://symind-selection.test/reference'], truncated: false,
  });

  for (const id of ['#input', '#password']) {
    await page.locator(id).focus();
    await page.locator(id).evaluate(input => input.select());
    assert.deepEqual(await read(), { state: 'editable' });
  }
  await page.evaluate(() => document.activeElement?.blur());
  await select('#edit');
  assert.deepEqual(await read(), { state: 'editable' });
  await select('#mixed');
  assert.deepEqual(await read(), { state: 'editable' });
  // A programmatic range in ordinary text can leave Chromium's previous
  // editing host focused. The privacy guard should still refuse that state.
  await select('#visible');
  const retainedEditorFocus = await page.evaluate(() => Boolean(document.activeElement?.isContentEditable));
  if (retainedEditorFocus) assert.deepEqual(await read(), { state: 'editable' });
  console.log(`Chrome fixture retained editable focus after a programmatic range change: ${retainedEditorFocus}.`);

  // Use a real synthetic click outside the editor before reading ordinary text.
  await page.locator('#leave-editor').click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'leave-editor');
  await select('#visible');
  assert.equal(await page.evaluate(() => Boolean(document.activeElement?.isContentEditable)), false);
  const visible = await read();
  assert.equal(visible.state, 'ready');
  assert.doesNotMatch(visible.text, /hidden fixture/);
  await select('#large');
  const capped = await read();
  assert.equal(capped.state, 'ready');
  assert.equal(capped.text.length, maxSelectionText);
  assert.equal(capped.truncated, true);
  await select('#wide');
  const wide = await read();
  assert.equal(wide.state, 'ready');
  assert(wide.text.length > 0 && wide.text.length < 500);
  assert.equal(wide.truncated, true);
  await select('#many-links');
  const links = await read();
  assert.equal(links.links.length, maxSelectionLinks);
  assert.equal(links.truncated, true);

  const frame = page.frame({ url: frameUrl });
  assert(frame);
  assert.deepEqual(await frame.evaluate(readSelection, {
    expectedUrl: frameUrl, textLimit: maxSelectionText, linkLimit: maxSelectionLinks,
  }), { state: 'changed' });
  const selectedText = 'Synthetic study selection <b>literal</b>\n学習 — second line';
  await context.addInitScript(({ popup, activeUrl, selectedText }) => {
    if (location.href !== popup) return;
    globalThis.captureFixture = { selectedText, injections: 0, revoked: [] };
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = value => {
      globalThis.captureFixture.revoked.push(value);
      return revoke.call(URL, value);
    };
    globalThis.chrome ??= {};
    Object.assign(globalThis.chrome, {
      tabs: { query: async () => [{ id: 1, active: true, incognito: false, url: activeUrl }] },
      scripting: { executeScript: async () => {
        globalThis.captureFixture.injections++;
        return [{ frameId: 0, result: { state: 'ready', text: globalThis.captureFixture.selectedText,
          links: ['https://symind-selection.test/reference'], truncated: false } }];
      } },
    });
  }, { popup: popupUrl, activeUrl: url, selectedText });
  const popup = await context.newPage();
  const errors = [];
  popup.on('pageerror', error => errors.push(error.name));
  await popup.goto(popupUrl);
  assert.deepEqual(popupRequests.toSorted(), [...popupAssets.keys()].toSorted());
  const assetCount = popupRequests.length;
  await context.setOffline(true);
  const preview = popup.getByRole('button', { name: 'Preview selection', exact: true });
  const prepare = popup.getByRole('button', { name: 'Prepare selection text', exact: true });
  const link = popup.locator('#capture-download');
  let saved = 0;
  popup.on('download', () => { saved++; });
  assert.equal(await popup.evaluate(() => globalThis.captureFixture.injections), 0);
  assert.equal(await link.getAttribute('href'), null);
  await preview.press('Enter');
  await prepare.waitFor();
  assert.equal(await popup.locator('#text').textContent(), selectedText);
  assert.match(await popup.locator('#links').textContent(), /symind-selection\.test\/reference/);
  await prepare.press('Enter');
  assert.equal(await popup.locator('#capture-status').textContent(), 'Text file ready. Nothing has been downloaded.');
  assert.equal(await link.evaluate(el => el === document.activeElement), true);
  const downloadedUrl = await link.getAttribute('href');
  assert.ok(downloadedUrl?.startsWith('blob:'));
  assert.equal(saved, 0);
  const [file] = await Promise.all([popup.waitForEvent('download'), link.press('Enter')]);
  assert.equal(file.suggestedFilename(), 'symind-selection.txt');
  assert.deepEqual(await readFile(await file.path()), Buffer.from(selectedText));
  assert.equal(saved, 1);
  assert.equal(await popup.evaluate(() => globalThis.captureFixture.injections), 1);
  await popup.getByRole('button', { name: 'Clear preview', exact: true }).press('Enter');
  assert.equal(await link.getAttribute('href'), null);
  assert.equal(await popup.locator('#text').textContent(), '');
  await preview.press('Enter');
  await prepare.press('Enter');
  const replaced = await link.getAttribute('href');
  await popup.evaluate(() => { globalThis.captureFixture.selectedText = 'Replacement selection'; });
  await preview.press('Enter');
  assert.equal(await link.getAttribute('href'), null);
  await prepare.press('Enter');
  const closed = await link.getAttribute('href');
  await popup.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await link.getAttribute('href'), null);
  assert.equal(await popup.locator('#text').textContent(), '');
  const revocations = await popup.evaluate(() => globalThis.captureFixture.revoked);
  for (const value of [downloadedUrl, replaced, closed]) {
    assert.ok(value?.startsWith('blob:') && revocations.includes(value));
  }
  assert.equal(saved, 1);
  assert.equal(popupRequests.length, assetCount);
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
  console.log('Chrome DOM smoke passed: bounded selected text, sanitized links, editable/frame rejection; exact CSP popup downloaded only visible UTF-8 text on explicit activation, and revoked stale links. Toolbar grant not exercised.');
} finally { await browser.close(); }
