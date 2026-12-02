# Calendar fixtures

These are synthetic records with no real accounts, credentials or school data.

The two Canvas-shaped snapshots model the [upstream exporter](https://github.com/instructure/canvas-lms/blob/master/app/models/calendar_event.rb#L710-L787). Assignment 41 moves months, so both the due time and the browser link change. Its UID and SEQUENCE stay the same. The ordinary meeting and a date-only assignment do not change. The generic parser still describes VEVENTs as events; a future Canvas adapter is responsible for recognizing assignment IDs and treating their start as a deadline.

When the scheduled sync is implemented, reuse these snapshots to test baseline, moved and repeat runs. Expect one moved-deadline update on the second snapshot and no duplicate on replay. A malformed or over-limit response must not erase the last good snapshot; an absent row does not imply cancellation in a rolling feed.
