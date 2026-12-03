import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const receiptName = 'SHA256SUMS';
const maxReceiptBytes = 2048;
const maxArtifactBytes = 1024 * 1024 * 1024;
const versionShape = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/u;
const openFlags = constants.O_RDONLY | (process.platform === 'win32'
  ? 0 : ((constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));

class BundleError extends Error {}

export function releaseBundleNames(version) {
  if (typeof version !== 'string' || !versionShape.test(version)) {
    throw new BundleError('Choose a numeric release version such as 1.2.3.');
  }
  const prefix = 'symind-' + version;
  return {
    windows: prefix + '-windows-x64.exe',
    appImage: prefix + '-linux-x64.AppImage',
    debian: prefix + '-linux-amd64.deb',
    worker: prefix + '-worker.zip',
    extension: prefix + '-chrome-extension.zip',
  };
}

const stats = path => lstat(path, { bigint: true });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;

async function readRegular(root, name, sizeLimit, reader) {
  const path = join(root, name);
  const before = await stats(path);
  if (!before.isFile() || before.nlink !== 1n || before.size === 0n || before.size > BigInt(sizeLimit)) {
    throw new BundleError('Not a bounded, nonempty regular candidate file: ' + name);
  }
  const file = await open(path, openFlags);
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(before, opened)) throw new BundleError('Candidate file changed: ' + name);
    const result = await reader(file, Number(opened.size));
    const after = await file.stat({ bigint: true });
    const named = await stats(path);
    if (!named.isFile() || !sameFile(opened, after) || !sameFile(opened, named)) {
      throw new BundleError('Candidate file changed: ' + name);
    }
    return result;
  } finally {
    await file.close();
  }
}

async function consume(file, size, write, name) {
  const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
  let position = 0;
  while (position < size) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (bytesRead === 0) throw new BundleError('Candidate file changed while reading: ' + name);
    write(buffer.subarray(0, bytesRead), position);
    position += bytesRead;
  }
}

function parseReceipt(bytes, allowed) {
  // No BOM, comments, punctuation in basenames, escaped filename records,
  // extra whitespace or mixed line endings. Accept LF or consistent CRLF.
  const text = bytes.toString('latin1');
  const lines = text.includes('\r\n') ? text.split('\r\n') : text.split('\n');
  if (lines.pop() !== '' || lines.length !== allowed.size) {
    throw new BundleError('SHA256SUMS must contain exactly five newline-terminated records.');
  }
  const hashes = new Map();
  for (const line of lines) {
    const row = /^([0-9a-f]{64}) {2}([A-Za-z0-9.-]+)$/u.exec(line);
    if (!row || !allowed.has(row[2]) || hashes.has(row[2])) {
      throw new BundleError('SHA256SUMS contains an invalid, unexpected or duplicate record.');
    }
    hashes.set(row[2], row[1]);
  }
  return hashes;
}

async function checkDirectory(root, expectedNames) {
  const missing = new Set(expectedNames);
  const directory = await opendir(root);
  for await (const entry of directory) {
    if (!missing.delete(entry.name)) throw new BundleError('Candidate directory contains an unexpected entry.');
  }
  if (missing.size !== 0) throw new BundleError('Candidate directory is missing a required entry.');
}

// This proves byte identity with supplied checksums, not signatures,
// packaging validity, provenance, or release readiness.
export async function verifyReleaseBundle(directory, version) {
  const names = releaseBundleNames(version);
  directory = resolve(directory);
  const initial = await stats(directory);
  if (!initial.isDirectory()) throw new BundleError('Select a real candidate directory, not a link.');
  const root = await realpath(directory);
  const owned = await stats(root);
  if (!owned.isDirectory() || !sameFile(initial, owned)) throw new BundleError('Candidate directory changed.');
  const allowed = new Set(Object.values(names));
  const expectedNames = [receiptName, ...allowed];
  await checkDirectory(root, expectedNames);

  const hashes = await readRegular(root, receiptName, maxReceiptBytes, async (file, size) => {
    const bytes = Buffer.alloc(size);
    await consume(file, size, (chunk, offset) => { chunk.copy(bytes, offset); }, receiptName);
    return parseReceipt(bytes, allowed);
  });
  const artifacts = [];
  for (const [role, name] of Object.entries(names)) {
    const artifact = await readRegular(root, name, maxArtifactBytes, async (file, bytes) => {
      const hash = createHash('sha256');
      await consume(file, bytes, chunk => { hash.update(chunk); }, name);
      return { role, name, bytes, sha256: hash.digest('hex') };
    });
    if (artifact.sha256 !== hashes.get(name)) throw new BundleError('SHA-256 mismatch: ' + name);
    artifacts.push(artifact);
  }
  await checkDirectory(root, expectedNames);
  if (!sameFile(owned, await stats(root)) || !sameFile(initial, await stats(directory))) {
    throw new BundleError('Candidate directory changed.');
  }
  return { version, artifacts };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , directory, version, ...extra] = process.argv;
    if (!directory || !version || extra.length) {
      throw new BundleError('Usage: node scripts/verify-release-bundle.mjs <candidate-directory> <version>');
    }
    console.log(JSON.stringify(await verifyReleaseBundle(resolve(directory), version)));
  } catch (error) {
    console.error(error instanceof BundleError ? error.message : 'Could not read the local release candidate.');
    process.exitCode = 1;
  }
}
