# Desktop staged acceptance

This is a non-publishing Windows/Linux CI check of two executable layouts, not
the production runtime decision or an installer. It uses the existing
checksum-pinned development Electron runtime and the standard
`resources/app` layout. The app allowlist excludes Playwright, browser runner
data, cloud credentials, test databases and dependency trees. CI reports
uncompressed runtime bytes and archive-app bytes separately; they are not
download sizes or RAM measurements. No artifact is uploaded.

The test launches a v0.0.1 bundle and v0.0.2 bundle with separate executable
and Chromium profile directories. Both use the existing OS archive-path
resolver under one disposable, explicitly marked synthetic data root outside
the executable tree. The first process writes and backs up through the
sandboxed archive IPC; the second verifies the same note and search result
without reseeding, then restores and searches the recovery copy at a new path.
Both must close cleanly. The host injects synthetic file choices; it never
opens, reads or modifies a normal study archive.

With the exact runtime ZIP verified using the checksums in the README, extract
it twice into separate fresh directories. On Linux, Electron requires a working
Chromium sandbox and a display. For example, from the checkout:

```sh
xvfb-run -a node scripts/desktop-staged-acceptance.mjs /path/to/runtime-one /path/to/runtime-two
```

On Windows, run the equivalent Node command with two absolute Windows paths.
This writes only the two runtimes' previously nonexistent `resources/app`
directories and a temporary synthetic profile. Discard the extracted test
runtimes after the check; staging will not overwrite an existing app.

## Disposable installer acceptance in CI

After both staged launches, CI builds the same synthetic versions as installers
inside the runner's temporary storage. Nothing is uploaded or published. Both
tests install v0.0.1 then upgrade in place to v0.0.2, compare the installed
executable and manifest to the staged bytes, run the archive/backup/restore
scenario from the *installed* executable and uninstall. SHA-256 checks verify
uninstall leaves the original and restored synthetic databases unchanged.

- **Ubuntu hosted runner:** standard `dpkg-deb` creates amd64 DEBs. CI audits
  the archive for fixed payload paths, regular files and directories, and
  exactly one control file (no maintainer scripts). `dpkg` uses an explicit
  alternate installation root, database and log below the runner's temporary
  directory. The installed Chromium sandbox retains its root-owned setuid mode;
  the app launches as the normal runner user. Local Debian tests separately
  exercise package-manager upgrade/purge on a fake executable, optionally via
  `SYMIND_NAMESPACE_DPKG_UNIT=1 node --test test/desktop-test-package.test.ts`
  for a root-owned DEB in a mapped user namespace. This is not a full native
  Electron launch on Debian.
- **Windows hosted runner:** the Windows Server 2025 runner's installed Inno
  Setup 6 builds an unsigned current-user fixture. The test uses a unique
  synthetic installation identity, temp output and installation directory, no
  elevation, no post-install app launch by the installer, no normal Symind
  profile, and checks user-only registration then removal. Do not install it
  on your computer as a normal app.

These fixtures are not the production package format, runtime or dependency
decision. Still open: production Windows signing and desktop acceptance,
production Debian/Ubuntu dependencies and actual Debian desktop launches,
FUSE-mounted AppImage and separately labeled extract-and-run, real interactive
OS dialogs, and durable local notes.
