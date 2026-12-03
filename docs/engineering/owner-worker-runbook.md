# Owner Worker runbook

This checklist is for the owner of a private Symind deployment. Hosted setup
is optional and has not been verified by these checks. Nothing in the repository
provisions or deploys a Worker, applies migrations remotely, or restores a
hosted database. Start with disposable synthetic data and do not use school
data, live feeds, or production credentials for a rehearsal.

## First install: separate package, resources, and access

1. **Verify the package locally.** Follow the [Worker ZIP guide](worker-zip.md)
   and record the source revision and ZIP SHA-256. Keep the extracted
   `wrangler.json` as a local reference: its D1 ID is a placeholder,
   `DB` is local, Worker and preview URLs are off, and no Cron or Workflow
   is included.
2. **Provision only if you choose hosted setup.** In your Cloudflare account,
   create a separate disposable D1 database. Make a private deployment
   config next to the extracted files so asset and migration paths still
   resolve. Keep this copy out of Git and any ZIP. Confirm the exact account, Worker,
   environment, and database ID before applying the included
   [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
   to that database. Keep the binding name `DB`.
3. **Gate the address before exposing the app.** Use HTTPS and an owner-only
   access policy. An enabled
   [`workers.dev` address](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
   is public by default. [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/)
   is one option if it covers your chosen address. Keep previews disabled.
   If you cannot verify the access gate, stop here. Keep Symind's own sign-in
   too; set a separate `OWNER_ACCESS_TOKEN` using
   [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
   Do not put it in config, archives, or logs. Do not set `ALLOW_LOCAL_HTTP`
   on the hosted Worker.
4. **Smoke-test the exact address.** Without perimeter access, verify the
   request is denied or challenged. From inside the access gate but signed
   out of Symind, verify `/api/health` responds, `/api/owner/session` reports
   unauthenticated, and `/api/owner/settings` returns `401`. Then sign in
   privately, verify settings are accessible, and sign out. If owner setup or
   authentication fails, keep integrations off. A 200 health response alone
   does not verify D1, private access, or scheduling.

Do not enable scheduling as part of this install. The foundation ZIP cannot
run the scheduled Canvas pilot. The separate
[synthetic calendar rehearsal](synthetic-cloudflare-rehearsal.md) covers that
optional owner decision without a real feed.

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
  a real database. The local ZIP checkpoint verifies local recovery only,
  not hosted restore or old Worker compatibility.

D1 holds the cloud working set, not the desktop SQLite archive. Browser
drafts are scoped to their address and browser profile. Changing the Worker
hostname does not transfer those drafts.
