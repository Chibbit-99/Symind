import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const entry = readFileSync(new URL('../apps/desktop/renderer/archive.js', import.meta.url), 'utf8');

function load(run?: (command: string) => Promise<unknown>) {
  const status = { textContent: 'Open this screen in the Symind desktop app to use archive controls.' };
  const buttons = new Map(['backup', 'export', 'restore-json', 'restore-sqlite', 'verify-backup'].map(command => {
    let click: () => Promise<void>;
    const attributes = new Map<string, string>();
    return [command, {
      dataset: { command },
      disabled: true,
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      removeAttribute: (key: string) => attributes.delete(key),
      addEventListener: (name: string, listener: () => Promise<void>) => {
        assert.equal(name, 'click');
        click = listener;
      },
      dispatch: () => click?.(),
      attributes,
    }];
  }));
  runInNewContext(entry, {
    symindArchive: run && { run },
    document: {
      querySelector(selector: string) {
        assert.equal(selector, '#archive-status');
        return status;
      },
      querySelectorAll(selector: string) {
        assert.equal(selector, 'button[data-command]');
        return Array.from(buttons.values());
      },
    },
  });
  return { buttons, status };
}

test('archive renderer fails closed without a trusted desktop bridge', () => {
  const panel = load();
  for (const button of panel.buttons.values()) assert.equal(button.disabled, true);
  assert.match(panel.status.textContent, /Open this screen in the Symind desktop app/);
});

test('archive renderer sends only one allowlisted command while an operation is pending', async () => {
  const pending = Promise.withResolvers();
  const commands: string[] = [];
  const { buttons, status } = load(command => {
    commands.push(command);
    return pending.promise;
  });
  const backup = buttons.get('backup');
  assert.equal(backup?.disabled, false);
  const dispatch = backup?.dispatch();
  for (const button of buttons.values()) assert.equal(button.attributes.get('aria-disabled'), 'true');
  assert.match(status.textContent, /Backing up/);
  await buttons.get('export')?.dispatch();
  assert.deepEqual(commands, ['backup']);
  pending.resolve({ status: 'cancelled' });
  await dispatch;
  assert.match(status.textContent, /Cancelled.*No changes/);
  for (const button of buttons.values()) assert.equal(button.attributes.has('aria-disabled'), false);
});

test('recovery status never renders path or raw host errors', async () => {
  const expected = '/private/local/path';
  let mode = 'success';
  const { buttons, status } = load(async () => {
    if (mode === 'throws') throw new Error(expected);
    if (mode === 'invalid') return { status: 'complete', count: expected };
    return { status: 'complete', count: 2, path: expected };
  });
  const recover = buttons.get('restore-sqlite');
  await recover?.dispatch();
  assert.match(status.textContent, /Recovered 2 notes to a separate archive/);
  assert(!status.textContent.includes(expected));
  for (const next of ['throws', 'invalid']) {
    mode = next;
    await recover?.dispatch();
    assert.match(status.textContent, /archive operation did not finish/);
    assert(!status.textContent.includes(expected));
  }
});

test('checking a backup discloses only readability and count, not source or certification', async () => {
  const privateValue = 'Synthetic path and note text';
  let result: unknown = { status: 'complete', count: 1, path: privateValue, body: privateValue };
  const { buttons, status } = load(async command => {
    assert.equal(command, 'verify-backup');
    return result;
  });
  const verify = buttons.get('verify-backup');
  await verify?.dispatch();
  assert.match(status.textContent, /Detached backup is readable: 1 note.*No files were changed/);
  assert.match(status.textContent, /does not confirm its origin or test search or recovery/);
  assert(!status.textContent.includes(privateValue));
  for (const failed of [{ status: 'complete', count: privateValue }, { status: 'failed', error: privateValue }]) {
    result = failed;
    await verify?.dispatch();
    assert.match(status.textContent, /Could not verify.*closed copy separate/);
    assert(!status.textContent.includes(privateValue));
  }
});
