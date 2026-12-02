# Symind

A private, self-hosted study agent. See [PLAN.md](PLAN.md) and [TODO.md](TODO.md).

## Development

Requires Node.js 24 and npm. For a local-only run:

```sh
npm ci
npm run check
npm run db:local
npm run dev
```

Open http://127.0.0.1:8787 for the static shell, or request
`http://127.0.0.1:8787/api/health` for the Worker health endpoint. The local
D1 store is disposable; no Cloudflare account or real student data is needed
for the tests. Fixtures in `test/fixtures` are synthetic.

This checkout does not deploy anything. Its Wrangler configuration uses a
placeholder local database ID and disables public Worker and preview URLs.
The always-on calendar pilot and student connections are not available yet.
Do not supply real student data or production credentials. Provisioning,
remote settings, and deployment will be separate owner-approved steps.

### Try owner sign-in locally

Copy `.dev.vars.example` to `.dev.vars`, then generate your own random
access token with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Put that value in `OWNER_ACCESS_TOKEN`, keep it in your password manager, and
restart the local Worker. Do not send it in chat, commit it, or re-use a password.
Open the local web app and sign in. Sessions expire after 12 hours and can be
ended immediately with **Sign out**. Rotating the owner token invalidates
previous sessions. Plain HTTP sign-in is limited to explicitly enabled
loopback development; use HTTPS for a future remote setup. No student
connections or schedules are active at this stage.
