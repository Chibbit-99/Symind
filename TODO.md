# Symind implementation TODO

[PLAN.md](PLAN.md) defines the product and architecture. This checklist orders the work around deployable milestones.

Start with **one calendar feed → one recurring goal → one source-linked update while the computer is off**. Add an AI provider, school connectors, and browser runners after that loop works. The personal pilot targets Cloudflare Free. Every model call uses the deployment owner's BYOK provider. Default to the owner's computer for full study data and long-term history. Cloudflare D1 is a bounded working store for jobs that must run with the computer off; do not mirror the local archive or require a third database service.

## 0. Set up the project and private deployment

- [x] Create a TypeScript workspace with a static web app, Cloudflare Worker, and shared contracts. Add desktop and Chrome extension packages when those milestones begin.
- [x] Set up linting, type checking, and a test command. Add test fixtures with synthetic calendar and student data.
- [ ] Configure Wrangler for local development and the personal deployment. Serve compiled web assets alongside the Worker API.
- [ ] Create and bind D1. Add migrations for owner settings, connections, source records, goals, run history, and inbox items. Index due goals and per-source record IDs.
- [x] Implement owner sign-in and expiring sessions. Verify that an unauthenticated request cannot read owner settings, mutations reject an untrusted origin, and sign-out invalidates the session.
- [x] Require owner authorization and exact same-origin mutation checks for the shipped student-data endpoints. [Synthetic Worker/SQLite tests](test/auth.test.ts) cover anonymous reads of settings, Canvas connection, weekday goal, Inbox, Activity and Today, and deny anonymous or missing/wrong-origin Canvas save/disconnect, goal save/pause and Inbox read/unread mutations without changing stored rows. Keep the same requirement and tests for each new student-data endpoint. This verifies the app boundary, not a hosted access policy.
- [x] Define local owner authentication configuration and a separate encryption key for the private Canvas subscription URL. No live secrets are required for tests.
- [ ] Add BYOK, OAuth, Browser Run, and Web Push settings when their features ship.
- [x] Document a fresh install, migration, deployment, and smoke test on the default Worker hostname where supported. The [owner runbook](docs/engineering/owner-worker-runbook.md) separates local ZIP checks, hosted provisioning/configuration, database migrations, deployment, and both sign-in layers. Documentation only; no hosted smoke or pilot is verified.

Initial foundation: the local D1 binding applies `0001_foundation.sql` with the required planner tables and indexes. Remote D1 has not been provisioned. Access stays closed to student data until owner sign-in is implemented. CI builds and tests only; it does not deploy.

## 1. Ship the always-on planner

- [ ] Apply the [Symind UI Lab design reference](docs/design/ui-lab/README.md) to the live web app. Adapt navigation, cards, and light/dark and mobile layouts to actual planner states; retain owner sign-in, real connections, and accessible interactions. Do not ship the mock data or mock actions.
- [x] Verify keyboard jumps focus labeled Study desk sections in Chrome without adding Tab stops or network requests.

- [x] Add a browser-local Today and upcoming list with a subject filter, manual deadlines, completion, and snoozing. Keep these drafts in IndexedDB, not D1.
- [x] Edit manual deadlines in place without changing their IDs, completion, or snooze state. Verify cancel, keyboard focus, local persistence and sign-out in Chrome. Single removal checks the exact reviewed record in the current local transaction; an edit from another tab or a lock leaves it unchanged ([#145](https://github.com/Chibbit-99/Symind/pull/145)).
- [x] Save and clear one preferred study-hours window locally in the browser. Keep preferences separate from drafts and never sync them by default.
- [ ] Add full Subjects, Goals, and Activity views. Take any manual data cloud transfer through explicit owner opt-in.
  - Local groundwork only: Activity can show recent successful manual action names in this tab ([#136](https://github.com/Chibbit-99/Symind/pull/136)), and empty Subjects can focus the deadline form without overwriting unsaved text ([#137](https://github.com/Chibbit-99/Symind/pull/137)).
- [x] Preview a one-time `.ics` file locally in the browser without uploading or saving it. Verify bounded parsing, skipped entries, all-day dates, and source links with synthetic calendar tests. Clear an open or pending preview without changing the saved copy ([#87](https://github.com/Chibbit-99/Symind/pull/87)). Show valid explicit UTC event end times only in that preview; omit ambiguous ends, store no end times, and preserve both Worker parser profiles ([#113](https://github.com/Chibbit-99/Symind/pull/113)).
- [x] Add owner-only save and disconnect for one encrypted Canvas feed, restricted to an explicitly configured hosted Canvas origin. No outbound requests yet.
- [x] Implement a bounded internal Canvas reader and test synthetic snapshots for a changed deadline at unchanged UID and SEQUENCE. Keep it disconnected from runtime routes until the scheduled pipeline is ready.
- [x] Add one browser-local `.ics` import with an import timestamp, explicit save or replacement, and removal. Verify reload and sign-out without uploading the file. Confirm removal only for the copy reviewed in that tab ([#89](https://github.com/Chibbit-99/Symind/pull/89)); explicitly prefill a blank manual draft from a saved date-only deadline without saving it automatically ([#93](https://github.com/Chibbit-99/Symind/pull/93)).
  - Stale Save or Replace attempts keep the current browser-local copy and the pending preview. Review the newer copy and explicitly retry; Chrome covered same-time conflicts and tab lock ([#149](https://github.com/Chibbit-99/Symind/pull/149)).
- [x] Show a separate seven-day deadline list from the last-loaded saved .ics copy ([#97](https://github.com/Chibbit-99/Symind/pull/97)) and labeled per-day counts in the manual agenda ([#101](https://github.com/Chibbit-99/Symind/pull/101)). Unconfirmed previews, events and connected sources do not count; the saved file does not change manual plans or availability estimates.
- [ ] Read permitted iCalendar feeds beyond the single Canvas pilot. Verify local synthetic sync before using a real scheduled feed.
- [x] Keep a bounded internal Canvas snapshot in local D1 tests. Preserve the last successful data on refresh failure, but clear it on feed replacement or disconnect. Share the bounded cache projection between the cache reader and owner Today route. Synthetic tests verify unchanged authorization, response and cache query count, without a hosted rollout ([#112](https://github.com/Chibbit-99/Symind/pull/112)).
- [x] Confirm Canvas disconnect explicitly and explain retained Inbox/Activity. Verify Cancel sends no request and confirmed disconnect clears the working snapshot without deleting prior notices.
- [x] Distinguish a saved or paused Canvas goal from an actual automatic check, and show retained snapshots without a false next-sync promise.
- [x] Normalize Canvas dates and source IDs, preserve safe links, and show the bounded synced deadline snapshot in Today. Distinguish a failed or overdue check from a normal weekend gap. Disconnect clears Today while keeping prior Inbox notices.
  - Canvas Today distinguishes a failed refresh after a successful empty snapshot from one that never loaded. [Synthetic Chrome](https://github.com/Chibbit-99/Symind/actions/runs/47747563773/job/146392754524) verified recovery and clearing on connection reset, session expiry, and lock. No live feed or hosted quota was tested ([#200](https://github.com/Chibbit-99/Symind/pull/200)).
- [x] Add a school-day deadline-check template for Canvas. The owner can inspect, edit, arm, or pause the weekday schedule in an explicit time zone.
- [ ] Enable Run now and source selection beyond the first Canvas feed.
- [x] Exercise a quarter-hour Cron and Workflow dispatch in isolated local tests with durable planned occurrence IDs and duplicate suppression. Verify a local end-to-end run with synthetic feeds before enabling the production binding.
- [x] Measure and reduce the local CPU cost of Canvas snapshot normalization and projection. [Local benchmark and limits](docs/engineering/canvas-cpu.md).
- [x] Rehearse a fail-closed scheduled pilot cap with synthetic cases, including named time zones and preserved snapshots on overflow.
- [x] Prepare a separate [synthetic-only Cloudflare rehearsal](docs/engineering/synthetic-cloudflare-rehearsal.md) with no school source, no network fetch, and a disabled-by-default runtime.
- [x] Verify the exact rehearsal entry point with local Cron, Workflow, and D1 across baseline, one change, replay, and an unchanged check.
- [ ] Measure actual hosted Cron and Workflow CPU and bounded D1 usage on an owner-approved synthetic pilot before accepting live school feeds.
- [x] Verify local SQLite read paths and page bounds for Inbox and Canvas Activity. [Local query-plan results](docs/engineering/canvas-d1-budget.md) do not measure hosted D1 billing.
- [x] Wire the opt-in quarter-hour Cron handler to the Workflow and verify it locally. Cron only dispatches due goals, with stable occurrence IDs and goal/source revision fencing. Keep hosted bindings off by default.
- [x] Commit a synthetic baseline and one source-linked moved-deadline notice through the local Worker, Workflow, and D1. An unchanged or replayed run stays quiet.
- [x] Show private recent deadline notices in the Inbox, with source links, pagination, and read/unread state. Adopt UI Lab colors and cards in the signed-in web shell.
- [x] Show up to 20 recent scheduled Canvas checks in a private Activity panel, including quiet checks, without exposing raw diagnostics or connection details.
- [x] Notify once when a known Canvas due date passes between successful checks, with the source link and no inference about submission. Prefer a move over a passed-date notice for one assignment.
- [x] Flag newly observed near-term Canvas deadlines without treating known assignments entering the window as new. Keep only a bounded set of recent assignment IDs.
- [x] Flag overlapping manual study blocks on the same date in the browser-local planner. Adjacent times, deadlines, and imported calendar items are not treated as overlapping manual blocks.
- [x] Edit manual study blocks in place while preserving IDs and unsaved Add inputs. Reject invalid or stale edits; update overlap warnings and estimates only after a successful save ([#94](https://github.com/Chibbit-99/Symind/pull/94)). Explicitly copy a reviewed block to a different date with the same local clock times; preserve the original and unsaved inputs, and reject stale sources or duplicate targets ([#116](https://github.com/Chibbit-99/Symind/pull/116)).
- [x] Bound Workflow retries and stale dispatch attempts. Verify one catch-up refresh rather than a weekday backlog, duplicate suppression, pause during a fetch, all-day deadlines and daylight-saving transitions.
- [ ] **Verify the first milestone.** With the computer off, change a test deadline in the feed. Confirm the next cloud sync updates Today and publishes one item with the source link.

## 2. Add local storage, BYOK chat, memory, and study tools

- [x] Add a device-local SQLite foundation with versioned schema, revision-checked writes, and an FTS5 index. Verify Linux and Windows with synthetic notes.
- [x] Write and verify a compact, non-overwriting local SQLite backup from the companion storage module. A detached backup can be checked read-only before restoring ([#140](https://github.com/Chibbit-99/Symind/pull/140)); the check does not authenticate it or verify search.
  - [#157](https://github.com/Chibbit-99/Symind/pull/157) added a read-only check in the trial desktop preview. Electron checks on [Windows](https://github.com/Chibbit-99/Symind/actions/runs/47435890970/job/145400808873) and [Ubuntu](https://github.com/Chibbit-99/Symind/actions/runs/47435890970/job/145400808453) used an injected file chooser and verified no destination, restore, or file writes. The standalone CLI check still passed on [Windows](https://github.com/Chibbit-99/Symind/actions/runs/47435890955/job/145400808582) and [Ubuntu](https://github.com/Chibbit-99/Symind/actions/runs/47435890955/job/145400809154). This checks readability and note count, not authenticity, search, or recovery.
- [x] Verify portable local JSON export and atomic restore of notes into an empty archive, preserving IDs, timestamps, revisions and full-text search.
- [x] Recover an SQLite backup beyond the portable JSON limit into an empty archive, preserving note IDs, revisions and search on Windows and Linux.
- [x] Add local command-line backup, export, and recovery into a new file without overwrites.
- [x] Share archive actions between the CLI and future desktop host, with cancellable trusted file selection and redacted UI outcomes.
- [x] Prepare the desktop host picker adapter: choose a backup parent, create a new named child, and select separate recovery input and output files.
- [x] Add the offline archive renderer with accessible backup, export and recovery controls that are disabled without a trusted desktop bridge.
- [x] Prepare the desktop archive host guard for the bundled main-frame document and dispatch SQLite work on a local worker thread. Test rejected senders, navigation revocation, and recovery with synthetic data.
- [x] Add host-only Windows and Linux file-dialog adapters with fixed local executables, a restricted environment, and synthetic process-boundary tests.
- [x] Add a development-only archive window with synthetic data, sandboxed preload, and authenticated main-frame IPC. Keep the external runtime out of production builds.
- [x] Prototype creation, recent listing, body/title search, and reading trial notes in the offline desktop preview. Use disposable synthetic data and a separate trusted channel.
- [x] Edit trial notes in the offline preview with revision-checked saves. Show the latest version on conflict without replacing the local draft or overwriting the archive.
- [x] In the offline desktop preview, review and remove one exact saved trial-note revision. Cancel or a stale revision leaves the note untouched, and removal does not change earlier backups ([#107](https://github.com/Chibbit-99/Symind/pull/107)).
- [x] In the synthetic Windows and Linux Electron preview, verify that Chromium composition keeps focus and does not submit the create, edit or search form. A separate Enter submits ([#108](https://github.com/Chibbit-99/Symind/pull/108)). This does not test native OS IMEs or an installed build.
- [x] Browse older trial-note titles in bounded pages in the offline desktop preview. Verify keyboard navigation, explicit open, and preservation of drafts while paging ([#109](https://github.com/Chibbit-99/Symind/pull/109)).
  - Close an open trial note without changing its list, date selection, or unsaved inputs. Synthetic Windows and Ubuntu Electron runs verified keyboard focus return, cleared reader content, and no archive write ([#148](https://github.com/Chibbit-99/Symind/pull/148)).
  - In the offline trial-note preview, optionally limit text search to one selected local last-edited date. Synthetic Electron checks on [Ubuntu](https://github.com/Chibbit-99/Symind/actions/runs/47425551526/job/145364988880) and [Windows](https://github.com/Chibbit-99/Symind/actions/runs/47425551526/job/145364988217) verified that this preserves unsaved edits and leaves the archive unchanged ([#154](https://github.com/Chibbit-99/Symind/pull/154)). This does not verify packaged or durable notes.
  - Previous/Next can open a neighboring note within the displayed result list. [Ubuntu](https://github.com/Chibbit-99/Symind/actions/runs/47441003149/job/145418394326) and [Windows](https://github.com/Chibbit-99/Symind/actions/runs/47441003149/job/145418393960) Electron checks verified no wraparound, no list refresh or writes, and draft retention ([#159](https://github.com/Chibbit-99/Symind/pull/159)). This remains a trial-only feature.
- [ ] Wire and verify the packaged desktop IPC, bundled panel navigation, and OS file dialogs for export, backup and restore before enabling durable notes, chat transcripts, or flashcard libraries in the app. Keep local browser packaging separate.
- [ ] Define what leaves the device, with explicit opt-in for owner-selected data needed by an always-on goal. Sync approved records and eligible archives by stable IDs and revisions in bounded batches. Test offline edits, missed reconnection, duplicate delivery, and data removal.
- [x] Prune old, quiet Canvas run summaries in bounded batches; preserve all Inbox items and their linked runs.
- [ ] Bound D1 snapshots, recent activity, and usage counters. Keep pending approvals, unread items and necessary deduplication state intact; show stale, waiting-for-device and quota states. Verify no notes, chat transcripts, or unapproved material are copied to D1.

- [ ] Implement server-side OpenAI-compatible Chat Completions and Anthropic-compatible Messages adapters with custom HTTPS base URLs and model IDs. Bind keys to owner-approved public endpoints, keep them in Worker secrets, block private destinations and redirects, and redact prompts and secrets from logs.
- [x] Verify dormant offline provider profile parsing and bounded text-only message codecs. The [transport safety gate](docs/engineering/byok-transport-gate.md) is still a prerequisite; no provider or key is enabled.
  - Offline tests cover one explicit output cap, rejected response headers before the body is read, and exact reviewed request matching plus expiry ([#161](https://github.com/Chibbit-99/Symind/pull/161)–[#164](https://github.com/Chibbit-99/Symind/pull/164)). Reusing an older local state can still replay a proposal; atomic enforcement and real authorization are not shipped. The owner-view planner explains what a future review would show, with [Chrome verifying zero requests or database activity](https://github.com/Chibbit-99/Symind/actions/runs/47452980532/job/145459230402) ([#165](https://github.com/Chibbit-99/Symind/pull/165)). These examples do not enable setup, credentials, live inference, or a free preset.
- [ ] Verify which free-tier endpoints permit the intended student audience, region, and school-data handling. Add presets only for verified options, link current terms, pricing and quota information, and never silently fall back to paid inference. Keep the no-AI path available. No student preset is confirmed yet.
- [ ] Test both API profiles against synthetic endpoints and exercise custom URLs, redaction, missing optional capabilities, and rate limits. Make any live connection test owner-triggered, synthetic, and free of student data.
- [ ] Add chat with clear states for a missing key, provider quota, and a temporary failure. Keep scheduling, sync, and rule-based recommendations available in each state.
- [ ] Make interactive and background AI budgets separate. Default background AI to off, cap calls and output, and only generate a briefing after relevant changes.
- [ ] Let chat turn a natural-language request into a proposed goal. Show source, permissions, schedule, and allowed actions for review before enabling it.
- [ ] Add editable memory for subjects, availability, and tutoring preferences. Index approved notes and task titles with full-text search in local SQLite and pass only relevant excerpts to the model.
- [ ] In the packaged desktop editor and search, verify native Japanese IME commit does not submit or move focus; test a deliberate search after composition.
- [x] Verify literal Japanese local note search for two-character kana and three-character kanji inside sentences; benchmark the scan separately from the word index.
- [x] Add an in-tab focus timer; verify pause, resume, completion, no timer network requests, and reset on sign-out. It does not persist sessions or send notifications. After focus ends, the user can explicitly start an optional break without changing the focus duration. Neither session starts automatically ([#110](https://github.com/Chibbit-99/Symind/pull/110)).
- [x] Let the owner run a temporary manual Quick Review session with reveal and self-scoring. No saved flashcard library, persistence, or AI. Offer one opt-in retry of missed cards in memory; clear retained cards on reset, page exit, or sign-out ([#95](https://github.com/Chibbit-99/Symind/pull/95)). Optionally enter manual hints and reveal them separately from answers, including in the retry round ([#96](https://github.com/Chibbit-99/Symind/pull/96)). Hide scoring before reveal and verify the keyboard order on the next card, in retry, and at 320px ([#114](https://github.com/Chibbit-99/Symind/pull/114)). An alternate labeled editor accepts two or three manually entered questions and literal separators without changing paste mode ([#138](https://github.com/Chibbit-99/Symind/pull/138)).
  - Prepare and explicitly download only authored prompts, hints, and answers as plaintext JSON. Open the file in a clean editor and start separately; Chrome verified the local round trip without network or database access. Symind does not keep a flashcard library ([#150](https://github.com/Chibbit-99/Symind/pull/150)).
  - Edit a separate local copy and explicitly download it without changing the original or starting a quiz. [Chrome](https://github.com/Chibbit-99/Symind/actions/runs/47432202627/job/145388099481) verified that locking clears temporary edits and no HTTP or database access occurs ([#156](https://github.com/Chibbit-99/Symind/pull/156)).
  - Choose an inclusive numbered range from a local Quick Review file before starting; the default is all cards. [Offline Chrome at 320px](https://github.com/Chibbit-99/Symind/actions/runs/47726223347/job/146325004000) verified keyboard selection, file replacement and lock guards, and no HTTP or browser database access ([#196](https://github.com/Chibbit-99/Symind/pull/196)).
- [x] Show a read-only seven-day manual agenda using local deadlines and study blocks. Verify local date rollover and clearing on sign-out. Show unallocated preferred wall-clock minutes from local blocks, not connected-calendar availability ([#92](https://github.com/Chibbit-99/Symind/pull/92)).
  - Copy only the chosen agenda date into a blank manual study-block form. Creating the block still requires Add. [Offline Chrome keyboard checks](https://github.com/Chibbit-99/Symind/actions/runs/47727486096/job/146328991950) verified draft and stale-selection guards with no HTTP or browser database access ([#197](https://github.com/Chibbit-99/Symind/pull/197)).
- [x] Show last-loaded browser-local counts against the existing manual-deadline and study-block caps. No cloud usage measurement ([#91](https://github.com/Chibbit-99/Symind/pull/91)).
- [x] Review and explicitly remove selected-subject or all-subject completed manual deadlines in browser storage, without touching active or unreviewed records. A stale reviewed batch is rejected atomically ([#98](https://github.com/Chibbit-99/Symind/pull/98)).
- [x] Prepare and download a bounded plaintext manual planner JSON copy ([#99](https://github.com/Chibbit-99/Symind/pull/99)), inspect an original copy in a separate read-only step ([#100](https://github.com/Chibbit-99/Symind/pull/100)), and separately confirm an atomic restore into a browser planner with no existing manual planner keys ([#104](https://github.com/Chibbit-99/Symind/pull/104)). This is browser-local only, with no merge, overwrite, sync, or desktop archive restore.
- [x] Suggest a local study slot from preferred hours and manual blocks, including daylight-saving transitions. Do not create a block or send data.
- [x] Preview up to three prep sessions for one manual deadline from last-loaded preferred hours and manual blocks. Use at most one per local day, before the due date and within the next seven dates; show any shortfall and save nothing ([#102](https://github.com/Chibbit-99/Symind/pull/102)).
- [x] Preview a local study week for one to five selected manual deadlines. Suggest at most one nonoverlapping session per deadline, earliest due first and strictly before its due date; explain shortfalls. Verify zero database operations or requests during preview, without saving or claiming calendar availability ([#117](https://github.com/Chibbit-99/Symind/pull/117)). Optionally skip one unavailable date for this preview only; a changed choice invalidates the existing review ([#139](https://github.com/Chibbit-99/Symind/pull/139)).
  - Choose which fitted weekly suggestions to keep without changing their times. [Offline Chrome at 320px](https://github.com/Chibbit-99/Symind/actions/runs/47757093471/job/146422816844) verified no HTTP or database access before confirmation, one browser-local transaction for only the reviewed sessions, and review clearing on lock ([#202](https://github.com/Chibbit-99/Symind/pull/202)).
- [x] Suggest one next study action from already-loaded manual deadlines and study blocks. Verify overlap handling, no network requests, and clearing on sign-out.
- [x] Summarize already-loaded manual deadlines by subject. Verify existing filtering, rollover, unavailable storage and sign-out clearing; connected Subjects remain open. Review an explicit rename of a named browser-local manual subject; keep IDs and deadline state and reject stale changes or a destination subject already in use ([#115](https://github.com/Chibbit-99/Symind/pull/115)).
- [ ] Implement hint-first tutoring and short practice sets. Save generated material and build review from saved flashcards.
- [x] Add public web app installation metadata and icons. Verify the extracted Worker ZIP and Chrome-reported eligibility; this is not a native installation test.
- [x] Provide a public, no-cache offline home fallback after the first successful visit. Verify the owner API stays network-only and local drafts return on reconnect. Verify edits in an already-open signed-in tab while offline remain local and reappear after reconnect; offline reload stays public ([#88](https://github.com/Chibbit-99/Symind/pull/88)).
- [ ] Verify native installation and standalone launch on supported browsers and platforms.
- [x] Build the isolated local IndexedDB capture draft adapter. Real Chrome verified replay, reload, workspace/origin/profile separation, and deletion; the adapter remains dormant in the app.
- [ ] Connect local capture to a verified owner workspace, then add separately approved, idempotent transfer and a pending-sync state. Do not mirror the private archive. See the [local storage privacy contract](docs/engineering/local-capture-drafts.md).
- [ ] **Verify AI fallback.** Revoke a test key or exhaust a test budget. Check that source sync, reminders, offline drafts, and saved study material remain usable.

Engineering note: the [offline release-bundle verifier](docs/engineering/release-bundle-verification.md) matched supplied SHA-256 receipts against five synthetic files ([#90](https://github.com/Chibbit-99/Symind/pull/90)). This verifies digest matching only, not artifact acceptance, provenance, or publication.

Local calendar export: review and download up to ten selected manual deadlines as an `.ics` ([#135](https://github.com/Chibbit-99/Symind/pull/135)). It creates all-day events if separately imported by the owner; it does not write to a calendar or restore deadlines.

## 3. Connect school accounts and approve external actions

- [ ] Define a common connector contract for scoped reads, freshness, source references, and errors. Keep permissions separate from tool names and model output.
- [ ] Add Google Calendar with read-only scopes first. Validate OAuth callbacks, store encrypted refresh tokens, support reconnect and disconnect, and persist incremental sync tokens after all pages are processed.
- [ ] Add student-scoped Google Classroom reads for assignment titles, due dates, courses, and source links. Confirm a scheduled read with a test school account. Show feed, import, or capture options when OAuth is unavailable.
- [ ] Add a weekly study plan based on connected deadlines, calendar availability, and preferred study hours. Keep recommendations in-app until the owner approves an external action.
- [ ] Add opt-in writes to a dedicated study calendar. Show the exact event details, calendar, and approval expiry. Revalidate permission and source data at execution time.
- [ ] Track an action ID and the provider outcome for each write. Reconcile uncertain outcomes before retrying, and expire proposals that no longer match current data.
- [ ] Add opt-in Web Push with quiet hours and neutral lock-screen text. Use the inbox item as the authoritative record and remove expired push subscriptions.
- [ ] **Verify connected actions.** Test an expired approval, a revoked connector, and a retry after an uncertain calendar response. Confirm at most one approved event and one alert per test change.

## 4. Add cloud browsing, local fallback, and tab capture

- [ ] Add the Browser Run binding and a bounded, read-only Playwright runner for approved sites. Use connector or HTTP reads first where available.
- [x] Define a [shared browser job contract](docs/engineering/browser-job-contract.md) for objective, starting URL, allowed sites and actions, time limit, checkpoint, status, and source-linked result. The passive v1 parser keeps page content separate from permissions and validates bounded synthetic records; it neither runs a browser nor enforces runtime approval.
- [ ] Add visible run status, stop controls, and short-lived Live View handoff for the authenticated owner. Pause at sign-in or consent and permit human takeover.
- [ ] Meter cloud browser time and close sessions promptly. Use the plan's eight-minute soft budget as an initial setting. Distinguish a daily cap from transient rate limiting.
- [ ] Build the Windows and Linux desktop companion with a visible local Chromium window through Playwright. Add pause, stop, takeover, and a separate profile that keeps sign-ins on the device.
- [ ] Pair the desktop app with a revocable, narrowly scoped credential. Claim jobs over outbound HTTPS, renew time-limited claims, and reject late results from superseded claims.
- [ ] Offer **Continue on this computer** when the cloud budget is exhausted. Support per-site opt-in for eligible read-only jobs. If the companion is offline, show **Waiting for your computer** and retry when a runner is available and the job is still current.
- [ ] Resume from a safe URL and confirmed progress in a fresh local session. Ask for review when the previous run may already have produced an external effect.
- [ ] Ship an independently installable Chrome extension using user-initiated tab access. Preview selected text and links before syncing, and queue approved captures offline.
- [ ] **Verify the handoff.** Force budget exhaustion, complete a read-only task in the mini browser, and verify zero cloud browser sessions were used for the fallback. Repeat with the computer off and then reconnected. Test cloud takeover and confirm credentials, session cookies, and Live View links stay outside model inputs and logs.

Engineering note: the synthetic extension DOM/privacy smoke uses one bounded 40-second branded Chrome startup and logs startup elapsed time and the ready runtime version ([#103](https://github.com/Chibbit-99/Symind/pull/103)). This is not an actual extension toolbar grant test.

## 5. Validate the free-tier pilot

- [ ] Add a usage view for Worker runs, Workflow steps, connector requests, browser minutes, and AI calls. Show which limit or authorization caused a delayed job.
- [ ] Measure current quotas in the target accounts. Start with a 15-minute schedule check, four timed syncs per source per day, one optional background AI briefing per day, and one active browser job.
- [ ] Keep the static shell and drafts usable through backend limits. Back off on connector errors, show stale data, and defer eligible browser jobs. Show hosting, third-party connector, and BYOK costs separately.
  - The Worker badge has a separate, public-only manual recheck; it preserves dirty drafts, does not reauthenticate the owner, and ignores timed-out or superseded replies ([#143](https://github.com/Chibbit-99/Symind/pull/143), [#144](https://github.com/Chibbit-99/Symind/pull/144)).
- [ ] Let the owner pause monitoring, clear memory, remove imported data, revoke paired devices, and disconnect sources. Verify the effect on queued work and explain any retained activity.
- [x] Lock this tab and clear private views immediately at a sign-out attempt; verify failed/stale responses cannot reopen the view. Confirm server revocation separately.
- [x] Let the owner explicitly lock private presentation in the current tab even while offline, clearing unsaved inputs without requests or deleting saved data. The session and other tabs remain unchanged; reload may reopen private views. Verify that later responses and reconnect do not reopen the live locked tab ([#105](https://github.com/Chibbit-99/Symind/pull/105)).
- [ ] Document personal deployment, update, rollback, and recovery steps. Include optional setup guides for connector credentials, Web Push, Browser Run, the desktop companion, and the extension.
- [ ] Verify the storage split using synthetic data: with the computer off, a cloud calendar goal still publishes once and local-only content is unavailable. Reconnect, confirm the same records transfer no more than once, and check that the D1 working set stays inside its configured bounds.
- [ ] Run a week-long pilot with synthetic or personal test data. Confirm scheduled work while devices are off, connector and model caps, duplicate suppression, and acceptable cloud quota usage before widening access.

## Release packaging and distribution

- [x] Resolve a stable per-user archive path outside the versioned application payload and test it with synthetic AppImage launch environments.
- [x] Verify two separately staged Windows/Linux executable versions reopen the same disposable archive, preserve search, and recover a backup. Record runtime and app bytes separately. This does not verify installation, true AppImage mounting, or interactive dialogs.
- [x] Exercise disposable unsigned Windows x64 test installers and Ubuntu amd64 DEB install, upgrade, launch, restore, and removal in non-publishing CI. Verify the archived app bytes/version and confirm uninstall leaves synthetic original/recovery data unchanged.
- [x] Build two test-only versioned x64 Type 2 AppImages in Ubuntu CI and verify extract-and-run retains the marked synthetic archive and search. Attempt a separate non-root read-only FUSE mount only if a probe proves support; report blocked mounts separately.
- [x] Verify two real synthetic `.deb` versions on Debian 13 amd64: isolated install, upgrade, payload and sandbox mode checks, and purge. [Record the exact receipts](docs/engineering/desktop-debian-package-acceptance.md); native Debian launch and recovery remain open.
- [x] Log verified SHA-256 receipts for the exact Windows installers, Debian packages, and AppImages that passed test acceptance. No production release assets were published.
- [x] Verify actual non-root read-only FUSE-mounted AppImage archive continuity for both test versions on the hosted Ubuntu runner; extract-and-run passed independently. Physical Linux desktop and production packaging acceptance remain open.
- [x] Exercise cancellation and saving from the real parented GTK export chooser in the staged Ubuntu CI app with a disposable archive, not an injected file selection.
- [x] Supply a guarded operator-run Windows staged chooser harness and explicit synthetic cancellation/save receipts. Automated hosted Windows button control is not the acceptance gate.
- [ ] Run the real staged Windows export chooser interactively and record its successful cancellation/save receipts. The existence of the harness is not verification.
- [x] Exercise cancellation and accepting a pre-created synthetic destination in the real staged GTK backup folder chooser; verify one searchable dated SQLite backup and unchanged source bytes on hosted Ubuntu.
- [x] Exercise the real staged GTK SQLite recovery Open and Save choosers on hosted Ubuntu. Verify the exact synthetic note and search in a new archive and unchanged source backup and current archive.
- [ ] Verify native JSON restore chooser coverage, Windows installed dialogs, portal/KDE environments, and hands-on installed desktop acceptance. Keep durable local notes gated.
- [ ] Produce versioned Windows x64 installers, Linux x64 AppImages and Debian packages. Test Windows installation and upgrade, Debian and Ubuntu package installation, AppImage launch, local database preservation, and backup recovery into a fresh installed profile. Test two actual versioned AppImage filenames with the same archive, record normal mounted launch separately from extract-and-run, and verify the note and search result. Test the real Windows desktop installer in addition to Windows CI.
- [x] Build the [self-deployment Worker ZIP](docs/engineering/worker-zip.md) with compiled assets, D1 migrations, a sanitized template and setup instructions. Verify the extracted ZIP in local Wrangler with synthetic data; cloud setup and publication remain separate.
- [x] Verify a packaged local D1 migration and separate pre-upgrade checkpoint recovery using synthetic data. The [owner runbook](docs/engineering/owner-worker-runbook.md) distinguishes code rollback from hosted D1 recovery; hosted setup is not verified.
- [x] Build and independently extract the [Chrome selection preview ZIP](docs/engineering/extension-zip.md), with `manifest.json` at the archive root. No Chrome Web Store publishing.
- [ ] Load the extracted ZIP into a fresh Chrome profile as an unpacked extension and verify the actual toolbar action and temporary tab permission with synthetic content.
- [ ] Add a GitHub Actions release workflow with a deliberate owner-approved version gate. Publish the verified desktop packages, Worker ZIP, extension ZIP, and SHA-256 checksums under **GitHub Releases**, not only as CI artifacts or a tag. Do not publish anything on normal pushes/PRs, and never deploy the Worker from the workflow.

## Later, after the personal pilot

- [ ] Add selected-file Google Drive access if usage warrants it. Confirm OAuth scope, verification, and cost implications before expanding.
- [ ] Add approved RSS/Atom feeds and public-page monitoring with conditional fetches and source-linked changes.
- [ ] Evaluate Teams for Education through delegated Microsoft Graph access with a test school account.
- [ ] Add explicitly approved remote MCP adapters behind the existing permission, approval, and budget rules.
- [ ] Evaluate shared-school deployment requirements separately, including tenant isolation, access control, retention, and operating cost.
