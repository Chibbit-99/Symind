import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { packageExtensionZip } from './package-extension-zip.mjs';

const version = '160.0.8195.19';
const chromeHash = 'ba295919382ff9695960754ef033405f1143183b7e2801aeafa73371850e7e88';
const extensionHash = '3f2072369868d448dd44f6f8e21deae81b2085b0167110e1cb37ee2fe64fa580';
const files = ['manifest.json', 'popup.css', 'popup.html', 'popup.js', 'selection.js'];
const driver = fileURLToPath(new URL('./extension-toolbar-hosted-proof.py', import.meta.url));
const repo = fileURLToPath(new URL('../', import.meta.url));
const step = text => console.log('Toolbar proof:', text);
const run = (binary, args, env = {}) => spawnSync(binary, args, {
  cwd: repo, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...env }, encoding: 'utf8', timeout: 12_000, maxBuffer: 16_384,
});
const digest = async file => {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
};

async function unpack(root) {
  const zip = join(root, 'extension.zip');
  const target = join(root, 'unpacked');
  await packageExtensionZip(zip);
  assert.equal(await digest(zip), extensionHash);
  await mkdir(target, { mode: 0o700 });
  const contents = run('/usr/bin/unzip', ['-Z1', zip]);
  assert.equal(contents.status, 0);
  assert.deepEqual(contents.stdout.trim().split('\n'), files);
  assert.equal(run('/usr/bin/unzip', ['-tqq', zip]).status, 0);
  assert.equal(run('/usr/bin/unzip', ['-qq', zip, '-d', target]).status, 0);
  assert.deepEqual((await readdir(target)).sort(), files);
  for (const file of files) {
    const actual = join(target, file);
    assert.ok((await lstat(actual)).isFile());
    assert.deepEqual(await readFile(actual), await readFile(join(repo, 'apps', 'extension', file)));
  }
  const manifest = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting']);
  for (const key of ['host_permissions', 'optional_host_permissions', 'optional_permissions', 'background', 'content_scripts', 'key']) {
    assert.equal(Object.hasOwn(manifest, key), false);
  }
  assert.equal(manifest.action.default_popup, 'popup.html');
  step('Exact five-file extracted ZIP verified: ' + extensionHash);
  return target;
}

async function displayEnv(root) {
  const { DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS } = process.env;
  assert.notEqual(process.getuid(), 0, 'Native proof requires a non-root disposable graphical runner.');
  assert.match(DISPLAY ?? '', /^:[1-9]\d{0,2}$/);
  assert.ok(XAUTHORITY && isAbsolute(XAUTHORITY));
  assert.match(DBUS_SESSION_BUS_ADDRESS ?? '', /^unix:(path|abstract)=\//);
  const auth = await lstat(XAUTHORITY);
  assert.ok(auth.isFile() && auth.uid === process.getuid() && !(auth.mode & 0o077), 'Expected private Xauthority.');
  const pidText = (await readFile('/tmp/.X' + DISPLAY.slice(1) + '-lock', 'utf8')).trim();
  assert.match(pidText, /^[1-9]\d{0,9}$/);
  const processDir = '/proc/' + pidText;
  assert.equal((await lstat(processDir)).uid, process.getuid());
  const cmd = (await readFile(processDir + '/cmdline', 'utf8')).split('\0');
  assert.match(await realpath(processDir + '/exe'), /\/Xvfb$/);
  assert.ok(cmd.includes(DISPLAY) && cmd[cmd.indexOf('-nolisten') + 1] === 'tcp' && cmd[cmd.indexOf('-auth') + 1] === XAUTHORITY);
  const home = join(root, 'home');
  const runtime = join(root, 'xdg-runtime');
  await mkdir(home, { mode: 0o700 });
  await mkdir(runtime, { mode: 0o700 });
  return { DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS, HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_RUNTIME_DIR: runtime, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' };
}

async function fixture() {
  const title = id => 'Symind hosted toolbar target ' + id.toUpperCase();
  const text = 'Synthetic selection for tab A';
  let host = '';
  const allowed = new Set(['/?tab=a', '/?tab=b', '/favicon.ico']);
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    const ok = req.method === 'GET' && req.headers.host === host && allowed.has(req.url);
    if (ok && req.url === '/favicon.ico') {
      res.writeHead(204, { Connection: 'close' }).end();
      return;
    }
    const id = req.url === '/?tab=a' ? 'a' : 'b';
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; form-action 'none'", Connection: 'close' });
    res.end(ok ? '<!doctype html><title>' + title(id) + '</title><p id="selected">' +
      (id === 'a' ? text + ' <a href="/sample?excluded=1#hidden">synthetic link</a>' : 'Synthetic peer only') +
      '</p><p>Other synthetic text must stay out.</p>' : '');
  });
  server.on('connect', (_req, sock) => sock.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + server.address().port;
  return { server, host, allowed, titleA: title('a'), selected: text + ' synthetic link' };
}

async function until(test, description, ms = 6000) {
  const end = Date.now() + ms;
  do {
    const result = await test();
    if (result) return result;
    await delay(150);
  } while (Date.now() < end);
  throw new Error(description);
}

async function ownedChromeProcess(context, executable, profile) {
  // On Linux Chrome can rewrite /proc/PID/cmdline into one display string.
  // Use true argv and PID from the already-owned browser pipe, not that text.
  let pipe;
  try {
    pipe = await context.browser()?.newBrowserCDPSession();
    assert.ok(pipe, 'Private Chrome browser pipe unavailable.');
    const { arguments: args } = await pipe.send('Browser.getBrowserCommandLine');
    assert.ok(Array.isArray(args) && args.length <= 256 &&
      args.every(arg => typeof arg === 'string' && arg.length <= 4096), 'Invalid Chrome argv receipt.');
    const switches = args.filter(arg => /^-{1,2}(?:user-data-dir|profile-directory)(?:=|$)/.test(arg));
    assert.ok(switches.length === 1 && switches[0] === '--user-data-dir=' + profile,
      'Chrome argv does not have exactly the private canonical profile.');
    assert.ok(args.filter(arg => arg === '--remote-debugging-pipe').length === 1 &&
      !args.some(arg => /^-{1,2}(?:remote-debugging-port|remote-debugging-address|no-sandbox|disable-seccomp-filter-sandbox|disable-setuid-sandbox)(?:=|$)/.test(arg)),
    'Chrome must use the private pipe and the normal sandbox.');
    const { processInfo } = await pipe.send('SystemInfo.getProcessInfo');
    assert.ok(Array.isArray(processInfo) && processInfo.length <= 128, 'Invalid Chrome process receipt.');
    const browser = processInfo.filter(proc => proc.type === 'browser');
    const pid = browser[0]?.id;
    assert.ok(browser.length === 1 && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff,
      'Expected one Chrome browser process on the private pipe.');
    const proc = '/proc/' + pid;
    assert.ok((await lstat(proc)).uid === process.getuid() && (await realpath(proc + '/exe')) === executable,
      'Chrome browser process ownership differs from the verified executable.');
    const stat = await readFile(proc + '/stat', 'utf8');
    const end = stat.lastIndexOf(') ');
    const fields = stat.slice(end + 2).trim().split(' ');
    const start = fields[19];
    assert.ok(end > 0 && stat.startsWith(pid + ' (') && fields[1] === String(process.pid) &&
      /^[1-9][0-9]{0,19}$/.test(start), 'Chrome process is not the owned child with a live start receipt.');
    return { pid, start };
  } catch {
    throw new Error('Private Chrome pipe did not verify canonical argv, sandbox flags and owned process.');
  } finally {
    await pipe?.detach().catch(() => {});
  }
}

// Never activate, navigate, or click from the direct observer. Chrome's
// popup-only enumerator gives a read-only receipt for the real shown widget.
function popupReceipt(observer, url, buttonId = null) {
  return observer.evaluate(({ url, buttonId }) => {
    const views = chrome.extension.getViews({ type: 'popup' });
    if (views.length !== 1) return { count: views.length };
    const view = views[0];
    if (view === window || view.location.href !== url || view.chrome?.runtime?.id !== chrome.runtime.id) {
      return { count: 1, exact: false };
    }
    const doc = view.document;
    const shown = doc.visibilityState === 'visible' && view.innerWidth > 0 && view.innerHeight > 0;
    const result = doc.querySelector('#result');
    const text = doc.querySelector('#text');
    const status = doc.querySelector('#status');
    const links = doc.querySelector('#links');
    if (!shown || !result || !text || !status || !links) return { count: 1, exact: true, shown };
    const button = buttonId && doc.getElementById(buttonId);
    const rect = button?.getBoundingClientRect();
    const x = Math.floor((rect?.x ?? -1) + (rect?.width ?? 0) / 2);
    const y = Math.floor((rect?.y ?? -1) + (rect?.height ?? 0) / 2);
    const hasHit = button instanceof view.HTMLButtonElement && !button.disabled &&
      button.textContent.trim() === (buttonId === 'preview' ? 'Preview selection' : 'Clear preview') &&
      rect.width > 0 && rect.height > 0 && x > 0 && y > 0 && x < view.innerWidth && y < view.innerHeight &&
      doc.elementFromPoint(x, y) === button;
    return { count: 1, exact: true, shown, resultHidden: result.hidden && result.getClientRects().length === 0,
      resultVisible: !result.hidden && result.getClientRects().length > 0 && view.getComputedStyle(result).visibility === 'visible',
      text: text.textContent, status: status.textContent, links: Array.from(links.children, link => link.textContent),
      hit: hasHit ? { x, y } : null };
  }, { url, buttonId });
}

async function visibleTargets(pipe, url) {
  const { targetInfos: infos } = await pipe.send('Target.getTargets', { filter: [{}] });
  assert.ok(Array.isArray(infos) && infos.length <= 24, 'Unexpected number of owned Chrome targets.');
  return infos.filter(info => ['page', 'other'].includes(info.type) && info.url === url);
}

async function clickPopupButton(pipe, target, sessionId, observer, popupUrl, buttonId) {
  const matches = await visibleTargets(pipe, popupUrl);
  assert.ok(matches.length === 1 && matches[0].targetId === target.targetId &&
    matches[0].browserContextId === target.browserContextId, 'Exact live popup target changed.');
  const receipt = await popupReceipt(observer, popupUrl, buttonId);
  assert.ok(receipt.count === 1 && receipt.exact && receipt.shown && receipt.hit,
    'Expected one visible and unobstructed real popup button.');
  // Exact browser input on the existing Popup target, not a DOM click,
  // another X11 window, or a call to open/navigate an extension document.
  const dispatch = (id, type, buttons) => new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      pipe.off('Target.receivedMessageFromTarget', handle);
      if (error) reject(new Error('Exact popup input response not verified.'));
      else resolve();
    };
    const handle = event => {
      if (event.sessionId !== sessionId) return;
      const reply = JSON.parse(event.message);
      if (reply.id === id) finish(reply.error);
    };
    const timer = setTimeout(() => finish(true), 2000);
    pipe.on('Target.receivedMessageFromTarget', handle);
    void pipe.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({
      id, method: 'Input.dispatchMouseEvent', params: { type, button: 'left', buttons, clickCount: 1, ...receipt.hit },
    }) }).catch(() => finish(true));
  });
  await dispatch(1, 'mousePressed', 1);
  await dispatch(2, 'mouseReleased', 0);

}

const [mode, archive] = process.argv.slice(2);
const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-native-toolbar-ci-')));
let context;
let web;
let phase = 'package preflight';
try {
  assert.ok(mode === '--preflight' || mode === '--native', 'Use --preflight or --native <pinned Chrome ZIP>.');
  assert.equal(process.argv.length, mode === '--preflight' ? 3 : 4);
  const unpacked = await unpack(root);
  const driverProbe = run('/usr/bin/python3', [driver, '--probe']);
  if (driverProbe.status !== 0) throw new Error('Native driver ABI unavailable.');
  console.log(driverProbe.stdout.trim());
  if (mode === '--preflight') {
    step('Only package/native ABI preflight passed; no Chrome toolbar or activeTab result.');
  } else {
    phase = 'private display and pinned Chrome archive';
    const env = await displayEnv(root);
    assert.ok(archive && isAbsolute(archive));
    const input = await lstat(archive);
    assert.ok(input.isFile() && input.size > 100_000_000 && input.size < 260_000_000);
    assert.equal(await digest(archive), chromeHash, 'Pinned Chrome archive mismatch.');
    const extracted = join(root, 'chrome-build');
    assert.equal(run('/usr/bin/unzip', ['-qq', archive, '-d', extracted]).status, 0, 'Chrome extraction failed.');
    const executable = await realpath(join(extracted, 'chrome-linux64', 'chrome'));
    assert.equal(dirname(executable), join(extracted, 'chrome-linux64'));
    assert.equal(run(executable, ['--version'], env).stdout.trim(), 'Google Chrome for Testing ' + version);
    step('Verified versioned official Chrome archive SHA-256: ' + chromeHash + '; Chrome ' + version);

    phase = 'private AT-SPI bus registration';
    const bus = run('/usr/bin/gdbus', ['call', '--session', '--dest', 'org.a11y.Bus', '--object-path', '/org/a11y/bus',
      '--method', 'org.freedesktop.DBus.Properties.Set', 'org.a11y.Status', 'IsEnabled', '<true>'], env);
    assert.equal(bus.status, 0, 'Could not enable accessibility on the private session bus.');

    phase = 'fresh Chrome and sandbox';
    web = await fixture();
    const origin = 'http://' + web.host;
    const aUrl = origin + '/?tab=a', bUrl = origin + '/?tab=b';
    const extensionId = createHash('sha256').update(unpacked).digest('hex').slice(0, 32)
      .replace(/[0-9a-f]/g, ch => String.fromCharCode(97 + Number.parseInt(ch, 16)));
    const extensionOrigin = 'chrome-extension://' + extensionId;
    const popupUrl = extensionOrigin + '/popup.html';
    const profile = join(root, 'profile');
    const defaultProfile = join(profile, 'Default');
    await mkdir(defaultProfile, { recursive: true, mode: 0o700 });
    assert.ok((await realpath(defaultProfile)) === defaultProfile, 'Private profile path is not canonical.');
    // Presentation only: pre-pin the unpacked path-derived ID; no permission
    // prefs and no registration/policy imported from any other profile.
    await writeFile(join(profile, 'Default', 'Preferences'),
      JSON.stringify({ extensions: { pinned_extensions: [extensionId] } }), { mode: 0o600, flag: 'wx' });
    const { chromium } = await import('playwright-core');
    context = await chromium.launchPersistentContext(profile, {
      executablePath: executable, headless: false, chromiumSandbox: true, env, timeout: 18_000,
      serviceWorkers: 'block', viewport: null,
      ignoreDefaultArgs: ['--disable-extensions', '--unsafely-disable-devtools-self-xss-warnings', '--enable-unsafe-swiftshader'],
      // Only enables the argv getter on this already private test pipe.
      args: ['--enable-automation', '--lang=en-US', '--window-position=20,20', '--window-size=1160,760', '--ozone-platform=x11',
        '--force-renderer-accessibility', '--disable-sync', '--disable-quic', '--dns-prefetch-disable',
        `--proxy-server=http://${web.host}`, `--proxy-bypass-list=<-loopback>;${web.host}`,
        '--disable-extensions-except=' + unpacked, '--load-extension=' + unpacked],
    });
    context.setDefaultTimeout(6000);
    let unexpected = 0;
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      const isFixture = url.origin === origin && web.allowed.has(url.pathname + url.search);
      const isExtension = url.protocol === 'chrome-extension:' && url.hostname === extensionId &&
        files.slice(1).includes(url.pathname.slice(1));
      if (request.method() === 'GET' && (isFixture || isExtension)) return route.continue();
      // Browser-owned receipts, not HTTP requests or permissions.
      if (url.href === 'chrome://sandbox/' || url.href === 'chrome://version/') return route.continue();
      unexpected += 1;
      return route.abort();
    });
    assert.equal(context.pages().length, 1);
    const a = context.pages()[0];
    await a.goto('chrome://sandbox/');
    await a.getByText('You are adequately sandboxed.', { exact: true }).waitFor();
    phase = 'private profile and browser process';
    const browserProcess = await ownedChromeProcess(context, executable, profile);
    await a.goto('chrome://version/');
    await a.waitForFunction(expected => document.querySelector('#profile_path')?.textContent === expected,
      defaultProfile);
    assert.ok((await realpath(defaultProfile)) === defaultProfile, 'Chrome profile path did not stay canonical.');
    step('Verified exactly one private profile switch, its browser-reported Default profile and the owned browser process.');
    const b = await context.newPage();
    await a.goto(aUrl);
    await b.goto(bUrl);
    const observer = await context.newPage();
    await observer.goto(popupUrl + '?observer=1');
    await observer.getByRole('heading', { name: 'Selection preview', exact: true }).waitFor();
    assert.equal(await observer.evaluate(() => chrome.runtime.id), extensionId);
    step('Owned headful Chrome sandbox and exact unpacked extension loaded.');

    phase = 'before-action two-tab receipt';
    const observed = () => observer.evaluate(async () => {
      const self = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({ windowId: self.windowId });
      return tabs.map(({ id, index, active, url }) => ({ id, index, active, url })).sort((x, y) => x.index - y.index);
    });
    const pageId = async page => {
      await page.bringToFront();
      const tabs = await observed();
      assert.deepEqual(tabs.map(row => row.index), [0, 1, 2]);
      assert.equal(tabs.filter(row => row.active).length, 1);
      return tabs.find(row => row.active).id;
    };
    const observerId = await observer.evaluate(async () => (await chrome.tabs.getCurrent()).id);
    const bid = await pageId(b);
    const aid = await pageId(a);
    assert.ok([aid, bid, observerId].every(Number.isSafeInteger) && new Set([aid, bid, observerId]).size === 3);
    const initial = await observed();
    assert.equal(initial.find(row => row.id === aid).url, undefined);
    assert.equal(initial.find(row => row.id === bid).url, undefined);
    assert.equal(await a.evaluate(() => {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('#selected'));
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    }), web.selected);
    assert.equal(context.pages().some(page => page.url() === popupUrl), false);
    assert.equal((await popupReceipt(observer, popupUrl)).count, 0);
    const popupPipe = await context.browser().newBrowserCDPSession();
    assert.equal((await visibleTargets(popupPipe, popupUrl)).length, 0);
    const observerTargets = await visibleTargets(popupPipe, popupUrl + '?observer=1');
    assert.ok(observerTargets.length === 1 && observerTargets[0].browserContextId,
      'Expected one distinct direct observer in the owned browser context.');
    step('Neither owned same-origin tab has URL access or a popup view before the browser action.');

    phase = 'native toolbar hit and access';
    const clickEnv = { ...env, SYMIND_TOOLBAR_SYNTHETIC: '1' };
    const native = verb => run('/usr/bin/python3',
      [driver, executable, profile, web.titleA, String(browserProcess.pid), browserProcess.start, verb], clickEnv);
    let attempt;
    try {
      await until(() => { attempt = native('locate'); return attempt.status === 0; }, 'Native toolbar button was not located.');
    } catch {
      throw new Error(attempt?.stderr.trim() || 'Native toolbar toolkit did not identify the exact button.');
    }
    const click = native('click');
    assert.equal(click.status, 0, click.stderr.trim() || 'Native pointer click was not performed.');
    console.log(click.stdout.trim());
    await until(async () => {
      const tabs = await observed();
      assert.equal(tabs.find(row => row.id === bid).url, undefined, 'The untargeted same-origin tab must not be granted.');
      const clicked = tabs.find(row => row.id === aid);
      assert.equal(clicked.active, true);
      return clicked.url === aUrl;
    }, 'The real toolbar click did not grant the selected tab exact URL access.');
    step('Only selected tab A gained access; same-origin tab B remained ungranted.');

    phase = 'actual native popup';
    let popupVerified = false;
    let popupStage = 'Chrome popup-only visible view';
    let popupSession;
    const blank = receipt => receipt.count === 1 && receipt.exact && receipt.shown &&
      receipt.resultHidden && receipt.text === '' && receipt.status === '' && receipt.links.length === 0;
    try {
      await until(async () => blank(await popupReceipt(observer, popupUrl)), 'No actual blank popup view.', 3000);
      step('Browser popup-only view appeared after native click and was initially blank.');
      popupStage = 'distinct exact popup input target';
      const target = await until(async () => {
        const targets = await visibleTargets(popupPipe, popupUrl);
        assert.ok(targets.length <= 1, 'More than one exact popup target.');
        const match = targets[0];
        return match && match.targetId !== observerTargets[0].targetId &&
          match.browserContextId === observerTargets[0].browserContextId ? match : null;
      }, 'No distinct exact popup input target.', 3000);
      popupStage = 'live popup input session';
      ({ sessionId: popupSession } = await popupPipe.send('Target.attachToTarget', {
        targetId: target.targetId, flatten: false,
      }));
      popupStage = 'live Preview button and selected-only visible result';
      await clickPopupButton(popupPipe, target, popupSession, observer, popupUrl, 'preview');
      await until(async () => {
        const value = await popupReceipt(observer, popupUrl);
        return value.count === 1 && value.exact && value.shown && value.resultVisible &&
          value.status === 'Preview ready. Nothing was saved or sent.' && value.text === web.selected &&
          value.links.length === 1 && value.links[0] === origin + '/sample';
      }, 'Actual popup did not show the exact safe selection and link.', 3000);
      popupStage = 'live Clear button and empty visible popup';
      await clickPopupButton(popupPipe, target, popupSession, observer, popupUrl, 'clear');
      await until(async () => blank(await popupReceipt(observer, popupUrl)), 'Actual popup did not clear.', 3000);
      step('Browser input on the live toolbar popup showed only the selected text and stripped link, then cleared.');
      popupVerified = true;
    } catch {
      step('Popup proof unfinished at: ' + popupStage + '. Continuing with the independent isolation proof.');
    } finally {
      if (popupSession) await popupPipe.send('Target.detachFromTarget', { sessionId: popupSession }).catch(() => {});
      await popupPipe.detach().catch(() => {});
    }

    phase = 'no inheritance after closing selected tab';
    await b.bringToFront(); // Dismiss the real popup, not another toolbar activation.
    await a.close();
    assert.equal((await observed()).some(row => row.id === aid), false);
    const reopened = await context.newPage();
    await reopened.goto(aUrl);
    await reopened.bringToFront();
    const after = await observed();
    const current = after.find(row => row.active);
    assert.ok(current && ![aid, bid, observerId].includes(current.id));
    assert.equal(current.url, undefined);
    assert.equal(after.find(row => row.id === bid).url, undefined);
    assert.equal(unexpected, 0, 'A non-fixture page request was attempted.');
    step('Closed granted tab is gone; reopened same URL and peer remain ungranted.');
    if (popupVerified) {
      step('PASS: native XTEST toolbar action, live popup Preview and Clear, and temporary per-tab isolation on this disposable browser only.');
    } else {
      step('PARTIAL ONLY: real owned toolbar gesture and temporary isolated grant verified; full live popup Preview and Clear proof missing.');
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error('NOT VERIFIED at phase: ' + phase + '. ' +
    (phase === 'native toolbar hit and access' && String(error.message).startsWith('NATIVE NOT VERIFIED:')
      ? String(error.message).split('\n')[0] : error.name + '.'));
  process.exitCode = 1;
} finally {
  try {
    await context?.close();
  } finally {
    if (web?.server.listening) {
      const closed = once(web.server, 'close');
      web.server.close();
      web.server.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}
