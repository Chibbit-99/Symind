# Local Canvas D1 read budget

These are local SQLite observations for two signed-in read paths. No hosted
D1 quota, billing, CPU, or response time has been measured.

## Reproduce the check

```sh
node --test test/canvas-d1-query-plan.test.ts
```

The [test](../../test/canvas-d1-query-plan.test.ts) applies the packaged
migrations to an in-memory SQLite database. It seeds 1,024 synthetic Inbox
notices, 1,024 Calendar Activity runs for the pilot goal, and 1,024 runs for
an unrelated goal. The 48 newest notices share a timestamp to exercise the
cursor's tie-breaker. After seed setup the connection is query-only.

The recorder invokes the existing [Inbox](../../apps/worker/src/inbox.ts)
and [Canvas Activity](../../apps/worker/src/canvas-activity.ts) readers and
explains their actual parameterized SQL. It counts only reader statements
and rows those statements return, not the fixture or `EXPLAIN` work.

| Operation | SQLite observations | Index behavior |
| --- | --- | --- |
| Newest Inbox page | 1 statement, 31 rows returned by SQL, 30 shown | Ordered scan on the recent Inbox index and one primary-key run lookup per page row; no separate sort. |
| Older Inbox page | 2 statements, 1 cursor row plus 31 page rows; 30 shown with no duplicate IDs at the tie | Cursor ID lookup, timestamp-bounded search on the recent index, and one primary-key run lookup per page row; no separate sort. |
| Latest Canvas Activity | 1 statement, 20 rows returned and shown, all for the pilot goal | Exact goal seek on the goal/scheduled-time index; no separate sort. |

## What this does not prove

A scan using an ordered index is not a point lookup. An older-page query can
still visit rows at the cursor timestamp before filtering by ID. The rows
returned to the reader do not count rows visited, join work, or Cloudflare
billable reads. The test guards index use, the API page boundary and ordering
without imposing a machine-specific CPU or wall-clock threshold.

The [parser CPU notes](canvas-cpu.md) and [synthetic hosted rehearsal](synthetic-cloudflare-rehearsal.md)
cover separate budgets. Keep hosted Cron/Workflow and D1 telemetry gates open;
this local check cannot replace measurements on an owner-approved hosted pilot.
