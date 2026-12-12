# Build and test the Chrome extension ZIP

The ZIP contains the five files needed by Symind's local selection preview.
It does not include a cloud connection, capture queue, or background service.
Building it does not upload or publish anything.

## Build and extract

From the repository root with Node.js 24, run:

```sh
node scripts/package-extension-zip.mjs /tmp/symind-extension.zip
```

On Windows, use the same script with a new path, for example
`node scripts/package-extension-zip.mjs "$env:TEMP/symind-extension.zip"` in PowerShell.
The script will not overwrite an existing file. It prints the size and
SHA-256. Identical source bytes produce identical ZIP bytes regardless of file
modification times. Extract your generated ZIP into an empty folder. The
folder itself should contain `manifest.json`, `popup.html`, `popup.css`,
`popup.js` and `selection.js`, with no intermediate `apps/extension` folder.

## Test with a fresh Chrome profile

Use a fresh, unsigned-in Chrome profile containing no personal or school tabs.
Follow [Chrome's Load unpacked instructions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
and select the folder containing the extracted `manifest.json`. Loading the ZIP
directly is not supported. Check that Chrome lists **Symind Selection Preview**
without an installation error, then pin it using the extensions menu.

### Optional Linux launcher

To avoid preparing the fixture and test profile yourself, use Node.js 24,
`/usr/bin/unzip`, and an externally supplied Linux build of
[Chrome for Testing](https://github.com/GoogleChromeLabs/chrome-for-testing).
Use one official, versioned archive rather than an unpinned channel alias;
record its digest with your test result. The script checks the binary's full
reported version. It does not download or install Chrome.

```sh
# Checks archive extraction and the synthetic server without launching a browser.
node scripts/extension-toolbar-manual.mjs --preflight
# Replace both arguments with the exact local binary path and its pinned version.
node scripts/extension-toolbar-manual.mjs /absolute/path/to/chrome X.Y.Z.W
# Optional: record exact downloaded bytes in the disposable profile.
node scripts/extension-toolbar-manual.mjs /absolute/path/to/chrome X.Y.Z.W --verify-download
```

Use a non-root interactive Linux desktop with Chrome's normal sandbox. The
launcher opens only the synthetic fixture in a disposable profile and prints
the extracted ZIP folder and hash. Stay in that window without signing in
or opening unrelated sites. Its rejecting local HTTP proxy is not OS-level
network isolation. In that browser, use **Load unpacked** and pin the action
as above. Run the checks below from step 1 without starting a separate fixture
server. Close Chrome when finished; the launcher stops the fixture server
and removes the temporary files. Ctrl+C or the 15-minute timeout aborts the
run and cleans up the launched browser and files. This is an operator check:
the script does not click the toolbar or inspect the popup.

With `--verify-download`, use the two marked Unicode lines in the supplied
fixture and follow the two terminal prompts instead of the regular steps
below. Open the extension manager in a separate tab to avoid reloading the
fixture. In stage 1 use the real toolbar, **Preview selection**, **Prepare
selection text**, and **Clear preview** without downloading. Press Enter in
the terminal. The harness checks that the disposable download folder is
still empty. In stage 2, reopen the toolbar without reloading the fixture,
preview and prepare those same lines, and explicitly choose **Download
selection text**. Wait for the one download to finish and close the test
browser. The harness checks exact UTF-8 bytes (including the newline), the
filename, and that no second fixture request occurred. It prints the
download digest and then cleans it up. These are file and network receipts,
not an independent count of Chrome API invocations or a test of a native
Save/Cancel chooser. Record the actual
toolbar click, blank initial popup, visible text/sanitized link and Clear
behavior separately. Do not type an address into the synthetic profile or
operate your ordinary Chrome profile during this check.

### Synthetic fixture and manual checks

The Linux launcher provides the following fixture out of the box. Otherwise,
use a synthetic HTTP page. For example, save this as `index.html` in a separate
empty fixture folder (not the extracted extension folder):

```html
<!doctype html>
<title>Symind synthetic smoke fixture</title>
<p>Synthetic selected text and a <a href="/sample?test=1#demo">sample link</a>.</p>
<p>Unselected synthetic text.</p>
<textarea>Synthetic editor text.</textarea>
```

If you are not using the launcher, run from only that fixture folder:

`python3 -m http.server 8765 --bind 127.0.0.1`
(or `py -m http.server 8765 --bind 127.0.0.1` on Windows). Open
`http://127.0.0.1:8765/` in the clean Chrome profile.

1. Select the first paragraph through the sample link, then click the pinned
   Symind action. The popup should not show a preview yet. Chrome can grant
   [temporary tab access](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
   on the action click, but Symind should not read the page until you click
   **Preview selection**.
2. Click **Preview selection**. Confirm the popup shows the selected text, not
   the second paragraph, and displays the `/sample` link without `?test=1`
   or `#demo`. Click **Clear preview** and confirm it disappears.
3. Select the dummy editor text, reopen the action and click **Preview
   selection**. Confirm no editor text appears. Close and reopen the popup
   to check that it did not keep any previous preview.
4. Record the Chrome version and OS, the ZIP SHA-256, and which checks passed.
   If you set up the fixture manually, remove the extension and disposable
   profile, stop the fixture server, and remove the temporary files.

Use `node --test test/extension-zip.test.ts` for reproducibility, exact
archive content and failure checks. The Linux extraction test invokes an
independent `unzip` on the ZIP it just generated. Neither these static checks
nor the separate DOM smoke load the extension into branded Chrome or verify
its toolbar grant. Keep the manual result separate; there is no Chrome Web
Store publication step.

## Verified Linux toolbar result

The [hosted native run](https://github.com/Chibbit-99/Symind/actions/runs/48499634401/job/148990434312) on 2026-12-10 verified the exact
five-file ZIP (`3f2072369868d448dd44f6f8e21deae81b2085b0167110e1cb37ee2fe64fa580`)
in sandboxed Linux Chrome for Testing `160.0.8195.19`. The disposable
profile and synthetic pages contained no student or personal data. The
test found the owned extension toolbar button and clicked it through
native X11 input. Neither tab on the same origin was granted access
before the click; only the selected tab gained access afterward.
Closing that tab and reopening the same URL did not inherit the grant.

The actual toolbar popup began blank. Pointer input scoped to that live
popup selected **Preview selection**, showing only the synthetic
selection and a link without its query or fragment. **Clear preview**
removed the result. The separate diagnostic branch did not change the
packager or extension files on `main`. This was before text export and
does not verify a toolbar download. It does not verify Windows or macOS,
publish the extension, or validate account pairing,
capture upload or the offline queue.
