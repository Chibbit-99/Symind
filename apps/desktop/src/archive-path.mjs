import { userInfo } from 'node:os';
import { posix, win32 } from 'node:path';

function linuxPath(value) {
  return typeof value === 'string' && posix.isAbsolute(value) && !value.includes('\0');
}

function within(root, entry) {
  const relative = posix.relative(root, entry);
  return relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative));
}

function inAppImagePayload(directory, env) {
  const roots = [];
  if (linuxPath(env.APPIMAGE)) roots.push(`${env.APPIMAGE}.home`, `${env.APPIMAGE}.config`);
  if (linuxPath(env.APPDIR)) roots.push(env.APPDIR);
  return roots.some(root => within(root, directory));
}

// The normal profile follows the OS data directory, not the install directory,
// executable name, working directory, or an AppImage's implicit portable home.
export function desktopArchivePath({ platform = process.platform, env = process.env, accountHome } = {}) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    if (typeof local !== 'string' || !/^[A-Z]:[\\/]/i.test(local) || local.includes('\0')) {
      throw new Error('Windows Local AppData must be a full path on a local drive.');
    }
    return win32.join(local, 'Symind', 'symind-study.sqlite');
  }
  if (platform === 'linux') {
    const xdg = env.XDG_DATA_HOME;
    if (linuxPath(xdg) && !inAppImagePayload(xdg, env)) {
      return posix.join(xdg, 'symind', 'symind-study.sqlite');
    }
    // AppImage may rewrite HOME. Obtain the actual account home from the OS.
    const home = accountHome ?? userInfo().homedir;
    if (!linuxPath(home) || inAppImagePayload(home, env)) {
      throw new Error('Linux needs an absolute user data directory outside the AppImage.');
    }
    return posix.join(home, '.local', 'share', 'symind', 'symind-study.sqlite');
  }
  throw new Error('The default desktop archive path is only configured for Linux and Windows.');
}
