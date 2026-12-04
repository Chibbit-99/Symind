// Optional GitHub-hosted Ubuntu capability check. No extension or browser chrome is driven.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const chromePath = '/opt/google/chrome/chrome';
const xauthPath = '/usr/bin/xauth';
const xvfbPath = '/usr/bin/Xvfb';
const xdotoolPath = '/usr/bin/xdotool';
const elapsed = 'Capability probe did not finish within its deadline.';
const fixedEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };

function child(executable, args, cwd, env, stdio = 'ignore') {
  const result = spawn(executable, args, { cwd, env, detached: true, stdio, shell: false });
  result.on('error', () => { /* A missing PID or exit is checked by the owning phase. */ });
  assert.ok(Number.isInteger(result.pid), 'Could not launch the owned test process.');
  return result;
}

function signalGroup(owned, signal) {
  if (!owned?.pid) return false;
  try { process.kill(-owned.pid, signal); return true; }
  catch (error) {
    if (error?.code !== 'ESRCH') throw error;
    return false;
  }
}

async function stop(owned) {
  if (!signalGroup(owned, 'SIGTERM')) return;
  for (let index = 0; index < 15; index++) {
    await delay(100);
    if (!signalGroup(owned, 0)) return;
  }
  signalGroup(owned, 'SIGKILL');
}

function native(executable, args, cwd, env, input) {
  return execFileSync(executable, args, {
    cwd, env, input, timeout: 2_500, maxBuffer: 8192, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
}

function displayReady(owned, displayNumber) {
  return new Promise((resolve, reject) => {
    const stream = owned.stdio[3];
    let report = '';
    const finish = error => {
      clearTimeout(limit);
      owned.off('exit', exit);
      stream.destroy();
      if (error) reject(error);
      else resolve();
    };
    const exit = () => finish(new Error('The owned Xvfb exited before readiness.'));
    const limit = setTimeout(() => finish(new Error('The owned Xvfb did not announce readiness.')), 8_000);
    owned.once('exit', exit);
    stream.on('error', exit);
    stream.on('data', chunk => {
      report += chunk.toString('ascii');
      if (report.length > 8 || (report.includes('\n') && report.trim() !== String(displayNumber))) {
        finish(new Error('Unexpected display from the owned Xvfb.'));
      } else if (report === String(displayNumber) + '\n') finish();
    });
  });
}

function fixture() {
  const token = randomBytes(12).toString('hex');
  const title = 'Symind synthetic keyboard fixture ' + token;
  const keyPath = '/native-key/' + token;
  const inlineNonce = randomBytes(16).toString('base64');
  const html = '<!doctype html><meta charset="utf-8"><title>' + title + '</title>' +
    '<label for="key">Synthetic input</label><input id="key" autofocus maxlength="1" autocomplete="off">' +
    '<script nonce="' + inlineNonce + '">' +
    'document.getElementById("key").addEventListener("input", event => {' +
    'if (event.isTrusted && event.inputType === "insertText" && event.data === "x" && event.target.value === "x")' +
    'void fetch(' + JSON.stringify(keyPath) + ',{method:"POST",credentials:"omit"});' +
    '},{once:true});</script>';
  let host;
  let received = false;
  const server = createServer({ requestTimeout: 2_000, headersTimeout: 2_000 }, (req, res) => {
    const sameHost = req.headers.host === host;
    const page = sameHost && req.method === 'GET' && req.url === '/';
    const key = sameHost && req.method === 'POST' && req.url === keyPath && req.headers.origin === 'http://' + host &&
      req.headers['sec-fetch-site'] === 'same-origin';
    if (key) received = true;
    res.writeHead(page ? 200 : key ? 204 : 404, {
      Connection: 'close',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" + inlineNonce + "'",
    });
    res.end(page ? html : '');
  });
  server.on('connect', (_request, socket) => socket.destroy());
  return {
    server, title, keyPath, html, received: () => received,
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      host = '127.0.0.1:' + server.address().port;
      return host;
    },
  };
}

function probeHttp(port, options) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, timeout: 2_000, ...options }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve([res.statusCode, body]));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Synthetic loopback timed out.')));
    req.on('error', reject);
    req.end();
  });
}

const field = (status, name) => status.split('\n').find(line => line.startsWith(name + ':'))?.split(':')[1]?.trim();
function sandboxedRenderer(browser, renderer) {
  const number = (status, name) => /^\d+$/.test(field(status, name) ?? '') ? Number(field(status, name)) : NaN;
  const ids = status => (field(status, 'NSpid') ?? '').split(/\s+/).filter(id => /^\d+$/.test(id)).length;
  return ids(browser) > 0 && ids(renderer) > ids(browser) && number(renderer, 'NoNewPrivs') === 1 &&
    number(renderer, 'Seccomp') === 2 && number(renderer, 'Seccomp_filters') > number(browser, 'Seccomp_filters');
}

async function rendererEvidence(pid) {
  const browser = await readFile('/proc/' + pid + '/status', 'utf8');
  const visited = new Set([pid]);
  const queue = [pid];
  // Inspect only descendants of the process that this probe just launched.
  while (queue.length) {
    const current = queue.shift();
    try {
      const root = '/proc/' + current;
      const args = (await readFile(root + '/cmdline', 'utf8')).split('\0');
      if (args.includes('--type=renderer') && !args.includes('--no-sandbox') &&
          sandboxedRenderer(browser, await readFile(root + '/status', 'utf8'))) return true;
      const threads = (await readdir(root + '/task')).slice(0, 128);
      for (const thread of threads) {
        const children = (await readFile(root + '/task/' + thread + '/children', 'utf8')).trim().split(/\s+/);
        for (const value of children) {
          if (!/^[1-9]\d{0,9}$/.test(value)) continue;
          const id = Number(value);
          if (visited.has(id)) continue;
          if (visited.size >= 128) return false;
          visited.add(id);
          queue.push(id);
        }
      }
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error?.code)) throw error;
    }
  }
  return false;
}

function singleWindow(lines) {
  const candidates = lines.trim().split(/\s+/);
  return candidates.length === 1 && /^[1-9]\d{0,9}$/.test(candidates[0]) ? candidates[0] : null;
}

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || (mode !== '--preflight' && mode !== '--runner')) {
  throw new Error('Use --preflight or --runner (GitHub-hosted Ubuntu diagnostic only).');
}

const proxy = fixture();
const host = await proxy.listen();
const port = Number(host.split(':')[1]);
let scratch;
let xvfb;
let chromium;
let phase = 'browser-free preflight';
const controller = new AbortController();
const abort = () => controller.abort();
process.on('SIGINT', abort);
process.on('SIGTERM', abort);
const timer = setTimeout(abort, 40_000).unref();
const waitUntil = async predicate => {
  while (!controller.signal.aborted) {
    if (await predicate()) return;
    await delay(100, undefined, { signal: controller.signal });
  }
  throw new Error(elapsed);
};

try {
  assert.deepEqual(await probeHttp(port, { path: '/' }), [200, proxy.html]);
  assert.deepEqual(await probeHttp(port, { path: 'http://example.invalid/' }), [404, '']);
  assert.deepEqual(await probeHttp(port, { path: proxy.keyPath, method: 'POST' }), [404, '']);
  await assert.rejects(probeHttp(port, { path: 'example.invalid:443', method: 'CONNECT' }), { code: 'ECONNRESET' });
  assert.equal(proxy.received(), false);
  if (mode === '--preflight') {
    const syntheticHeaders = { Origin: 'http://' + host, 'Sec-Fetch-Site': 'same-origin', Host: host };
    assert.deepEqual(await probeHttp(port, { path: proxy.keyPath, method: 'POST',
      headers: { ...syntheticHeaders, Origin: 'http://example.invalid' } }), [404, '']);
    assert.equal(proxy.received(), false);
    assert.deepEqual(await probeHttp(port, { path: proxy.keyPath, method: 'POST', headers: syntheticHeaders }), [204, '']);
    assert.equal(proxy.received(), true);
    const base = 'NSpid:\t10\nSeccomp:\t2\nSeccomp_filters:\t1\nNoNewPrivs:\t0';
    const renderer = 'NSpid:\t55\t2\nSeccomp:\t2\nSeccomp_filters:\t2\nNoNewPrivs:\t1';
    assert.equal(sandboxedRenderer(base, renderer), true);
    assert.equal(sandboxedRenderer(base, renderer.replace('filters:\t2', 'filters:\t1')), false);
    assert.equal(sandboxedRenderer(base, renderer.replace('55\t2', '55')), false);
    assert.equal(sandboxedRenderer('', renderer), false);
    assert.equal(singleWindow('42'), '42');
    for (const ambiguous of ['', '42\n43', '0', '42 extra']) assert.equal(singleWindow(ambiguous), null);
    console.log('Browser-free prerequisites passed: rejecting proxy, sandbox-evidence logic and exact-window parsing. No browser, extension or toolbar was tested.');
  } else {
    phase = 'host prerequisites (Chrome, Xvfb, xauth and xdotool)';
    assert.ok(process.platform === 'linux' && process.arch === 'x64' && process.getuid() !== 0 &&
      process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
    for (const executable of [chromePath, xvfbPath, xauthPath, xdotoolPath]) await access(executable, constants.X_OK);
    phase = 'private authenticated Xvfb';
    scratch = await realpath(await mkdtemp(join(tmpdir(), 'symind-chrome-capability-')));
    const displayNumber = randomInt(200, 600);
    assert.ok(!existsSync('/tmp/.X' + displayNumber + '-lock') && !existsSync('/tmp/.X11-unix/X' + displayNumber));
    const display = ':' + displayNumber;
    const auth = join(scratch, 'authority');
    const profile = join(scratch, 'profile');
    await mkdir(profile, { mode: 0o700 });
    await writeFile(auth, '', { flag: 'wx', mode: 0o600 });
    const env = { ...fixedEnv, HOME: scratch, TMPDIR: scratch, DISPLAY: display, XAUTHORITY: auth };
    native(xauthPath, ['-f', auth, '-q'], scratch, env,
      'add ' + display + ' MIT-MAGIC-COOKIE-1 ' + randomBytes(16).toString('hex') + '\n');
    xvfb = child(xvfbPath, [display, '-screen', '0', '1024x768x24', '-nolisten', 'tcp', '-auth', auth, '-displayfd', '3'],
      scratch, env, ['ignore', 'ignore', 'ignore', 'pipe']);
    await displayReady(xvfb, displayNumber);

    phase = 'owned branded Chrome window';
    const version = native(chromePath, ['--version'], scratch, env);
    assert.match(version, /^Google Chrome \d+\.\d+\.\d+\.\d+$/);
    chromium = child(chromePath, [
      '--user-data-dir=' + profile, '--ozone-platform=x11', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync', '--disable-quic', '--dns-prefetch-disable',
      '--proxy-server=http://' + host, '--proxy-bypass-list=<-loopback>;' + host, 'http://' + host + '/',
    ], scratch, env);
    const chrome = chromium.pid;
    const xdo = args => native(xdotoolPath, args, scratch, env);
    const onPrivateDisplay = () => xvfb.exitCode === null && xvfb.signalCode === null &&
      chromium.exitCode === null && chromium.signalCode === null;
    const titlePattern = '^' + proxy.title + '( - Google Chrome)?$';
    const matches = () => {
      assert.ok(onPrivateDisplay());
      try { return singleWindow(xdo(['search', '--all', '--onlyvisible', '--pid', String(chrome), '--name', titlePattern])); }
      catch (error) { if (error?.status === 1) return null; throw error; }
    };
    let xid;
    await waitUntil(() => { xid = matches(); return Boolean(xid); });

    phase = 'owned renderer sandbox';
    await waitUntil(() => rendererEvidence(chrome));

    phase = 'owned native keyboard target and synthetic page receipt';
    assert.equal(matches(), xid);
    assert.equal(xdo(['getwindowpid', xid]), String(chrome));
    assert.match(xdo(['getwindowname', xid]), new RegExp(titlePattern));
    xdo(['windowfocus', '--sync', xid]);
    assert.equal(xdo(['getwindowfocus']), xid);
    assert.equal(matches(), xid);
    // With no --window option XTest types only into the verified current focus.
    assert.ok(!proxy.received());
    xdo(['key', 'x']);
    await waitUntil(proxy.received);
    console.log('%s: owned sandboxed renderer and visible XID %s; synthetic page received trusted native input. No extension, toolbar or activeTab test.', version, xid);
  }
} catch {
  console.error('Chrome capability not verified during %s. No extension or toolbar result.', phase);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  try { await stop(chromium); }
  finally {
    try { await stop(xvfb); }
    finally {
      proxy.server.closeAllConnections();
      await new Promise(resolve => proxy.server.close(resolve));
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  }
}
