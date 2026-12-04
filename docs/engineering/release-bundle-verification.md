# Offline release candidate checksum verification

Symind's individual build and acceptance lanes produce separate checksum receipts. This optional local verifier checks that a prepared, disposable handoff directory contains exactly the five intended files at the selected version, and that they match a reviewed checksum receipt. It does not build, launch, extract, sign, upload or publish anything.

## What currently exists

At the 2026-12-04 audit of [`cd94b58`](https://github.com/Chibbit-99/Symind/commit/cd94b5884d77a9b1e2c8e8e3c951017e258b9f07), GitHub listed no Releases, tag refs or stored Actions artifacts. The linked jobs are evidence of completed checks, not download links.

| Required release role | Verified evidence | Why it is not a release asset |
| --- | --- | --- |
| Windows x64 installer | [#126 Windows job](https://github.com/Chibbit-99/Symind/actions/runs/47295847064/job/144915107382): unsigned Inno `symind-synthetic-acceptance-<version>.exe`, versions `0.0.1` and `0.0.2`; current-user install, upgrade, launch, SQLite recovery, removal and exact installed app files. | Both receipts say `testOnly: true`. Installed native dialogs and physical desktop acceptance were not verified. |
| Linux x64 AppImage | [#141 Ubuntu job](https://github.com/Chibbit-99/Symind/actions/runs/47363766089/job/145147927597): both `SymindSynthetic-<version>-x86_64.AppImage` fixtures (`0.0.1` and `0.0.2`) contained 20 extracted application files each matching their own staging bytes. Read-only FUSE-mounted launch and extract-and-run separately reopened and recovered a disposable archive across both versions. | Both receipts say `testOnly: true`. This verifies application files, not every runtime file, production or physical desktop packages. |
| Linux amd64 Debian package | [#126 Ubuntu job](https://github.com/Chibbit-99/Symind/actions/runs/47295847064/job/144915106843): `symind-synthetic-acceptance_<version>_amd64.deb`, versions `0.0.1` and `0.0.2`; isolated dpkg install, upgrade, launch, recovery, purge and exact installed app files. The [separate Debian 13 check](desktop-debian-package-acceptance.md) verified package-manager operations on its own exact pair. | Both Ubuntu receipts say `testOnly: true`. The separate Debian 13 check did not launch the application or recover an archive. |
| Self-deployment Worker ZIP | [Local ZIP CI](https://github.com/Chibbit-99/Symind/actions/runs/47295846913/job/144915106083) verified extraction, real Worker routes and static assets, local D1 migrations, and synthetic upgrade/checkpoint recovery. See the [ZIP guide](worker-zip.md). | The archive has no embedded app release version. Wrangler's tool version is not the artifact version. Local CI neither verifies hosted setup nor deploys it. |
| Unpackable Chrome extension ZIP | [Local ZIP CI](https://github.com/Chibbit-99/Symind/actions/runs/47295846913/job/144915106083) verified an exact extraction with the Manifest V3 files at the archive root. The [extension manifest at the audit](https://github.com/Chibbit-99/Symind/blob/cd94b5884d77a9b1e2c8e8e3c951017e258b9f07/apps/extension/manifest.json) declares `0.1.0`. | Static ZIP and synthetic selection checks do not prove installation or an actual toolbar click with a temporary `activeTab` grant. That [clean-profile manual test](extension-zip.md#test-with-a-fresh-chrome-profile) remains separate and unverified. |

The desktop fixtures, local Worker ZIP and extension ZIP were temporary outputs. Their logs, filenames and versions are not a retained, mutually versioned five-file release candidate.

## Rehearse without building or publishing

Start only with files you already have and independently reviewed receipts for the exact bytes. For each of the five roles, record the source commit and acceptance job or operator result, platform, original name, internal version if present, byte count, SHA-256 and whether the source receipt is test-only. A version in a handoff filename is a label, not evidence of an internal version. If any role or receipt is missing, stop and record the gap rather than rebuilding under this procedure.

Keep known fixtures in a disposable rehearsal only; do not rename `testOnly: true` packages into production release assets. To treat a bundle as a real candidate, separately review the role-specific package and runtime evidence, verify a deliberately chosen version and record owner approval to publish. A checksum rehearsal grants neither that approval nor permission to deploy the Worker or publish the extension to the Chrome Web Store.

Only use a directory you control, after its writers are finished. For an eligible candidate, copy the already-reviewed bytes into that temporary directory with these **local handoff names** (not a production packaging decision):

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
