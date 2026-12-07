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
const reads = ['/api/owner/connections/canvas', '/api/owner/goals/school-day',
  '/api/owner/inbox', '/api/owner/activity', '/api/owner/today/canvas'];
const prompts = ['Synthetic first question?', 'Synthetic second question?', 'Synthetic third question?'];
const answers = ['Private fixture answer 1', 'Private fixture answer 2', 'Private fixture answer 3'];
const hints = ['Private fixture hint 1', 'Private fixture hint 2', 'Private fixture hint 3'];
const isFocused = locator => locator.evaluate(e => document.activeElement === e);
const expectText = (locator, text) => locator.getByText(text, { exact: true }).waitFor();

try {
  for (const [theme, font] of [['light', ''], ['dark', 'DejaVu Sans']]) {
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, serviceWorkers: 'block', colorScheme: theme });
    const requests = [];
    const denied = [];
    await context.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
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
    const panel = page.locator('#quick-review');
    const button = name => panel.getByRole('button', { name, exact: true });
    const previous = button('Previous recall prompt');
    const previousDOM = panel.locator('button').filter({ hasText: /^Previous recall prompt$/ });
    const next = button('Next recall prompt');
    const finish = button('Finish recall pass');
    const feedback = button('Start feedback');
    const prompt = panel.locator('#quick-review-prompt');
    const answer = panel.locator('#quick-review-answer');
    const hint = panel.locator('#quick-review-hint');
    const input = panel.getByLabel('Review pairs', { exact: true });
    const hintInput = panel.getByLabel('Optional hints', { exact: true });
    const recall = panel.getByRole('checkbox', { name: 'Try all prompts before feedback', exact: true });
    const keep = panel.getByRole('checkbox', { name: 'Keep missed cards in this tab for one optional retry round', exact: true });
    const draft = page.getByRole('form', { name: 'Add a manual deadline', exact: true }).getByLabel('Title', { exact: true });
    const fill = async (recallFirst, keepMissed = false) => {
      await input.fill(prompts.map((p, i) => p + ' | ' + answers[i]).join('\n'));
      await hintInput.fill(hints.join('\n'));
      await recall.setChecked(recallFirst);
      await keep.setChecked(keepMissed);
    };
    const privateContentHidden = async () => {
      assert.equal(await answer.textContent(), '');
      assert.equal(await hint.textContent(), '');
      assert.doesNotMatch(await panel.innerHTML(), /Private fixture (?:answer|hint)/);
      assert.equal(await button('Reveal answer').isVisible(), false);
      assert.equal(await button('Reveal hint').isVisible(), false);
      assert.equal(await button('Got it').isVisible(), false);
    };
    const at = async n => {
      await expectText(panel, 'Recall prompt ' + n + ' of 3.');
      assert.equal(await prompt.textContent(), prompts[n - 1]);
      assert.equal(await isFocused(prompt), true);
      await privateContentHidden();
    };
    const isUnavailable = async () => {
      assert.equal(await previous.isVisible(), false);
      assert.equal(await previousDOM.isDisabled(), true);
    };
    const fit = async control => {
      await control.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
      assert.equal(await control.evaluate(e => {
        const r = e.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(e);
        return r.left >= 0 && r.right <= innerWidth &&
          document.elementFromPoint(r.left + 3, r.top + r.height / 2) === e &&
          [...text.getClientRects()].every(glyph => glyph.left >= r.left && glyph.right <= r.right);
      }), true);
    };

    await page.goto(origin.href);
    await expectText(page, 'Sign in with your deployment’s access token.');
    assert.equal(await panel.isVisible(), false);
    const wait = Promise.all(reads.map(path => page.waitForResponse(origin.origin + path)));
    await page.getByLabel('Owner access token').evaluate((e, value) => { e.value = value; }, token);
    await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
    await wait;
    await panel.waitFor();
    await draft.fill('Unsubmitted synthetic planner draft');
    await fill(false);
    const before = requests.toSorted();
    await context.setOffline(true);
    await expectText(page, 'Browser offline');
    await page.evaluate(() => {
      globalThis.recallPreviousIO = [];
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = proto[name];
          proto[name] = function (...args) { globalThis.recallPreviousIO.push(name); return original.apply(this, args); };
        }
      }
    });
    await button('Start review').press('Enter');
    await expectText(panel, 'Card 1 of 3.');
    await isUnavailable();
    await button('Clear review').press('Enter');
    await fill(true, true);
    await button('Start review').press('Enter');
    await at(1);
    await isUnavailable();
    assert.equal(await panel.locator('#quick-review-input').inputValue(), '');
    assert.equal(await panel.locator('#quick-review-hints').inputValue(), '');
    await previousDOM.dispatchEvent('click');
    await at(1);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(next), true);
    await page.keyboard.press('Enter');
    await at(2);
    await fit(previous);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(next), true);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(previous), true);
    await page.keyboard.press('Space');
    await at(1);
    await isUnavailable();

    await page.evaluate(family => {
      document.documentElement.style.fontSize = '200%';
      if (family) document.documentElement.style.fontFamily = family;
    }, font);
    await next.press('Enter');
    await at(2);
    await next.press('Enter');
    await at(3);
    await fit(previous);
    await fit(finish);
    await previous.click();
    await at(2);
    await previous.press('Enter');
    await at(1);
    await isUnavailable();
    await next.press('Enter');
    await at(2);
    await next.press('Enter');
    await at(3);
    await finish.press('Enter');
    assert.equal(await isFocused(feedback), true);
    await isUnavailable();
    await privateContentHidden();
    await previousDOM.dispatchEvent('click');
    await expectText(panel, 'Recall pass complete. Start feedback when ready.');
    await feedback.press('Enter');
    await isUnavailable();
    for (const [i, expected] of prompts.entries()) {
      await expectText(panel, 'Card ' + (i + 1) + ' of 3.');
      assert.equal(await prompt.textContent(), expected);
      assert.equal(await answer.textContent(), '');
      assert.equal(await hint.textContent(), '');
      await button('Reveal answer').press('Enter');
      assert.equal(await answer.textContent(), answers[i]);
      await button(i === 0 ? 'Needs practice' : 'Got it').press('Enter');
    }
    await expectText(panel, 'Review complete. Got it: 2. Needs practice: 1.');
    await isUnavailable();
    await button('Retry missed cards').press('Enter');
    await expectText(panel, 'Card 1 of 1.');
    assert.equal(await prompt.textContent(), prompts[0]);
    assert.equal(await answer.textContent(), '');
    await isUnavailable();
    await button('Clear review').press('Enter');
    assert.equal(await prompt.textContent(), '');
    await isUnavailable();
    await fill(true);
    await button('Start review').press('Enter');
    await next.press('Enter');
    await at(2);
    assert.equal(await draft.inputValue(), 'Unsubmitted synthetic planner draft');
    await page.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    assert.equal(await panel.isVisible(), false);
    await isUnavailable();
    await previousDOM.dispatchEvent('click');
    assert.equal(await prompt.textContent(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await hint.textContent(), '');
    assert.deepEqual(await page.evaluate(() => globalThis.recallPreviousIO), []);
    assert.deepEqual(requests.toSorted(), before);
    assert.deepEqual(denied, []);
    assert.equal(errors, 0);
    await context.close();
  }
  console.log('Offline Quick Review Previous: native 320px normal/200% keyboard and pointer, prompt focus, no private answers or scoring until feedback, existing retry and lock, zero additional I/O.');
} finally {
  await browser.close();
}
