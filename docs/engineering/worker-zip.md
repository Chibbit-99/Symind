# Symind Worker ZIP

This local package contains the foundation Worker, compiled live web assets,
and D1 migrations. The generated `wrangler.json` is a local-only starting
template: the database ID is a placeholder, no remote bindings or account
credentials are included, public Worker/preview URLs are disabled, and no
schedule or cloud Workflow is configured. No desktop archive or student
information is included.

## Build from the repository

Use Node.js 24 and install the checkout's pinned dependencies with `npm ci`:

```sh
node scripts/package-worker-zip.mjs ./symind-worker.zip
```

The builder refuses to replace an existing file, and prints a SHA-256 receipt
and byte count. Identical checkout sources and pinned compiler tooling yield
the same ZIP bytes. The live web asset sources are allowlisted and compiled in a disposable
directory, not copied from a potentially stale checkout build. The ZIP contains a
small explicit file set, not dependency caches, local database state, live
credentials, test fixtures, or the disabled scheduler pilot.

## Try an extracted ZIP locally

Extract the ZIP into a fresh directory and enter that directory. Use Wrangler
4.170.0, either already installed or invoked with this exact version through
npm. The latter can download the CLI from npm if it is not cached; it does
not create anything on Cloudflare.

```sh
npx --yes wrangler@4.170.0 d1 migrations apply DB --local --persist-to ./.symind-local
npx --yes wrangler@4.170.0 dev --local --ip 127.0.0.1 --persist-to ./.symind-local
```

Open `http://127.0.0.1:8787/` for the study shell or
`http://127.0.0.1:8787/api/health` for the Worker response. If you need to
exercise owner sign-in locally, generate a throwaway 32-byte base64url token:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Put it in a new local `.dev.vars` as `OWNER_ACCESS_TOKEN="<generated token>"`
with `ALLOW_LOCAL_HTTP="1"` on the next line, and restart the local process.
Keep the token, this file and `.symind-local` private and out of all archives.
Do not enter personal, school, or production data in this rehearsal.
Cloudflare deployment requires separate owner-controlled setup, private
access and real resource configuration; these steps do not perform it.

## Verify the package from the checkout

On Linux with Node.js 24, the checkout's pinned npm dependencies, and
`/usr/bin/unzip`:

```sh
node scripts/worker-zip-smoke.mjs
```

This builds and validates its own ZIP before extraction, applies migrations to
a fresh local D1 working directory, and serves only on a loopback port. It
checks the intended Worker responses, exact archived web assets, a migrated
D1 table, and a synthetic owner sign-in/sign-out round trip. Test state and
credentials are temporary. No Cloudflare account is used. The ZIP itself is
standard and can also be extracted on Windows.

## Rehearse upgrading an existing local D1 state

The same smoke test has a second, synthetic-only phase. It creates local D1
from the package's migrations through 0008, seeds a disabled source, paused goal,
working snapshot and read inbox item, then checkpoints the complete persistence
directory. It applies the current package's migrations to the candidate, checks
that migration 0009 added its nullable baseline field without losing existing
rows, and confirms a second apply changes neither the recorded migrations nor
the fixture rows. It restores the pre-upgrade checkpoint into a different
empty directory and checks the prior schema, migration history, and rows
without modifying the checkpoint or replacing the upgraded directory.

For a disposable local rehearsal, stop every process using the persistence
directory before copying it. Keep the complete pre-change directory separate
from the candidate and test a recovery in a new directory, never by copying
over the only working data. This verifies recovery of pre-upgrade `--local`
state with the pinned Wrangler version. It does not run an older Worker
against a newer schema, undo a remote D1 migration, or validate any production
deployment or rollback. The separate desktop SQLite archive is not part of
this exercise.
