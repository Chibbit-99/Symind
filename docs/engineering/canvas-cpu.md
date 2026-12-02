# Canvas pilot CPU budget

Cloudflare documents a 10 ms active CPU limit on Workers Free for both
[Cron invocations](https://developers.cloudflare.com/workers/platform/limits/)
and [individual Workflow steps](https://developers.cloudflare.com/workflows/reference/limits/).
Network and D1 waits are not CPU time. A pass in local Workerd does not verify
those hosted limits.

On Node 24, run `node scripts/bench-canvas.mjs` from the repository root. The
script builds synthetic Canvas-shaped calendars (mixed date-only and UTC due dates,
folded descriptions and assignment links). The larger second variant spreads
deadlines over distinct UTC minutes. It records thread CPU for reading through an
in-memory response and normalizing the feed, then projecting the bounded cache
and comparing deadline changes. Each scenario discards 8 warm-ups and reports the
median and p95 of 24 samples. It doesn't contact Cloudflare or Canvas and doesn't
include real HTTPS or D1 transactions, Workflow overhead, scheduler CPU or
isolates' cold-start behavior.

## Local baseline, 2 December 2026

Single sequential run on the Linux development host, comparing main
`2e6923500e976d4f789bdc8e2b30212bc33f2919` with this change (milliseconds):

| Entries | Encoded bytes | Before median / p95 | After median / p95 |
| --- | ---: | ---: | ---: |
| 50 | 18,447 | 1.83 / 4.02 | 1.96 / 5.84 |
| 250 | 92,450 | 4.00 / 11.97 | 4.00 / 34.73 |
| 500 | 185,139 | 7.99 / 23.98 | 7.88 / 11.84 |
| 1,000 | 370,517 | 19.88 / 26.26 | 11.99 / 23.97 |
| 1,000, distinct minutes | 370,517 | 19.87 / 23.99 | 11.99 / 15.99 |

The readings are noisy and host-dependent. The large-fixture median improved,
but it still exceeds 10 ms, and even smaller scenarios had outliers. The
512 KiB/1,200-entry **parser safety ceiling is not a Free-tier capacity claim**.
No hosted resources were used. Do not approve a real school feed or increase
limits on the basis of this table.

## Isolated pilot guard

The scheduled runner rejects an entire candidate over 24 KiB decoded, 1,024
unfolded lines, 48 events/tasks, or four named-zone dates. The last successful
snapshot remains visible and no partial notice is created. The general parser
and browser preview keep their separate limits. The local benchmark at the
24 KiB/48-entry boundary, including four distinct named zones, recorded 1.52 ms
median and 3.19 ms p95 on one run. This is not hosted CPU telemetry.

After explicit owner approval for a synthetic hosted pilot, measure actual Cron
and Workflow CPU and D1 usage. Do not use elapsed time between JavaScript timer
calls for admission: [Workers timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)
do not advance during uninterrupted computation on the hosted runtime. The
guard counts inputs; hosted metrics/profiling measure CPU separately.
Before supporting normal large Canvas feeds on Free, bound each Workflow step
or adopt a resumable design that does not persist raw feeds or subscription
URLs in execution history. Retain the local processing route for feeds that
the cloud pilot cannot safely process.
