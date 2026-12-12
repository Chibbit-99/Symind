import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { packageExtensionZip } from './package-extension-zip.mjs';

const members = ['manifest.json', 'popup.css', 'popup.html', 'popup.js', 'selection.js'];
const captureName = 'symind-selection.txt';
const captureText = 'Synthetic selection: 学習 🧪\nSecond line with a sample link.';
const captureBytes = Buffer.from(captureText, 'utf8');
const page = '<!doctype html><meta charset="utf-8"><title>Symind synthetic toolbar fixture</title>' +
  '<p>Synthetic selected text and a <a href="/sample?test=1#demo">sample link</a>.</p>' +
  '<p>Unselected synthetic text.</p><textarea>Synthetic editor text.</textarea>' +
  '<h2>Download verification: select both lines below</h2>' +
  '<pre id="capture-fixture">Synthetic selection: 学習 🧪\nSecond line with <a href="/sample?test=1#demo">a sample link</a>.</pre>';

async function verifyDownload(directory) {
  const names = await readdir(directory);
  assert(names.length === 1 && names[0] === captureName, 'Expected exactly one finished selection text file.');
  // Reject symlinks and oversized or partial files, and never print file contents.
  const file = await open(join(directory, captureName), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    assert(info.isFile() && info.size === captureBytes.length, 'Unexpected selection text size or file type.');
    const bytes = Buffer.alloc(info.size);
    assert.equal((await file.read(bytes, 0, bytes.length, 0)).bytesRead, bytes.length, 'Incomplete selection text file.');
    assert(bytes.equals(captureBytes), 'Selection bytes differ from the expected synthetic UTF-8 and newline.');
    return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}

async function checkDownloadVerifier(root) {
  const directory = await mkdtemp(join(root, 'download-verifier-'));
  const target = join(directory, captureName);
  await assert.rejects(verifyDownload(directory), /Expected exactly one/);
  await writeFile(target, captureBytes, { flag: 'wx', mode: 0o600 });
  assert.deepEqual(await verifyDownload(directory), {
    size: captureBytes.length, sha256: createHash('sha256').update(captureBytes).digest('hex'),
  });
  const wrong = Buffer.from(captureBytes);
  wrong[0] ^= 1;
  await writeFile(target, wrong);
  await assert.rejects(verifyDownload(directory), /Selection bytes differ/);
  await writeFile(join(directory, 'unexpected.crdownload'), '', { flag: 'wx', mode: 0o600 });
  await assert.rejects(verifyDownload(directory), /Expected exactly one/);
}

async function unpackPreview(root) {
  const zip = join(root, 'symind-extension.zip');
  const extracted = join(root, 'unpacked');
  const receipt = await packageExtensionZip(zip);
  assert.equal(createHash('sha256').update(await readFile(zip)).digest('hex'), receipt.sha256);

  // Only unpack the disposable ZIP this harness just built and checked.
  const options = { cwd: root, env: { LANG: 'C' }, timeout: 10_000, encoding: 'utf8' };
  execFileSync('/usr/bin/unzip', ['-tqq', zip], options);
  assert.deepEqual(execFileSync('/usr/bin/unzip', ['-Z1', zip], options).trim().split('\n'), members);
  await mkdir(extracted);
  execFileSync('/usr/bin/unzip', ['-qq', zip, '-d', extracted], options);
  return { extracted, sha256: receipt.sha256 };
}

function loopbackResponse(port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, timeout: 3_000 }, (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Synthetic fixture did not respond.')));
    req.on('error', reject);
    req.end();
  });
}

function killBrowserGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

async function stopBrowser(browser) {
  if (!browser?.pid || !killBrowserGroup(browser.pid, 'SIGTERM')) return;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await delay(100);
    if (!killBrowserGroup(browser.pid, 0)) return;
  }
  killBrowserGroup(browser.pid, 'SIGKILL');
}

const [first, version, ...extra] = process.argv.slice(2);
const preflight = first === '--preflight' && version === undefined;
const verifyCapture = !preflight && extra.length === 1 && extra[0] === '--verify-download';
if (process.platform !== 'linux') throw new Error('This manual launcher is Linux-only.');
if (!preflight && (!first || !isAbsolute(first) || !/^\d+\.\d+\.\d+\.\d+$/.test(version ?? '') ||
    (extra.length > 0 && !verifyCapture))) {
  throw new Error('Use --preflight or <absolute path to Chrome for Testing> <exact X.Y.Z.W version> [--verify-download].');
}
if (verifyCapture && !process.stdin.isTTY) throw new Error('Download verification requires an interactive terminal.');
if (!preflight && (process.getuid() === 0 || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY))) {
  throw new Error('Use a non-root interactive Linux desktop with the Chrome sandbox available.');
}

const controller = new AbortController();
const interrupt = () => controller.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

let root;
let browser;
let server;
const timeout = globalThis.setTimeout(interrupt, 15 * 60_000);
timeout.unref();
try {
  root = await realpath(await mkdtemp(join(tmpdir(), 'symind-toolbar-manual-')));
  const { extracted, sha256 } = await unpackPreview(root);
  let fixtureHost;
  let pageReads = 0;
  server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => {
    // This listener is also the rejecting browser proxy. Never forward requests,
    // and never log URLs that Chrome may attempt in the background.
    const isPage = req.method === 'GET' && req.headers.host === fixtureHost && req.url === '/';
    if (isPage) pageReads++;
    res.writeHead(isPage ? 200 : 404, {
      Connection: 'close',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; form-action 'none'",
    });
    res.end(isPage ? page : '');
  });
  server.on('connect', (_request, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  fixtureHost = `127.0.0.1:${port}`;

  assert.deepEqual(await loopbackResponse(port, '/'), { status: 200, body: page });
  assert.deepEqual(await loopbackResponse(port, '/other'), { status: 404, body: '' });
  assert.deepEqual(await loopbackResponse(port, 'http://example.invalid/'), { status: 404, body: '' });
  await assert.rejects(loopbackResponse(port, 'example.invalid:443', 'CONNECT'), { code: 'ECONNRESET' });
  controller.signal.throwIfAborted();

  if (preflight) {
    await checkDownloadVerifier(root);
    console.log('Preflight passed: exact ZIP extraction, synthetic loopback, rejecting proxy, and download verifier controls.');
    console.log('No browser launched. Toolbar and activeTab were not tested.');
  } else {
    const binary = await realpath(first);
    await access(binary, constants.X_OK);
    const home = join(root, 'home');
    const profile = join(root, 'profile');
    const downloads = join(home, 'Downloads');
    await mkdir(home);
    if (verifyCapture) {
      await mkdir(downloads, { mode: 0o700 });
      const profileDefault = join(profile, 'Default');
      await mkdir(profileDefault, { recursive: true, mode: 0o700 });
      await writeFile(join(profileDefault, 'Preferences'), JSON.stringify({
        download: { default_directory: downloads, directory_upgrade: true, prompt_for_download: false },
      }), { flag: 'wx', mode: 0o600 });
    }
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), LANG: 'C' };
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    // Preserve desktop transport only, not the existing Chrome profile or account.
    if (env.DISPLAY && !env.XAUTHORITY && process.env.HOME) {
      env.XAUTHORITY = join(process.env.HOME, '.Xauthority');
    }
    const reported = execFileSync(binary, ['--version'], {
      cwd: root, env, timeout: 10_000, maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    assert.equal(reported, `Google Chrome for Testing ${version}`, 'Use the exact pinned Chrome for Testing build.');
    controller.signal.throwIfAborted();

    console.log('Browser: %s; extension ZIP SHA-256: %s', reported, sha256);
    console.log('On this disposable Chrome window, open chrome://extensions in a separate tab → Developer mode → Load unpacked.');
    console.log('Load this extracted directory: %s', extracted);
    console.log('Return to the synthetic fixture; follow docs/engineering/extension-zip.md. Close this browser when done.');
    const beforeBrowser = pageReads;

    browser = spawn(binary, [
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync', '--disable-quic', '--dns-prefetch-disable',
      `--proxy-server=http://${fixtureHost}`, `--proxy-bypass-list=<-loopback>;${fixtureHost}`,
      `http://${fixtureHost}/`,
    ], { cwd: root, env, detached: true, stdio: 'ignore' });
    const exit = once(browser, 'exit', { signal: controller.signal });
    if (verifyCapture) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const stage = await Promise.race([
          exit.then(() => 'closed'),
          terminal.question('Stage 1: through the real toolbar, preview both marked lines, Prepare, then Clear without downloading. ' +
            'Press Enter here when done: ', { signal: controller.signal }).then(() => 'prepared'),
        ]);
        assert.equal(stage, 'prepared', 'Chrome closed before the Prepare-only checkpoint.');
        assert.equal((await readdir(downloads)).length, 0, 'Prepare and Clear must leave no file.');
        assert.equal(pageReads - beforeBrowser, 1, 'The synthetic fixture should be loaded exactly once.');
      } finally {
        terminal.close();
      }
      console.log('Stage 2: without reloading the page, reopen the real toolbar. Preview both marked lines, Prepare, ' +
        'then choose Download selection text. Wait for the browser to finish and close it.');
    }
    const [code, signal] = await exit;
    if (code !== 0) throw new Error(`Chrome for Testing exited before normal shutdown (${signal ?? code}).`);
    if (verifyCapture) {
      assert.equal(pageReads - beforeBrowser, 1, 'No extra synthetic fixture load is expected during download.');
      const receipt = await verifyDownload(downloads);
      console.log('Verified one file in the disposable profile: %d bytes, SHA-256 %s; no extra fixture request.',
        receipt.size, receipt.sha256);
      console.log('Record your observed toolbar gesture and popup behavior separately; file evidence is not evidence of the tab grant.');
    } else {
      console.log('Disposable browser closed. Record the actual toolbar result yourself; there is no automated pass.');
    }
  }
} catch (error) {
  if (!controller.signal.aborted) throw error;
  console.error('Manual check interrupted or exceeded 15 minutes. No toolbar result was recorded.');
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  try {
    await stopBrowser(browser);
  } finally {
    try {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    } finally {
      try {
        if (root) await rm(root, { recursive: true, force: true });
      } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
      }
    }
  }
}
