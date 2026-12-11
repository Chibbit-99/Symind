import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
  const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'UTC',
    viewport: { width: 320, height: 780 } });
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
  await page.clock.install({ time: new Date('2027-03-10T12:00:00Z') });
  await page.goto(origin.href);
  await page.getByText('Worker connected', { exact: true }).waitFor();
  await page.getByLabel('Owner access token').fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).press('Enter');
  await page.getByText('Signed in as the owner.', { exact: true }).waitFor();
  await page.clock.pauseAt(new Date('2027-03-10T12:01:00Z'));
  await context.setOffline(true);
  await page.getByText('Browser offline', { exact: true }).waitFor();
  const requests = [];
  page.on('request', request => requests.push(request.method()));
  await page.evaluate(() => {
    const calls = [];
    globalThis.questionPreviewStorageCalls = calls;
    for (const [prototype, names] of [[IDBFactory.prototype, ['open', 'deleteDatabase']],
      [IDBDatabase.prototype, ['transaction']], [Storage.prototype, ['getItem', 'setItem', 'removeItem', 'clear']]]) {
      for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) { calls.push(name); return original.apply(this, args); };
      }
    }
  });

  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    globalThis.questionPreviewFileReads = [];
    File.prototype.arrayBuffer = function () {
      globalThis.questionPreviewFileReads.push(this.name);
      const bytes = read.call(this);
      if (this.name !== 'delayed-pair.tsv') return bytes;
      let release;
      const hold = new Promise(resolve => { release = resolve; });
      globalThis.pairedReadStarted = bytes.then(value => {
        globalThis.releasePairedRead = () => release(value);
      });
      return hold;
    };
  });
  const reads = () => page.evaluate(() => globalThis.questionPreviewFileReads);
  const panel = page.locator('#quick-review');
  const tools = panel.locator('#quick-review-files');
  const openTools = tools.locator(':scope > summary');
  const input = tools.getByLabel('Open a local review file', { exact: true });
  const range = tools.getByRole('group', { name: 'Cards to practise', exact: true });
  const first = range.getByLabel('First card', { exact: true });
  const last = range.getByLabel('Last card', { exact: true });
  const preview = tools.locator('#quick-review-question-preview');
  const summary = preview.locator('summary');
  const list = preview.locator('ol');
  const rows = list.locator('li');
  const prepareSheet = preview.getByRole('button', { name: 'Prepare questions-only text', exact: true });
  const sheet = preview.locator('a[download="symind-review-questions.txt"]');
  const start = tools.getByRole('button', { name: 'Start file review', exact: true });
  const editSelected = tools.getByRole('button', { name: 'Edit selected cards', exact: true });
  const subsetControl = page.locator('#quick-review-file-edit-selected');
  const editor = tools.getByRole('region', { name: 'Edit a local review copy', exact: true });
  const editorFields = page.locator('#quick-review-copy-fields textarea');
  const swap = panel.getByLabel('Swap prompts and answers');
  const shuffle = panel.getByRole('checkbox', { name: 'Shuffle cards for this round', exact: true });
  const prompt = panel.locator('#quick-review-prompt');
  const answer = panel.locator('#quick-review-answer');
  const hint = panel.locator('#quick-review-hint');
  const authored = [
    { prompt: 'Question A1', answer: 'Answer A1', hint: 'Hint A1' },
    { prompt: '<img alt="literal"> A2 スタディ', answer: 'Answer A2', hint: 'Hint A2' },
    { prompt: 'Question A3', answer: 'Answer A3', hint: 'Hint A3' },
    { prompt: 'Question A4', answer: 'Answer A4', hint: 'Hint A4' },
  ];
  const long = 'A'.repeat(230);
  const later = [
    { prompt: 'Question B1', answer: 'Answer B1' },
    { prompt: long, answer: 'Answer B2' },
    { prompt: 'Question B3', answer: 'Answer B3' },
  ];
  const chooseOriginal = () => input.setInputFiles({ name: 'original.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ kind: 'symind-quick-review', version: 1, cards: authored })) });
  const chooseReplacement = () => input.setInputFiles({ name: 'replacement.tsv', mimeType: 'text/tab-separated-values',
    buffer: Buffer.from(later.map(row => row.prompt + '\t' + row.answer).join('\n')) });
  const show = async index => {
    await summary.press('Enter');
    await rows.first().waitFor();
    assert.equal(await list.evaluate(node => node.start), index);
    assert.equal(await summary.evaluate(node => node === document.activeElement), true);
  };
  const empty = async ({ hidden }) => {
    assert.equal(await preview.evaluate(node => node.open), false);
    assert.equal(await preview.isVisible(), !hidden);
    assert.equal(await rows.count(), 0);
  };

  await openTools.press('Enter');
  await chooseOriginal();
  await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
  await empty({ hidden: false });
  assert.doesNotMatch(await tools.innerHTML(), /Question A\d|Answer A\d|Hint A\d/);
  await first.selectOption('2');
  await last.selectOption('3');
  await last.focus();
  await page.keyboard.press('Tab');
  assert.equal(await start.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await summary.evaluate(node => node === document.activeElement), true);
  await show(2);
  assert.deepEqual(await rows.allTextContents(), authored.slice(1, 3).map(card => card.prompt));
  assert.equal(await list.locator('img').count(), 0);
  assert.doesNotMatch(await tools.innerHTML(), /Answer A\d|Hint A\d|Question A[14]/);
  assert.equal(await prompt.textContent(), '');
  assert.deepEqual(await reads(), ['original.json']);

  let sheetDownloads = 0;
  page.on('download', () => { sheetDownloads++; });
  await page.evaluate(() => {
    const revoke = URL.revokeObjectURL;
    globalThis.quickReviewQuestionRevocations = [];
    URL.revokeObjectURL = url => { globalThis.quickReviewQuestionRevocations.push(url); return revoke.call(URL, url); };
  });
  const revoked = url => page.evaluate(url => globalThis.quickReviewQuestionRevocations.includes(url), url);
  await prepareSheet.dispatchEvent('click');
  assert.equal(await sheet.getAttribute('href'), null);
  await prepareSheet.press('Enter');
  assert.equal(await sheet.evaluate(link => link === document.activeElement), true);
  assert.match(await sheet.getAttribute('href'), /^blob:/);
  assert.equal(sheetDownloads, 0, 'Prepare must not download a file.');
  const staleSheet = await sheet.getAttribute('href');
  await last.evaluate(select => { select.value = '2'; }); // No change event to help the click guard.
  await sheet.press('Enter');
  assert.equal(await sheet.getAttribute('href'), null);
  assert.equal(await revoked(staleSheet), true);
  assert.equal(sheetDownloads, 0);
  await last.evaluate(select => { select.value = '3'; });
  await prepareSheet.press('Enter');
  const [questionDownload] = await Promise.all([page.waitForEvent('download'), sheet.press('Enter')]);
  assert.equal(questionDownload.suggestedFilename(), 'symind-review-questions.txt');
  assert.equal(await readFile(await questionDownload.path(), 'utf8'), `1. ${authored[1].prompt}\n2. ${authored[2].prompt}\n`);
  assert.equal(sheetDownloads, 1);
  assert.equal(await prompt.textContent(), '');
  const closedSheet = await sheet.getAttribute('href');
  await summary.click();
  await page.waitForFunction(() => !document.querySelector('a[download="symind-review-questions.txt"]').hasAttribute('href'));
  assert.equal(await revoked(closedSheet), true);
  assert.equal(await preview.evaluate(node => node.open), false);
  await summary.click();
  await rows.first().waitFor();
  assert.deepEqual(await rows.allTextContents(), authored.slice(1, 3).map(card => card.prompt));
  assert.equal(await summary.evaluate(node => node === document.activeElement), true);

  await last.selectOption('1');
  assert.equal(await start.isDisabled(), true);
  await empty({ hidden: true });
  await last.selectOption('3');
  await empty({ hidden: false });
  await show(2);
  await prepareSheet.press('Enter');
  const swappedSheet = await sheet.getAttribute('href');
  await swap.check();
  await empty({ hidden: true });
  assert.equal(await sheet.getAttribute('href'), null);
  assert.equal(await revoked(swappedSheet), true);
  assert.equal(await start.isEnabled(), true);
  await swap.uncheck();
  await empty({ hidden: false });
  await show(2);
  await prepareSheet.press('Enter');
  const checkboxSheet = await sheet.getAttribute('href');
  assert.match(checkboxSheet, /^blob:/);
  const oldChoice = await rows.first().getByRole('checkbox').elementHandle();
  assert.ok(oldChoice);
  await rows.first().getByRole('checkbox').press('Space');
  await range.getByText('1 of 4 cards selected.', { exact: true }).waitFor();
  assert.equal(await sheet.getAttribute('href'), null);
  assert.equal(await revoked(checkboxSheet), true);
  await prepareSheet.press('Enter');
  const replacedSheet = await sheet.getAttribute('href');
  await chooseReplacement();
  await range.getByText('3 of 3 cards selected.', { exact: true }).waitFor();
  assert.equal(await revoked(replacedSheet), true);
  await oldChoice.evaluate(input => input.click());
  await oldChoice.dispose();
  await range.getByText('3 of 3 cards selected.', { exact: true }).waitFor();
  await empty({ hidden: false });
  assert.doesNotMatch(await tools.innerHTML(), /Question A\d|Answer A\d|Hint A\d|literal/);
  await show(1);
  assert.deepEqual(await rows.allTextContents(), later.map(card => card.prompt));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await openTools.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#quick-review-question-preview ol').children.length);
  await empty({ hidden: true });

  await openTools.press('Enter');
  await chooseReplacement();
  await range.getByText('3 of 3 cards selected.', { exact: true }).waitFor();
  await first.selectOption('2');
  await show(2);
  await start.press('Enter');
  await empty({ hidden: true });
  assert.equal(await prompt.textContent(), long);
  assert.equal(await answer.textContent(), '');
  assert.equal(await hint.textContent(), '');
  assert.equal(await prompt.evaluate(node => node === document.activeElement), true);
  await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
  assert.equal(await answer.textContent(), 'Answer B2');
  await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');

  await openTools.press('Enter');
  await chooseOriginal();
  await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
  await show(1);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const [index, item] of authored.entries()) {
    const checkbox = rows.nth(index).getByRole('checkbox', { name: `Keep card ${index + 1}: ${item.prompt}`, exact: true });
    assert.equal(await checkbox.isChecked(), true);
    await checkbox.press('Space');
    assert.equal(await checkbox.evaluate(control => control === document.activeElement &&
      control.matches(':focus-visible')), true);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await range.getByText('No cards selected. Keep at least one card to start.', { exact: true }).waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(await editSelected.isVisible(), false);
  assert.equal(await prepareSheet.isDisabled(), true);
  assert.equal(await prompt.textContent(), '');
  await rows.nth(2).getByRole('checkbox').press('Space');
  await rows.nth(0).getByRole('checkbox').press('Space');
  await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
  await swap.check();
  await empty({ hidden: true });
  await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
  await swap.uncheck();
  await show(1);
  assert.equal(await rows.nth(1).getByRole('checkbox').isChecked(), false);
  assert.equal(await rows.nth(2).getByRole('checkbox').isChecked(), true);
  assert.doesNotMatch(await tools.innerHTML(), /Answer A\d|Hint A\d/);
  assert.equal(await prompt.textContent(), '', 'Checking cards never starts the review.');
  await prepareSheet.press('Enter');
  assert.equal(await sheet.isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const escapedSheet = await sheet.getAttribute('href');
  await start.press('Enter');
  assert.equal(await sheet.getAttribute('href'), null);
  assert.equal(await revoked(escapedSheet), true);
  await empty({ hidden: true });
  assert.equal(await prompt.textContent(), 'Question A1');
  assert.equal(await answer.textContent(), '');
  await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
  assert.equal(await answer.textContent(), 'Answer A1');
  await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
  assert.equal(await prompt.textContent(), 'Question A3', 'Card 2 was skipped; check order does not change file order.');
  assert.equal(await answer.textContent(), '');
  await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
  assert.equal(await answer.textContent(), 'Answer A3');
  await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
  await panel.getByText('Review complete. Got it: 2. Needs practice: 0.', { exact: true }).waitFor();
  await panel.getByRole('button', { name: 'Start over', exact: true }).press('Enter');

  await openTools.press('Enter');
  await chooseOriginal();
  await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
  assert.equal(await editSelected.isVisible(), false);
  await first.selectOption('2');
  const retiredEdit = await editSelected.elementHandle();
  assert.ok(retiredEdit);
  await chooseReplacement();
  await range.getByText('3 of 3 cards selected.', { exact: true }).waitFor();
  await retiredEdit.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await retiredEdit.dispose();
  assert.equal(await editSelected.isVisible(), false);
  assert.equal(await editorFields.count(), 0);
  await chooseOriginal();
  await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
  await show(1);
  await rows.nth(1).getByRole('checkbox').press('Space');
  await rows.nth(3).getByRole('checkbox').press('Space');
  await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
  assert.equal(await tools.getByRole('button', { name: 'Edit a copy', exact: true }).isVisible(), true);
  assert.doesNotMatch(await tools.innerHTML(), /Answer A\d|Hint A\d/);
  await subsetControl.evaluate(button => button.click());
  assert.equal(await editorFields.count(), 0);
  await editSelected.press('Enter');
  await tools.getByText('Editing a copy of 2 selected card(s). The original file is unchanged.', { exact: true }).waitFor();
  const firstCopyPrompt = editor.getByLabel('Copy prompt 1', { exact: true });
  assert.equal(await firstCopyPrompt.evaluate(field => field === document.activeElement), true);
  assert.deepEqual(await editorFields.evaluateAll(fields => fields.map(field => field.value)),
    [authored[0].prompt, authored[0].answer, authored[0].hint, authored[2].prompt, authored[2].answer, authored[2].hint]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await prompt.textContent(), '', 'Opening the editor does not start a review.');
  await editor.getByLabel('Copy answer 1', { exact: true }).fill('Edited selected answer');
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await editor.getByRole('button', { name: 'Prepare edited copy', exact: true }).press('Enter');
  const download = editor.getByRole('link', { name: 'Download edited review JSON', exact: true });
  await download.waitFor();
  assert.equal(downloads, 0);
  const [exported] = await Promise.all([page.waitForEvent('download'), download.press('Enter')]);
  assert.deepEqual(JSON.parse(await readFile(await exported.path(), 'utf8')), {
    kind: 'symind-quick-review', version: 1, cards: [{ ...authored[0], answer: 'Edited selected answer' }, authored[2]],
  });
  await editor.getByRole('button', { name: 'Practice this edited copy', exact: true }).press('Enter');
  assert.equal(await editorFields.count(), 0);
  for (const [question, expected] of [[authored[0].prompt, 'Edited selected answer'], [authored[2].prompt, authored[2].answer]]) {
    assert.equal(await prompt.textContent(), question);
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await answer.textContent(), expected);
    await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
  }
  await panel.getByText('Review complete. Got it: 2. Needs practice: 0.', { exact: true }).waitFor();
  assert.equal(downloads, 1);
  await panel.getByRole('button', { name: 'Start over', exact: true }).press('Enter');
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

  // Supply a fixed draw only for this test so both themes must visibly reverse the same selected pair.
  await page.evaluate(() => {
    const original = Math.random;
    const probe = { draws: 0, restore: () => { Math.random = original; } };
    globalThis.quickReviewShuffleProbe = probe;
    Math.random = () => { probe.draws++; return 0; };
    document.documentElement.style.fontSize = '200%';
  });
  const shuffleDraws = () => page.evaluate(() => globalThis.quickReviewShuffleProbe.draws);
  for (const [round, colorScheme] of ['light', 'dark'].entries()) {
    await page.emulateMedia({ colorScheme });
    assert.equal(await shuffle.isChecked(), false);
    await shuffle.press('Space');
    assert.equal(await shuffle.isChecked(), true);
    assert.equal(await shuffle.evaluate(control => control === document.activeElement &&
      control.matches(':focus-visible')), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await panel.getByRole('checkbox', { name: 'Try all prompts before feedback', exact: true }).press('Space');
    await panel.getByRole('checkbox', { name: 'Keep missed cards in this tab for one optional retry round', exact: true }).press('Space');
    await openTools.press('Enter');
    await chooseOriginal();
    await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
    await first.selectOption('2');
    await show(2);
    await rows.nth(1).getByRole('checkbox').press('Space');
    await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
    assert.deepEqual(await rows.allTextContents(), authored.slice(1).map(card => card.prompt));
    assert.equal(await prompt.textContent(), '');
    assert.equal(await shuffleDraws(), round, 'Choosing options and previewing never shuffles.');
    await start.press('Enter');
    assert.equal(await shuffleDraws(), round + 1);
    assert.equal(await prompt.textContent(), authored[3].prompt);
    assert.equal(await prompt.evaluate(node => node === document.activeElement), true);
    assert.equal(await answer.textContent(), '');
    assert.equal(await hint.textContent(), '');
    await panel.getByRole('button', { name: 'Next recall prompt', exact: true }).press('Enter');
    assert.equal(await prompt.textContent(), authored[1].prompt);
    await panel.getByRole('button', { name: 'Previous recall prompt', exact: true }).press('Enter');
    assert.equal(await prompt.textContent(), authored[3].prompt);
    await panel.getByRole('button', { name: 'Next recall prompt', exact: true }).press('Enter');
    await panel.getByRole('button', { name: 'Finish recall pass', exact: true }).press('Enter');
    await panel.getByRole('button', { name: 'Start feedback', exact: true }).press('Enter');
    for (const card of [authored[3], authored[1]]) {
      assert.equal(await prompt.textContent(), card.prompt);
      assert.equal(await answer.textContent(), '');
      await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
      assert.equal(await answer.textContent(), card.answer);
      await panel.getByRole('button', { name: 'Needs practice', exact: true }).press('Enter');
    }
    await panel.getByText('Review complete. Got it: 0. Needs practice: 2.', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Retry missed cards', exact: true }).press('Enter');
    assert.equal(await prompt.textContent(), authored[1].prompt, 'Retry keeps authored order.');
    assert.equal(await answer.textContent(), '');
    assert.equal(await shuffleDraws(), round + 1, 'Recall, feedback and retry never draw a new order.');
    await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');
    assert.equal(await shuffle.isChecked(), false);
  }
  await page.evaluate(() => {
    globalThis.quickReviewShuffleProbe.restore();
    document.documentElement.style.fontSize = '';
  });

  const twoFiles = tools.locator('#quick-review-two-files');
  const secondButton = twoFiles.getByRole('button', { name: 'Choose second file', exact: true });
  const startTwo = twoFiles.getByRole('button', { name: 'Start two-file review', exact: true });
  const firstOnly = twoFiles.getByRole('button', { name: 'Use first file only', exact: true });
  const pair = async (text, name = 'second-private-fixture.tsv') => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), secondButton.press('Enter')]);
    await chooser.setFiles({ name, mimeType: /\.csv$/i.test(name) ? 'text/csv' : 'text/tab-separated-values',
      buffer: Buffer.from(text) });
  };
  const pairedCards = [
    { prompt: authored[0].prompt, answer: 'Second file has the same prompt' },
    { prompt: 'Comparison round 終', answer: 'Last test-only answer' },
  ];
  const pairText = pairedCards.map(card => card.prompt + '\t' + card.answer).join('\n');
  const validPair = 'First file: 4. Second file: 2. 6 cards ready. No review started.';
  const removedPair = 'Second file cleared. Your first preview is unchanged.';
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  for (const [round, scheme] of ['light', 'dark'].entries()) {
    await page.emulateMedia({ colorScheme: scheme });
    await openTools.press('Enter');
    await chooseOriginal();
    await first.selectOption('2');
    await last.selectOption('3');
    await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
    await shuffle.press('Space');
    if (round === 0) {
      await pair('Not a prompt or answer');
      await twoFiles.getByText('The second file is not a valid review file. Your first preview is unchanged.', { exact: true }).waitFor();
      await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
      await pair(Array.from({ length: 7 }, (_, index) => 'Prompt ' + index + '\tAnswer').join('\n'));
      await twoFiles.getByText('Both files together must contain at most 10 cards. Your first preview is unchanged.', { exact: true }).waitFor();
      await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
      await pair(pairText, 'delayed-pair.tsv');
      await page.evaluate(() => globalThis.pairedReadStarted);
      assert.equal(await page.evaluate(() => typeof globalThis.releasePairedRead), 'function');
      assert.equal(await startTwo.isVisible(), false);
      await firstOnly.press('Enter');
      await twoFiles.getByText(removedPair, { exact: true }).waitFor();
      await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
      assert.equal(await secondButton.evaluate(button => button === document.activeElement), true);
    }
    await pair(pairText);
    await twoFiles.getByText(validPair, { exact: true }).waitFor();
    if (round === 0) {
      await page.evaluate(async () => {
        globalThis.releasePairedRead();
        await new Promise(resolve => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
          port2.postMessage(null);
        });
      });
      await twoFiles.getByText(validPair, { exact: true }).waitFor();
      await firstOnly.press('Enter');
      await range.getByText('2 of 4 cards selected.', { exact: true }).waitFor();
      assert.equal(await first.inputValue(), '2');
      assert.equal(await last.inputValue(), '3');
      assert.equal(await shuffle.isEnabled(), true);
      assert.equal(await shuffle.isChecked(), true);
      await pair(pairText);
      await twoFiles.getByText(validPair, { exact: true }).waitFor();
    }
    assert.equal(await tools.locator('#quick-review-file-input').isVisible(), false,
      'Paired review hides the original native filename control');
    assert.equal(await twoFiles.locator('input[type=file]').isVisible(), false);
    assert.equal(await start.isVisible(), false);
    assert.equal(await shuffle.isDisabled(), true);
    assert.equal(await range.isVisible(), false);
    await empty({ hidden: true });
    assert.doesNotMatch(await tools.innerHTML(), /Question A\d|Answer A\d|Hint A\d|second-private-fixture|Last test-only answer/);
    assert.equal(await prompt.textContent(), '');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await secondButton.focus();
    await page.keyboard.press('Tab');
    assert.equal(await startTwo.evaluate(button => button === document.activeElement), true);
    await startTwo.press('Enter');
    for (const card of [...authored, ...pairedCards]) {
      assert.equal(await prompt.textContent(), card.prompt);
      assert.equal(await answer.textContent(), '');
      await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
      assert.equal(await answer.textContent(), card.answer);
      await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
    }
    await panel.getByText('Review complete. Got it: 6. Needs practice: 0.', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Start over', exact: true }).press('Enter');
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

  const csvCards = [
    { prompt: 'Synthetic CSV, "café" <img>', answer: 'Synthetic spreadsheet answer', hint: 'Synthetic spreadsheet hint' },
    { prompt: 'Synthetic spreadsheet next', answer: 'Synthetic spreadsheet next answer' },
  ];
  const csv = '\ufeffprompt,answer,hint\r\n"Synthetic CSV, ""café"" <img>",Synthetic spreadsheet answer,Synthetic spreadsheet hint\r\n' +
    'Synthetic spreadsheet next,Synthetic spreadsheet next answer,\r\n';
  const chooseCsv = (name, text) => input.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
  await openTools.press('Enter');
  await chooseCsv('invalid-spreadsheet.csv', 'prompt,answer\nValid,example\nBroken,"unterminated');
  await tools.getByText('Choose a UTF-8 CSV with prompt,answer or prompt,answer,hint headers and 1–10 cards, up to 32 KiB.',
    { exact: true }).waitFor();
  assert.equal(await start.isVisible(), false);
  assert.equal(await prompt.textContent(), '');
  await chooseCsv('spreadsheet.CSV', csv);
  await range.getByText('2 of 2 cards selected.', { exact: true }).waitFor();
  await show(1);
  assert.deepEqual(await rows.allTextContents(), csvCards.map(card => card.prompt));
  assert.equal(await list.locator('img').count(), 0);
  assert.doesNotMatch(await tools.innerHTML(), /Synthetic spreadsheet (answer|hint)/);
  assert.equal(await prompt.textContent(), '');
  await start.press('Enter');
  assert.equal(await prompt.textContent(), csvCards[0].prompt);
  assert.equal(await answer.textContent(), '');
  await panel.getByRole('button', { name: 'Reveal hint', exact: true }).press('Enter');
  assert.equal(await hint.textContent(), csvCards[0].hint);
  assert.equal(await answer.textContent(), '');
  await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
  assert.equal(await answer.textContent(), csvCards[0].answer);
  await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
  assert.equal(await prompt.textContent(), csvCards[1].prompt);
  await panel.getByRole('button', { name: 'Clear review', exact: true }).press('Enter');

  await openTools.press('Enter');
  await chooseReplacement();
  await range.getByText('3 of 3 cards selected.', { exact: true }).waitFor();
  await pair(csv, 'paired-spreadsheet.csv');
  await twoFiles.getByText('First file: 3. Second file: 2. 5 cards ready. No review started.', { exact: true }).waitFor();
  assert.equal(await prompt.textContent(), '');
  await startTwo.press('Enter');
  for (const card of [...later, ...csvCards]) {
    assert.equal(await prompt.textContent(), card.prompt);
    assert.equal(await answer.textContent(), '');
    await panel.getByRole('button', { name: 'Reveal answer', exact: true }).press('Enter');
    assert.equal(await answer.textContent(), card.answer);
    await panel.getByRole('button', { name: 'Got it', exact: true }).press('Enter');
  }
  await panel.getByText('Review complete. Got it: 5. Needs practice: 0.', { exact: true }).waitFor();
  await panel.getByRole('button', { name: 'Start over', exact: true }).press('Enter');

  await shuffle.press('Space');
  assert.equal(await shuffle.isChecked(), true);
  await openTools.press('Enter');
  await chooseOriginal();
  await range.getByText('4 of 4 cards selected.', { exact: true }).waitFor();
  await show(1);
  await rows.first().getByRole('checkbox').press('Space');
  await range.getByText('3 of 4 cards selected.', { exact: true }).waitFor();
  await pair(pairText);
  await twoFiles.getByText(validPair, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Lock this tab', exact: true }).press('Enter');
  await page.getByText(/This tab is locked locally/).waitFor();
  assert.equal(await shuffle.count(), 0);
  assert.equal(await twoFiles.isVisible(), false);
  assert.equal(await twoFiles.locator('input[type=file]').evaluate(input => input.files.length), 0);
  await twoFiles.locator('#quick-review-two-files-start').evaluate(button => button.click());
  assert.equal(await prompt.textContent(), '');
  assert.equal(await page.locator('#quick-review-shuffle').isChecked(), false);
  const lockedDisclosure = await preview.evaluate(async details => {
    const summary = details.querySelector('summary');
    const list = details.querySelector('ol');
    const focus = document.activeElement;
    const state = () => ({
      hidden: details.hidden, open: details.open, rows: list.children.length, bytes: list.textContent.length,
      rects: details.getClientRects().length + summary.getClientRects().length + list.getClientRects().length,
      focusUnchanged: document.activeElement === focus,
    });
    const before = state();
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
    const canceled = !summary.dispatchEvent(event);
    const sameTask = state();
    // Queue a normal browser task without advancing the fixture's paused clock.
    await new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
      port2.postMessage(null);
    });
    return { before, canceled, sameTask, nextTask: state() };
  });
  const closed = { hidden: true, open: false, rows: 0, bytes: 0, rects: 0, focusUnchanged: true };
  assert.deepEqual(lockedDisclosure, { before: closed, canceled: true, sameTask: closed, nextTask: closed });
  await empty({ hidden: true });
  assert.equal(await prompt.textContent(), '');
  await subsetControl.evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  assert.equal(await editorFields.count(), 0);
  assert.equal(await subsetControl.isDisabled(), true);
  assert.deepEqual(await reads(), [
    'original.json', 'replacement.tsv', 'replacement.tsv', 'original.json',
    'original.json', 'replacement.tsv', 'original.json', 'original.json', 'original.json',
    'original.json', 'second-private-fixture.tsv', 'second-private-fixture.tsv', 'delayed-pair.tsv',
    'second-private-fixture.tsv', 'second-private-fixture.tsv', 'original.json', 'second-private-fixture.tsv',
    'invalid-spreadsheet.csv', 'spreadsheet.CSV', 'replacement.tsv', 'paired-spreadsheet.csv',
    'original.json', 'second-private-fixture.tsv',
  ]);
  assert.deepEqual(await page.evaluate(() => globalThis.questionPreviewStorageCalls), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log('Offline Chromium selected Quick Review questions: literal numbered prompts, optional non-adjacent card choice, no answers/hints, keyboard/pointer disclosure, explicit one-round shuffle, authored-order retry, CSV and two-file preview, invalid/swap/replace/close/start/lock guards with same-task closed-state proof and no extra file/network/storage calls.');
} finally {
  await browser.close();
}
