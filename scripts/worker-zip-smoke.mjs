import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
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

async function checkpointDigest(directory) {
  const files = (await readdir(directory, { recursive: true })).sort();
  assert(files.length > 0, 'Expected a local D1 persistence directory.');
  const hash = createHash('sha256');
  let total = 0;
  for (const name of files) {
    const path = join(directory, name);
    const info = await lstat(path);
    assert((info.isFile() || info.isDirectory()) && await realpath(path) === path,
      'The local checkpoint must contain only canonical directories and regular files.');
    hash.update(JSON.stringify([name, info.isDirectory(), info.isFile() ? info.size : 0]));
    if (info.isFile()) {
      total += info.size;
      assert(total <= 16 * 1024 * 1024, 'Unexpectedly large synthetic local D1 state.');
      hash.update(await readFile(path));
    }
  }
  return hash.digest('hex');
}

async function rehearseLocalD1Upgrade(root, unpack, archiveFiles, options) {
  const packageConfig = join(unpack, 'wrangler.json');
  const prefix = 'migrations-before-0009';
  const prefixDirectory = join(unpack, prefix);
  const prefixConfig = join(unpack, 'wrangler.pre-upgrade.json');
  const candidate = join(root, 'upgrade-candidate-d1');
  const checkpoint = join(root, 'pre-upgrade-checkpoint');
  const restored = join(root, 'restored-checkpoint-d1');
  await mkdir(prefixDirectory, { mode: 0o700 });
  await mkdir(candidate, { mode: 0o700 });
  const migrationFiles = archiveFiles.filter(name => name.startsWith('migrations/')).sort();
  assert.equal(migrationFiles.indexOf('migrations/0009_canvas_seen_deadlines.sql'), 8);
  const baselineFiles = migrationFiles.slice(0, 8);
  for (const name of baselineFiles) {
    const file = name.slice('migrations/'.length);
    await copyFile(join(unpack, name), join(prefixDirectory, file));
  }
  await writeFile(prefixConfig, JSON.stringify({
    ...localWorkerConfig,
    d1_databases: localWorkerConfig.d1_databases.map(binding => ({
      ...binding, migrations_dir: prefix,
    })),
  }), { flag: 'wx', mode: 0o600 });

  // All Wrangler calls are synchronous, pinned, local, and use explicit
  // throwaway configuration and persistence paths. No worker is serving
  // these databases while we make or restore a checkpoint.
  const d1 = (operation, config, state, args = []) => execFileSync(process.execPath, [
    wrangler, 'd1', ...operation, 'DB', '--local', '--config', config, '--persist-to', state, ...args,
  ], options);
  const apply = (config, state) => d1(['migrations', 'apply'], config, state);
  const query = (state, sql) => {
    const batches = JSON.parse(d1(['execute'], packageConfig, state, ['--json', '--command', sql]));
    assert(Array.isArray(batches) && batches.length === 1 && Array.isArray(batches[0]?.results));
    return batches[0].results;
  };
  const migrateLedger = state => query(state, 'SELECT id, name, applied_at FROM d1_migrations ORDER BY id');
  const seenColumn = state => query(state,
    "SELECT name FROM pragma_table_info('canvas_working_cache') WHERE name = 'seen_deadlines_json'");
  const existingRows = state => query(state, `
    SELECT c.id AS connection_id, c.enabled, c.encrypted_config, c.config_revision,
      g.id AS goal_id, g.status AS goal_status, g.revision AS goal_revision, g.next_run_at,
      r.id AS run_id, r.status AS run_status, r.summary,
      i.id AS inbox_id, i.change_id, i.title AS inbox_title, i.read_at,
      cache.attempted_at, cache.succeeded_at, cache.records_json
    FROM connections c
    JOIN goals g ON g.source_id = c.id
    JOIN run_history r ON r.goal_id = g.id
    JOIN inbox_items i ON i.run_id = r.id
    JOIN canvas_working_cache cache ON cache.connection_id = c.id
  `);
  const expectedRows = [{
    connection_id: 'synthetic-upgrade-source', enabled: 0, encrypted_config: null, config_revision: 1,
    goal_id: 'synthetic-upgrade-goal', goal_status: 'paused', goal_revision: 1, next_run_at: null,
    run_id: 'synthetic-upgrade-run', run_status: 'completed', summary: 'moved',
    inbox_id: 'synthetic-upgrade-inbox', change_id: 'synthetic-change', inbox_title: 'Synthetic read receipt', read_at: 10_004,
    attempted_at: 10_000, succeeded_at: 10_000, records_json: '[{"title":"Synthetic local snapshot"}]',
  }];
  const seed = join(root, 'synthetic-upgrade.sql');
  await writeFile(seed, `
    INSERT INTO connections (id, kind, label, enabled)
      VALUES ('synthetic-upgrade-source', 'ical', 'Synthetic disabled source', 0);
    INSERT INTO goals (id, source_id, title, schedule_json, time_zone, status)
      VALUES ('synthetic-upgrade-goal', 'synthetic-upgrade-source', 'Synthetic paused goal', '{}', 'UTC', 'paused');
    INSERT INTO run_history (id, goal_id, goal_revision, scheduled_at, status, created_at, summary)
      VALUES ('synthetic-upgrade-run', 'synthetic-upgrade-goal', 1, 10000, 'completed', 10000, 'moved');
    INSERT INTO inbox_items (id, run_id, change_id, title, created_at, read_at)
      VALUES ('synthetic-upgrade-inbox', 'synthetic-upgrade-run', 'synthetic-change', 'Synthetic read receipt', 10003, 10004);
    INSERT INTO canvas_working_cache (connection_id, config_revision, attempted_at, succeeded_at, records_json)
      VALUES ('synthetic-upgrade-source', 1, 10000, 10000, '[{"title":"Synthetic local snapshot"}]');
  `, { flag: 'wx', mode: 0o600 });

  apply(prefixConfig, candidate);
  d1(['execute'], prefixConfig, candidate, ['--file', seed]);
  const oldLedger = migrateLedger(candidate);
  assert.deepEqual(oldLedger.map(row => `migrations/${row.name}`), baselineFiles);
  assert.deepEqual(seenColumn(candidate), []);
  assert.deepEqual(existingRows(candidate), expectedRows);

  const beforeDigest = await checkpointDigest(candidate);
  await assert.rejects(lstat(checkpoint), { code: 'ENOENT' });
  await cp(candidate, checkpoint, { recursive: true, force: false, errorOnExist: true });
  assert.equal(await checkpointDigest(checkpoint), beforeDigest);

  apply(packageConfig, candidate);
  const upgradedLedger = migrateLedger(candidate);
  assert.deepEqual(upgradedLedger.map(row => `migrations/${row.name}`), migrationFiles);
  assert.deepEqual(upgradedLedger.slice(0, oldLedger.length), oldLedger);
  assert.deepEqual(seenColumn(candidate), [{ name: 'seen_deadlines_json' }]);
  assert.deepEqual(query(candidate, 'SELECT seen_deadlines_json FROM canvas_working_cache'),
    [{ seen_deadlines_json: null }]);
  assert.deepEqual(existingRows(candidate), expectedRows);

  apply(packageConfig, candidate);
  assert.deepEqual(migrateLedger(candidate), upgradedLedger);
  assert.deepEqual(existingRows(candidate), expectedRows);
  assert.deepEqual(query(candidate, 'SELECT seen_deadlines_json FROM canvas_working_cache'),
    [{ seen_deadlines_json: null }]);

  assert.equal(await checkpointDigest(checkpoint), beforeDigest);
  await assert.rejects(lstat(restored), { code: 'ENOENT' });
  await cp(checkpoint, restored, { recursive: true, force: false, errorOnExist: true });
  assert.equal(await checkpointDigest(restored), beforeDigest);
  assert.deepEqual(migrateLedger(restored), oldLedger);
  assert.deepEqual(seenColumn(restored), []);
  assert.deepEqual(existingRows(restored), expectedRows);
  assert.equal(await checkpointDigest(checkpoint), beforeDigest);
  assert.deepEqual(migrateLedger(candidate), upgradedLedger);
  assert.deepEqual(existingRows(candidate), expectedRows);
  console.log('Local Worker ZIP D1 rehearsal passed: 0008 checkpoint, additive migration, preserved rows, replay, and independent recovery.');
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
  const dateComparisonModule = pathToFileURL(join(unpack, 'dist/public/apps/web/src/calendar-date-comparison.js'));
  const { compareCalendarDeadlineDates } = await import(dateComparisonModule.href);
  const calendarFixture = date => new TextEncoder().encode([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:synthetic-package-test',
    'SUMMARY:Synthetic deadline', 'DUE;VALUE=DATE:' + date, 'END:VTODO', 'END:VCALENDAR', '',
  ].join('\r\n'));
  assert.deepEqual(await compareCalendarDeadlineDates(calendarFixture('20270403'), calendarFixture('20270405'),
    '2027-04-01', '2027-04-07'), { kind: 'compared', matched: 1, moves: [
    { title: 'Synthetic deadline', from: '2027-04-03', to: '2027-04-05' },
  ] });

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
    for (const asset of ['apps/web/src/calendar-date-comparison.js', 'packages/shared/src/connector-read.js',
      'packages/shared/src/connector-read-baseline.mjs']) {
      await sameBody(base, unpack, `/${asset}`, `dist/public/${asset}`, /javascript/);
    }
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
  await rehearseLocalD1Upgrade(root, unpack, receipt.files, options);
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'symind-worker-zip-smoke-')));
try { await runSmoke(root); }
finally { await rm(root, { recursive: true, force: true }); }
