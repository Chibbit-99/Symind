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
Private data endpoints, sign-in, and the always-on calendar pilot are not
available yet. Do not supply real student data or credentials. Provisioning,
remote settings, and deployment will be separate owner-approved steps.
