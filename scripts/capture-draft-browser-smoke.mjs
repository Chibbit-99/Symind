import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import ts from 'typescript';

const source = new URL('../apps/web/src/capture-draft-store.ts', import.meta.url);
const compiled = ts.transpileModule(await readFile(source, 'utf8'), {
  fileName: 'capture-draft-store.ts',
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  reportDiagnostics: true,
});
assert.deepEqual(compiled.diagnostics, [], 'The exact capture adapter must transpile.');
const modulePath = '/capture-draft-store.js';
const pageBody = '<!doctype html><meta charset="utf-8"><title>Local capture draft test fixture</title>';
const fixturePaths = new Set(['/', modulePath, '/favicon.ico']);
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const servers = [];

async function openFixture() {
  let host;
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (request, response) => {
    if (request.method !== 'GET' || request.headers.host !== host || !fixturePaths.has(request.url)) {
      response.writeHead(404, headers);
      response.end();
      return;
    }
    if (request.url === '/favicon.ico') {
      response.writeHead(204, headers);
      response.end();
      return;
    }
    const module = request.url === modulePath;
    response.writeHead(200, {
      ...headers, 'Content-Type': module ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
    });
    response.end(module ? compiled.outputText : pageBody);
  });
  server.on('connect', (_request, socket) => socket.destroy());
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = `127.0.0.1:${server.address().port}`;
  return `http://${host}`;
}

async function closeFixture(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

const workspace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherWorkspace = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb';
const draft = { id: '00000000-0000-4000-8000-000000000001', text: 'Synthetic draft <b>literal</b>\n学習' };

async function operation(page, action, workspaceId = workspace) {
  return page.evaluate(async ({ action, workspaceId, draft, modulePath }) => {
    if (action === 'commit-held') return window.syntheticCapture.commit();
    if (action === 'close-held') { window.syntheticCapture.close(); delete window.syntheticCapture; return; }
    const { openCaptureDraftStore } = await import(modulePath);
    const store = await openCaptureDraftStore(indexedDB, workspaceId);
    let held = false;
    try {
      if (action === 'hold-save') {
        const review = await store.prepareSave(draft);
        window.syntheticCapture = { close: store.close, commit: review.commit };
        held = true;
        return review.draft;
      }
      if (action === 'remove') {
        const review = await store.prepareRemoval(draft.id);
        return review ? await review.commit() : null;
      }
      if (action === 'list') return await store.list();
      throw new Error('Unknown synthetic fixture action.');
    } finally {
      if (!held) store.close();
    }
  }, { action, workspaceId, draft, modulePath });
}

async function openPage(context, origin) {
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const response = await page.goto(`${origin}/`);
  assert.equal(response?.status(), 200);
  assert.equal(response?.headers()['cache-control'], 'no-store');
  assert.equal(new URL(page.url()).origin, origin);
  return page;
}

let browser;
try {
  const originA = await openFixture();
  const originB = await openFixture();
  assert.notEqual(originA, originB);
  const origins = new Set([originA, originB]);
  const blocked = [];
  const configureContext = async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'GET' && origins.has(url.origin) && fixturePaths.has(url.pathname) &&
        url.href === `${url.origin}${url.pathname}`) return route.continue();
      blocked.push('Non-fixture request');
      return route.abort();
    });
    return context;
  };

  browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 20_000 });
  console.log('Chrome local capture draft smoke, runtime %s.', browser.version());
  const context = await configureContext();
  const original = await openPage(context, originA);
  const secondTab = await openPage(context, originA);
  assert.deepEqual(await operation(original, 'list'), []);
  assert.deepEqual(await Promise.all([operation(original, 'hold-save'), operation(secondTab, 'hold-save')]),
    [draft, draft]);
  assert.deepEqual(await operation(original, 'list'), []);
  assert.deepEqual(
    (await Promise.all([operation(original, 'commit-held'), operation(secondTab, 'commit-held')])).sort(),
    ['saved', 'unchanged'],
  );
  await operation(original, 'close-held');
  assert.equal((await original.reload())?.status(), 200);
  assert.deepEqual(await operation(original, 'list'), [draft]);

  assert.deepEqual(await operation(original, 'list', otherWorkspace), []);
  const otherOrigin = await openPage(context, originB);
  assert.deepEqual(await operation(otherOrigin, 'list'), []);
  const freshContext = await configureContext();
  const otherProfile = await openPage(freshContext, originA);
  assert.deepEqual(await operation(otherProfile, 'list'), []);
  assert.deepEqual(await operation(original, 'list'), [draft]);

  assert.equal(await operation(original, 'remove'), 'removed');
  assert.equal((await original.reload())?.status(), 200);
  assert.equal(await operation(secondTab, 'commit-held'), 'stale');
  await operation(secondTab, 'close-held');
  assert.deepEqual(await operation(original, 'list'), []);
  assert.equal(await operation(original, 'remove'), null);
  assert.deepEqual(await operation(otherOrigin, 'list'), []);
  assert.deepEqual(await operation(otherProfile, 'list'), []);
  assert.deepEqual(blocked, [], 'The browser must not attempt requests outside the exact fixtures.');
  console.log('Chrome IndexedDB: replay, reload/reopen, workspace/origin/profile isolation and delayed replay refusal after deletion passed.');
} finally {
  try { await browser?.close(); }
  finally { await Promise.all(servers.map(closeFixture)); }
}
