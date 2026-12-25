/**
 * @module @kb-labs/studio-app/auth/shared-client
 *
 * Module-level singleton AuthHttpClient for use by Studio pages.
 *
 * On unauthenticated (refresh failure) dispatches the `auth:unauthenticated`
 * CustomEvent, which AuthProvider listens to and transitions to anonymous state.
 *
 * For unit tests: replace the exported `authClient` reference via
 * `_setAuthClientForTesting(mockClient)` before rendering the component under
 * test, and restore it in afterEach.
 */

import { createAuthHttpClient, type AuthHttpClient } from './http-client.js';
import {
  hasCloudOutageHandler,
  isCloudOutageConfirmError,
  isExecuteRequestPath,
  isOutagePromptHandled,
  parseJsonObjectBody,
  promptCloudOutageFallback,
} from './cloud-outage.js';

function makeDefaultClient(): AuthHttpClient {
  return createAuthHttpClient({
    onUnauthenticated() {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('auth:unauthenticated'));
      }
    },
  });
}

// The default client is created lazily so it can be replaced before first use.
let _client: AuthHttpClient | null = null;

/** The singleton auth-aware HTTP client for Studio pages. */
export const authClient: AuthHttpClient = {
  async fetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    if (!_client) _client = makeDefaultClient();
    const client = _client;
    try {
      return await client.fetch<T>(path, init);
    } catch (err) {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (
        !isOutagePromptHandled(err) &&
        method === 'POST' &&
        isExecuteRequestPath(path) &&
        hasCloudOutageHandler() &&
        isCloudOutageConfirmError(err)
      ) {
        const parsedBody = parseJsonObjectBody(init?.body);
        if (parsedBody && parsedBody.localFallbackConfirmed !== true) {
          const projectName =
            typeof parsedBody.projectName === 'string'
              ? parsedBody.projectName
              : undefined;
          const confirmed = await promptCloudOutageFallback(projectName);
          if (confirmed) {
            return client.fetch<T>(path, {
              ...init,
              body: JSON.stringify({
                ...parsedBody,
                localFallbackConfirmed: true,
              }),
            });
          }
        }
      }
      throw err;
    }
  },
};

/**
 * Replace the underlying client for testing.
 * Call with `null` to restore the default.
 *
 * @example
 * ```ts
 * const mockClient = { fetch: vi.fn() };
 * _setAuthClientForTesting(mockClient);
 * // ... render component ...
 * afterEach(() => _setAuthClientForTesting(null));
 * ```
 */
export function _setAuthClientForTesting(client: AuthHttpClient | null): void {
  _client = client;
}
