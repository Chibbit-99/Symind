# Local capture drafts: privacy contract

## Verified, not activated

The [IndexedDB adapter](../../apps/web/src/capture-draft-store.ts) is dormant.
The web app, extension and service worker do not open it, and the self-deployment
Worker ZIP does not include it. Its own database stores only an explicit draft ID
and plain text, up to 32 drafts per workspace and 4,096 UTF-16 code units per draft.
It does not read or migrate planner drafts, notes, the SQLite archive, or
credentials. It has no sync, pairing, upload, or other transfer function.

The [unit tests](../../test/capture-draft-store.test.ts) exercise validation,
capacity and transactional duplicate saves, and verify that capture leaves
synthetic planner records unchanged. The [branded Chrome smoke](../../scripts/capture-draft-browser-smoke.mjs) uses
synthetic data on two loopback origins. It verifies concurrent replay, reopen,
isolation across workspaces, origins and browser contexts, and removal across
reload. These checks do not verify a production capture UI or authorize a transfer.

## What is and is not isolated

Records belong to the browser's storage context for the exact site origin
(scheme, host and port) and an explicit opaque local workspace ID. A different
browser profile, device or origin will not automatically see them. Paths on
the same origin are not separate storage boundaries. The workspace ID groups
records within IndexedDB; it is not an owner identity, credential, encryption
key, or defense against other code with access to the same-origin storage.
Signing out is not the same as deleting browser data.

## Requirements before adding a visible UI

- Open storage only after verifying sign-in and validating the workspace binding
  for that signed-in owner. Do not derive it from a token or cookie, infer it
  from a previous session, or treat a pasted UUID as sign-in. The current
  [owner session handler](../../apps/worker/src/auth.ts) does not supply that
  binding. Tell the owner where drafts are kept and what opening the same app
  at a different address or in another profile means.
- Close the active handle and clear the rendered list, editor and workspace
  selection immediately on sign-out or workspace change. Fence outstanding
  reads and writes so stale completions cannot repopulate the screen. A write
  already explicitly submitted may still finish; closing the workspace does
  not erase saved drafts.
- Make saving and deletion explicit and local. Distinguish clearing the unsaved
  editor from deleting a saved draft. Never queue or move a draft implicitly.
  Any later transfer needs separate approval of the exact data and destination.
- Replay of the same ID and text is idempotent only while the record exists.
  Deletion leaves no receipt, so a delayed save can recreate it. A future
  handoff or retry mechanism must handle that case before enabling replay.
- Clearing site data or removing the browser profile can remove the local drafts
  and other storage in that scope. It does not erase copies elsewhere or provide
  recovery. Do not present browser-data removal as a selective draft deletion.
