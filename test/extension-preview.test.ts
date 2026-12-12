import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { bindPreview } from '../apps/extension/popup.js';
import {
  maxSelectionLinks, maxSelectionText, previewActiveSelection, readSelection,
} from '../apps/extension/selection.js';

const tab = { id: 17, url: 'https://symind-selection.test/private?case=fixture', active: true, incognito: false };
const safe = { state: 'ready', text: '<em>Selected plain text</em>', links: ['https://symind-selection.test/reference'], truncated: false };

function apiFor({ before = [tab], after = before, results = [{ frameId: 0, result: safe }] } = {}) {
  let queries = 0;
  const injections: unknown[] = [];
  return {
    injections,
    api: {
      tabs: { async query(query: object) {
        assert.deepEqual(query, { active: true, currentWindow: true });
        return queries++ === 0 ? before : after;
      } },
      scripting: { async executeScript(options: unknown) { injections.push(options); return results; } },
    },
  };
}

test('preview manifest requests only temporary activeTab and isolated scripting', async () => {
  const repoFile = path => new URL(`../apps/extension/${path}`, import.meta.url);
  const manifest = JSON.parse(await readFile(repoFile('manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
  assert.equal(manifest.incognito, 'not_allowed');
  assert.equal(manifest.action.default_popup, 'popup.html');
  for (const key of ['background', 'host_permissions', 'optional_host_permissions', 'optional_permissions', 'content_scripts', 'externally_connectable']) {
    assert(!Object.hasOwn(manifest, key));
  }
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
  for (const file of ['popup.js', 'selection.js']) {
    const source = await readFile(repoFile(file), 'utf8');
    assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|indexedDB|clipboard)\b/);
    assert.doesNotMatch(source, /\b(?:innerHTML|insertAdjacentHTML)\b/);
  }
});

test('preview reads the one user-active normal web tab in the isolated main frame', async () => {
  const { api, injections } = apiFor();
  assert.deepEqual(await previewActiveSelection(api), safe);
  assert.deepEqual(injections, [{
    target: { tabId: tab.id, frameIds: [0] },
    world: 'ISOLATED', func: readSelection,
    args: [{ expectedUrl: tab.url, textLimit: maxSelectionText, linkLimit: maxSelectionLinks }],
  }]);
});

test('restricted, private, navigating and ambiguous tabs are never injected into', async () => {
  for (const before of [
    [], [tab, tab], [{ ...tab, incognito: true }], [{ ...tab, incognito: undefined }],
    [{ ...tab, active: false }], [{ ...tab, pendingUrl: 'https://symind-selection.test/another' }],
    [{ ...tab, url: 'chrome://settings/' }], [{ ...tab, url: 'file:///tmp/fake-fixture.txt' }],
    [{ ...tab, url: 'https://fake:mock@symind-selection.test/' }],
  ]) {
    const { api, injections } = apiFor({ before });
    assert.deepEqual(await previewActiveSelection(api), { state: 'unsupported' });
    assert.equal(injections.length, 0);
  }
});

test('preview drops stale, wrong-frame or unsafe results instead of showing them', async () => {
  for (const after of [[{ ...tab, id: tab.id + 1 }], [{ ...tab, url: `${tab.url}#changed` }], [], [{ ...tab, incognito: true }]]) {
    assert.deepEqual(await previewActiveSelection(apiFor({ after }).api), { state: 'changed' });
  }
  for (const results of [
    [],
    [{ frameId: 3, result: safe }],
    [{ frameId: 0, result: { ...safe, links: ['https://symind-selection.test/reference?excluded=fixture'] } }],
    [{ frameId: 0, result: { ...safe, links: ['javascript:0'] } }],
    [{ frameId: 0, result: { ...safe, text: 'a'.repeat(maxSelectionText + 1) } }],
  ]) {
    assert.deepEqual(await previewActiveSelection(apiFor({ results }).api), { state: 'unsupported' });
  }
  const editable = [{ frameId: 0, result: { state: 'editable', text: 'not read' } }];
  assert.deepEqual(await previewActiveSelection(apiFor({ results: editable }).api), { state: 'editable' });
});

class MockControl {
  textContent = '';
  hidden = false;
  disabled = false;
  children: MockControl[] = [];
  href = '';
  click: ((event?: { isTrusted: boolean; preventDefault(): void }) => void | Promise<void>) | undefined;
  getAttribute(name: string) { assert.equal(name, 'href'); return this.href || null; }
  removeAttribute(name: string) { assert.equal(name, 'href'); this.href = ''; }
  addEventListener(event: string, callback: MockControl['click']) { assert.equal(event, 'click'); this.click = callback; }
  replaceChildren() { this.children = []; }
  append(child: MockControl) { this.children.push(child); }
  focus() { /* The mocked popup requires no browser focus. */ }
}

function mockPopup() {
  const controls = Object.fromEntries([
    '#preview', '#clear', '#result', '#text', '#links-section', '#links', '#status',
    '#capture-prepare', '#capture-download', '#capture-status',
  ].map(id => [id, new MockControl()]));
  controls['#capture-prepare']!.disabled = true;
  controls['#capture-download']!.hidden = true;
  let onPageHide = () => {};
  return {
    controls,
    root: {
      querySelector(selector: string) { const control = controls[selector]; assert(control); return control; },
      createElement(name: string) { assert.equal(name, 'li'); return new MockControl(); },
      defaultView: { addEventListener(type: string, listener: () => void) { assert.equal(type, 'pagehide'); onPageHide = listener; } },
    },
    pageHide: () => onPageHide(),
  };
}

test('opening the popup is inert, click previews plain data, and Clear defeats in-flight results', async () => {
  const { root, controls } = mockPopup();
  const first = apiFor();
  bindPreview(root, first.api);
  assert.equal(first.injections.length, 0);
  await controls['#preview']?.click?.();
  assert.equal(first.injections.length, 1);
  assert.equal(controls['#text']?.textContent, safe.text);
  assert.deepEqual(controls['#links']?.children.map(child => child.textContent), safe.links);
  controls['#clear']?.click?.();
  assert.equal(controls['#text']?.textContent, '');
  assert.deepEqual(controls['#links']?.children, []);

  const next = mockPopup();
  const pending = Promise.withResolvers<Array<{frameId: number; result: typeof safe}>>();
  bindPreview(next.root, { tabs: first.api.tabs, scripting: { executeScript: () => pending.promise } });
  const request = next.controls['#preview']?.click?.();
  next.controls['#clear']?.click?.();
  pending.resolve([{ frameId: 0, result: safe }]);
  await request;
  assert.equal(next.controls['#result']?.hidden, true);
  assert.equal(next.controls['#text']?.textContent, '');
});

test('an explicit plaintext export prepares only the visible text and retires its Blob on clear or popup close', async () => {
  const { root, controls, pageHide } = mockPopup();
  const { api, injections } = apiFor();
  bindPreview(root, api);
  const prepare = controls['#capture-prepare']!;
  const download = controls['#capture-download']!;
  let stopped = false;
  const click = (isTrusted: boolean) => ({ isTrusted, preventDefault() { stopped = true; } });
  await prepare.click?.(click(true));
  assert.equal(download.href, '');
  await controls['#preview']?.click?.();
  await prepare.click?.(click(false));
  assert.equal(download.href, '');
  await prepare.click?.(click(true));
  assert.match(download.href, /^blob:/);
  const current = download.href;
  assert.equal(await (await fetch(current)).text(), safe.text);
  assert.equal(controls['#capture-status']?.textContent, 'Text file ready. Nothing has been downloaded.');
  assert.equal(injections.length, 1, 'Preparing the file does not read the active tab again.');
  await download.click?.(click(false));
  assert.equal(stopped, true);
  await controls['#clear']?.click?.();
  assert.equal(download.href, '');
  assert.equal(download.hidden, true);
  await assert.rejects(fetch(current));
  stopped = false;
  await download.click?.(click(true));
  assert.equal(stopped, true);
  await controls['#preview']?.click?.();
  await prepare.click?.(click(true));
  const after = download.href;
  pageHide();
  assert.equal(download.href, '');
  assert.equal(controls['#text']?.textContent, '');
  await assert.rejects(fetch(after));
});

test('injected reader covers only selected text and rejects synthetic editor and stale-page fixtures', () => {
  // Minimal DOM stand-in for the pure injection function. The separate
  // Playwright smoke validates the same logic against real Selection/Range.
  const env = globalThis as typeof globalThis & Record<string, unknown>;
  const names = ['window', 'document', 'location', 'Node', 'NodeFilter'];
  const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(env, name)]));
  try {
    const doc = {
      contentType: 'text/html', designMode: 'off', activeElement: null,
      baseURI: 'https://symind-selection.test/',
      createTreeWalker: () => ({ currentNode: null, nextNode: () => null }),
    };
    const anchor = { getAttribute: (name: string) => {
      assert.equal(name, 'href');
      return '/reference?exclude=mock#fixture';
    } };
    let editable = false;
    let visible = true;
    const parent = {
      checkVisibility: () => visible,
      closest: (selector: string) => selector === 'a[href]' ? anchor : null,
      get isContentEditable() { return editable; },
    };
    const data = 'Outside selected text trailing';
    const node = {
      nodeType: 3, nodeName: '#text', parentElement: parent, length: data.length,
      getRootNode: () => doc, substringData: (from: number, count: number) => data.slice(from, from + count),
    };
    const range = {
      startContainer: node, endContainer: node, commonAncestorContainer: node, startOffset: 8, endOffset: 21,
      comparePoint: () => 0, intersectsNode: () => true,
    };
    const win = { get top() { return win; }, getSelection: () => ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range }) };
    for (const [name, value] of Object.entries({
      window: win, document: doc, location: { href: tab.url, protocol: 'https:' },
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_ALL: 0xffffffff },
    })) Object.defineProperty(env, name, { value, configurable: true, writable: true });

    const options = { expectedUrl: tab.url, textLimit: maxSelectionText, linkLimit: maxSelectionLinks };
    assert.deepEqual(readSelection(options), {
      state: 'ready', text: 'selected text', links: ['https://symind-selection.test/reference'], truncated: false,
    });
    assert.deepEqual(readSelection({ ...options, textLimit: 3 }), {
      state: 'ready', text: 'sel', links: ['https://symind-selection.test/reference'], truncated: true,
    });
    editable = true;
    assert.deepEqual(readSelection(options), { state: 'editable' });
    editable = false;
    visible = false;
    assert.deepEqual(readSelection(options), { state: 'empty' });
    assert.deepEqual(readSelection({ ...options, expectedUrl: 'https://symind-selection.test/other' }), { state: 'changed' });
  } finally {
    for (const name of names) {
      const descriptor = previous.get(name);
      if (descriptor) Object.defineProperty(env, name, descriptor);
      else delete env[name];
    }
  }
});
