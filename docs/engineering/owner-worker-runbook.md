# Owner Worker runbook

This checklist is for the owner of a private Symind deployment. No repository
automation runs these hosted steps. The commands labeled hosted change cloud
resources and are for the owner to run deliberately. This guide documents the
procedure; it does not report a successful hosted smoke. Use only a disposable
Worker, database, and synthetic data for a first rehearsal. Do not use live
feeds, school data, or production credentials.

## First install from an extracted Worker ZIP

1. **Local: verify and extract.** Build, record the source revision and ZIP SHA-256,
   and follow the [Worker ZIP guide](worker-zip.md) to extract to an empty
   directory and check the local package. For the hosted procedure, use a
   second clean extraction of the same ZIP, without any local `.dev.vars`
   or persistence directory. Keep the archive and its original
   `wrangler.json` unchanged. That template has a placeholder D1 ID and no enabled host,
   preview, Cron, or Workflow.
2. **Hosted provisioning and private configuration: identify the target.**
   In your intended Cloudflare account, create a separate disposable D1
   database. In the extracted directory, make a private `wrangler.hosted.json`
   copy of the template so its asset and migration paths resolve. Choose a
   new Worker name, select the exact account, and set the new D1 database name
   and ID in the binding whose name remains `DB`. Keep `main`, the compiled
   `ASSETS` directory and its API routing, and the migration path from the
   package. Set both `workers_dev` and `preview_urls` to `false`, keep
   `CANVAS_SCHEDULE_ENABLED` at `0`, and do not add any other route, domain,
   trigger, or Workflow. Keep this config private,
   out of Git and any ZIP. Do not copy local development variables into it.
3. **Hosted migration: owner action on the disposable database.** Use the
   package's pinned Wrangler version. Check the account, Worker name, and
   resolved target D1 name/ID before accepting any prompt. List, inspect,
   apply, and list again; expect no unapplied migrations at the end. Stop
   on a different database or any unexpected pending migration. See
   [Cloudflare's D1 migration commands](https://developers.cloudflare.com/d1/cli-commands/).

   ```sh
   npx --yes wrangler@4.170.0 d1 migrations list DB --remote --config wrangler.hosted.json
   npx --yes wrangler@4.170.0 d1 migrations apply DB --remote --config wrangler.hosted.json
   npx --yes wrangler@4.170.0 d1 migrations list DB --remote --config wrangler.hosted.json
   ```

4. **Hosted deploy: stage without a reachable hostname.** Verify both host
   flags are still `false` and there are no other routes or triggers. Deploy
   this extracted package with the private config, then verify the exact
   Worker, D1 binding, and lack of public routes/previews in the dashboard.

   ```sh
   npx --yes wrangler@4.170.0 deploy --config wrangler.hosted.json
   ```

5. **Hosted configuration: set up both sign-ins before enabling the host.**
   Set `OWNER_ACCESS_TOKEN` as an encrypted
   [Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/)
   on this exact Worker, using a new private value (32 random bytes encoded
   as base64url). Do not reuse the local test token, echo the hosted value,
   add it to config, or set `ALLOW_LOCAL_HTTP` remotely. Keep the hostname
   disabled while applying the secret. In Workers & Pages, select this
   Worker's **Access** tab and configure
   [Worker-level Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-one-worker)
   for **all traffic**, not previews only. Choose or configure an
   [Access policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/#cloudflare-access-selectors)
   allowing only the owner's exact verified identity (for example, the
   **Emails** selector for one address), not an account-wide or domain-wide
   allowance. Review matching hostname/path policies, which may take precedence.
   Before enabling the exact default host, confirm it belongs to that Worker and
   the all-traffic, owner-only policy covers it. If you cannot confirm this
   with the route off, or Zero Trust or permissions are unavailable, keep
   the host off and use the local ZIP path. Do not turn on public routing
   or remove either sign-in to work around it.
6. **Hosted activation: only after the Access policy is in place.** Verify
   the [default Worker hostname](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
   is the intended `<worker-name>.<account-subdomain>.workers.dev`. Change
   only `workers_dev` to `true` in the private config and repeat the exact
   deploy command above, leaving `preview_urls` off and Access intact.
   Confirm the actual deployment version, exact hostname, and policy in
   the dashboard. If an ensuing check shows the host is reachable without
   Access, disable the hostname immediately and also set `workers_dev`
   back to `false` in the private config before any later deploy. Check
   the private config and dashboard together before every later deploy:
   Wrangler can re-enable a hostname disabled only in the dashboard.

## Hosted smoke after activation (owner only)

- **Outside Cloudflare Access:** in a separate browser session with neither
  sign-in, visit the exact HTTPS hostname at `/`, `/api/health`, and
  `/api/owner/settings`. Each must show the expected Access challenge or
  denial, not the Symind shell or JSON. DNS or TLS failures, a missing route
  or generic `404`, and Cloudflare Browser Integrity Check error `1010` are
  neither Access nor application proof.
- **Inside Access, signed out of Symind:** sign in only to Cloudflare
  Access, then open the same HTTPS hostname. Confirm the Symind shell and
  its assets load, `/api/health` returns Symind's foundation JSON, and
  `/api/owner/session` reports `authenticated: false`. Settings must
  return Symind's `401` JSON `unauthorized`. A renewed Access challenge,
  generic 401/403, or a setup error does not prove the app sign-in boundary.
- **Inside both sign-ins:** sign in through Symind's normal Owner access
  form. Session reports `authenticated: true` and `/api/owner/settings`
  returns `200` with settings JSON (a fresh database has `timeZone: null`).
  Sign out of Symind while keeping Access signed in. Verify the session
  is again false and settings returns Symind's `401` JSON. This confirms
  app-level sign-out separately from the outer gate. Do not change Access
  policy during any smoke step.
- Record the exact Worker version, ZIP digest, migration result, hostname,
  and observed checks privately. Record no secrets, cookies, HAR files, or
  school data. If any check fails, stop and keep integrations off; a health
  response alone does not verify D1, private access, or scheduling.

This foundation ZIP does not run the scheduled Canvas pilot. Keep the
[synthetic calendar rehearsal](synthetic-cloudflare-rehearsal.md) and the
computer-off test as separate, unverified hosted milestones.

## Update and recovery

Before an update, record the current Worker version, source revision, ZIP
hash, exact D1 binding and applied migration level in private notes. Separate
code changes from schema changes. Pause any enabled jobs and other writers,
review recovery options, and test the candidate on disposable synthetic state
first. Repeat the access smoke after the update before enabling any jobs.

- **Code-only rollback:** If the previous Worker is compatible with the
  current D1 schema and Cloudflare permits it, follow the
  [Worker rollback guide](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
  That changes the deployed Worker version; it does not rewind D1.
- **Data recovery:** If compatibility is unknown or a migration changed
  data, stop writes and do not blindly roll code back or reverse SQL. Identify
  the affected database and recovery point. Review
  [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
  separately; restoring the selected database can discard newer writes.
  Rehearse recovery on disposable data before approving any action against
  a real database. The local ZIP checkpoint verifies recovery from a local
  copy, not a hosted restore.

### Verified local code-only rollback

In a disposable Workerd/D1 rehearsal, the older ZIP served synthetic owner
reads on schema 0009, the current ZIP served them after applying migration
0010, and the same older ZIP served them again with 0010 still applied. Today
kept the same deadline and source link; Inbox kept its read state; Activity
kept its recorded outcome. Anonymous reads remained blocked. The migration
ledger, tested data rows, nonempty 0010 field, and pre-upgrade checkpoint
stayed intact during the reads.

| Fixture ZIP | Source commit | SHA-256 |
| --- | --- | --- |
| Older | `cd65361249a809ee9efff03c2026f6d1b268d5eb` | `8eb369ad9f8ec347fb8d1d78a727e494916487672db53cb8dd19b67954e8a1d6` |
| Current | `a0c41eaee623a5b76271137836f41e04b0822e50` | `b648370283459266d020cb4250138b4fdc4e12ec2197ee73aa9f759f5538d473` |

Treat the Worker and its bundled static assets as one rollback unit. The
older Today response omitted the newer `schedule` field; do not assume that a
newer cached page works with the older Worker. This was a read-only local
test of the matching packages, not verification or approval of a hosted
rollback or D1 Time Travel. Mixed-version assets and writes after rollback
remain unverified.

D1 holds the cloud working set, not the desktop SQLite archive. Browser
drafts are scoped to their address and browser profile. Changing the Worker
hostname does not transfer those drafts.
