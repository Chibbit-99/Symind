import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withAcceptanceProfile } from './desktop-staged-acceptance.mjs';
import { assertStagedAcceptance } from './desktop-test-package.mjs';
import { stageDesktopAcceptance } from './stage-desktop-acceptance.mjs';

const [, , staged, scenario = 'export', ...extra] = process.argv;
if (process.platform !== 'linux' || process.getuid() === 0 || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || !staged || !isAbsolute(staged) || extra.length || !['export', 'backup', 'restore', 'restore-json'].includes(scenario)) {
  throw new Error('GTK dialog automation is only for a disposable, non-root hosted Linux CI display.');
}
const display = process.env.DISPLAY;
const authority = process.env.XAUTHORITY;
const displayNumber = /^:(\d{1,6})(?:\.0)?$/.exec(display ?? '')?.[1];
assert(displayNumber && authority && isAbsolute(authority));
const lockPid = (await readFile(`/tmp/.X${displayNumber}-lock`, 'utf8')).trim();
assert(/^\d+$/.test(lockPid));
const xserver = (await readFile(`/proc/${lockPid}/cmdline`, 'utf8')).split('\0');
const lock = await lstat(`/proc/${lockPid}`);
const xauthority = await lstat(authority);
assert(xserver[0].endsWith('Xvfb') && xserver.includes(`:${displayNumber}`) && xserver.includes('-nolisten') && xserver.includes('tcp'));
assert(lock.uid === process.getuid() && xauthority.isFile() && xauthority.uid === process.getuid() && (xauthority.mode & 0o077) === 0);
const runtime = await realpath(staged);
if (scenario === 'restore-json') {
  // Only prepare a *second* freshly extracted hosted runner runtime. The
  // default staged payload and its GTK SQLite proof stay byte-for-byte stock.
  const runnerTemp = process.env.RUNNER_TEMP;
  assert(runnerTemp && isAbsolute(runnerTemp));
  const dedicated = join(await realpath(runnerTemp), 'symind-electron-json');
  assert(staged === dedicated && runtime === dedicated);
  const owned = await lstat(runtime);
  assert(owned.isDirectory() && owned.uid === process.getuid() && (owned.mode & 0o022) === 0);
  await stageDesktopAcceptance(runtime, '0.0.1'); // Refuses any pre-existing app.
  const target = join(runtime, 'resources', 'app', 'dev', 'archive-staged-entry.mjs');
  const owner = await lstat(target);
  assert(owner.isFile() && owner.uid === process.getuid() && await realpath(target) === target);
  const source = new URL('./desktop-native-json-recovery-entry.mjs', import.meta.url);
  assert((await lstat(source)).isFile());
  const prepared = join(dirname(target), '.gtk-json-acceptance-entry.mjs');
  await writeFile(prepared, await readFile(source), { flag: 'wx', mode: 0o600 });
  await rename(prepared, target);
}
await assertStagedAcceptance(runtime, '0.0.1');

function tracked(executable, args, cwd, env) {
  const child = spawn(executable, args, { cwd, env, shell: false, stdio: ['ignore', 'inherit', 'inherit'] });
  let error;
  const timeout = setTimeout(() => {
    error = new Error('GTK test subprocess timed out.');
    child.kill('SIGTERM');
  }, 40_000);
  const result = new Promise((resolve, reject) => {
    child.once('error', reason => { error = reason; });
    child.once('close', code => {
      clearTimeout(timeout);
      if (error) reject(error);
      else if (code !== 0) reject(new Error('GTK test subprocess failed.'));
      else resolve();
    });
  });
  return { child, result };
}

const driver = fileURLToPath(new URL('./desktop-native-dialog-x11.py', import.meta.url));
const electron = join(runtime, 'electron');
await withAcceptanceProfile(async (root, profile) => {
  for (const name of ['config', 'local-data', 'cache', 'runtime']) await mkdir(join(root, name), { mode: 0o700 });
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: root, TMPDIR: root,
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'local-data'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
    DISPLAY: display, XAUTHORITY: authority, GDK_BACKEND: 'x11',
    XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'x11', GSETTINGS_BACKEND: 'memory',
    SYMIND_STAGED_ACCEPTANCE_ROOT: profile.SYMIND_STAGED_ACCEPTANCE_ROOT,
    SYMIND_STAGED_ACCEPTANCE_TOKEN: profile.SYMIND_STAGED_ACCEPTANCE_TOKEN,
    SYMIND_NATIVE_DIALOG_MODE: `gtk-${scenario}`,
  };
  const main = tracked(electron, [], root, env);
  const keyDriver = tracked('/usr/bin/python3', [driver, root, String(main.child.pid), scenario], root, env);
  try {
    await Promise.all([main.result, keyDriver.result]);
  } catch (error) {
    if (main.child.exitCode === null && main.child.signalCode === null) main.child.kill('SIGTERM');
    if (keyDriver.child.exitCode === null && keyDriver.child.signalCode === null) keyDriver.child.kill('SIGTERM');
    await Promise.allSettled([main.result, keyDriver.result]);
    throw error;
  }
});
