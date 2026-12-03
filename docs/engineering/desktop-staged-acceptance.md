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

Still open: signed Windows installer installation/upgrades, Debian and Ubuntu
DEB installation/upgrades, a FUSE-mounted AppImage and an independently labeled
extract-and-run path, real interactive OS dialogs, memory/launch measurements
and durable local notes. This check does not exercise those.
