import type { APIRequestContext } from '@playwright/test';
import { collectSseEvents, expectSseTerminates, type CollectSseOptions } from '@kb-labs/shared-testing-e2e';
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js';

export async function sseAuthHeaders(request: APIRequestContext, url?: string): Promise<Record<string, string>> {
  if (!process.env.KB_PROJECT_ID) return {};
  // Reuse the request context's logged-in session cookie so the SSE stream
  // runs under the same tenant/namespace identity that created the workflow run.
  const target = new URL(url ?? GATEWAY);
  const state = await request.storageState();
  const cookies = state.cookies.filter((cookie) => {
    const domain = cookie.domain.replace(/^\./, '');
    return cookie.name === 'kb_access'
      && (target.hostname === domain || target.hostname.endsWith(`.${domain}`))
      && target.pathname.startsWith(cookie.path);
  });
  if (cookies.length === 0) {
    throw new Error('Secured workflow SSE request expected a logged-in kb_access session cookie');
  }
  return { Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
}

export async function collectAuthenticatedSseEvents(request: APIRequestContext, url: string, options: CollectSseOptions = {}) {
  return collectSseEvents(url, { ...options, headers: { ...options.headers, ...await sseAuthHeaders(request, url) } });
}

export async function expectAuthenticatedSseTerminates(request: APIRequestContext, url: string, options: CollectSseOptions = {}) {
  return expectSseTerminates(url, { ...options, headers: { ...options.headers, ...await sseAuthHeaders(request, url) } });
}
