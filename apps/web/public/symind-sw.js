// Only supply a public document when reaching the normal app is impossible.
// Do not cache HTML, asset responses, owner APIs, or browser-local data.
const offlinePage = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Symind is offline</title></head>
<body><main><h1>Symind is offline</h1>
<p>Reconnect and reload this page to open your workspace. This page does not show any drafts or connected data.</p>
</main></body></html>`;

// Give the first already-open visit the public fallback after normal activation.
self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document' ||
    request.url !== `${self.location.origin}/`) return;

  event.respondWith(fetch(request, { cache: 'no-store' }).catch(() =>
    new Response(offlinePage, {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
      },
    })));
});
