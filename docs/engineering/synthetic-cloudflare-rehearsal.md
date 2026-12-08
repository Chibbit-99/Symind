# Owner-run Cloudflare rehearsal (synthetic data only)

This is a disposable capacity rehearsal, not the live school-data pilot. Do not
run the remote steps unless the owner explicitly chooses to proceed. GitHub CI
uses only local Workerd and D1 and exercises the exact rehearsal entry point
through baseline, changed, replayed, and unchanged Cron ticks. No school account, calendar URL, domain, paid
service, AI key or fixture host is needed.

## Set up a separate test environment

- Use the Free plan, a fresh D1 database, a new Worker name, and a dedicated
  Workflow. Do not reuse a real database, production Worker, or credentials.
  Review existing account usage in the dashboard first; limits are shared.
- Use `wrangler.rehearsal.example.jsonc`, not `wrangler.pilot.example.jsonc`
  (real connector) or `wrangler.scheduler-test.jsonc` (local fixtures).
  Copy the rehearsal template to the ignored
  `wrangler.rehearsal.local.jsonc` in the repository root. Build with `npm ci` and `npm run check` first.
- In your Cloudflare account, [create the dedicated D1 database and apply the
  migrations](https://developers.cloudflare.com/d1/wrangler-commands/) using that
  config and database name. Replace the placeholder database ID. Set two
  independent, 32-byte base64url secrets, `OWNER_ACCESS_TOKEN` and
  `CONNECTOR_ENCRYPTION_KEY`, through Cloudflare's secret configuration. Never put
  either value in a repo, log or chat. Don't set `ALLOW_LOCAL_HTTP` on the hosted
  Worker.
- For the UI, follow the [owner-only HTTPS access guidance](owner-worker-runbook.md#first-install-separate-package-resources-and-access)
  for this disposable Worker. A default `workers.dev` address is public unless
  your access policy covers it; stop if you cannot verify that gate. Keep
  Symind's own owner sign-in in place as a separate check and leave preview
  URLs off. Enable [Workers invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
  for this brief rehearsal. Do not snapshot request bodies, full URLs or headers.
- Schedule the rehearsal for a UTC weekday. Pick a near-future UTC transition
  in the format `YYYY-MM-DDTHH:mm:00Z`, for example 12:30 UTC on the test day,
  and set `SYMIND_SYNTHETIC_SWITCH_AT` to that value. The Worker only admits
  test ticks from 24 hours before to 48 hours after the switch. Set
  `CANVAS_SCHEDULE_ENABLED` to `"1"` and the sole Cron expression to
  `*/15 * * * *` only for the explicitly approved rehearsal. Cron changes can
  take [up to 15 minutes](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
  to take effect. Allow time for propagation before the first goal.
- The owner deploys the disposable Worker manually using the private config.
  Check both layers at the exact rehearsal address:
  1. Without access through the outer policy, verify the request is denied or
     challenged before it reaches Symind.
  2. In an authorized browser that has passed that policy but is still signed
     out of Symind, verify that `/api/health` includes
     `X-Symind-Mode: synthetic-rehearsal`, `/api/owner/session` reports
     `{"authenticated":false}`, and `/api/owner/inbox` returns Symind's
     `401` JSON response. An outer-policy denial does not verify the app's
     sign-in. Stop if either layer differs; do not disable the access gate
     to run the app check.

## Test the whole loop

1. Sign in using the dedicated token. In Connections, paste only the built-in
   fixture address:
   `https://symind-fixture.instructure.com/feeds/calendars/synthetic-only_123456.ics`.
   This address is intercepted by the rehearsal Worker. It is not a real feed
   and never causes an outbound request. Do not open the synthetic source links.
2. In Goals, set the test time zone to `UTC` and save a weekday time before the
   switch, e.g. 12:00 for a 12:30 switch. Once Cron runs, Today should show
   synthetic assignments and Inbox should be empty. The fixture is at the
   48-entry cap and exercises four named time zones.
3. After the baseline appears, save the same weekday goal for a time after the
   switch and still in the future, e.g. 12:45 UTC. Close the browser and turn
   off the computer. After the next tick, sign in from another device (or on
   restart) and verify Today moved the synthetic chemistry deadline one day
   later. Inbox should contain exactly one matching change with a fixture
   source link. Saving the goal again doesn't replace the existing snapshot.
4. If a later same-day slot is available, run the unchanged fixture once more
   and confirm Inbox stays at one item. Record only timing, status and row
   counts. If expected runs are missing, inspect the scheduler/Workflow status;
   don't substitute a live school feed to troubleshoot.

## Evidence and cleanup

- In [Workers invocation timing](https://developers.cloudflare.com/changelog/post/2025-04-09-workers-timing/),
  record CPU and wall time separately for idle Cron, due Cron, and the Workflow
  execution (including its separate quiet-history cleanup step) if individually attributable. If per-step CPU cannot be observed,
  record it as unverified. Use hosted profiling where available, not in-app
  JavaScript timers as a CPU meter. Confirm no `exceededCpu` outcomes. A
  successful single iteration is not permission to increase supported feed size.
- Use the dedicated [D1 Metrics view](https://developers.cloudflare.com/d1/observability/metrics-analytics/)
  to compare rows read/written and database size. Distinguish aggregate metrics
  (including your UI reads and setup) from operation-level evidence.
- Pause the goal and set the scheduler flag to `"0"`; remove the test Cron
  trigger. The code gate also stops admissions at expiry, but it does not remove
  the Cloudflare trigger. Delete the dedicated Worker, Workflow and D1 only
  after confirming their names and retaining any desired non-sensitive timing
  evidence. Never clean up a live resource as part of this rehearsal.

Passing this rehearsal does not approve hosting with live data or guarantee
Free eligibility for larger calendars. See [the CPU notes](canvas-cpu.md).
