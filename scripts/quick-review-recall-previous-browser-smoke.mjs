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
    const revisit = button('Revisit last recall prompt');
    const revisitDOM = panel.locator('button').filter({ hasText: /^Revisit last recall prompt$/ });
    const revisitUnavailable = async () => {
      assert.equal(await revisit.isVisible(), false);
      assert.equal(await revisitDOM.isDisabled(), true);
    };
    const prompt = panel.locator('#quick-review-prompt');
    const answer = panel.locator('#quick-review-answer');
    const scratchToggle = panel.locator('summary').filter({ hasText: /^Type a private answer$/ });
    const scratch = panel.locator('#quick-review-scratch-input');
    const compare = button('Reveal answer to compare');
    const comparison = panel.locator('#quick-review-scratch-comparison');
    const emptyScratch = async () => {
      assert.equal(await scratch.inputValue(), '');
      assert.equal(await scratch.isVisible(), false);
      assert.equal(await comparison.textContent(), '');
      assert.equal(await comparison.isVisible(), false);
      assert.equal(await answer.getAttribute('aria-describedby'), null);
    };
    const typeScratch = async text => {
      await scratchToggle.press('Space');
      await page.keyboard.press('Tab');
      assert.equal(await isFocused(scratch), true);
      await scratch.fill(text);
    };
    const hint = panel.locator('#quick-review-hint');
    const input = panel.getByLabel('Review pairs', { exact: true });
    const hintInput = panel.getByLabel('Optional hints', { exact: true });
    const recall = panel.getByRole('checkbox', { name: 'Try all prompts before feedback', exact: true });
    const keep = panel.getByRole('checkbox', { name: 'Keep missed cards in this tab for one optional retry round', exact: true });
    const hintFirst = panel.getByRole('checkbox', { name: 'Reveal the hint before the answer', exact: true });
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
      assert.equal(await scratchToggle.isVisible(), false);
      await emptyScratch();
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
    const before = requests.toSorted();
    await context.setOffline(true);
    await expectText(page, 'Browser offline');
    await page.evaluate(() => {
      globalThis.recallPreviousIO = [];
      globalThis.missedFixtureFiles = [];
      const create = URL.createObjectURL;
      URL.createObjectURL = blob => {
        globalThis.missedFixtureFiles.push(blob.text());
        return create.call(URL, blob);
      };
      for (const [proto, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
        [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
        for (const name of names) {
          const original = proto[name];
          proto[name] = function (...args) { globalThis.recallPreviousIO.push(name); return original.apply(this, args); };
        }
      }
    });
    await fill(false, true);
    await button('Start review').press('Enter');
    await expectText(panel, 'Card 1 of 3.');
    await isUnavailable();
    await emptyScratch();
    await page.evaluate(family => {
      document.documentElement.style.fontSize = '200%';
      if (family) document.documentElement.style.fontFamily = family;
    }, font);
    await fit(scratchToggle);
    await typeScratch('Synthetic attempt that must be discarded by deferring');
    await button('Come back to this card').press('Enter');
    assert.equal(await prompt.textContent(), prompts[1]);
    await emptyScratch();
    const attempt = '<mark>Synthetic private scratch</mark>\n' + 'X'.repeat(117);
    await typeScratch(attempt);
    await button('Reveal hint').press('Enter');
    assert.equal(await hint.textContent(), hints[1]);
    assert.equal(await scratch.inputValue(), attempt);
    await scratch.focus();
    assert.equal(await answer.textContent(), '');
    assert.equal(await button('Got it').isVisible(), false);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(compare), true);
    await fit(compare);
    await page.keyboard.press('Enter');
    assert.equal(await answer.textContent(), answers[1]);
    assert.equal(await isFocused(answer), true);
    assert.equal(await answer.getAttribute('aria-describedby'), 'quick-review-scratch-comparison');
    assert.equal(await comparison.textContent(), 'Your answer: ' + attempt);
    assert.equal(await comparison.locator('mark').count(), 0);
    assert.equal(await scratch.inputValue(), '');
    assert.equal(await comparison.evaluate(e => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return [...range.getClientRects()].every(r => r.left >= 0 && r.right <= innerWidth);
    }), true);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(button('Got it')), true);
    await button('Needs practice').press('Enter');
    assert.equal(await prompt.textContent(), prompts[2]);
    await emptyScratch();
    await typeScratch('Synthetic scratch before leaving for Activity');
    await page.locator('#desk-nav a[href="#activity"]').press('Enter');
    await page.waitForFunction(() => document.querySelector('#quick-review-scratch-input').value === '');
    await page.goBack({ waitUntil: 'commit' });
    assert.equal(await prompt.textContent(), prompts[2]);
    await emptyScratch();
    await typeScratch('Synthetic scratch before collapsing');
    await scratchToggle.press('Enter');
    await emptyScratch();
    await button('Reveal answer').press('Enter');
    assert.equal(await comparison.textContent(), '');
    await button('Got it').press('Enter');
    assert.equal(await prompt.textContent(), prompts[0]);
    await button('Reveal answer').press('Enter');
    assert.equal(await comparison.textContent(), '');
    await button('Got it').press('Enter');
    await expectText(panel, 'Review complete. Got it: 2. Needs practice: 1.');
    await button('Prepare missed cards file').press('Enter');
    const missedCopy = await page.evaluate(async () => Promise.all(globalThis.missedFixtureFiles));
    assert.deepEqual(missedCopy.map(JSON.parse), [
      { kind: 'symind-quick-review', version: 1, cards: [{ prompt: prompts[1], answer: answers[1], hint: hints[1] }] },
    ]);
    await button('Retry missed cards').press('Enter');
    await emptyScratch();
    await typeScratch('Synthetic scratch before clearing review');
    await button('Clear review').press('Enter');
    await emptyScratch();
    await fill(false);
    await button('Start review').press('Enter');
    await typeScratch('Synthetic scratch before pagehide');
    // The non-retained pagehide also wipes the scratch without depending on
    // the separate retained-document owner lock in main.ts.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await emptyScratch();
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('font-size');
      document.documentElement.style.removeProperty('font-family');
    });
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
    await revisitDOM.dispatchEvent('click');
    await expectText(panel, 'Recall pass complete. Start feedback when ready.');
    await fit(revisit);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(revisit), true);
    await page.keyboard.press('Space');
    await at(3);
    assert.equal(await previous.isVisible(), true);
    await revisitUnavailable();
    await previous.press('Enter');
    await at(2);
    await next.press('Enter');
    await at(3);
    await finish.press('Enter');
    assert.equal(await isFocused(feedback), true);
    await privateContentHidden();
    await feedback.press('Enter');
    await isUnavailable();
    await revisitUnavailable();
    await revisitDOM.dispatchEvent('click');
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
    await input.fill('Synthetic original question? | Synthetic swapped prompt');
    await hintInput.fill('Omitted swapped hint');
    await recall.setChecked(true);
    await panel.getByRole('checkbox', { name: 'Swap prompts and answers', exact: true }).check();
    await button('Start review').press('Enter');
    await expectText(panel, 'Recall prompt 1 of 1.');
    await finish.press('Enter');
    await revisit.press('Enter');
    await expectText(panel, 'Recall prompt 1 of 1.');
    await isUnavailable();
    await revisitUnavailable();
    assert.equal(await prompt.textContent(), 'Synthetic swapped prompt');
    assert.doesNotMatch(await panel.innerHTML(), /Synthetic original question|Omitted swapped hint/);
    await privateContentHidden();
    await finish.press('Enter');
    await button('Clear review').press('Enter');
    await revisitUnavailable();
    await revisitDOM.dispatchEvent('click');
    assert.equal(await prompt.textContent(), '');

    // Existing opt-out round above reveals the answer directly, including hinted cards.
    await fill(true, true);
    await hintInput.fill([hints[0], '', hints[2]].join('\n'));
    await hintFirst.check();
    await button('Start review').press('Enter');
    await at(1);
    await next.press('Enter');
    await next.press('Enter');
    await finish.press('Enter');
    await expectText(panel, 'Recall pass complete. Start feedback when ready.');
    await feedback.press('Enter');
    await expectText(panel, 'Card 1 of 3. Reveal the authored hint before the answer.');
    const reveal = button('Reveal answer');
    const revealGuidedHint = button('Reveal hint');
    assert.equal(await reveal.isDisabled(), true);
    await reveal.dispatchEvent('click');
    assert.equal(await answer.textContent(), '');
    assert.equal(await button('Got it').isVisible(), false);
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(revealGuidedHint), true);
    await typeScratch('Synthetic guided attempt kept until the answer');
    assert.equal(await compare.isDisabled(), true);
    await compare.dispatchEvent('click');
    assert.equal(await answer.textContent(), '');
    await revealGuidedHint.press('Enter');
    assert.equal(await hint.textContent(), hints[0]);
    assert.equal(await isFocused(hint), true);
    assert.equal(await scratch.inputValue(), 'Synthetic guided attempt kept until the answer');
    await page.keyboard.press('Tab');
    assert.equal(await isFocused(reveal), true);
    await page.keyboard.press('Enter');
    assert.equal(await answer.textContent(), answers[0]);
    assert.equal(await comparison.textContent(), 'Your answer: Synthetic guided attempt kept until the answer');
    await button('Needs practice').press('Enter');
    await expectText(panel, 'Card 2 of 3.');
    assert.equal(await reveal.isEnabled(), true);
    assert.equal(await revealGuidedHint.isVisible(), false);
    await reveal.press('Enter');
    await button('Got it').press('Enter');
    await expectText(panel, 'Card 3 of 3. Reveal the authored hint before the answer.');
    await revealGuidedHint.press('Enter');
    await reveal.press('Enter');
    await button('Got it').press('Enter');
    await button('Retry missed cards').press('Enter');
    await expectText(panel, 'Card 1 of 1. Reveal the authored hint before the answer.');
    assert.equal(await reveal.isDisabled(), true);
    assert.equal(await answer.textContent(), '');
    await revealGuidedHint.press('Enter');
    await reveal.press('Enter');
    await button('Needs practice').press('Enter');
    await expectText(panel, 'Review complete. Got it: 0. Needs practice: 1.');
    assert.equal(await button('Retry missed cards').isVisible(), false);
    await button('Start over').press('Enter');
    assert.equal(await hintFirst.isChecked(), false);

    await fill(true);
    await button('Start review').press('Enter');
    await next.press('Enter');
    await at(2);
    assert.equal(await draft.inputValue(), 'Unsubmitted synthetic planner draft');
    await page.locator('a[href="#owner-heading"]').filter({ visible: true }).first().press('Enter');
    await button('Clear review').press('Enter');
    await fill(false);
    await hintFirst.check();
    await button('Start review').press('Enter');
    await expectText(panel, 'Card 1 of 3. Reveal the authored hint before the answer.');
    const heldGuidedReveal = await reveal.elementHandle();
    assert.ok(heldGuidedReveal);
    await typeScratch('Synthetic scratch before owner locks the tab');
    await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
    await heldGuidedReveal.evaluate(control => control.dispatchEvent(new Event('click', { bubbles: true })));
    await heldGuidedReveal.dispose();
    assert.equal(await panel.locator('#quick-review-hint-first').evaluate(control => control.checked), false);
    await emptyScratch();
    assert.equal(await panel.isVisible(), false);
    await isUnavailable();
    await revisitUnavailable();
    await previousDOM.dispatchEvent('click');
    await revisitDOM.dispatchEvent('click');
    assert.equal(await prompt.textContent(), '');
    assert.equal(await answer.textContent(), '');
    assert.equal(await hint.textContent(), '');
    assert.deepEqual(await page.evaluate(() => globalThis.recallPreviousIO), []);
    assert.deepEqual(requests.toSorted(), before);
    assert.deepEqual(denied, []);
    assert.equal(errors, 0);
    await context.close();
  }
  console.log('Offline Quick Review: typed comparison, silent Previous and pre-feedback Revisit, native 320px/200% keyboard and pointer, no early answer or scoring, scratch cleared on navigation/card/lock, unchanged missed-card export, zero additional I/O.');
} finally {
  await browser.close();
}
