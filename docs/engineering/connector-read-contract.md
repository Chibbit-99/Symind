# Common connector read data (internal v2)

The shared `connector-read.ts` module validates JSON-decoded metadata for the first two read kinds: calendar event summaries and assignment deadlines. It uses the same waiting/available/failed/capacity vocabulary as the existing Canvas observation projection; no Canvas route or record is changed. No installed app or packaged Worker uses this test-only wire format. Version 2 replaces the experimental version 1 and rejects it rather than guessing a revision.

- **Reviewed scope:** one opaque source ID and a positive safe-integer configuration revision, one semantic read kind, up to 31 inclusive Gregorian dates, and at most one exact HTTPS origin for optional source links. The host obtains and checks the owner's permission independently. A valid scope, tool name, title or connector/model response does not establish permission.
- **Read receipt:** source ID, configuration revision and kind must match the separate scope. Up to 48 day/title records can carry per-record source ID, item ID and a canonical link from that same explicit origin, or no link. Public-facing source links are not private feed URLs; username, password, non-default ports, query strings and fragments are excluded from the shape. Do not use a URL shape check as transport policy or secret detection.
- **Freshness and error are separate:** `attemptedAt` is the UTC epoch time at which the latest attempt was recorded; for an available result it is also `lastSuccess`. Waiting has no attempt, success or records. Failed/capacity receipts carry a small typed error, not upstream exception text; they can describe retained data from the last success. Freshness is computed from that last success at a caller-supplied age limit, never from a failure timestamp. Record dates are already normalized civil days; the contract does not infer a time zone or preserve a full provider payload.

The tests exercise the public functions with local synthetic data only. They verify the shared representation, not live connectors, identity, access checks, authorization enforcement, timestamps from another process, retention policies, scheduling or delivery. There is no network, provider dependency, credential use, persistence, deployment or permission migration.

The in-memory day comparator keeps one baseline per exact scope, including the configuration revision. An explicitly approved replacement starts a new silent baseline; an earlier receipt cannot be relabeled as a new revision. Matching-item date changes have stable keys scoped to source ID and revision, not durable exactly-once delivery. A disposable SQLite fixture demonstrates the revision column with two synthetic rows and independently supplied test approvals; it does not authorize a connector.

Any future notice adapter must recheck live owner approval, enabled source ID and configuration revision, and the exact consumed baseline in the same atomic commit as deduplication and notice insertion. Source IDs must not be reused after deletion, and replacement or revocation must advance the retained generation. The parser and comparator do not perform those checks, persist a receipt, send a notice, or enable a second scheduled lane.

## Additional all-day iCalendar bytes (local adapter only)

`observeAllDayCalendarBytes` accepts bytes from a caller-supplied local
iCalendar fixture, one independently supplied v2 source/revision scope, and an
attempt time. It uses the existing strict 24 KiB / 48-item parser, projects only
all-day starts (events) or all-day due dates (deadlines) within that inclusive
window, and maps provider UIDs to stable SHA-256 comparison IDs scoped to the
source, revision and read kind. These IDs are not a privacy guarantee or an
authentication mechanism. The adapter never emits raw UIDs, feed URLs, or links;
the scope must set `referenceOrigin` to `null`. Titles remain local fixture
data and must fit the connector receipt contract.

Unsupported timed or floating records of the selected type, skipped components,
and malformed input do not advance a comparison baseline. Capacity exhaustion
is a separate typed result. Synthetic tests exercise two local byte sources
with identical provider UIDs; one exact date move and its quiet replay never
alter the other baseline. Nothing registers a live connector, downloads bytes,
adds a scheduled lane, persists data, or publishes an Inbox notice.
