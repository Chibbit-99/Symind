import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { localWorkerConfig, maxZipBytes, packageWorkerZip, repository, wranglerVersion } from './package-worker-zip.mjs';

if (process.platform !== 'linux') throw new Error('Run the extraction smoke on Linux with /usr/bin/unzip.');
if (process.argv.length !== 2) throw new Error('This smoke builds and checks its own disposable ZIP; it does not accept external archives.');

const wrangler = join(repository, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const cliVersion = JSON.parse(await readFile(join(repository, 'node_modules', 'wrangler', 'package.json'), 'utf8')).version;
assert.equal(cliVersion, wranglerVersion, 'The installed Wrangler version must match the ZIP instructions.');

async function sameBody(base, unpack, url, file, type) {
  const response = await fetch(base + url, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type') ?? '', type);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(unpack, file)));
}

async function waitForLocalWorker(child, getLog) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null || child.signalCode) throw new Error('The extracted local Worker exited before readiness.');
    const log = getLog();
    const result = /Ready on http:\/\/127\.0\.0\.1:(\d{1,5})(?:\s|$)/.exec(log);
    const port = Number(result?.[1]);
    if (port > 0 && port <= 65_535) return `http://127.0.0.1:${port}`;
    await wait(150);
  }
  throw new Error('The extracted local Worker did not report a loopback port.');
}

async function runSmoke(root) {
  const zip = join(root, 'symind-worker.zip');
  const receipt = await packageWorkerZip(zip);
  const file = await lstat(zip);
  assert(file.isFile() && file.size === receipt.size && file.size <= maxZipBytes);
  // Only extract the byte-for-byte archive we just built from the strict
  // allowlist; do not treat this as a general-purpose ZIP extractor.
  assert.equal(createHash('sha256').update(await readFile(zip)).digest('hex'), receipt.sha256);

  const unpack = join(root, 'extracted');
  const state = join(root, 'local-d1');
  const home = join(root, 'isolated-home');
  for (const dir of [unpack, state, home]) await mkdir(dir, { mode: 0o700 });
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TMPDIR: root,
    WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1',
  };
  execFileSync('/usr/bin/unzip', ['-tqq', zip], { cwd: root, timeout: 30_000, stdio: 'pipe', env });
  execFileSync('/usr/bin/unzip', ['-qq', zip, '-d', unpack], { cwd: root, timeout: 30_000, stdio: 'pipe', env });
  const found = [];
  for (const name of await readdir(unpack, { recursive: true })) {
    const path = join(unpack, name);
    const info = await lstat(path);
    if (info.isFile() && await realpath(path) === path) found.push(name);
    else if (!info.isDirectory()) throw new Error('Unexpected extracted Worker ZIP entry.');
  }
  assert.deepEqual(found.sort(), receipt.files);
  assert.deepEqual(JSON.parse(await readFile(join(unpack, 'wrangler.json'), 'utf8')), localWorkerConfig);

  const options = { cwd: unpack, timeout: 60_000, stdio: 'pipe', env, encoding: 'utf8' };
  const config = ['--config', join(unpack, 'wrangler.json'), '--persist-to', state];
  execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'DB', '--local', ...config], options);
  const schema = JSON.parse(execFileSync(process.execPath, [
    wrangler, 'd1', 'execute', 'DB', '--local', ...config, '--json', '--command',
    "SELECT name FROM pragma_table_info('canvas_working_cache') WHERE name = 'seen_deadlines_json'",
  ], options));
  assert.deepEqual(schema[0]?.results, [{ name: 'seen_deadlines_json' }]);

  // The temporary synthetic credential is created after extraction, not stored
  // in the ZIP or any inherited environment. No real owner/connector is used.
  const token = randomBytes(32).toString('base64url');
  const envfile = join(root, 'synthetic.dev.vars');
  await writeFile(envfile, `OWNER_ACCESS_TOKEN="${token}"\nALLOW_LOCAL_HTTP="1"\n`, { flag: 'wx', mode: 0o600 });
  const worker = spawn(process.execPath, [
    wrangler, 'dev', '--local', ...config, '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0', '--env-file', envfile,
  ], { cwd: unpack, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  let spawnFailure;
  worker.on('error', error => { spawnFailure = error; });
  for (const pipe of [worker.stdout, worker.stderr]) {
    pipe.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-32768); });
  }
  const closed = new Promise(done => worker.once('close', done));
  let failure;
  try {
    const base = await waitForLocalWorker(worker, () => {
      if (spawnFailure) throw new Error('Could not start the extracted local Worker.');
      return log;
    });
    const request = (path, options = {}) => fetch(base + path, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    const health = await request('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await health.json(), { service: 'symind', status: 'ok', phase: 'foundation' });
    await sameBody(base, unpack, '/', 'dist/public/index.html', /^text\/html/);
    await sameBody(base, unpack, '/style.css', 'dist/public/style.css', /^text\/css/);
    await sameBody(base, unpack, '/apps/web/src/main.js', 'dist/public/apps/web/src/main.js', /javascript/);
    await sameBody(base, unpack, '/packages/shared/src/calendar.js', 'dist/public/packages/shared/src/calendar.js', /javascript/);
    const notFound = await request('/api/not-a-real-route');
    assert.equal(notFound.status, 404);
    assert.deepEqual(await notFound.json(), { error: 'not_found' });
    assert.deepEqual(await (await request('/api/owner/session')).json(), { authenticated: false });
    const login = await request('/api/owner/login', {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 200);
    const raw = login.headers.get('Set-Cookie') ?? '';
    assert(raw.startsWith('symind_local=') && raw.includes('HttpOnly'));
    const cookie = raw.split(';', 1)[0];
    const session = await request('/api/owner/session', { headers: { Cookie: cookie } });
    assert.equal((await session.json()).authenticated, true);
    const logout = await request('/api/owner/logout', { method: 'POST', headers: { Origin: base, Cookie: cookie } });
    assert.equal(logout.status, 200);
    assert.deepEqual(await (await request('/api/owner/session', { headers: { Cookie: cookie } })).json(), { authenticated: false });
  } catch (error) {
    // Logs can contain temporary credentials supplied to local tooling.
    failure = error?.code === 'ERR_ASSERTION' ? new Error('An extracted local Worker smoke assertion failed.') : error;
  } finally {
    worker.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), wait(6_000, false, { ref: false })])) {
      worker.kill('SIGKILL');
      await closed;
      failure ??= new Error('The local Worker did not shut down cleanly.');
    }
  }
  if (failure) throw failure;
  console.log(`Extracted Worker ZIP passed: ${receipt.files.length} files, ${receipt.size} bytes; exact live assets, Worker routes, local D1 migrations and owner-session round trip.`);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-worker-zip-smoke-')));
try { await runSmoke(root); }
finally { await rm(root, { recursive: true, force: true }); }
