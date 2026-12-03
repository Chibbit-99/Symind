# Offline release candidate checksum verification

Symind's individual build and acceptance lanes produce separate checksum receipts. This optional local verifier checks that a prepared, disposable handoff directory contains exactly the five intended files at the selected version, and that they match a reviewed checksum receipt. It does not build, launch, extract, sign, upload or publish anything.

Only use a directory you control, after its writers are finished. Copy or rename the already-reviewed bytes into that temporary directory with these **local handoff names** (not a production packaging decision):

- `symind-1.2.3-windows-x64.exe`
- `symind-1.2.3-linux-x64.AppImage`
- `symind-1.2.3-linux-amd64.deb`
- `symind-1.2.3-worker.zip`
- `symind-1.2.3-chrome-extension.zip`
- `SHA256SUMS`

Prepare `SHA256SUMS` from the exact SHA-256 values in the already-reviewed artifact receipts, not from the unchecked copies you are about to verify. Include one line per file: 64 lowercase hexadecimal digits, exactly two spaces, and the exact basename. Keep the final newline. Consistent LF or CRLF is accepted, but not a BOM, comments, full paths, or additional lines. Order does not matter.

```sh
node scripts/verify-release-bundle.mjs /path/to/disposable-candidate 1.2.3
```

The command prints a JSON receipt to standard output with version, role, basename, bytes and SHA-256 on success. It does not modify the directory. Exit status 1 means verification failed. Files must be nonempty regular files with one link, and each is limited to 1 GiB; the checksum receipt is limited to 2 KiB. Unknown, duplicate, missing and changing entries are rejected. Do not use this utility as an isolation boundary against concurrent writers.

**What this proves:** at the time of the check, the selected files matched the supplied receipt. A digest does not prove who built the artifact, whether the receipt is trustworthy, whether an installer works, or whether the bundle can be released. The distinct [desktop acceptance](desktop-staged-acceptance.md), [Worker ZIP](worker-zip.md) and [extension ZIP](extension-zip.md) gates still apply. Nothing in this command deploys the Worker, publishes an extension, creates a tag or release, or substitutes for owner approval.

Run the dependency-free synthetic unit tests with `node --test test/release-bundle.test.ts` using the repository's supported Node version.
