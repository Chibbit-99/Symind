# Debian 13 package-manager acceptance

This operator-run check is independent of the [Ubuntu/Windows desktop workflow](desktop-staged-acceptance.md). It has no automatic CI trigger. It verifies install, upgrade, file integrity and purge using Debian 13's amd64 package manager in a disposable rootless user namespace. It does **not** launch Electron, test the Chromium sandbox at runtime, install system dependencies, open native dialogs, or prove archive recovery on Debian.

## Inputs and isolation

- Use a disposable Debian 13 (trixie) amd64 environment with Node 24+, the stock Debian package tools, and an available unprivileged user namespace. Run as a normal user, not with elevation. Do not run against a machine's real package database or a user profile.
- Supply the two real synthetic test artifacts, `symind-synthetic-acceptance_0.0.1_amd64.deb` and `symind-synthetic-acceptance_0.0.2_amd64.deb`, built from separate staged copies of the verified test runtime. The [stager](../../scripts/stage-desktop-acceptance.mjs) and [test-package builder](../../scripts/desktop-test-package.mjs) define these fixture versions. Also supply the exact SHA-256 of each artifact from the trusted local build or handoff. The gate does not fetch a runtime or accept release packages.
- Each checksum identifies the exact inputs; they do not prove provenance by themselves. The normal Ubuntu CI removes its scratch installers after printing receipts. Those checksums cannot reconstruct the files. Do not claim the same Ubuntu pair was tested unless the files are available and match those receipts.

From the trusted checkout, give the gate both canonical absolute paths and corresponding lowercase digests:

```sh
node scripts/desktop-debian-package-acceptance.mjs --isolated-debian-namespace \
  "$V1_TEST_DEB" "$V1_SHA256" "$V2_TEST_DEB" "$V2_SHA256"
```

Both packages are copied to a private temporary root. The gate checks the exact synthetic metadata, rejects unexpected archive paths, links, special files and maintainer-script entries, and compares the audited executable, sandbox helper and app manifest to their installed bytes. Only after both pass preflight does Debian's package manager use a fresh, explicit root, administrative directory and log. The test verifies the package version and sandbox file's ownership/mode within the mapped namespace, without executing the sandbox helper. Purge must remove the install without changing a synthetic sibling sentinel. Nothing downloads, uploads, publishes or modifies host package-manager state.

On success the gate reports exact input hashes, bytes, versions and Debian package-manager version. Fixture-only package-manager tests are separate. Native application launch, archive recovery, and production dependency coverage still require a separate Debian test.

## Verified synthetic package pair

On 2026-12-03, Debian 13 amd64 with dpkg 1.22.22 installed v0.0.1, upgraded it in place to v0.0.2, verified the installed payload, manifest and sandbox mode, and purged it without changing the synthetic sibling sentinel. The test used a fresh mapped user namespace and alternate package database. The two files were built on Debian from the pinned, checksum-verified Electron 44.12.0 ZIP and the checkout at `34ae1c8cc20bc57c8f31826272440820054ca233`; they were not the Ubuntu CI artifacts. Only these receipts were retained.

| Version | Bytes | SHA-256 |
| --- | ---: | --- |
| 0.0.1 | 118449416 | `0adb996b1db86449278b0895165aeba027faba1bacac711b80b4aca0cfede2d5` |
| 0.0.2 | 118449416 | `7542bb92b3894d3dfb8865e37c86f5f5a50c9be11a00b43dcb56f4d17b6a8247` |

This is package-manager acceptance, not proof of native browser or archive recovery under Debian. The gate uses a fixed standard system PATH so dpkg can see its required Debian utilities; it strips the caller’s PATH.
