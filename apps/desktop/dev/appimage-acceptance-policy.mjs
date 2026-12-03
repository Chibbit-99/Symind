import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

function exactChild(root, path) {
  const child = relative(root, path);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

const unescapeMount = text => text.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

export function readOnlyFuseMount(mountInfo, path) {
  return mountInfo.split('\n').some(line => {
    const sides = line.split(' - ');
    if (sides.length !== 2) return false;
    const fields = sides[0].split(' ');
    const fs = sides[1].split(' ')[0];
    return fields[4] && unescapeMount(fields[4]) === path && fields[5]?.split(',').includes('ro') &&
      (fs === 'fuse' || fs.startsWith('fuse.'));
  });
}

// Runs in the packaged main process, not in the renderer. Merely receiving
// APPIMAGE or APPDIR from the environment is not evidence of a FUSE mount.
export function assertAppImageAcceptance(archiveRoot, version) {
  const { APPIMAGE, APPDIR, SYMIND_APPIMAGE_MODE: mode, SYMIND_APPIMAGE_EXPECTED: expected } = process.env;
  if (!mode) return;
  assert(process.platform === 'linux' && process.getuid() > 0);
  assert(['mounted', 'extract-and-run'].includes(mode));
  assert(APPIMAGE && APPDIR && expected && [APPIMAGE, APPDIR, expected].every(isAbsolute));
  const image = realpathSync(APPIMAGE);
  const dir = realpathSync(APPDIR);
  assert.equal(image, realpathSync(expected));
  assert.equal(basename(image), `SymindSynthetic-${version}-x86_64.AppImage`);
  assert(exactChild(dir, realpathSync(process.execPath)));
  assert(!exactChild(dir, archiveRoot));
  assert(!exactChild(`${image}.home`, archiveRoot) && !exactChild(`${image}.config`, archiveRoot));
  assert.equal(lstatSync(process.execPath).uid, process.getuid());
  const mounted = readOnlyFuseMount(readFileSync('/proc/self/mountinfo', 'utf8'), dir);
  if (mode === 'mounted') assert(mounted);
  else {
    assert(!mounted);
    assert(basename(dir).startsWith('appimage_extracted_'));
  }
  const helper = process.env.CHROME_DEVEL_SANDBOX;
  assert(helper && isAbsolute(helper) && !exactChild(dir, helper));
  assert.throws(() => lstatSync(join(dirname(process.execPath), 'chrome-sandbox')), { code: 'ENOENT' });
  const stat = lstatSync(helper);
  assert(stat.isFile() && stat.uid === 0 && (stat.mode & 0o7777) === 0o4755);
  console.log(`Verified AppImage ${mode} execution context for ${version}.`);
}
