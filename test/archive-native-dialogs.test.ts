import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { ARCHIVE_PANEL_URL, createArchiveHost } from '../apps/desktop/src/archive-host.mjs';
import { createNativeArchiveDialogs } from '../apps/desktop/src/archive-native-dialogs.mjs';
import { WINDOWS_ARCHIVE_DIALOG } from '../apps/desktop/src/archive-windows-dialog.mjs';
import { openStudyStore } from '../apps/desktop/src/study-store.mjs';

const windowsRoot = 'C:\\Windows';
const folderOptions = { title: 'Choose an archive folder', detail: 'A new copy goes here.' };
const saveOptions = { title: 'Save archive', extensions: ['sqlite'], suggestedName: 'symind-recovered.sqlite' };
const exit = (code: number, stdout = '', stderr = '') => ({ kind: 'exit', code, stdout, stderr });

test('Linux archive dialogs use fixed Zenity, safe argument arrays and a limited environment', async () => {
  const requests: Array<{ file: string; args: string[]; env: Record<string, string>; input?: string; timeout: number }> = [];
  const env = {
    DISPLAY: ':97', WAYLAND_DISPLAY: 'wayland-test', HOME: '/home/test',
    BYOK_KEY: 'not-visible', LD_PRELOAD: '/private/should-not-load', PATH: '/private/bin',
  };
  const dialogs = createNativeArchiveDialogs({
    platform: 'linux', env,
    launch: async request => {
      requests.push(request);
      return exit(0, '/private/space and 漢字 \n');
    },
  });
  assert.equal(await dialogs.selectFolder(folderOptions), '/private/space and 漢字 ');
  const title = 'Save $(whoami); "quotes" and --directory';
  assert.equal(await dialogs.saveFile({ ...saveOptions, title }), '/private/space and 漢字 ');
  assert.deepEqual(requests[0]?.args, ['--file-selection', '--modal', '--title=Choose an archive folder', '--directory']);
  const save = requests.at(-1);
  assert(save);
  assert.equal(save.file, '/usr/bin/zenity');
  assert.equal(save.input, undefined);
  assert.equal(save.timeout, 900_000);
  assert.deepEqual(save.args, [
    '--file-selection', '--modal', `--title=${title}`, '--file-filter=Symind files | *.sqlite', '--save', '--filename=symind-recovered.sqlite',
  ]);
  assert.deepEqual(save.env, { DISPLAY: ':97', WAYLAND_DISPLAY: 'wayland-test', HOME: '/home/test', PATH: '/usr/bin:/bin' });
  await assert.rejects(dialogs.saveFile({ ...saveOptions, suggestedName: '../../archive.sqlite' }), /invalid.*filename/i);
  await assert.rejects(dialogs.openFile({ title, extensions: ['sqlite|*.*'] }), /invalid.*types/i);
  assert.equal(requests.length, 2);
});

test('Linux picker distinguishes cancellation, timeout, helper errors and malformed paths', async () => {
  let response = exit(1);
  const dialogs = createNativeArchiveDialogs({ platform: 'linux', env: {}, launch: async () => response });
  assert.equal(await dialogs.selectFolder(folderOptions), null);
  for (const candidate of [exit(1, '', 'GTK display unavailable'), exit(5), exit(255, '', 'private data')]) {
    response = candidate;
    await assert.rejects(dialogs.selectFolder(folderOptions), { message: 'The local archive dialog failed.' });
  }
  response = { ...exit(0), kind: 'timeout' };
  await assert.rejects(dialogs.selectFolder(folderOptions), /timed out/);
  response = exit(0, 'file:///private/store.sqlite\n');
  await assert.rejects(dialogs.selectFolder(folderOptions), /absolute local file path/);
  response = exit(0, '/tmp/invalid\0path\n');
  await assert.rejects(dialogs.selectFolder(folderOptions), /absolute local file path/);
});

test('Windows archive dialogs use the fixed WinForms script and keep request data out of code', async () => {
  const requests: Array<{ file: string; args: string[]; env: Record<string, string>; input?: string }> = [];
  const choice = 'C:\\Home\\研究 notes & $name.sqlite';
  let response = exit(0, `${JSON.stringify(choice)}\r\n`);
  const dialogs = createNativeArchiveDialogs({
    platform: 'win32',
    env: {
      SystemRoot: windowsRoot, LOCALAPPDATA: 'C:\\Profile\\AppData\\Local',
      BYOK_KEY: 'private', NODE_OPTIONS: '--require modified', PSModulePath: 'C:\\untrusted', PATH: 'C:\\untrusted',
    },
    launch: async request => { requests.push(request); return response; },
  });
  const title = 'Pick a path; $(Get-ChildItem) "quoted"';
  assert.equal(await dialogs.saveFile({ ...saveOptions, title }), choice);
  const spawnRequest = requests[0];
  assert(spawnRequest);
  assert.equal(spawnRequest.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(spawnRequest.args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_ARCHIVE_DIALOG]);
  assert.equal(spawnRequest.args.some(arg => arg.includes(title)), false);
  assert.deepEqual(JSON.parse(spawnRequest.input ?? ''), {
    mode: 'save', title, detail: '', extensions: ['sqlite'], suggestedName: 'symind-recovered.sqlite',
  });
  assert.deepEqual(spawnRequest.env, {
    LOCALAPPDATA: 'C:\\Profile\\AppData\\Local',
    SystemRoot: windowsRoot,
    windir: windowsRoot,
    PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    PATH: 'C:\\Windows\\System32;C:\\Windows',
  });
  response = exit(0, 'null\r\n');
  assert.equal(await dialogs.selectFolder(folderOptions), null);
  response = exit(2, '', 'private path');
  await assert.rejects(dialogs.selectFolder(folderOptions), { message: 'The local archive dialog failed.' });
  response = exit(0, JSON.stringify({
    path: choice,
  }));
  await assert.rejects(dialogs.selectFolder(folderOptions), /absolute local file path/);
  for (const selection of ['C:relative.sqlite', '\\\\server\\share\\archive.sqlite', '\\rooted-but-no-drive.sqlite', 'C:\\archive.sqlite:alternate']) {
    response = exit(0, JSON.stringify(selection));
    await assert.rejects(dialogs.selectFolder(folderOptions), /absolute local file path/);
  }
  assert.throws(() => createNativeArchiveDialogs({ platform: 'win32', env: { SystemRoot: 'Windows' } }), /local system directory/);
  assert.throws(() => createNativeArchiveDialogs({ platform: 'darwin', env: {} }), /require Linux or Windows/);
});

test('trusted host uses synthetic native-dialog results with real storage, but never for other frames', { skip: !['linux', 'win32'].includes(process.platform) }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'symind-native-picker-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const archivePath = join(folder, 'study.sqlite');
  const db = openStudyStore(archivePath);
  try { db.create({ title: 'Synthetic literature note', body: 'Fixture' }); }
  finally { db.close(); }

  let dialogsOpened = 0;
  const dialogs = createNativeArchiveDialogs({
    platform: process.platform, env: { SystemRoot: windowsRoot },
    launch: async request => {
      dialogsOpened++;
      if (process.platform === 'win32') {
        assert.equal(JSON.parse(request.input ?? '').mode, 'folder');
        return exit(0, `${JSON.stringify(folder)}\r\n`);
      }
      assert(request.args.includes('--directory'));
      return exit(0, `${folder}\n`);
    },
  });
  const windowToken = Object.freeze({});
  const documentToken = Object.freeze({});
  const panel = { windowToken, documentToken, url: ARCHIVE_PANEL_URL, isMainFrame: true };
  const host = createArchiveHost({ archivePath, windowToken, documentToken, readLivePanel: () => panel, dialogs });
  assert.deepEqual(await host.dispatch({ ...panel, isMainFrame: false }, 'backup'), { status: 'denied' });
  assert.equal(dialogsOpened, 0);
  assert.deepEqual(await host.dispatch(panel, 'backup'), { status: 'complete' });
  assert.equal(dialogsOpened, 1);
  assert((await readdir(folder)).some(name => name.startsWith('Symind-backup-')));
});

test('Windows PowerShell parses the exact picker script without opening a dialog', { skip: process.platform !== 'win32' }, () => {
  const systemRoot = process.env.SystemRoot;
  assert(systemRoot);
  const file = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const markers = ['SY_PS_STARTED', 'SY_PS_STDIN_READ', 'SY_PS_PARSED', 'SY_PS_WINFORMS_LOADED'] as const;
  const stages = ['PowerShell startup', 'reading picker script from stdin', 'parsing picker script',
    'loading WinForms', 'PowerShell exit or receipt validation'] as const;
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'function Write-Marker([string] $stage) { [Console]::Out.WriteLine($stage); [Console]::Out.Flush() }',
    'Write-Marker SY_PS_STARTED',
    '$pickerSource = [Console]::In.ReadToEnd()',
    'Write-Marker SY_PS_STDIN_READ',
    '[void][ScriptBlock]::Create($pickerSource)',
    'Write-Marker SY_PS_PARSED',
    'Microsoft.PowerShell.Utility\\Add-Type -AssemblyName System.Windows.Forms',
    'Write-Marker SY_PS_WINFORMS_LOADED',
  ].join('; ');
  const result = spawnSync(file, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', command,
  ], { input: WINDOWS_ARCHIVE_DIALOG, encoding: 'utf8', timeout: 30_000, windowsHide: true, shell: false });

  // Report only recognized phases and error codes, never PowerShell output.
  const observed = result.stdout?.trim().split(/\r?\n/) ?? [];
  let completed = 0;
  for (const marker of observed) {
    if (marker !== markers[completed]) break;
    completed++;
  }
  const stage = stages[completed] ?? 'receipt validation';
  const rawCode = result.error && 'code' in result.error ? result.error.code : null;
  const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,23}$/.test(rawCode) ? rawCode : 'unknown';
  assert(!result.error, `Windows picker preflight process failed during ${stage} (${code}).`);
  assert(result.status === 0, `Windows picker preflight failed during ${stage} (exit ${result.status}).`);
  assert(completed === markers.length && observed.length === markers.length,
    `Windows picker preflight did not produce the expected receipt during ${stage}.`);
});
