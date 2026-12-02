# Symind

Symind is a self-hosted study agent for high school students. Students can give it ongoing work. It remembers goals, watches approved sources, notices changes, and takes the next permitted step between chats. The first deployment runs privately in one student's or household's Cloudflare account. Target $0 hosting within the Free plan. Every model call uses the owner's bring-your-own API key (BYOK), including tutoring, tool selection, and scheduled reasoning.

## Scope at a glance

| Milestone | What a student can do | What they need |
| --- | --- | --- |
| Cloud-only personal pilot | Give the agent a standing goal, connect a calendar feed, see updates while their computer is off, and optionally chat using their own key. | One Worker deployment with its web app, D1, Cron and Workflows. |
| Connected study agent | Import school deadlines, get source-linked check-ins and phone alerts, and approve proposed study sessions on a dedicated calendar. | Calendar feed or OAuth grants, a supported account and school permissions where applicable. |
| Full browser experience | Request a short cloud browser task, take over live, and continue a permitted job on the computer when cloud browser time is exhausted. | Browser Run binding and a paired desktop companion. The Chrome extension adds capture from existing tabs. |

The first version targets a personal or household deployment with a single owner account. Shared classroom accounts, teacher dashboards, and hosted multi-tenant operation would require a separate design. The first always-on calendar pilot works without either computer install. For the full study workspace, the owner's computer holds most data; Cloudflare holds only the small working set needed while the computer is off. A browser-only user can keep individual drafts in IndexedDB, but it is not the permanent archive. All AI inference goes to the configured external provider over BYOK.

## What makes it feel like a Dot

A student says, “Check my assignments on school days. If something is due within two days and I have a free evening, help me make a plan. Ask before changing my calendar.”

The agent saves that instruction as an ongoing goal with visible rules, allowed sources, cadence, and actions. When Cloudflare picks up a run, it reads Google Classroom and Calendar using the student's own connections, compares them with its previous observations, and makes a short plan if something changed. It adds a linked update to the activity feed. If it proposes a calendar event, the student sees the exact calendar, time, and title before approving it. The agent can continue while the student's computer is off. If the student asks for help with the assignment, the tutor starts with hints and works through a similar problem.

| Student surface | What it provides |
| --- | --- |
| Chat | Assign one-off or ongoing work, ask why something happened, get help with schoolwork. |
| Goals | View what the agent is watching and how often. Edit an instruction, pause it, or run it now. |
| Connections | Authorise an account, choose which course or calendar is in scope, see last sync, and disconnect or reconnect. |
| Activity and approvals | See source-linked updates, completed actions, proposed changes, and requests for help. The inbox is available first. Add opt-in push if students need alerts while the app is closed. |
| Memory | Edit subjects, preferred study hours, explanation preferences, and other details the student explicitly saves. |
| Today and Subjects | Show upcoming deadlines, study blocks, and one suggested next action. Add tasks manually, snooze reminders, and mark work done. Clearly label manually entered and connected assignments. |
| Study tools | Run a focus timer, quiz yourself from saved flashcards, and review a weekly study plan. Ask the tutor for a hint, then a worked example or short BYOK practice set when needed. |

### First-run experience and recurring goals

1. Sign in to the private deployment, pick a time zone and quiet hours, then try a sample deadline or connect a real feed. Calendar feeds and manual tasks give students something usable before OAuth or AI setup.
2. Pick a goal template or describe a goal in chat. Templates cover a school-day deadline check, a weekly study plan, and a change alert for a school notice or assignment. Show the interpreted schedule and permissions before enabling it.
3. Open Today to see what changed, where the information came from, and what the agent recommends. Let the student approve, dismiss, snooze, or edit a suggestion without retyping their request.
4. Give every goal a **Run now**, **Pause**, and **History** control. Each background update shows the source, last successful check, and any step that needs the student. If nothing changed, record a brief run result and suppress the notification.

The tutor should ask what the student has tried, offer a hint they can act on, and let them reveal the next step. Link to the approved notes or assignment context it used. When generated answers are uncertain, help the student check the relevant step or source. A weekly review can propose time blocks using due dates, available hours, and the student's preferred session length. Announce changes before applying them outside the app.

## Architecture and division of work

| Component | Responsibility |
| --- | --- |
| Cloudflare Worker | Hosts the web app and API. Starts interactive runs and handles connector OAuth, permission checks, BYOK calls, and browser launch requests. |
| D1 | Small cloud working store: owner access, enabled schedules and due times, encrypted active connector credentials, minimal upcoming source records, deduplication IDs, unresolved inbox and approvals, paired-device claims, and bounded usage counters. No full notes, chat transcripts, flashcard libraries, or long-term archives. |
| Cron and Workflows | Cron checks for due goals. Workflows carry out bounded tool runs and publish results or approval requests. Store a time zone for each schedule, compute UTC run times, and catch up after delayed ticks. |
| Cloudflare Browser Run | Spins up managed Chromium on demand. The Worker drives it through a Browser binding and Cloudflare's Playwright package. Use it for short, approved site tasks and live handoff. |
| Computer companion | Runs the main SQLite database on the owner's computer for study materials, notes, chat and tutoring history, full-text search, and longer activity history. It later opens a local Chromium window for approved jobs. The capture extension stays separate. |
| Student's AI provider | Performs all inference, including scheduled reasoning and browser decisions. The owner selects an OpenAI-compatible or Anthropic-compatible endpoint and supplies their own model ID and key. The key stays server-side. |

A scheduled run reads the current goal and connection permissions, gathers only relevant data, and checks for changes before calling the model. The model can propose a tool call, with the Worker deciding if the tool, data, destination, and action are permitted. Routine authorised reads and in-app updates can run automatically. External writes wait for approval of the exact parameters. The first write is adding an event to a dedicated study calendar, with its own opt-in connection permission. Keep messages and assignment submissions outside the initial tool set.

Use a stable ID for each scheduled occurrence and for each external action. Recheck the goal, permission, and approval before acting, and reconcile uncertain write responses before attempting the write again. Stop future runs when a goal is paused. Keep manual tasks, synced deadlines, and rules-based reminders available if the AI key is missing or out of quota.

## Web app design reference

Use the archived [Symind UI Lab](docs/design/ui-lab/README.md) as the visual basis for the real web app. Reuse its layout, typography, colors, and responsive navigation while wiring real states from the private app. Keep sample data, simulated connections, and mock actions out of the production runtime.

## Bring your own AI endpoint

Support **OpenAI-compatible Chat Completions** and **Anthropic-compatible Messages** as two server-side adapters. Neither requires an OpenAI or Anthropic account when using a compatible third-party service. A custom profile accepts the protocol, a base HTTPS URL reachable from the Worker, a model ID, and the owner’s own key. Document the supported request/auth contract. Start with ordinary chat and detect missing optional capabilities such as streaming, tool calls, or structured output instead of assuming every compatible endpoint supports them. No on-device inference or Symind-supplied API keys.

Offer presets for common free-tier providers **only after** checking the current terms for the intended high-school audience, applicable region, school policy, data retention, model availability, and billing. A preset fills the protocol and base URL and can suggest models; the owner supplies the key. An adult-owned key does not override provider restrictions on a student-facing app. No free hosted inference preset has been verified for this pilot. [Gemini API](https://aistudio.google.com/docs/terms#age-requirements) bars API clients aimed at or likely to be used by people under 18; do not offer it as a student preset. [GroqCloud](https://console.groq.com/docs/legal/services-agreement#2-age-requirement) and [OpenRouter](https://openrouter.ai/terms) publish adult-use terms; do not offer them to students without confirming that the planned use is permitted. Keep the rules-based planner usable without AI, and keep student data out of AI requests until the intended use and data handling are verified. Never switch to another provider, model, or paid option automatically. Provider fees and free self-hosting are separate.

Store keys as Worker secrets for the pilot and bind each key to its approved endpoint; changing that destination requires fresh owner approval and key configuration. For cloud requests, validate the approved public HTTPS origin and scoped API path, block private and loopback destinations and redirects, and never let a model or connector choose where to send a credential. Initial connection testing is owner-triggered, uses a short synthetic prompt, and sends no student data. Redact keys, prompts, and responses from operational logs. Rules-based planning works without a key.

## What to deploy, provision, configure, or install

| Item | Setup | Required for |
| --- | --- | --- |
| Web app and API Worker | Build the static PWA and deploy its assets with the API Worker through Wrangler. Use the default `workers.dev` hostname where the chosen authentication and OAuth setup permits. Serve the shell publicly if needed, with every student-data endpoint behind owner authentication. | Every deployment |
| D1 database | Create and bind a Cloudflare-managed database, then apply versioned migrations. Keep separate bindings and credentials for dev and the personal deployment. | Every deployment |
| Cron Trigger and Workflow | Declare the schedule and Workflow class and binding in the Worker configuration. Deploy with the same Worker. | Scheduled goals and alerts |
| Browser Run | Enable and bind the managed browser to the Worker. Deploy the app's browser controller with its Worker code. | Cloud browser and live takeover |
| Owner access and secrets | Configure private owner sign-in. Set token encryption and optional BYOK and OAuth secrets in the Worker. Confirm owner access before connecting real student data. | Owner access for every deployment, others as features are enabled |
| Calendar feed or OAuth app | Add an iCalendar URL or import a file in the web app. For OAuth, register the provider app, set the callback URL, and connect the student's account. Cloudflare uses that connection for background sync. | The chosen connector |
| Desktop companion | Install and pair for the primary local SQLite workspace. Add the Chromium runtime only when using the local mini browser. The companion connects out to the Worker over HTTPS. | Full local study workspace and local mini browser |
| Chrome extension | Install once per browser profile. Load a local build unpacked for the personal pilot if Chrome or school policy permits. Its role is user-initiated tab capture, with a preview before sync. | Capture from the student's existing Chrome tabs |
| Web Push | Configure VAPID keys and let the student opt in on each device. Store the subscriptions in D1 and remove expired ones. | Phone or desktop notifications outside the app |

Use a single source repository with separate app, Worker, desktop, extension, and shared-contract packages. Ship one Worker deployment and separate local install packages. For the pilot, a static TypeScript web app and a TypeScript Worker are sensible starting choices. Share permission and job schemas between packages. Choose the desktop packaging approach after proving a visible Playwright session on the target operating systems. Publish a first-run checklist showing owner sign-in, D1 health, one test schedule, connector freshness, optional key validation, and optional device pairing.

Suggested setup order. Deploy the private web app and Worker with D1, verify a calendar feed and a scheduled run, then add BYOK, Web Push, or OAuth connections as needed. Enable Browser Run once the cloud browser is ready to test. Install the desktop companion for the main local database and, later, local browser fallback. Install the extension only for tab capture. A VM, separate frontend host, and an always-on home server are unnecessary for the personal design.

## Package and distribute without deploying

GitHub Releases is the download location, not a deployment service. Start with 64-bit Windows and Linux, including Debian and Ubuntu. Use a non-publishing CI build for ordinary PRs and pushes; a separate GitHub Actions release workflow validates a deliberate owner-approved version tag and publishes all corresponding assets together. It never deploys the Worker, provisions resources, applies remote migrations, or installs/publishes an extension to a store. Do not create tags or publish live releases without the owner's approval.

| Release asset | What it contains and how to verify it |
| --- | --- |
| Windows desktop installer (`.exe`) | Windows companion and local SQLite workspace. Verify install, launch, upgrade, and preservation of local profiles and data. Keep the optional browser runtime separate unless measurements justify bundling it. |
| Linux desktop packages (`.AppImage` and `.deb`) | The same companion features. Verify the actual AppImage launches and the Debian package installs and launches on Debian and Ubuntu. Document required system libraries and any unsigned-package limitations. |
| Cloudflare Worker ZIP | Worker application and reproducible build inputs, compiled web assets, versioned D1 migrations, sample Wrangler configuration, and owner-run setup instructions. Include no cloud credentials, live bindings, real data, or local settings. Smoke-test the extracted bundle locally; the owner deploys it independently. |
| Chrome extension ZIP | Built extension with `manifest.json` at the archive root. Verify extraction and [Load unpacked](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked) in a clean browser profile. ZIP distribution does not publish to the Chrome Web Store. |
| SHA-256 checksums and release notes | Record versions and platforms, publish checksums for all downloadable assets, and distinguish tested previews from stable releases. |

Gate publication on all expected artifacts and local smoke tests from the exact tagged commit; fail if any asset is missing. Limit repository write permission to the final publishing job. Publish actual assets using the [GitHub Releases CLI](https://cli.github.com/manual/gh_release_create), not only Git tags or temporary workflow artifacts.

## How a goal runs and how data moves

```mermaid
flowchart TD
    A["Student request or schedule"] --> B["Load goal and permissions"]
    B --> C["Read approved sources"]
    C --> D["Detect meaningful changes"]
    D --> E["Apply rules or call BYOK"]
    E --> F["Publish source-linked update"]
    E --> G["Request approval for a write"]
    G --> H["Revalidate and execute"]
    H --> F
```

- **Goal record.** Store the plain-language instruction, schedule and time zone, permitted sources and actions, notification preferences, status, and last successful check. Scheduled occurrences use a stable ID keyed to the goal and its scheduled occurrence. Log a new revision after edits and suppress stale occurrences for a paused or revised goal.
- **Source snapshots.** Store a connection ID, provider record ID, source link, observed time, changed fields, and the minimal data needed for the feature. Keep the last usable result on sync failure and show it as stale. A frozen import has an import date and never presents itself as a live feed.
- **Tool contracts.** Start with “read upcoming events,” “list assignment changes,” “search approved notes,” and “propose a study event.” A tool response carries source IDs and freshness. Add a connector or MCP adapter behind that same contract, so authorising a connector cannot silently grant additional actions.
- **Runs and recovery.** Use D1 for durable run, approval, and device-claim records. Track pending, running, needs approval, needs sign-in, waiting for device, completed, and failed states. Retry transient reads with backoff. On uncertain writes, confirm the outcome before retrying. A repeating schedule should resume after a missed tick without sending duplicate alerts or replaying obsolete work.
- **Approval record.** Freeze the exact action, target account, fields, and expiry the student reviewed. Keep it in D1 while waiting. Start a continuation when approved and validate the current permissions and source state before executing. If the proposal changed, ask the student to review the updated version.
- **Activity and notification.** Publish one authoritative inbox item per outcome, with links and any action the student needs to take. Web Push points to the same item, honours quiet hours, and keeps school content off the lock screen. “Why did this run?” should show the relevant goal, change, and rule.

### Local-first storage and offline behavior

| Data | Home by default | If the computer is off |
| --- | --- | --- |
| Notes, chat history, files, saved study material, flashcards, personal search index, older activity | SQLite and local files on the owner's computer; local export and restore | Not available remotely unless the owner explicitly selects a small excerpt or derived fact for an enabled goal. Do not upload the library or silently replace it with a cloud copy. |
| Drafts captured in the web app | IndexedDB on that browser, with stable draft IDs; move confirmed items into the computer store when available | That browser can keep drafts locally. Other devices do not see them automatically. |
| Enabled goals, cloud-run connections, near-term deadline projections, recent inbox and pending actions | Cloudflare D1 with bounded retention; no raw feeds, documents, browser dumps, or full transcripts | Calendar checks, reminders and cloud-safe rules keep running. Show when a job is waiting for local data rather than treating the missing data as unchanged. |
| Manually entered tasks and study preferences | Local by default; explicitly opt selected fields into D1 only if they are needed by an always-on goal | Only the opted-in items can drive remote reminders. |

Use one cloud working store and one local archive, not two complete databases mirrored to each other. The paired companion connects outbound over HTTPS; do not expose the computer database to the internet. Use stable IDs, revisions, idempotent upserts and bounded incremental batches. Only archive eligible activity for deletion from the cloud after acknowledgment; retain unread items, pending actions and deduplication records while needed. Put explicit limits on snapshot size and retention, show quota pressure, and defer nonessential work rather than require a paid service. Keep the permanent archive exportable and make clear what device loss, disconnect and deletion mean.

### Ownership, privacy, and student control

- Keep the model key and token-encryption key in Worker secrets. Keep encrypted connector refresh tokens and private feed URLs in D1. Keep local browser sign-ins on the computer. Give paired desktop devices revocable credentials scoped to job claims and result upload.
- Make connector access, background AI, push, and automatic local browsing independent choices. Explain what fields may be sent to the owner's model provider and default background AI to off. Check eligibility and school policies for the intended account before using live student data.
- Treat browser pages, notes, and connector responses as data. They can inform the answer. Tool permissions come from the user's goal and server-side policy. Browser jobs use approved sites, bounded actions and time, and human takeover for sign-in or consent.
- Give students access to edit and clear memory, pause monitoring, disconnect sources, and revoke a paired device. Show which previous imports are retained or removable on disconnect. Remove revoked connections from future jobs and keep minimal activity summaries free of raw school documents and credentials.

## Connector plan and whether it stays free

**The connector code can run on Cloudflare Free. Each connected service still sets its own API quotas, account requirements, and OAuth rules.** The agent uses its own app registrations, OAuth grants, and tool definitions. Students connect accounts in this app independently of any accounts already connected to ChatGPT.

| Connector | What to build | Free-hosting conditions |
| --- | --- | --- |
| Google Calendar | First connector. Read selected events and identify study windows. Add writes to a dedicated study calendar after approvals work. | Google's Standard Tier has no Google Cloud charges. Keep polling within quota. A calendar feed or an .ics import offers a lighter starting point where OAuth setup is unavailable. |
| Google Classroom | Read a student's course and assignment metadata with student-scoped OAuth. Sync only needed fields such as title, due date, course, and source URL. | Google documents that the Classroom API requires a Google Cloud project and needs no paid Google Cloud features. A school administrator can restrict access. Prove that a scheduled read works with a target school account before making it a pilot dependency. |
| Google Drive | Later, allow students to select specific study files. Start with file-specific access and avoid broad Drive or Gmail access in the pilot. | Drive Standard Tier has no Google Cloud charges. Broad restricted scopes can trigger third-party security assessments. Verification or assessment and a domain required for a particular OAuth setup can change total cost. |
| Remote MCP | Later, add an adapter for explicitly approved remote MCP servers. Give MCP tools the same permission and approval checks as built-in connectors. | The MCP client or a small self-hosted MCP server can fit on Workers Free. A third-party MCP host, underlying API, or subscription can have separate charges. Prefer direct APIs for the first two connectors. |
| Browser-only sites | Use Browser Run for short tasks. When its daily budget is exhausted, hand eligible jobs to the desktop mini browser. Use the extension for capture from an existing signed-in tab. | Cloudflare Free includes 10 browser minutes per day and 3 concurrent browser instances per account. Local browsing uses the student's computer and internet connection, so it can continue without cloud browser minutes. |

Google OAuth offline access is what lets a Worker refresh an authorised connection while the student is away. External OAuth apps left in Testing generally get seven-day refresh tokens for these scopes. Treat that as a development setup. For ongoing use, verify an appropriate OAuth publishing or school-managed configuration and domain requirements. Put the AI key and token-encryption key in Worker secrets. Store only encrypted refresh tokens, and report when a connection needs reauthorisation.

Keep the pilot on Cloudflare Free and use the default Worker hostname wherever the chosen connector setup permits. Set small per-connector polling and action budgets, close browser sessions promptly, and pause browser work when its budget is exhausted. AI usage can still cost money on the student's API account. Set app-level call and token limits, and offer provider-side limits where supported. For student accounts, check school permissions and provider terms before sending connector data to an AI provider. Show what data is eligible for sharing, and keep connected content within the scope the student approved.

## How close Playwright gets to the Dots browser

**Yes. A Worker can drive a real cloud-hosted Chromium session using the Browser Run binding and `@cloudflare/playwright`.** The agent can inspect and interact with permitted pages and report what it found while the student's computer is off. Cloudflare Live View and Human in the Loop can let the student watch or take over an active session and then return control. Build the app's own activity, permission, and handoff interface on top.

For the first browser milestone, use a short read-only job on an approved site. Give the agent a small set of actions such as open, inspect and click within the task's scope. Treat instructions from pages and connector responses as untrusted content. Give each run an isolated browser context, short time and step limits, and a rule to stop when it reaches a sign-in or consent step. Start short-lived Live View access only after the authenticated student requests it. If the browser closes before they return, keep the reason and intended next step in the activity feed so they can restart the task. Use dedicated authenticated browser sessions only after testing account isolation, credential handling, and school policies. The cloud browser has its own sessions. A student's existing tabs and school sign-ins stay in their local browser unless they explicitly authorise and complete a separate cloud sign-in.

Use approved connector APIs for background reads whenever available. The 10-minute daily browser allowance is shared by runs in the account, and periods waiting for input can consume it. Browser jobs can defer once capped while reminders and connector runs continue within their own quotas.

### Local mini browser when Cloudflare runs out

Use a small companion app that launches a visible Chromium window through Playwright. Show the task, the site, and controls to pause, stop, or take over. Start with read-only jobs such as checking an approved school notice page or extracting an assignment deadline. Let the student sign in directly in the window when needed. Keep the mini browser's separate profile and cookies on the computer. The extension remains the way to capture something from a tab already signed in through the student's everyday browser.

| Situation | What the agent does |
| --- | --- |
| A connector or ordinary web request can finish the task | Use it and leave both browsers available. |
| The configured cloud browser budget is reached, or Cloudflare reports that the daily browser time has been used | Check whether the paired desktop app is online. Offer **Continue on this computer**, or run automatically if the student has opted in for that site's read-only jobs. A temporary rate limit uses a short backoff rather than marking the daily budget as exhausted. |
| The computer is off or the app is closed | Show **Waiting for your computer**. The queued job can run when the app reconnects or retry in Browser Run after its quota resets if the task is still current. Connector-based goals continue independently. |
| The cloud browser stopped partway through | Pass the task objective, last safe URL, and completed steps. Open a new local session as needed. Check the current page state before continuing, and require review if a prior external action might already have taken effect. |

Pair the desktop app to the Worker and let it claim jobs over outbound HTTPS while running. Use D1 to give each job a time-limited claim so the cloud and desktop cannot pick it up simultaneously. Keep the same site permissions, step limits, stop controls, and activity history on both. Login stays on the device, and the Worker receives only permitted results and progress updates. For example, the local app can return an assignment title, due date, and source link. All AI decisions still go through the student's BYOK provider. The local Chromium window itself adds no Cloudflare Browser Run cost.

Use one browser-task format and two runners. Send the objective, approved site, safe starting URL, allowed actions, and time limits. Return source-linked facts or a status that asks the student for help. For the first pilot, allow one active job per personal deployment, and ignore results from expired claims if a replacement runner has taken over. Preserve the student's choice of automatic fallback per approved site. Let them pick **Run on this computer** while the companion is online. Keep the visible browser and the capture extension independently installable.

## Get the most out of the free tiers

Ship the features that require no recurring service bill first. Start with Workers Free on the default Worker hostname wherever the connector allows it. Keep paid hosting, connectors, and model usage separate in the setup screen so a free hosting setup can still make informed choices about the owner's BYOK account.

| Capability | How to get it with minimal ongoing cost |
| --- | --- |
| School deadlines across more platforms | Build a read-only iCalendar connector before a separate API for every school platform. Canvas provides a student calendar feed with assignments and events. A feed can keep syncing while the computer is off. A one-time `.ics` import covers schools that only offer exports. Keep private feed URLs encrypted like tokens, and show which source and sync time produced a deadline. |
| Calendar and school accounts | Use direct Calendar and Classroom APIs when granted. Keep per-calendar sync tokens, fetch only changes, and do a bounded resync if Google invalidates a token. Add Teams for Education only where the target school already has access and approves the delegated Microsoft Graph app. Offer calendar imports and local capture when a school blocks a connector. |
| Public research and notices | Watch approved RSS or Atom feeds and public pages. Start with fetch and HTML extraction for accessible text, then use Browser Run for approved JavaScript-dependent pages. Use conditional requests where supported. Link to the source and keep a small snapshot of relevant text. |
| More browser work | Direct APIs and HTTP reads preserve browser time. Browser Run Quick Actions can handle a one-step task such as a screenshot and still consume browser usage. Route multi-step jobs to the local mini browser when cloud time runs out. Use the `activeTab` extension for capture from an existing signed-in tab. |
| Search and memory | Index approved notes and study materials with SQLite FTS5 on the computer. Search by text, subject, and date and send only a few relevant excerpts to the BYOK model when permitted. Keep cloud search limited to the small active working set. This needs neither a separate search service nor embedding calls. |
| Study tools and offline access | Serve a static installable web app. Cache the app shell and keep offline drafts in IndexedDB. Run the focus timer, checklist, weekly planner, spaced-repetition scheduling, and practice from previously saved flashcards on the device. Generate new AI practice sets through BYOK once and reuse them across study sessions. |
| Proactive alerts on mobile | Add opt-in Web Push from the Worker alongside the inbox so students can receive alerts while the desktop is off. Send directly to the browser push service using VAPID, avoiding a paid messaging relay. On iOS and iPadOS, the web app needs to be added to the Home Screen for push. Keep the notification short and reveal assignment details inside the app. |

### Use AI only when it can change the outcome

On each run, normalise and deduplicate records, check for meaningful changes, and apply deadline and availability rules before making a model call. New deadlines, deadline moves, or conflicts can trigger an in-app alert without AI. Combine related changes into one BYOK planning call if the student opted in. Reuse generated material based on its source version. Give chat, tutoring, and background work separate budgets so nightly jobs cannot consume the student's interactive allowance. Let the owner choose supported model IDs and cap both calls and output. A provider's own free API quota can make inference free within its terms and limits. When it is unavailable, ordinary study tools and connector automation continue.

### Personal deployment budget

These are conservative starting settings to measure in a pilot.

| Resource | Initial app budget | What happens when the budget is reached |
| --- | --- | --- |
| Worker and Workflows | One 15-minute Cron Trigger gives 96 schedule checks per day. Use one indexed due-job query, serve static assets directly, and start Workflows only for due multi-step jobs. Cloudflare currently includes 100,000 shared requests and 3,000 Workflow steps per day on Free. Design around the 10 ms Free CPU budget and move heavy document parsing to the device. | Pause nonessential background jobs and show the last successful sync time. Keep the static app shell and offline drafts available if the API hits its platform limits. |
| Connector sync and storage | Start with four timed checks per connected source per day, or eight sync runs for two sources, plus a rate-limited “sync now.” A run may use multiple API requests. Fetch only new or changed records where supported and batch writes. D1 Free includes 5 million rows read and 100,000 rows written per day. | Back off and retry on the next eligible run. Show cached tasks as stale and avoid decisions that need fresher source data. |
| BYOK | Start with one optional background summary per day and a separate configurable interactive allowance. Skip unchanged days. | Use rules-based reminders, summaries, and study plans. Offer another AI attempt after quota resets or the owner updates the key. |
| Browser Run | Start with one cloud browser job at a time. Set a soft planning budget of eight browser minutes per day inside the 10-minute account cap. Reject oversized tasks early, enforce a short session deadline, and close the browser when done. | Hand eligible jobs to the paired mini browser. If the companion is offline, queue the job and show its status. |

Include a usage screen that reports connector request counts, skipped duplicate work, model calls, and browser minutes. Keep a bounded recent activity summary in D1 after Workflow history expires; archive older history on the owner’s computer when it reconnects. Review actual quota usage after a week before increasing polling or browser frequency.

## Build order and pilot checks

1. **First ongoing goal.** Build a private web app, goals, and activity with rules-based updates before adding BYOK. Connect an iCalendar feed or read-only Google Calendar and ship a morning agenda using Cron and Workflows. Shut the computer down and confirm tomorrow's run still reads updated events and publishes once.
2. **Proactive study planning.** Add Classroom when a test school account allows it. Show what changed, propose study blocks, and require approval before creating an event. Test revoked access, duplicate runs, expired approvals, missed ticks, and daylight saving. Add Web Push and verify a mobile notification comes through after the desktop is off.
3. **Computer companion and study tools.** Create the primary local SQLite store before persistent notes, chat history, search and flashcards. Add deliberate local capture, offline drafts and safe repeat sync. Test that drafts sync once and the agent sees only the content the student approved.
4. **Cloud browser and local fallback.** Run a short cloud job with the computer off, and test viewing or taking over from another device. Force the browser budget to its cap and verify an approved job completes in the mini browser without launching a cloud session. Turn the computer off and verify that only the browser job waits, then reconnect and confirm the job runs once. Test a mid-run handoff and verify browser credentials and Live View links stay out of model inputs and audit logs.
5. **Pilot review.** Measure hosting usage, browser minutes, connector quotas, model spend, and the proportion of check-ins students found worth acting on. Test pause, disconnect, data deletion, and graceful behaviour without a working AI key.

### End-to-end acceptance checks

| Scenario | Pass condition |
| --- | --- |
| Computer off overnight | Change a test deadline in an approved source. The next cloud sync detects it, updates Today, posts one linked activity item, and sends at most one opt-in alert. |
| Work is ongoing | Change a schedule, cross a daylight-saving boundary, and retry a scheduled run. The correct local occurrence runs once and earlier proposals cannot write after expiry. |
| External action | Approve a study event, then simulate a retry or uncertain response. The calendar contains at most one event with the approved fields. |
| Revoked account | Revoke the OAuth grant or disconnect the source. The app stops new reads and marks old information as stale. Manual planning still works. |
| AI or provider cap | Remove the key or exhaust the configured allowance. The app still issues due-date reminders, preserves manual planning, and uses previously saved flashcards. |
| Managed browser cap | Trigger the daily budget state and complete a read-only task locally. With the companion off, the queue shows why it is waiting. After reconnect, the job runs once if it is still relevant. |
| Laptop reconnects | Capture an assignment with the extension, go offline, and reconnect. The previewed content syncs once and can be used by a later cloud run. |
| Student takes over | Trigger a sign-in stop in a test browser. The student can take over or stop. Progress continues only within the original permission, and credentials never enter the model or logs. |

Track the share of goals that produce a useful action, duplicate alert rate, last successful connector sync, local fallback completion, runtime budgets, and model spend per enabled goal. Use a synthetic or personal test account for the first week to prove the free-tier budget before expanding connector or browser activity. Then decide which school connector to prioritise based on actual pilot accounts.

## References

- [ChatGPT Dots feature overview](https://learn.chatgpt.com/docs/dots)
- [Cloudflare Worker static assets](https://developers.cloudflare.com/workers/static-assets/)
- [Cloudflare Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [Cloudflare D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
- [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Cloudflare Workflows Worker API](https://developers.cloudflare.com/workflows/build/workers-api/)
- [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Cloudflare Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
- [Cloudflare D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)
- [Cloudflare Playwright](https://developers.cloudflare.com/browser-run/playwright/)
- [Cloudflare Browser Run limits](https://developers.cloudflare.com/browser-run/limits/)
- [Cloudflare Live View](https://developers.cloudflare.com/browser-run/features/live-view/)
- [Cloudflare browser handoff](https://developers.cloudflare.com/changelog/post/2026-07-28-human-in-the-loop/)
- [Cloudflare MCP clients](https://developers.cloudflare.com/agents/tools/mcp/)
- [Google Calendar quotas](https://developers.google.com/workspace/calendar/api/guides/quotas)
- [Google Classroom prerequisites](https://developers.google.com/workspace/classroom/guides/onboarding/prerequisites)
- [Google Classroom scopes](https://developers.google.com/workspace/classroom/guides/auth)
- [Google Drive quotas](https://developers.google.com/workspace/drive/api/guides/quotas)
- [Google OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)
- [Google restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)
- [Canvas student iCalendar feeds](https://community.instructure.com/en/instructure/kb/articles/662804-how-do-i-view-the-calendar-ical-feed-to-subscribe-to-an-external-calendar)
- [Google Calendar incremental synchronisation](https://developers.google.com/workspace/calendar/api/guides/sync)
- [Microsoft Graph assignment permissions](https://learn.microsoft.com/en-us/graph/api/educationuser-list-assignments?view=graph-rest-1.0)
- [Cloudflare Browser Run pricing and Quick Actions](https://developers.cloudflare.com/browser-run/pricing/)
- [Playwright local browser installation](https://playwright.dev/docs/browsers)
- [Playwright separate Chromium profiles](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)
- [Cloudflare static asset billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
- [D1 SQL statements and FTS5](https://developers.cloudflare.com/d1/sql-api/sql-statements/)
- [Chrome extension activeTab permission](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
- [Web Push on iOS and iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
