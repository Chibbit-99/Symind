import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { maxZipBytes, packageWorkerZip } from './package-worker-zip.mjs';

const version = '160.0.8195.19';
const chromeHash = 'ba295919382ff9695960754ef033405f1143183b7e2801aeafa73371850e7e88';
const driver = fileURLToPath(new URL('./web-app-native-install-x11.py', import.meta.url));
const repo = fileURLToPath(new URL('../', import.meta.url));
const step = value => console.log('Linux native web app:', value);
const run = (binary, args, env = {}) => spawnSync(binary, args, {
  cwd: repo, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...env },
  encoding: 'utf8', timeout: 20_000, maxBuffer: 16_384,
});
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function publicAssets(root) {
  const zip = join(root, 'symind-worker.zip');
  const path = join(root, 'unpacked');
  const receipt = await packageWorkerZip(zip);
  const bytes = await readFile(zip);
  assert.ok(bytes.length <= maxZipBytes && bytes.length === receipt.size && sha(bytes) === receipt.sha256);
  assert.equal(run('/usr/bin/unzip', ['-tqq', zip]).status, 0);
  const list = run('/usr/bin/unzip', ['-Z1', zip]);
  assert.equal(list.status, 0);
  assert.deepEqual(list.stdout.trim().split('\n').sort(), [...receipt.files].sort());
  await mkdir(path, { mode: 0o700 });
  assert.equal(run('/usr/bin/unzip', ['-qq', zip, '-d', path]).status, 0);
  const types = new Map([['html', 'text/html; charset=utf-8'], ['css', 'text/css; charset=utf-8'],
    ['js', 'text/javascript; charset=utf-8'], ['webmanifest', 'application/manifest+json'], ['png', 'image/png']]);
  const assets = new Map();
  for (const entry of receipt.files) {
    if (!entry.startsWith('dist/public/') || entry.endsWith('/_headers')) continue;
    const type = types.get(entry.split('.').at(-1));
    assert.ok(type, 'Unexpected public MIME type in the Worker ZIP.');
    const full = join(path, entry);
    assert.ok((await lstat(full)).isFile() && await realpath(full) === full);
    assets.set('/' + entry.slice('dist/public/'.length), [type, await readFile(full)]);
  }
  assets.set('/', assets.get('/index.html'));
  const manifest = JSON.parse(assets.get('/manifest.webmanifest')[1]);
  assert.ok(manifest.name === 'Symind' && manifest.id === '/' && manifest.start_url === '/' &&
    manifest.scope === '/' && manifest.display === 'standalone');
  assert.ok(assets.has('/symind-sw.js') && manifest.icons.length === 2 && manifest.icons.every(icon => assets.has(icon.src)));
  step('Exact extracted Worker ZIP public assets and install metadata: ' + receipt.sha256);
  return assets;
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
  for (const dir of ['config', 'cache', 'data', 'state', 'data/applications', 'Desktop']) {
    await mkdir(join(home, dir), { mode: 0o700 });
  }
  await writeFile(join(home, 'config', 'user-dirs.dirs'), 'XDG_DESKTOP_DIR="$HOME/Desktop"\n', { mode: 0o600, flag: 'wx' });
  return { DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS, HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    XDG_RUNTIME_DIR: runtime, TMPDIR: root, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' };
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

async function publicFixture(assets) {
  let host;
  let allowedReads = 0;
  let rejected = 0;
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    const valid = req.method === 'GET' && req.headers.host === host && !req.headers.cookie && !req.headers.authorization;
    const asset = valid && assets.get(req.url);
    if (asset) {
      allowedReads += 1;
      res.writeHead(200, { 'Content-Type': asset[0], 'Cache-Control': 'no-store', Connection: 'close' }).end(asset[1]);
    } else if (valid && req.url === '/favicon.ico') {
      res.writeHead(204, { Connection: 'close' }).end();
    } else if (valid && ['/api/health', '/api/owner/session'].includes(req.url)) {
      // The fixture serves real public bytes but intentionally has no Worker,
      // owner session, synthetic token, backend, or accepted write routes.
      res.writeHead(503, { 'Cache-Control': 'no-store', Connection: 'close' }).end();
    } else {
      if (req.headers.host === host) rejected += 1;
      res.writeHead(403, { Connection: 'close' }).end();
    }
  });
  server.on('connect', (_req, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + server.address().port;
  return { server, host, location: 'http://' + host + '/', receipts: () => ({ allowedReads, rejected }) };
}

async function until(check, message, ms = 8000) {
  const end = Date.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(125);
  } while (Date.now() < end);
  throw new Error(message);
}

// Outer polling does not time-limit a stalled CDP command. Stop that
// particular observer after a deadline instead of accumulating queued calls.
async function measured(read, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read).then(value => ({ state: 'ok', value }), () => ({ state: 'unavailable' })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ state: 'deadline' }), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function observeUntil(read, good, windowMs, sampleMs) {
  const end = performance.now() + windowMs;
  let value;
  while (performance.now() < end) {
    const sample = await measured(read, Math.max(1, Math.min(sampleMs, end - performance.now())));
    if (sample.state !== 'ok') return { state: sample.state, value };
    value = sample.value;
    if (good(value)) return { state: 'matched', value };
    await delay(Math.max(0, Math.min(150, end - performance.now())));
  }
  return { state: 'no-match', value };
}

async function processStart(pid, expectedParent) {
  const record = await readFile('/proc/' + pid + '/stat', 'utf8');
  const split = record.lastIndexOf(') ');
  const fields = record.slice(split + 2).trim().split(' ');
  if (split <= 0 || !record.startsWith(pid + ' (') || fields[1] !== String(expectedParent) ||
      !/^[1-9][0-9]{0,19}$/.test(fields[19])) return null;
  return fields[19];
}

async function sameOwnedBrowser(browser, executable) {
  if (!browser || !executable) return false;
  const proc = '/proc/' + browser.pid;
  try {
    return (await lstat(proc)).uid === process.getuid() &&
      await realpath(proc + '/exe') === executable && await processStart(browser.pid, process.pid) === browser.start;
  } catch { return false; }
}

async function shortcutHelpers(browser, executable) {
  if (!await sameOwnedBrowser(browser, executable)) return null;
  const threads = await readdir('/proc/' + browser.pid + '/task');
  assert.ok(threads.length <= 128 && threads.every(id => /^[1-9][0-9]{0,9}$/.test(id)));
  const children = new Set((await Promise.all(threads.map(async tid => {
    const path = '/proc/' + browser.pid + '/task/' + tid + '/children';
    try { return (await readFile(path, 'utf8')).trim().split(/\s+/).filter(Boolean); }
    catch { return []; } // A Chrome thread may exit during a bounded snapshot.
  }))).flat());
  assert.ok(children.size <= 64 && [...children].every(id => /^[1-9][0-9]{0,9}$/.test(id)));
  const known = new Map([['xdg-desktop-men', 'xdg-menu'], ['xdg-icon-resour', 'xdg-icon'],
    ['xdg-user-dir', 'xdg-desktop-dir'], ['update-desktop-', 'desktop-cache']]);
  const counts = {};
  for (const id of children) {
    try {
      const proc = '/proc/' + id;
      if ((await lstat(proc)).uid !== process.getuid() || !await processStart(id, browser.pid)) continue;
      const kind = known.get((await readFile(proc + '/comm', 'utf8')).trim());
      if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
    } catch { /* A private Chrome child may exit between reads. */ }
  }
  return counts;
}

// Chromium hashes the manifest ID twice when deriving its installed app ID.
function expectedAppId(location) {
  return sha(createHash('sha256').update(location).digest()).slice(0, 32)
    .replace(/[a-f0-9]/g, ch => String.fromCharCode(97 + Number.parseInt(ch, 16)));
}

function desktopExecShape(text, chrome, profile, id) {
  if (Buffer.byteLength(text) > 2048 || /[\0\r%\\]/.test(text) ||
      /(?:^|\n)(?:DBusActivatable|Actions|Path|TryExec|Terminal|URL)=/m.test(text)) return 'unsafe-metadata';
  const lines = text.trimEnd().split('\n');
  if (lines.filter(line => line.startsWith('[')).join('') !== '[Desktop Entry]' ||
      ['Name=Symind', 'Type=Application'].some(field => lines.filter(line => line === field).length !== 1)) {
    return 'wrong-identity-fields';
  }
  const settings = lines.filter(line => line.startsWith('Exec='));
  if (settings.length !== 1) return 'missing-or-duplicate-exec';
  // Only canonical scratch paths and strictly quoted whole arguments, never
  // shell quoting, variables, substitutions or optional settings.
  const argv = settings[0].slice(5).split(' ').map(arg => arg.replace(/^"([/a-zA-Z0-9_.=\-]+)"$/, '$1'));
  if (argv[0] !== chrome) return 'wrong-executable';
  const profiles = argv.filter(arg => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='));
  if (!profiles.length) return 'missing-private-profile';
  if (profiles.length !== 1 || profiles[0] !== '--user-data-dir=' + profile ||
      !argv.includes('--profile-directory=Default')) return 'wrong-private-profile';
  if (!argv.includes('--app-id=' + id)) return 'wrong-app-id';
  // Pinned Chrome 160's CommandLineArgsForLauncher also includes this existing
  // marker for hand-off to an automation-mode browser. It cannot be optional.
  if (!argv.includes('--enable-automation')) return 'missing-automation-marker';
  if (argv.length !== 5 || new Set(argv.slice(1)).size !== 4) return 'extra-or-duplicate-switch';
  return 'exact';
}

async function desktopInventory(dir, chrome, profile, id) {
  assert.ok((await lstat(dir)).isDirectory() && await realpath(dir) === dir);
  const names = (await readdir(dir)).filter(name => name.endsWith('.desktop'));
  assert.ok(names.length <= 16, 'Unexpected number of disposable launchers.');
  const kinds = {};
  const exact = [];
  for (const name of names) {
    let kind = 'other-filename';
    if (name.includes(id) && /^[a-zA-Z0-9_.-]+\.desktop$/.test(name)) {
      const path = join(dir, name);
      const info = await lstat(path);
      kind = 'unsafe-file';
      if (info.isFile() && info.uid === process.getuid() && info.size > 0 && info.size <= 2048 &&
          await realpath(path) === path) {
        kind = desktopExecShape(await readFile(path, 'utf8'), chrome, profile, id);
        if (kind === 'exact') exact.push(path);
      }
    }
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return { count: names.length, kinds, exact };
}

async function installedInProfile(pipe, manifestId) {
  try {
    const { badgeCount, fileHandlers } = await pipe.send('PWA.getOsAppState', { manifestId });
    return Number.isSafeInteger(badgeCount) && Array.isArray(fileHandlers) ? 'registered' : 'unexpected-receipt';
  } catch (error) {
    // Only the fixed negative marker, never the protocol's raw diagnostic.
    return String(error.message).includes('Unknown web-app manifest id ') ? 'absent' : 'unavailable';
  }
}

async function shortcutCounts(pipe) {
  try {
    const { histogram } = await pipe.send('Browser.getHistogram', {
      name: 'Apps.CreateShortcuts.Linux.Result', delta: false,
    });
    assert.ok(histogram?.name === 'Apps.CreateShortcuts.Linux.Result' &&
      histogram.buckets.length <= 16 && histogram.buckets.every(bucket => Number.isSafeInteger(bucket.low) &&
        bucket.low >= 0 && bucket.low <= 11 && bucket.high === bucket.low + 1 && Number.isSafeInteger(bucket.count)));
    return Object.fromEntries(histogram.buckets.map(bucket => [bucket.low, bucket.count]));
  } catch { return null; }
}

// Runs inside the already-owned disposable WebUI. The pinned Chrome 160
// fields below are the only ones read; never transfer raw JSON or paths.
function summarizeWebAppInternals({ appId, expectedUrl }) {
  if (location.href !== 'chrome://web-app-internals/' || document.title !== 'Web App Internals') {
    return { state: 'wrong-document' };
  }
  const pre = document.querySelector('web-app-internals-app')?.shadowRoot?.querySelector('pre#json');
  const raw = pre?.textContent;
  if (raw && raw.length > 256 * 1024) return { state: 'over-limit' };
  if (!raw?.trim()) return { state: 'not-ready' };
  let info;
  try { info = JSON.parse(raw); } catch { return { state: 'unrecognized-json' }; }
  const queue = info?.CommandManager?.command_queue;
  const locks = info?.LockManager;
  const details = info?.InstalledWebApps?.Details;
  if (!Array.isArray(queue) || queue.length > 64 || !locks || typeof locks !== 'object' || Array.isArray(locks) ||
      !Array.isArray(details) || details.length > 64) return { state: 'unrecognized-schema' };
  const matching = queue.filter(row => row?.['!metadata']?.['!name'] === 'FetchManifestAndInstallCommand' &&
    row.visible_url === expectedUrl && row.last_committed_url === expectedUrl);
  const hasOwnLock = Object.hasOwn(locks, 'App, ' + appId);
  const own = hasOwnLock ? locks['App, ' + appId] : null;
  if (hasOwnLock && (!Array.isArray(own?.held_locations) || !Array.isArray(own?.queue) ||
      own.held_locations.length > 64 || own.queue.length > 64)) return { state: 'unrecognized-lock' };
  return {
    state: 'snapshot',
    installCommands: matching.length,
    started: matching.filter(row => row['!metadata'].started === true).length,
    dialogShown: matching.filter(row => row.dialog_shown === true).length,
    exactAppLockHeld: own?.held_locations?.length ?? 0,
    exactAppLockQueued: own?.queue?.length ?? 0,
    registrarMatches: details.filter(row => row?.['!app_id'] === appId &&
      row.manifest_id === expectedUrl && row.start_url === expectedUrl).length,
  };
}

async function postFailureInternals(page, appId, expectedUrl) {
  if (page.isClosed() || page.url() !== 'about:blank') return { state: 'no-owned-blank-tab' };
  const navigation = await measured(() => page.goto('chrome://web-app-internals/', { waitUntil: 'domcontentloaded' }), 1000);
  if (navigation.state !== 'ok') return { state: 'navigation-' + navigation.state };
  const receipt = await observeUntil(
    () => page.evaluate(summarizeWebAppInternals, { appId, expectedUrl }),
    value => value.state !== 'not-ready', 1600, 450,
  );
  return receipt.state === 'matched' ? receipt.value : { state: 'snapshot-' + receipt.state };
}

async function appWindowId(context, page) {
  const session = await context.newCDPSession(page);
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    const { windowId } = await session.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
    assert.ok(Number.isSafeInteger(windowId) && windowId > 0);
    return windowId;
  } finally {
    await session.detach();
  }
}

const [mode, archive] = process.argv.slice(2);
const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-native-webapp-')));
let context;
let fixture;
let profilePipe;
let histogramPipe;
let ownedBrowser;
let executable;
let phase = 'exact ZIP';
try {
  assert.ok((mode === '--preflight' && process.argv.length === 3) ||
    (mode === '--native' && process.argv.length === 4 && isAbsolute(archive)));
  const assets = await publicAssets(root);
  assert.equal(run('/usr/bin/python3', [driver, '--probe']).status, 0, 'Native toolkit ABI not present.');
  if (mode === '--preflight') {
    step('Only ZIP and toolkit preflight passed; no display, install or window was tested.');
  } else {
    assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
      'Native app installation is only authorized on a disposable hosted runner.');
    phase = 'private display and official Chrome';
    const env = await displayEnv(root);
    assert.match(root, /^\/[a-zA-Z0-9_./-]+$/);
    const chromeInfo = await lstat(archive);
    assert.ok(chromeInfo.isFile() && !chromeInfo.isSymbolicLink() && chromeInfo.size > 100_000_000 && chromeInfo.size < 260_000_000);
    assert.equal(sha(await readFile(archive)), chromeHash);
    const extracted = join(root, 'chrome-build');
    assert.equal(run('/usr/bin/unzip', ['-qq', archive, '-d', extracted]).status, 0);
    const chrome = await realpath(join(extracted, 'chrome-linux64', 'chrome'));
    executable = chrome;
    assert.equal(dirname(chrome), join(extracted, 'chrome-linux64'));
    assert.equal(run(chrome, ['--version'], env).stdout.trim(), 'Google Chrome for Testing ' + version);
    assert.equal(run('/usr/bin/gdbus', ['call', '--session', '--dest', 'org.a11y.Bus', '--object-path', '/org/a11y/bus',
      '--method', 'org.freedesktop.DBus.Properties.Set', 'org.a11y.Status', 'IsEnabled', '<true>'], env).status, 0);
    fixture = await publicFixture(assets);
    const { chromium } = await import('playwright-core');
    const profile = join(root, 'profile');
    phase = 'exact fresh Chrome profile and renderer sandbox';
    context = await chromium.launchPersistentContext(profile, {
      executablePath: chrome, headless: false, chromiumSandbox: true, env, timeout: 18_000, viewport: null,
      ignoreDefaultArgs: ['--unsafely-disable-devtools-self-xss-warnings', '--enable-unsafe-swiftshader'],
      args: ['--enable-automation', '--lang=en-US', '--window-position=20,20', '--window-size=1160,760', '--ozone-platform=x11',
        '--force-renderer-accessibility', '--disable-sync', '--disable-quic', '--dns-prefetch-disable',
        '--proxy-server=http://' + fixture.host, '--proxy-bypass-list=<-loopback>;' + fixture.host],
    });
    context.setDefaultTimeout(5000);
    let unexpected = 0;
    context.on('request', request => {
      const url = new URL(request.url());
      if (/^https?:$/.test(url.protocol) && (url.host !== fixture.host || url.protocol !== 'http:' ||
          request.method() !== 'GET')) unexpected += 1;
    });
    const browser = await ownedChromeProcess(context, chrome, profile);
    ownedBrowser = browser;
    const tab = context.pages()[0];
    await tab.goto('chrome://sandbox/');
    await tab.getByText('You are adequately sandboxed.', { exact: true }).waitFor();
    await tab.goto('chrome://version/');
    const defaultProfile = join(profile, 'Default');
    await tab.waitForFunction(expected => document.querySelector('#profile_path')?.textContent === expected, defaultProfile);
    assert.equal(await realpath(defaultProfile), defaultProfile);
    phase = 'real public installable tab';
    const control = await context.newPage(); // A separate normal browser page remains while the app closes.
    await tab.goto(fixture.location);
    await tab.bringToFront();
    await tab.waitForFunction(() => navigator.serviceWorker.controller !== null);
    assert.equal(await tab.title(), 'Symind | Study workspace');
    assert.equal(await tab.evaluate(() => matchMedia('(display-mode: browser)').matches &&
      !matchMedia('(display-mode: standalone)').matches && document.querySelector('#desk-nav').hidden), true);
    const browserWindow = await appWindowId(context, tab);
    const id = expectedAppId(fixture.location);
    const applications = join(env.XDG_DATA_HOME, 'applications');
    const desktop = join(env.HOME, 'Desktop');
    assert.deepEqual(await readdir(applications), []);
    assert.deepEqual(await readdir(desktop), []);
    profilePipe = await context.newCDPSession(control);
    histogramPipe = await context.browser().newBrowserCDPSession();
    const [registeredBefore, shortcutsBefore] = await Promise.all([
      measured(() => installedInProfile(profilePipe, fixture.location), 1200),
      measured(() => shortcutCounts(histogramPipe), 1200),
    ]);
    assert.notEqual(registeredBefore.value, 'registered');
    step('Fresh browser tab, public owner gate, active service worker, and no launcher before installation.');
    const clickEnv = { ...env, SYMIND_NATIVE_WEBAPP: '1' };
    const invoke = (kind, verb) => run('/usr/bin/python3',
      [driver, chrome, profile, String(browser.pid), browser.start, fixture.host, kind, verb], clickEnv);
    for (const kind of ['offer', 'confirm']) {
      phase = 'native Install ' + kind;
      let receipt;
      try {
        await until(() => {
          receipt = invoke(kind, 'locate');
          return receipt.status === 0;
        }, 'Native control not found.');
      }
      catch { throw new Error(receipt?.stderr.trim() || 'Native control not verified.'); }
      const result = invoke(kind, 'click');
      if (result.status !== 0) throw new Error(result.stderr.trim() || 'Native button not clicked.');
      step('Exact owned Chrome ' + kind + ' accepted one XTEST left click.');
    }
    // Observe a real post-install window and Chrome's own registrar before
    // permitting any OS launcher. Registration alone is not a window receipt.
    phase = 'native install and independent private receipts';
    const visibleApp = async () => {
      for (const page of context.pages()) {
        if (page === control || page.url() !== fixture.location) continue;
        if (await page.evaluate(() => matchMedia('(display-mode: standalone)').matches &&
            document.visibilityState === 'visible' && document.title === 'Symind | Study workspace' &&
            document.querySelector('#desk-nav')?.hidden).catch(() => false)) return page;
      }
      return null;
    };
    // PWA.getOsAppState waits on Chromium's app lock, which the install
    // command keeps through OS synchronization. Probe it only once and let
    // XDG, known private helpers and the window paint progress independently.
    const helpers = {};
    // Chrome still held the exact install lock when the earlier 6.5s probe ended.
    // Give OS registration a bounded window and keep exactly one post-click
    // registrar request; do not repeat either of the native Install clicks.
    const installWindow = 24_000;
    const installStartedAt = performance.now();
    const [windowReceipt, entryReceipt, registeredAfter, shortcutsAfter, helperReceipt] = await Promise.all([
      observeUntil(visibleApp, Boolean, installWindow, 2000),
      observeUntil(async () => ({
        menu: await desktopInventory(applications, chrome, profile, id),
        desktopItems: await desktopInventory(desktop, chrome, profile, id),
      }), value => value.menu.exact.length === 1, installWindow, 1200),
      delay(1000).then(() => registeredBefore.state === 'ok'
        ? measured(() => installedInProfile(profilePipe, fixture.location), installWindow - 1000) : { state: 'not-retried' }),
      delay(installWindow - 1500).then(() => shortcutsBefore.state === 'ok'
        ? measured(() => shortcutCounts(histogramPipe), 1000) : { state: 'not-retried' }),
      observeUntil(async () => {
        const sample = await shortcutHelpers(browser, chrome);
        for (const [kind, count] of Object.entries(sample ?? {})) helpers[kind] = Math.max(helpers[kind] ?? 0, count);
        return Boolean(sample);
      }, () => false, installWindow, 1200),
    ]);
    const independent = windowReceipt.value;
    const { menu, desktopItems } = entryReceipt.value ?? {};
    const shortcutDelta = shortcutsAfter.value && Object.fromEntries(Object.entries(shortcutsAfter.value)
      .map(([key, value]) => [key, value - (shortcutsBefore.value?.[key] ?? 0)]).filter(([, count]) => count > 0));
    const receiptLabel = result => result.state === 'ok' ? result.value ?? 'no-histogram' : result.state;
    step('Independent install receipts: ' + JSON.stringify({
      elapsedMs: Math.round(performance.now() - installStartedAt),
      registeredBefore: receiptLabel(registeredBefore), registeredAfter: receiptLabel(registeredAfter),
      windowObserver: windowReceipt.state, visibleStandalone: Boolean(independent), entryObserver: entryReceipt.state,
      applications: menu ? { count: menu.count, kinds: menu.kinds } : null,
      desktop: desktopItems ? { count: desktopItems.count, kinds: desktopItems.kinds } : null,
      histogramObserver: shortcutsAfter.state, chromeShortcutResultBuckets: shortcutDelta,
      helperObserver: helperReceipt.state, privateShortcutHelpersPeak: helpers,
    }));
    if (independent) {
      assert.ok(fixture.receipts().allowedReads > 0 && fixture.receipts().rejected === 0 && unexpected === 0);
      const [windowId, normal] = await Promise.all([
        measured(() => appWindowId(context, independent), 1200),
        measured(() => control.evaluate(() => matchMedia('(display-mode: standalone)').matches), 1200),
      ]);
      assert.ok(windowId.state === 'ok' && windowId.value !== browserWindow && normal.state === 'ok' && !normal.value);
      step('Visible standalone Symind in a different browser-owned window before any GIO action.');
    }
    phase = 'fresh private XDG registration';
    const installVerified = registeredAfter.state === 'ok' && registeredAfter.value === 'registered' &&
      windowReceipt.state !== 'deadline';
    const launcherVerified = menu?.exact.length === 1 && menu.count === 1;
    if ((!installVerified || !launcherVerified) && fixture.receipts().rejected === 0 && unexpected === 0) {
      // Both actual native clicks and all their observers are finished. No
      // focus change or app/OS launch can follow this terminal diagnostic.
      const safe = await measured(() => sameOwnedBrowser(browser, chrome), 500);
      if (safe.state === 'ok' && safe.value) {
        const receipt = await postFailureInternals(control, id, fixture.location);
        step('Post-failure Chrome internals: ' + JSON.stringify(receipt));
        assert.ok(fixture.receipts().rejected === 0 && unexpected === 0);
      }
    }
    assert.ok(installVerified, 'Chrome install confirmation is incomplete; no entry will be launched.');
    assert.ok(launcherVerified, 'No unique exact private applications launcher; not launched.');
    const entry = menu.exact[0];
    const auditedEntry = async () => {
      const info = await lstat(entry);
      assert.ok(info.isFile() && info.uid === process.getuid() && info.size > 0 && info.size <= 2048 &&
        await realpath(entry) === entry);
      const data = await readFile(entry);
      assert.equal(desktopExecShape(data.toString('utf8'), chrome, profile, id), 'exact');
      return sha(data);
    };
    const registration = await auditedEntry();
    step('Chrome wrote an audited .desktop entry for the exact private app ID/profile, not a test-created shortcut.');
    const standalone = async () => {
      const receipt = await observeUntil(visibleApp, Boolean, 6500, 900);
      assert.equal(receipt.state, 'matched', 'No real standalone window from the installed entry.');
      return receipt.value;
    };
    const launch = async () => {
      const socketLink = join(profile, 'SingletonSocket');
      const singleton = await lstat(socketLink);
      const socketPath = await realpath(socketLink);
      const socket = await lstat(socketPath);
      const receipt = await measured(() => ownedChromeProcess(context, chrome, profile), 1200);
      assert.equal(receipt.state, 'ok', 'Owned browser unavailable for the launcher.');
      const owned = receipt.value;
      assert.ok(singleton.isSymbolicLink() && singleton.uid === process.getuid() &&
        socketPath.startsWith(root + '/') && socket.isSocket() && socket.uid === process.getuid() &&
        owned.pid === browser.pid && owned.start === browser.start, 'No active private Chrome singleton for the launcher.');
      const current = await desktopInventory(applications, chrome, profile, id);
      assert.ok(current.count === 1 && current.exact.length === 1 && current.exact[0] === entry);
      assert.equal(await auditedEntry(), registration);
      // GIO consumes the observed generated entry unchanged, not a command or
      // URL reconstructed by the test. Connection settings also deny off-origin.
      const proxy = 'http://' + fixture.host;
      const result = run('/usr/bin/gio', ['launch', entry], {
        ...env, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: fixture.host,
        HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: fixture.host,
      });
      assert.equal(result.status, 0, 'Isolated desktop-entry launch was unavailable.');
      return standalone();
    };
    phase = 'genuine standalone and close/relaunch';
    const app = independent || await launch();
    const first = await appWindowId(context, app);
    assert.notEqual(first, browserWindow);
    await app.close();
    assert.equal(app.isClosed(), true);
    assert.equal(control.isClosed(), false);
    const reopened = await launch();
    assert.notEqual(reopened, app);
    assert.notEqual(await appWindowId(context, reopened), browserWindow);
    assert.notEqual(await appWindowId(context, reopened), first);
    assert.equal(await control.evaluate(() => matchMedia('(display-mode: standalone)').matches), false);
    assert.ok(fixture.receipts().allowedReads > 0 && fixture.receipts().rejected === 0 && unexpected === 0);
    step('PASS: real native Linux Chrome install and distinct standalone XDG relaunch; no live service, owner data or other platform.');
  }
} catch (error) {
  const native = phase.startsWith('native Install') && String(error.message).startsWith('NATIVE NOT VERIFIED:');
  console.error('NOT VERIFIED at: ' + phase + '. ' + (native ? String(error.message).split('\n')[0] : error.name));
  process.exitCode = 1;
} finally {
  try {
    // A diagnostic deadline must not remain stuck on a pending app-lock
    // command during shutdown. Only signal the exact owned disposable child.
    if (context) {
      await measured(() => Promise.allSettled([profilePipe?.detach(), histogramPipe?.detach()]), 800);
      const closed = await measured(() => context.close(), 2500);
      if (closed.state !== 'ok') {
        if (await sameOwnedBrowser(ownedBrowser, executable)) {
          try { process.kill(ownedBrowser.pid, 'SIGTERM'); } catch { /* It already exited. */ }
          const stopped = await observeUntil(() => sameOwnedBrowser(ownedBrowser, executable), live => !live, 1500, 300);
          if (stopped.state !== 'matched' && await sameOwnedBrowser(ownedBrowser, executable)) {
            try { process.kill(ownedBrowser.pid, 'SIGKILL'); } catch { /* It already exited. */ }
            await observeUntil(() => sameOwnedBrowser(ownedBrowser, executable), live => !live, 800, 200);
          }
        }
        assert.ok(!await sameOwnedBrowser(ownedBrowser, executable), 'Private browser cleanup did not finish.');
      }
    }
  } finally {
    if (fixture?.server.listening) {
      const closed = once(fixture.server, 'close');
      fixture.server.close();
      fixture.server.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}
