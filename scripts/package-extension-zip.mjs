import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeStoredZip, repository } from './package-worker-zip.mjs';

const extensionFiles = ['manifest.json', 'popup.css', 'popup.html', 'popup.js', 'selection.js'];
const maxInputBytes = 256 * 1024;

async function readExtensionFile(root, name) {
  const path = join(root, name);
  const input = await lstat(path);
  if (input.isSymbolicLink() || (await realpath(path)) !== path) {
    throw new Error('Extension ZIP inputs must not be links.');
  }
  if (!input.isFile()) throw new Error('Extension ZIP inputs must be nonempty bounded regular files.');

  // On POSIX a replaced symlink must not be followed, and a FIFO must not
  // block the build before the regular-file check. Windows lacks these flags.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.dev !== input.dev ||
      before.ino !== input.ino ||
      before.size === 0 ||
      before.size > maxInputBytes
    ) {
      throw new Error('Extension ZIP inputs must be nonempty bounded regular files.');
    }
    const buffer = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat();
    const current = await lstat(path);
    if (
      length !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      (await realpath(path)) !== path
    ) {
      throw new Error('Extension ZIP input changed during packaging.');
    }
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

export async function packageExtensionZip(output, { sourceRoot = repository } = {}) {
  if (!isAbsolute(output) || extname(output) !== '.zip') {
    throw new Error('Use an absolute path for a new .zip output.');
  }

  const root = join(await realpath(sourceRoot), 'apps', 'extension');
  if ((await realpath(root)) !== root) throw new Error('The extension source must not be a link.');
  const entries = [];
  for (const name of extensionFiles) {
    entries.push({ name, bytes: await readExtensionFile(root, name) });
  }

  const manifest = JSON.parse(entries[0].bytes.toString('utf8'));
  if (manifest?.manifest_version !== 3 || manifest?.action?.default_popup !== 'popup.html') {
    throw new Error('Expected a Manifest V3 extension with the bundled root popup.');
  }

  const bytes = makeStoredZip(entries);
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
  return {
    files: [...extensionFiles],
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , output, ...extra] = process.argv;
  if (!output || extra.length) throw new Error('Usage: node scripts/package-extension-zip.mjs <new .zip path>');
  const { files, size, sha256 } = await packageExtensionZip(resolve(output));
  console.log('Created local extension ZIP: %d files, %d bytes, SHA-256 %s.', files.length, size, sha256);
}
