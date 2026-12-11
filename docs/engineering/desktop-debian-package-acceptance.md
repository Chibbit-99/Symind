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

On success the gate reports exact input hashes, bytes, versions and Debian package-manager version. Fixture-only package-manager tests are separate. This rootless gate does not cover installed application launch, archive recovery, or production dependencies. The clean-guest receipt below is a separate test.

## Verified synthetic package pair

On 2026-12-03, Debian 13 amd64 with dpkg 1.22.22 installed v0.0.1, upgraded it in place to v0.0.2, verified the installed payload, manifest and sandbox mode, and purged it without changing the synthetic sibling sentinel. The test used a fresh mapped user namespace and alternate package database. The two files were built on Debian from the pinned, checksum-verified Electron 44.12.0 ZIP and the checkout at `34ae1c8cc20bc57c8f31826272440820054ca233`; they were not the Ubuntu CI artifacts. Only these receipts were retained.

| Version | Bytes | SHA-256 |
| --- | ---: | --- |
| 0.0.1 | 118449416 | `0adb996b1db86449278b0895165aeba027faba1bacac711b80b4aca0cfede2d5` |
| 0.0.2 | 118449416 | `7542bb92b3894d3dfb8865e37c86f5f5a50c9be11a00b43dcb56f4d17b6a8247` |

This older receipt verifies package-manager behavior only. The gate uses a fixed standard system PATH so dpkg can see its required Debian utilities; it strips the caller’s PATH.

## Clean Debian 13 installed launch and recovery

On 2026-12-10, a [non-publishing diagnostic job](https://github.com/Chibbit-99/Symind/actions/runs/48674937333/job/149610377270) at `2abe1b2df8afe9cf8041546e1af0450437c80420` built a fresh synthetic pair from app checkout `70637ae4dbbf845c7d0f009009509cb2346bc099` and the checksum-verified Electron 44.12.0 Linux x64 ZIP. It booted the stock Debian 13 amd64 cloud image and kernel `6.12.121+deb13-amd64` in a fresh QEMU 8.2.2 TCG overlay with AppArmor enabled and no guest network interface. It verified the read-only seed and installed the 178 signed Debian dependency packages offline.

Guest root used the disposable guest's normal package database for install, in-place upgrade, and purge. Both installed versions ran as UID 1000 on private Xvfb with an independently verified installed Electron renderer: exact executable and process ownership, `NoNewPrivs`, seccomp filter mode, and more filters than the launch baseline. The v0.0.1 fixture created and backed up one synthetic note. v0.0.2 reopened the same archive, found and read the same note, and restored a searchable copy to a separate SQLite archive. Purge left both archive files byte-for-byte unchanged, and the host verified the backing image remained unchanged. The host accepted all nine dedicated guest receipts in order.

| Version | Bytes | SHA-256 |
| --- | ---: | --- |
| 0.0.1 | 118700590 | `d087d062e9d25edcdb065305478bc996e5c19a3746d9395760dbb685098e6f45` |
| 0.0.2 | 118700612 | `ae95af9cad9cddcdc2297bda310e42f4d016cb2890cab940a2c9f6e2baddfd18` |

These are distinct synthetic packages, not release assets or the earlier rootless test pair. The receipt covers installed Electron and archive recovery in this guest with injected file selection. It does not cover a native picker, an ordinary desktop launch on physical hardware, durable personal notes, production dependency acceptance, or a published release.
