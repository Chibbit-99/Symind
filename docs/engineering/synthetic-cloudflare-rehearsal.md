# Owner-run Cloudflare rehearsal (synthetic data only)

This is a disposable capacity rehearsal, not the live school-data pilot. Do not
run the remote steps unless the owner explicitly chooses to proceed. GitHub CI
uses only local Workerd and D1 and exercises the exact rehearsal entry point
through baseline, changed, replayed, and unchanged Cron ticks. No school account, calendar URL, domain, paid
service, AI key or fixture host is needed.

## Set up a separate test environment

- **Check Access before creating resources.** [Worker-level Access requires Zero Trust](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#before-you-start)
  on the intended account. Confirm you can restrict it to your exact verified
  identity before creating D1 or running Wrangler. This is separate from Workers
  Free: [Zero Trust Free signup](https://developers.cloudflare.com/cloudflare-one/setup/#2-create-a-zero-trust-organization)
  asks for payment details even though the Free plan itself doesn’t charge. If
  Access is unavailable or you prefer not to enroll, keep the rehearsal local.
  Do not bypass either sign-in or switch to a paid plan for this test.
- Use the Free plan, a fresh D1 database, a new Worker name, and a dedicated
  Workflow. Do not reuse a real database, production Worker, or credentials.
  Review existing account usage in the dashboard first; limits are shared.
- Use `wrangler.rehearsal.example.jsonc`, not `wrangler.pilot.example.jsonc`
  (real connector) or `wrangler.scheduler-test.jsonc` (local fixtures).
  Copy the rehearsal template to the ignored
  `wrangler.rehearsal.local.jsonc` in the repository root. Build with `npm ci` and `npm run check` first.
- **Match the disposable D1 target before running migrations.** Create a fresh
  database in the intended account. Verify the account selected by Wrangler and
  match the database name and UUID in that account's dashboard to the `DB`
  binding in `wrangler.rehearsal.local.jsonc`. Stop on any mismatch. Give the
  Worker and Workflow unique disposable names, and keep the rehearsal entry
  point, `DB` binding, and `CANVAS_DEADLINES` binding and class.
- **Apply the schema to that hosted database, then verify it.** From the
  repository root, the owner runs:

  ```sh
  npx --no-install wrangler d1 migrations apply DB --remote --config wrangler.rehearsal.local.jsonc
  npx --no-install wrangler d1 migrations list DB --remote --config wrangler.rehearsal.local.jsonc
  ```

  Check that Apply succeeded before running List. Stop before Worker staging
  if any migrations are pending or either command fails. Keep `--remote` on
  both commands: a successful local migration does not initialize hosted D1.
  Neither command is a target probe: both can initialize the migration ledger,
  and Apply can do so before its confirmation prompt. The
  [normal Worker ZIP](owner-worker-runbook.md#first-install-from-an-extracted-worker-zip)
  is a separate recipe and does not include this synthetic Worker or Workflow.
- **Stage with no public address.** From the checked-out repository root,
  keep `workers_dev: false`, `preview_urls: false`, an empty Cron list and
  `CANVAS_SCHEDULE_ENABLED: "0"`. Do not add routes or custom domains. The
  owner runs this command to create the Worker and Workflow:

  ```sh
  npx --no-install wrangler deploy --config wrangler.rehearsal.local.jsonc
  ```

  Confirm the exact Worker, Workflow and D1 in the dashboard and that no
  hostname, preview or trigger is active. Use this same private config for
  every subsequent deploy. Stop if the account or any resource name differs.
- **Protect the staged Worker.** While the address is off, set independent
  32-byte base64url `OWNER_ACCESS_TOKEN` and `CONNECTOR_ENCRYPTION_KEY`
  values as [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
  on the exact disposable Worker. Never put either in a repo, log or chat.
  Do not set `ALLOW_LOCAL_HTTP` remotely. In the Worker's Access tab, set
  [Worker-level Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)
  to **All traffic** with only the owner's exact verified identity, not a
  whole account or email domain. Confirm the policy covers the intended
  default hostname. If you can't verify it with the hostname off, stop
  and leave the rehearsal local.
- **Open only the protected default hostname.** Change only `workers_dev`
  to `true` and rerun the same deploy command. Leave previews and Cron off.
  Verify both layers at the exact HTTPS address:
  1. In a separate browser signed out of both, check `/`, `/api/health`
     and `/api/owner/inbox`. Each must show the Access challenge or
     denial, not Symind. A missing route or generic error isn't proof. If
     Symind is reachable without Access, turn the hostname off immediately
     and set `workers_dev` back to `false` in the private config.
  2. After passing Access but before signing in to Symind, `/api/health`
     must include `X-Symind-Mode: synthetic-rehearsal`,
     `/api/owner/session` must show `{"authenticated":false}`, and
     `/api/owner/inbox` must return Symind's `401` JSON. Sign in through
     Symind and check that the session becomes authenticated and Inbox
     loads. Stop if either boundary differs; don't turn off a sign-in.
- **Arm only the approved timed test.** Enable
  [Workers invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
  with sampling sufficient to see this brief test. Do not add application logs
  for request bodies, URLs, or headers. Cloudflare’s built-in Fetch invocation
  logs can nevertheless retain request URL/query and header metadata after
  heuristic redaction. Filtering the dashboard to Cron does not prevent that
  collection. Keep this Worker synthetic-only, and record only the scheduled
  time, Workflow step status, row counts, and timings needed for the receipt;
  do not export raw invocation details. If HTTP metadata must not be collected,
  stop before enabling invocation logs and verify a separate minimal Cron-only
  receipt first. Pick a UTC weekday and set
  `SYMIND_SYNTHETIC_SWITCH_AT` to a future `YYYY-MM-DDTHH:mm:00Z`.
  The Worker admits ticks only from 24 hours before to 48 hours after
  the switch. Set `CANVAS_SCHEDULE_ENABLED` to `"1"` and enable the sole
  Cron expression `*/15 * * * *` in that same private config. Recheck
  the hostname, Access, disabled previews and exact bindings, then rerun
  the deploy command. Allow [up to 15 minutes for Cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/).
  Confirm an idle scheduled invocation in the disposable Worker's logs
  before saving the first goal. If no invocation appears, verify deployed
  triggers and logging before attempting the computer-off test.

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
