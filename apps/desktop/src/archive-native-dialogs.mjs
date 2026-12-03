import { execFile } from 'node:child_process';
import { posix, win32 } from 'node:path';
import { WINDOWS_ARCHIVE_DIALOG } from './archive-windows-dialog.mjs';

const linuxExecutable = '/usr/bin/zenity';
const powershellDir = ['System32', 'WindowsPowerShell', 'v1.0'];
const extensions = new Set(['json', 'sqlite', 'sqlite3', 'db']);
const timeoutMs = 15 * 60 * 1000;

const linuxEnvironment = [
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'GDK_BACKEND', 'HOME', 'LANG', 'LC_ALL',
  'LC_CTYPE', 'LC_MESSAGES', 'USER', 'LOGNAME',
];
const windowsEnvironment = ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'USERNAME'];

function pickEnvironment(env, keys) {
  return Object.fromEntries(keys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
}

function isDrivePath(path) {
  return typeof path === 'string' && /^[a-z]:[\\/]/i.test(path) && !path.includes('\0') && !path.slice(2).includes(':');
}

function pickedPath(path, platform) {
  if (path === null) return null;
  if (typeof path !== 'string' || path.includes('\0') ||
      !(platform === 'win32' ? isDrivePath(path) : posix.isAbsolute(path))) {
    throw new Error('The archive dialog did not return an absolute local file path.');
  }
  return path;
}

function requestDetails(mode, options) {
  const { title, detail = '' } = options;
  const safeLabel = value => typeof value === 'string' && value.length <= 240 && !/[\r\n\0]/.test(value);
  if (!title || !safeLabel(title) || !safeLabel(detail)) throw new Error('Invalid archive dialog label.');
  const base = { mode, title, detail };
  if (mode === 'folder') return base;
  const requested = options.extensions;
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > extensions.size ||
      ![...requested].every(extension => extensions.has(extension)) || new Set(requested).size !== requested.length) {
    throw new Error('Invalid archive dialog file types.');
  }
  if (mode === 'open') return { ...base, extensions: [...requested] };
  const { suggestedName } = options;
  if (typeof suggestedName !== 'string' || !/^[a-z\d][a-z\d-]{0,80}\.[a-z\d]+$/i.test(suggestedName) ||
      !requested.includes(suggestedName.split('.').at(-1))) {
    throw new Error('Invalid archive dialog suggested filename.');
  }
  return { ...base, extensions: [...requested], suggestedName };
}

function launchDialogProcess({ file, args, env, input, timeout }) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      env, timeout, encoding: 'buffer', shell: false, windowsHide: true, maxBuffer: 32 * 1024,
    }, (error, stdout, stderr) => {
      if (error?.killed && error.signal && error.code === null) {
        resolve({ kind: 'timeout' });
        return;
      }
      if (error && !Number.isInteger(error.code)) {
        reject(new Error('The local archive dialog could not be started or did not complete.'));
        return;
      }
      try {
        const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        resolve({ kind: 'exit', code: error?.code ?? 0, stdout: decode(stdout), stderr: decode(stderr) });
      } catch {
        reject(new Error('The local archive dialog returned invalid text.'));
      }
    });
    child.stdin?.on('error', () => {}); // subprocess errors are handled by execFile.
    child.stdin?.end(input);
  });
}

function linuxArgs(request) {
  const { mode, title, extensions: types, suggestedName } = request;
  const args = ['--file-selection', '--modal', `--title=${title}`];
  if (mode === 'folder') args.push('--directory');
  else args.push(`--file-filter=Symind files | ${types.map(type => `*.${type}`).join(' ')}`);
  if (mode === 'save') args.push('--save', `--filename=${suggestedName}`);
  return args;
}

// Host-only process adapters. File paths and dialog requests are never accepted
// from renderer commands; use this with createArchiveHost's trusted selectors.
// launch is injectable for local contract tests and is never exposed via IPC.
export function createNativeArchiveDialogs({
  platform = process.platform,
  env = process.env,
  launch = launchDialogProcess,
} = {}) {
  let file;
  let childEnv;
  if (platform === 'linux') {
    file = linuxExecutable;
    childEnv = { ...pickEnvironment(env, linuxEnvironment), PATH: '/usr/bin:/bin' };
  } else if (platform === 'win32' && isDrivePath(env.SystemRoot)) {
    const systemRoot = win32.normalize(env.SystemRoot);
    const folder = win32.join(systemRoot, ...powershellDir);
    file = win32.join(folder, 'powershell.exe');
    childEnv = {
      ...pickEnvironment(env, windowsEnvironment),
      SystemRoot: systemRoot,
      windir: systemRoot,
      PATH: `${win32.join(systemRoot, 'System32')};${systemRoot}`,
      PSModulePath: win32.join(folder, 'Modules'),
    };
  } else {
    throw new Error('Native archive dialogs require Linux or Windows with a local system directory.');
  }

  const run = async (mode, options) => {
    const request = requestDetails(mode, options);
    const windows = platform === 'win32';
    const args = windows
      ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_ARCHIVE_DIALOG]
      : linuxArgs(request);
    const result = await launch({
      file, args, env: { ...childEnv }, input: windows ? JSON.stringify(request) : undefined, timeout: timeoutMs,
    });
    if (result.kind === 'timeout') throw new Error('The local archive dialog timed out.');
    if (!windows && result.code === 1 && !result.stdout && !result.stderr.trim()) return null;
    if (result.code !== 0) throw new Error('The local archive dialog failed.');
    if (!windows) return pickedPath(result.stdout.replace(/\n$/, ''), platform);

    let selected;
    try { selected = JSON.parse(result.stdout); }
    catch { throw new Error('The local archive dialog returned invalid data.'); }
    return pickedPath(selected, platform);
  };

  return Object.freeze({
    selectFolder: options => run('folder', options),
    openFile: options => run('open', options),
    saveFile: options => run('save', options),
  });
}
