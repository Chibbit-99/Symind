# Chrome selection preview

This independently loadable Manifest V3 extension previews explicitly selected
visible text and overlapping links from the active HTTPS or HTTP tab. It does
not read the page when the popup opens. The **Preview selection** button uses
Chrome's temporary `activeTab` grant and isolated `scripting` access to the
top frame. It won't preview editable fields, incognito tabs, restricted browser
pages or embedded-frame selections. Web pages can update their selection;
review what the popup shows.

The preview lives only inside the open popup. **Clear preview** or closing it
discards its contents. Links are displayed as plain text, not opened. Only
selected HTTP/HTTPS anchors are included, and query strings and fragments are
removed; links containing embedded credentials are rejected. Text, links and
DOM traversal are limited. There is no background capture, host permission,
clipboard access, extension database, sync or network call.

To keep the selection locally, choose **Prepare selection text**, then
**Download selection text**. This writes a plaintext `symind-selection.txt`
containing only the visible preview text, not the separate links or page
address. Keep it private. Preparing alone doesn't save a file. Clear, a fresh
preview, or closing the popup discards the prepared link, but does not delete
copies you already downloaded. It's not a transfer into Symind or a queue.

## Clean-profile manual check

In an empty Chrome test profile, open `chrome://extensions`, turn on Developer
mode and choose **Load unpacked**. Select the checkout's `apps/extension`
directory. Use a synthetic HTTP page, not personal or school material:

1. With text and a link selected, open the Symind action. The popup should be
   empty until you click **Preview selection**.
2. The popup should show only the selected passage and the overlapping link,
   with no query or fragment. Prepare the text; nothing should download until
   you choose **Download selection text**. Verify the plaintext contains only
   the visible selection, including any Unicode and newlines, and no separate
   link or page address. Clear the preview and close it.
3. Try selecting text in a dummy input, password field, or editable article.
   No field contents should appear. Try an incognito or browser-settings tab;
   it should not be offered or should refuse the preview.
4. Reload the extension and confirm there is no previous preview.

Remove the unpacked extension and test profile after checking. This manual
check verifies the actual toolbar action and temporary browser grant; merely
opening an extension page in a tab is not equivalent.

## Automated checks

```sh
node --test test/extension-preview.test.ts
node scripts/extension-preview-browser-smoke.mjs
```

The Node tests check manifest permissions, explicit activation, stale tab races,
plain-text output and privacy guards. The optional Playwright smoke needs an
installed regular Chrome browser (or specify its Chromium executable with
`SYMIND_TEST_CHROMIUM`). It intercepts all fixture traffic and runs the exact
selection function in a fresh browser context against synthetic HTML, real
DOM ranges, fields and frames. It also tests the exact popup code, HTML, and
CSP on a synthetic page, with a stub for the already validated selection
response. It does not load the extension or grant toolbar `activeTab`; the
manual clean-profile check covers that actual popup and browser grant.
Approved offline queueing, sharing, extension ZIPs and publication are not
part of this preview.
