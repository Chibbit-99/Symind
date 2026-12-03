import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withAcceptanceProfile } from './desktop-staged-acceptance.mjs';
import { assertStagedAcceptance } from './desktop-test-package.mjs';

const [, , staged, ...extra] = process.argv;
const windows = process.platform === 'win32';
if ((!windows && (process.platform !== 'linux' || process.getuid() === 0)) || process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' || !staged || !isAbsolute(staged) || extra.length) {
  throw new Error('Native dialog automation is only for a disposable hosted Windows or non-root Linux CI desktop.');
}
await assertStagedAcceptance(staged, '0.0.1');

async function privateXvfb() {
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
  return { DISPLAY: display, XAUTHORITY: authority };
}

function tracked(executable, args, cwd, env, kind) {
  const child = spawn(executable, args, { cwd, env, shell: false, stdio: ['ignore', 'inherit', 'inherit'] });
  let error;
  const timeout = setTimeout(() => {
    error = new Error(`The native dialog ${kind} timed out.`);
    child.kill('SIGTERM');
  }, windows ? 65_000 : 40_000);
  const result = new Promise((resolve, reject) => {
    child.once('error', reason => { error = reason; });
    child.once('close', code => {
      clearTimeout(timeout);
      if (error) reject(error);
      else if (code !== 0) reject(new Error(`The native dialog ${kind} failed.`));
      else resolve();
    });
  });
  return { child, result };
}

const windowsBootstrapNames = new Set([
  'allusersprofile', 'comspec', 'commonprogramfiles', 'commonprogramfiles(x86)', 'commonprogramw6432',
  'number_of_processors', 'os', 'processor_architecture', 'programdata', 'programfiles',
  'programfiles(x86)', 'programw6432', 'public', 'systemdrive', 'userdomain', 'username',
]);
const probePhases = new Set([
  'entered', 'fixture-authenticated', 'starting-win32-interop', 'win32-interop-ready',
  'desktop-ready', 'starting-uia-load', 'uia-ready', 'desktop-unavailable', 'uia-unavailable',
  'interop-error', 'desktop-error', 'uia-load-error',
]);
function windowsProbe(driver, flags, root, env) {
  const probe = spawnSync(driver, [...flags, '-Probe', '-FixtureRoot', root], {
    cwd: root, env, shell: false, windowsHide: true, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 40_000,
  });
  const reported = (probe.stdout ?? '').split(/\r?\n/).map(line => /^SYMIND_WIN_PROBE:([a-z-]+)$/.exec(line)?.[1]);
  const phase = reported.filter(value => probePhases.has(value)).at(-1) ?? 'PowerShell entry not observed';
  console.log(`Windows native chooser probe: ${phase}.`);
  if (probe.status === 78 && ['desktop-unavailable', 'uia-unavailable'].includes(phase)) {
    console.log('::warning::Windows native chooser remains unproven: hosted desktop or UI Automation capability unavailable.');
    return false;
  }
  if (probe.error?.code === 'ETIMEDOUT') throw new Error(`Windows native dialog probe timed out (${phase}).`);
  if (probe.error) throw new Error(`Could not launch the Windows native dialog probe (${phase}).`);
  if (probe.status !== 0 || phase !== 'uia-ready') {
    // Fixed categories only; never echo stderr, filenames, profiles or keys.
    const stderr = probe.stderr ?? '';
    const category = /ParserError|ParseException|UnexpectedToken/.test(stderr) ? 'PowerShell parser error'
      : /PSSecurityException|running scripts is disabled/.test(stderr) ? 'PowerShell script policy'
      : /error CS\d{4}|CompilerErrors/.test(stderr) ? 'Win32 interop compiler error'
      : 'PowerShell capability probe error';
    throw new Error(`Windows native dialog environment probe failed (${category}; ${phase}; exit ${probe.status}).`);
  }
  return true;
}

async function run() {
  const controller = fileURLToPath(new URL(windows ? './desktop-native-dialog-windows.ps1' : './desktop-native-dialog-x11.py', import.meta.url));
  const system = process.env.SystemRoot;
  if (windows && (!system || !isAbsolute(system))) throw new Error('The Windows system directory is unavailable.');
  const driver = windows
    ? join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/usr/bin/python3';
  const flags = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Mta', '-File', controller] : [controller];
  const desktop = windows ? {} : await privateXvfb();
  const electron = join(await realpath(staged), windows ? 'electron.exe' : 'electron');
  // Whitelist platform bootstrap metadata only, not inherited profiles,
  // credentials, user PATH or arbitrary test runner environment variables.
  const windowsBootstrap = windows
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) => windowsBootstrapNames.has(key.toLowerCase())))
    : {};
  await withAcceptanceProfile(async (root, profile) => {
    for (const name of ['config', 'local-data', 'cache', 'runtime', 'profile']) await mkdir(join(root, name), { mode: 0o700 });
    const env = {
      HOME: root,
      SYMIND_STAGED_ACCEPTANCE_ROOT: profile.SYMIND_STAGED_ACCEPTANCE_ROOT,
      SYMIND_STAGED_ACCEPTANCE_TOKEN: profile.SYMIND_STAGED_ACCEPTANCE_TOKEN,
      SYMIND_NATIVE_DIALOG_MODE: windows ? 'windows-export' : 'gtk-export',
      ...(windows ? {
        ...windowsBootstrap, SystemRoot: system, WINDIR: system, TEMP: root, TMP: root,
        APPDATA: join(root, 'config'), LOCALAPPDATA: join(root, 'local-data'), USERPROFILE: join(root, 'profile'),
        Path: join(system, 'System32'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
      } : {
        PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: root,
        XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'local-data'),
        XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
        ...desktop, GDK_BACKEND: 'x11',
        XDG_CURRENT_DESKTOP: 'GNOME', XDG_SESSION_TYPE: 'x11', GSETTINGS_BACKEND: 'memory',
      }),
    };
    if (windows && !windowsProbe(driver, flags, root, env)) return;
    const main = tracked(electron, [], root, env, 'application');
    const args = windows ? ['-FixtureRoot', root, '-ElectronPid', String(main.child.pid)] : [root, String(main.child.pid)];
    const input = tracked(driver, [...flags, ...args], root, env, 'control driver');
    try {
      await Promise.all([main.result, input.result]);
    } catch (error) {
      if (main.child.exitCode === null && main.child.signalCode === null) main.child.kill('SIGTERM');
      if (input.child.exitCode === null && input.child.signalCode === null) input.child.kill('SIGTERM');
      await Promise.allSettled([main.result, input.result]);
      throw error;
    }
  });
}

await run();
