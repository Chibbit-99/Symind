// Operator-run offline, not part of hosted CI. No downloads or installation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { stageDesktopAcceptance } from './stage-desktop-acceptance.mjs';

const WINDOWS_RUNTIME_SHA = '33a8872e1b50a4e82ed68f7d248bd2f42f5d0eb57b4cd345bead1953d59c3191';
const [, , zipArg, ...extra] = process.argv;
const system = process.env.SystemRoot;
if (process.platform !== 'win32' || !process.stdin.isTTY || !process.stdout.isTTY ||
    process.env.GITHUB_ACTIONS === 'true' || !zipArg || extra.length || !system || !isAbsolute(system)) {
  throw new Error('Run interactively on Windows: node scripts/desktop-native-dialog-windows-manual.mjs <official-electron-x64-zip>.');
}
const localDrive = /^[a-z]:[\\/]/i;
const temporary = tmpdir();
const zip = resolve(zipArg);
if (!localDrive.test(temporary) || !localDrive.test(zip) || extname(zip).toLowerCase() !== '.zip' ||
    !(await lstat(zip)).isFile()) throw new Error('Use a local drive for the official Windows x64 Electron ZIP and temporary storage.');
const hash = createHash('sha256');
for await (const chunk of createReadStream(zip)) hash.update(chunk);
if (hash.digest('hex') !== WINDOWS_RUNTIME_SHA) throw new Error('The official Electron ZIP hash did not match. Nothing was extracted.');

function run(executable, args, cwd, env, timeout, description) {
  return new Promise((done, fail) => {
    const child = spawn(executable, args, { cwd, env, shell: false, stdio: ['ignore', 'inherit', 'inherit'] });
    let stopped = false;
    const watchdog = setTimeout(() => {
      stopped = true;
      child.kill('SIGTERM');
    }, timeout);
    child.once('error', () => {
      clearTimeout(watchdog);
      fail(new Error(`Could not start ${description}.`));
    });
    child.once('close', code => {
      clearTimeout(watchdog);
      if (stopped) fail(new Error(`Timed out waiting for ${description}.`));
      else if (code !== 0) fail(new Error(`The ${description} did not finish successfully.`));
      else done();
    });
  });
}

const root = await realpath(await mkdtemp(join(temporary, 'symind-staged-acceptance-')));
let failure;
try {
  const runtime = join(root, 'runtime');
  const token = randomUUID();
  await writeFile(join(root, '.symind-synthetic-acceptance'), token, { flag: 'wx', mode: 0o600 });
  for (const name of ['AppData', 'LocalAppData', 'profile']) await mkdir(join(root, name));
  const env = {
    SystemRoot: system, WINDIR: system, Path: join(system, 'System32'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ComSpec: join(system, 'System32', 'cmd.exe'), SystemDrive: system.slice(0, 2),
    TEMP: root, TMP: root, HOME: root, USERPROFILE: join(root, 'profile'),
    APPDATA: join(root, 'AppData'), LOCALAPPDATA: join(root, 'LocalAppData'),
  };
  const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  console.log('Extracting the verified test runtime into temporary storage. Nothing will be installed.');
  await run(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $env:SYMIND_TEST_ZIP -DestinationPath $env:SYMIND_TEST_RUNTIME",
  ], root, { ...env, SYMIND_TEST_ZIP: zip, SYMIND_TEST_RUNTIME: runtime }, 120_000, 'verified ZIP extraction');
  await stageDesktopAcceptance(runtime, '0.0.1');
  await run(join(runtime, 'electron.exe'), [], root, {
    ...env, SYMIND_STAGED_ACCEPTANCE_ROOT: root, SYMIND_STAGED_ACCEPTANCE_TOKEN: token,
    SYMIND_NATIVE_DIALOG_MODE: 'windows-manual-export',
  }, 260_000, 'manual Windows chooser check');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'windows-manual-export-receipt.json'), 'utf8')), {
    mode: 'windows-staged-manual', cancel: 'no-json-created', save: 'exact-synthetic-note', archive: 'unchanged',
  });
} catch (error) {
  failure = error;
} finally {
  try { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  catch (error) {
    console.error(`Could not clean the one disposable fixture; after closing the preview, remove this exact temporary folder: ${root}`);
    failure ??= error;
  }
}
if (failure) throw failure;
console.log('PASS: native Windows staged export cancelled cleanly, saved the exact synthetic note, and left SQLite unchanged. Temporary fixture removed.');
