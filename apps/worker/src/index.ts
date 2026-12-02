import type { ApiError, Health } from '../../../packages/shared/src/contracts.ts';

import { ownerRoute } from './auth.ts';
import type { CanvasEnv } from './canvas-config.ts';

interface Env extends CanvasEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

function api(body: Health | ApiError, status = 200, extra: Record<string, string> = {}) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith('/api/owner/')) return ownerRoute(request, env, url);
    if (path === '/api/health') {
      if (request.method !== 'GET') return api({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
      return api({ service: 'symind', status: 'ok', phase: 'foundation' });
    }
    // No student data is exposed from this foundation. Unknown API routes
    // must not fall through to a public static asset or HTML navigation.
    if (path === '/api' || path.startsWith('/api/')) return api({ error: 'not_found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
